import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { HttpsProxyAgent } from 'https-proxy-agent';
import WebSocket from 'ws';

import { LANG_CODES, type LangCode } from '../../../shared/languages';
import type { VoiceInfo } from '../../../shared/protocol';
import { ProviderError, type TtsProvider, type TtsRequest, type TtsResult } from '../types';
import { escapeSsmlText, NEURAL_VOICES, resolveVoice, ssmlRate } from './voices';

/**
 * Microsoft Edge "Read aloud" neural voices over the WebSocket endpoint that the Edge
 * browser itself uses. No key, no sign-up, and the only free source of natural-sounding
 * Urdu speech.
 *
 * This is NOT an official public API. It can change or be withdrawn without notice and
 * Microsoft's terms do not grant third-party use; it is here because a proof of concept
 * needs a zero-cost voice. For anything beyond a PoC, set AZURE_SPEECH_KEY: the Azure
 * provider serves the same voices through the official, supported API.
 *
 * Protocol ported from the reference implementation rany2/edge-tts 7.3.1; the token
 * algorithm is verified against that implementation's output in edge.test.ts.
 */

const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const CHROMIUM_FULL_VERSION = '143.0.3650.75';
const CHROMIUM_MAJOR_VERSION = CHROMIUM_FULL_VERSION.split('.')[0];
const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`;
const DEFAULT_ENDPOINT = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1';
const OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
/** The service rejects SSML text above this many bytes. */
const MAX_TEXT_BYTES = 4_096;
const HANDSHAKE_TIMEOUT_MS = 6_000;
/**
 * How long a connection that was opened ahead of a request is kept. The service closes an
 * unused connection after about 30 seconds.
 */
const STANDBY_MAX_AGE_MS = 20_000;
/**
 * When a request is announced again and the waiting connection is already this old, a new
 * one is opened: a long sentence is announced when it starts and again when it arrives, and
 * the connection from its start would expire just as the translation is ready.
 */
const STANDBY_REFRESH_MS = 8_000;
/**
 * How many connections wait for requests. A translation is spoken in pieces, and the second
 * piece is asked for while the first is still being synthesized: with a single waiting
 * connection it paid for a handshake of its own, and came late whenever the first piece was
 * short.
 */
const STANDBY_COUNT = 2;
/**
 * The voice this endpoint speaks a language in when none is chosen, where it is not the first
 * of the catalogue. Measured on 2026-12-10 from one office network, with sentences the
 * endpoint had not spoken before: both Pakistani Urdu voices took about 7 seconds or dropped
 * the connection, both Indian ones about 1 second, as quick as German and English. Repeated
 * sentences were quick with every voice, so a test that speaks the same sentence twice does
 * not show it. Azure, the official service, keeps the catalogue's order.
 */
const QUICKER_DEFAULT: Partial<Record<LangCode, string>> = { ur: 'ur-IN-GulNeural' };

const WIN_EPOCH_SECONDS = 11_644_473_600;
/** The v2 token hashes this fixed prefix followed by the time ticks and the client token. */
const TOKEN_PREFIX = Buffer.from('Copyright (C) Microsoft Corporation. All rights reserved.', 'ascii');

const rol16 = (value: number): number => ((value << 16) | (value >>> 16)) >>> 0;
const mul = Math.imul;

/** 64-bit checksum that forms the first half of the v2 token. */
function cs64(message: Buffer, sha: Buffer): Buffer {
  const keyA = (sha.readUInt32LE(0) | 1) >>> 0;
  const keyB = (sha.readUInt32LE(4) | 1) >>> 0;
  const padded = Buffer.alloc(Math.ceil(message.length / 8) * 8);
  message.copy(padded);

  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;
  for (let offset = 0; offset < padded.length; offset += 8) {
    const w0 = padded.readUInt32LE(offset);
    const w1 = padded.readUInt32LE(offset + 4);

    let q = mul(rol16((mul(w0, keyA) + mul(rol16(w0), 0xef0569fb)) >>> 0), 0x76f50f34) >>> 0;
    const swap0 = (mul(rol16(q), 0xc3efea97) + q) >>> 0;
    q = mul(rol16((mul(w1, keyB) + mul(rol16(w1), 0xc31713db)) >>> 0), 0x1881ce3c) >>> 0;
    swapLast = (mul(rol16(q), 0x35bd1ec9) + q) >>> 0;
    swapAcc = (swapAcc + swap0 + swapLast) >>> 0;

    state = mul((state + w0) >>> 0, keyA) >>> 0;
    for (const k of [0xcf98b111, 0x87085b9f, 0x12ceb96d, 0x257e1d83]) state = mul(rol16(state), k) >>> 0;
    acc = (acc + state) >>> 0;
    state = mul((state + w1) >>> 0, keyB) >>> 0;
    for (const k of [0xa27416f5, 0xd38396ff, 0x7c932b89, 0xbfa49f69]) state = mul(rol16(state), k) >>> 0;
    acc = (acc + state) >>> 0;
  }

  const out = Buffer.alloc(8);
  out.writeUInt32LE((swapLast ^ state) >>> 0, 0);
  out.writeUInt32LE((swapAcc ^ acc) >>> 0, 4);
  return out;
}

/**
 * The `Sec-MS-GEC` request token ("v2" scheme): derived from the current time rounded
 * down to 5 minutes, so it only works when the local clock is roughly right.
 */
export function secMsGecV2(unixSeconds: number): string {
  let ticks = unixSeconds + WIN_EPOCH_SECONDS;
  ticks -= ticks % 300;
  ticks *= 1e7; // 100-nanosecond intervals
  const message = Buffer.concat([
    TOKEN_PREFIX,
    Buffer.from(`${ticks.toFixed(0)}${TRUSTED_CLIENT_TOKEN}`, 'ascii'),
  ]);
  const sha = createHash('sha256').update(message).digest();
  return `${cs64(message, sha).toString('hex').toUpperCase()}-${sha.toString('hex').toUpperCase()}`;
}

/** "ur-PK-UzmaNeural" -> "Microsoft Server Speech Text to Speech Voice (ur-PK, UzmaNeural)". */
export function longVoiceName(shortName: string): string {
  const match = /^([a-z]{2,})-([A-Z]{2,})-(.+Neural)$/.exec(shortName);
  if (!match) return shortName;
  const [, lang, region, name] = match as unknown as [string, string, string, string];
  const dash = name.indexOf('-');
  // Names such as "zh-CN-liaoning-XiaobeiNeural" carry a sub-region before the voice name.
  return dash === -1
    ? `Microsoft Server Speech Text to Speech Voice (${lang}-${region}, ${name})`
    : `Microsoft Server Speech Text to Speech Voice (${lang}-${region}-${name.slice(0, dash)}, ${name.slice(dash + 1)})`;
}

/** Date in the format Edge's JavaScript produces. */
function edgeTimestamp(now: Date): string {
  const [weekday, day, month, year, time] = now.toUTCString().replace(',', '').split(' ');
  return `${weekday} ${month} ${day} ${year} ${time} GMT+0000 (Coordinated Universal Time)`;
}

export function buildConfigMessage(now: Date): string {
  return (
    `X-Timestamp:${edgeTimestamp(now)}\r\n` +
    'Content-Type:application/json; charset=utf-8\r\n' +
    'Path:speech.config\r\n\r\n' +
    '{"context":{"synthesis":{"audio":{"metadataoptions":{' +
    '"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},' +
    `"outputFormat":"${OUTPUT_FORMAT}"}}}}\r\n`
  );
}

export function buildSsmlMessage(text: string, voiceId: string, rate: number, now: Date): string {
  const ssml =
    "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>" +
    `<voice name='${longVoiceName(voiceId)}'>` +
    `<prosody pitch='+0Hz' rate='${ssmlRate(rate)}' volume='+0%'>${escapeSsmlText(text)}</prosody>` +
    '</voice></speak>';
  return (
    `X-RequestId:${randomUUID().replaceAll('-', '')}\r\n` +
    'Content-Type:application/ssml+xml\r\n' +
    // The trailing "Z" after the timezone text is what Edge itself sends.
    `X-Timestamp:${edgeTimestamp(now)}Z\r\n` +
    'Path:ssml\r\n\r\n' +
    ssml
  );
}

/** Binary frame: [uint16 BE header length][headers, CRLF separated][audio bytes]. */
export function parseAudioFrame(frame: Buffer): { headers: Record<string, string>; audio: Buffer } {
  if (frame.length < 2) throw new Error('binary frame is missing its header length');
  const headerLength = frame.readUInt16BE(0);
  if (2 + headerLength > frame.length) throw new Error('binary frame header is longer than the frame');
  const headers: Record<string, string> = {};
  for (const line of frame
    .subarray(2, 2 + headerLength)
    .toString('utf8')
    .split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon)] = line.slice(colon + 1);
  }
  return { headers, audio: frame.subarray(2 + headerLength) };
}

function textFramePath(message: string): string | undefined {
  const end = message.indexOf('\r\n\r\n');
  const head = end === -1 ? message : message.slice(0, end);
  return /^Path:(.*)$/m.exec(head)?.[1]?.trim();
}

/** Cut text so its SSML-escaped form stays within the service limit, never inside a character. */
function limitTextBytes(text: string): string {
  let out = text;
  while (Buffer.byteLength(escapeSsmlText(out), 'utf8') > MAX_TEXT_BYTES) {
    out = out.slice(0, Math.floor(out.length * 0.9));
  }
  return out;
}

export interface EdgeTtsOptions {
  /** Override the endpoint (tests point this at a local fake). */
  endpoint?: string;
  /** HTTP(S) proxy to tunnel the WebSocket through (company networks), e.g. from HTTPS_PROXY. */
  proxyUrl?: string;
  /** How many connections `prepare` keeps waiting for requests (default: see STANDBY_COUNT). */
  standbyConnections?: number;
  now?: () => number;
}

class HandshakeRejected extends Error {
  constructor(
    readonly status: number,
    readonly serverDate: number | undefined,
  ) {
    super(`handshake rejected with HTTP ${status}`);
  }
}

const ignore = () => undefined;

/**
 * One connection to the service, used for exactly one request, as the Edge browser does.
 *
 * It can be opened before there is anything to say (see `EdgeTtsProvider.prepare`): whoever
 * uses it later installs the three callbacks. Until then a failure only marks it as closed.
 */
class EdgeConnection {
  state: 'connecting' | 'open' | 'closed' = 'connecting';
  /** Why the connection closed, for a user that arrives afterwards. */
  failure: unknown;
  onOpen: () => void = ignore;
  onMessage: (data: Buffer, isBinary: boolean) => void = ignore;
  onFail: (error: unknown) => void = ignore;

  constructor(
    private readonly socket: WebSocket,
    readonly openedAt: number,
    now: () => number,
  ) {
    socket.on('open', () => {
      if (this.state !== 'connecting') return;
      this.state = 'open';
      socket.send(buildConfigMessage(new Date(now())));
      this.onOpen();
    });
    socket.on('unexpected-response', (_request, response) => {
      const date = Date.parse(response.headers.date ?? '');
      response.resume();
      this.fail(new HandshakeRejected(response.statusCode ?? 0, Number.isFinite(date) ? date : undefined));
    });
    socket.on('message', (data, isBinary) => {
      if (this.state !== 'open') return;
      this.onMessage(Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer), isBinary);
    });
    socket.on('error', (error) => this.fail(error));
    socket.on('close', (code) =>
      this.fail(new Error(`connection closed before the audio was complete (code ${code})`)),
    );
  }

  send(message: string): void {
    this.socket.send(message);
  }

  private fail(error: unknown): void {
    if (this.state === 'closed') return;
    this.close();
    this.failure = error;
    this.onFail(error);
  }

  /** Safe in every state, and silent: nothing is reported after it. */
  close(): void {
    this.state = 'closed';
    // terminate() is safe in every state; close() can throw before the socket is open.
    this.socket.terminate();
  }
}

export class EdgeTtsProvider implements TtsProvider {
  readonly id = 'edge';
  readonly kind = 'tts' as const;
  readonly label = 'Microsoft Edge neural voices (no key)';
  readonly requiresKey = false;
  readonly timeoutMs = 8_000;
  private readonly endpoint: string;
  private readonly agent: HttpsProxyAgent<string> | undefined;
  private readonly now: () => number;
  private readonly standbyCount: number;
  /** Correction learned from the server's clock when a token is rejected. */
  private clockSkewMs = 0;
  /** Connections opened ahead of the next requests, oldest first, each with the timer that gives it up. */
  private standby: { connection: EdgeConnection; expiry: ReturnType<typeof setTimeout> }[] = [];

  constructor(options: EdgeTtsOptions = {}) {
    this.endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
    this.agent = options.proxyUrl ? new HttpsProxyAgent(options.proxyUrl) : undefined;
    this.now = options.now ?? Date.now;
    this.standbyCount = Math.max(1, options.standbyConnections ?? STANDBY_COUNT);
  }

  isConfigured(): boolean {
    return true;
  }

  supportsLanguage(lang: LangCode): boolean {
    return (LANG_CODES as readonly string[]).includes(lang);
  }

  voices(): VoiceInfo[] {
    return NEURAL_VOICES.map((v) => ({
      id: v.id,
      provider: this.id,
      lang: v.lang,
      locale: v.locale,
      label: v.name,
      gender: v.gender,
    }));
  }

  /**
   * Open connections now, for the sentence that is about to be translated. Opening one
   * takes about two thirds of a second, and the time until the translation exists is
   * otherwise spent waiting.
   */
  prepare(): void {
    // Keep what will still be alive when the translation is ready; replace the rest.
    const fresh = (entry: (typeof this.standby)[number]) =>
      entry.connection.state !== 'closed' && this.now() - entry.connection.openedAt < STANDBY_REFRESH_MS;
    for (const entry of this.standby.filter((candidate) => !fresh(candidate))) this.giveUp(entry);
    while (this.standby.length < this.standbyCount) {
      const connection = this.connect();
      // A token rejected for a wrong clock is worth learning from even before a request.
      connection.onFail = (error) => this.learnClock(error);
      const entry = {
        connection,
        expiry: setTimeout(() => this.giveUp(entry), STANDBY_MAX_AGE_MS),
      };
      entry.expiry.unref();
      this.standby.push(entry);
    }
  }

  /** Give up the connections that were opened ahead, if any (shutdown, tests). */
  close(): void {
    for (const entry of [...this.standby]) this.giveUp(entry);
  }

  private giveUp(entry: (typeof this.standby)[number]): void {
    const index = this.standby.indexOf(entry);
    if (index === -1) return;
    this.standby.splice(index, 1);
    clearTimeout(entry.expiry);
    entry.connection.close();
  }

  /** A connection opened ahead, if one is still usable. Each is handed out once, oldest first. */
  private takeStandby(): EdgeConnection | undefined {
    for (;;) {
      const entry = this.standby.shift();
      if (!entry) return undefined;
      clearTimeout(entry.expiry);
      const { connection } = entry;
      if (connection.state !== 'closed' && this.now() - connection.openedAt <= STANDBY_MAX_AGE_MS) {
        return connection;
      }
      connection.close();
    }
  }

  async synthesize(request: TtsRequest): Promise<TtsResult> {
    // A chosen voice of the language is kept; otherwise this endpoint's own default.
    const fits =
      request.voice !== undefined && resolveVoice(request.lang, request.voice).id === request.voice;
    const voice = resolveVoice(request.lang, fits ? request.voice : QUICKER_DEFAULT[request.lang]);
    const text = limitTextBytes(request.text.trim());
    if (!text) throw new ProviderError(this.id, 'bad_request', 'nothing to synthesize');
    if (request.signal.aborted) throw new ProviderError(this.id, 'aborted', 'request aborted');

    try {
      return await this.attempt(this.takeStandby() ?? this.connect(), text, voice.id, request);
    } catch (error) {
      if (request.signal.aborted || !this.worthRetrying(error)) throw this.classify(error, request.signal);
      this.learnClock(error);
      try {
        // Always on a new connection: whatever was wrong with the first one is not inherited.
        return await this.attempt(this.connect(), text, voice.id, request);
      } catch (retryError) {
        throw this.classify(retryError, request.signal);
      }
    }
  }

  /**
   * The token is time-based: a wrong local clock is the usual cause of a 403. Adopt the
   * server's clock for all later requests.
   */
  private learnClock(error: unknown): void {
    if (error instanceof HandshakeRejected && error.status === 403 && error.serverDate !== undefined) {
      this.clockSkewMs = error.serverDate - this.now();
    }
  }

  /**
   * One immediate second attempt is worthwhile for a rejected token (after correcting the
   * clock) and for the service's sporadic habit of dropping the connection before any audio
   * arrives. Everything else (bad request, rate limit) would fail the same way again.
   */
  private worthRetrying(error: unknown): boolean {
    if (error instanceof ProviderError) return false;
    if (error instanceof HandshakeRejected) return error.status === 403 && error.serverDate !== undefined;
    return true;
  }

  private classify(error: unknown, signal: AbortSignal): ProviderError {
    if (error instanceof ProviderError) return error;
    if (signal.aborted) return new ProviderError(this.id, 'aborted', 'request aborted', { cause: error });
    if (error instanceof HandshakeRejected) {
      if (error.status === 429)
        return new ProviderError(this.id, 'rate_limit', error.message, { status: 429 });
      // 403 after the clock-skew retry means the token scheme or client version was rejected.
      const kind = error.status >= 500 ? 'unavailable' : 'bad_request';
      return new ProviderError(this.id, kind, `Edge voice service: ${error.message}`, {
        status: error.status,
      });
    }
    const message = error instanceof Error ? error.message : String(error);
    return new ProviderError(this.id, 'unavailable', `Edge voice service: ${message}`, { cause: error });
  }

  private connectionUrl(): string {
    const token = secMsGecV2((this.now() + this.clockSkewMs) / 1000);
    const params = new URLSearchParams({
      TrustedClientToken: TRUSTED_CLIENT_TOKEN,
      ConnectionId: randomUUID().replaceAll('-', ''),
      'Sec-MS-GEC': token,
      'Sec-MS-GEC-Version': SEC_MS_GEC_VERSION,
    });
    return `${this.endpoint}?${params.toString()}`;
  }

  private connect(): EdgeConnection {
    const socket = new WebSocket(this.connectionUrl(), {
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
      agent: this.agent,
      headers: {
        Pragma: 'no-cache',
        'Cache-Control': 'no-cache',
        Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
          `Chrome/${CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR_VERSION}.0.0.0`,
        'Accept-Encoding': 'gzip, deflate, br, zstd',
        'Accept-Language': 'en-US,en;q=0.9',
        Cookie: `muid=${randomBytes(16).toString('hex').toUpperCase()};`,
      },
    });
    return new EdgeConnection(socket, this.now(), this.now);
  }

  /** Speak `text` on `connection`, which may still be connecting. The connection is used up. */
  private attempt(
    connection: EdgeConnection,
    text: string,
    voiceId: string,
    request: TtsRequest,
  ): Promise<TtsResult> {
    return new Promise<TtsResult>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let settled = false;

      const finish = (outcome: () => void) => {
        if (settled) return;
        settled = true;
        request.signal.removeEventListener('abort', onAbort);
        connection.onOpen = connection.onMessage = connection.onFail = ignore;
        connection.close();
        outcome();
      };
      const fail = (error: unknown) =>
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
      const onAbort = () => fail(new ProviderError(this.id, 'aborted', 'request aborted'));

      if (request.signal.aborted) return onAbort();
      if (connection.state === 'closed') {
        return fail(connection.failure ?? new Error('connection closed before the audio was complete'));
      }
      request.signal.addEventListener('abort', onAbort, { once: true });

      connection.onFail = fail;
      connection.onMessage = (buffer, isBinary) => {
        try {
          if (isBinary) {
            const { headers, audio } = parseAudioFrame(buffer);
            if (headers.Path !== 'audio') throw new Error(`unexpected binary frame path "${headers.Path}"`);
            // Frames without a Content-Type are empty keep-alives at the end of the stream.
            if (audio.length > 0 && headers['Content-Type'] === 'audio/mpeg') chunks.push(audio);
            return;
          }
          const path = textFramePath(buffer.toString('utf8'));
          if (path !== 'turn.end') return; // turn.start, response, audio.metadata
          if (chunks.length === 0) {
            // The service's answer to text it finds nothing to say in. That is about this
            // request, so it must not count against the service the way an outage does.
            throw new ProviderError(this.id, 'bad_request', 'Edge voice service returned no audio');
          }
          finish(() =>
            resolve({ audio: new Uint8Array(Buffer.concat(chunks)), mime: 'audio/mpeg', voice: voiceId }),
          );
        } catch (error) {
          fail(error);
        }
      };

      const speak = () =>
        connection.send(buildSsmlMessage(text, voiceId, request.rate, new Date(this.now())));
      if (connection.state === 'open') speak();
      else connection.onOpen = speak;
    });
  }
}
