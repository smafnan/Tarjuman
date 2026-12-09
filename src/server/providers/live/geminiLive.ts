import { HttpsProxyAgent } from 'https-proxy-agent';
import WebSocket, { type ClientOptions } from 'ws';

import { languageName, type LangCode } from '../../../shared/languages';
import { bytesToPcm16, pcm16ToBytes } from '../../../shared/protocol';
import {
  ProviderError,
  type LiveEvents,
  type LiveProvider,
  type LiveRequest,
  type LiveSession,
  type ProviderErrorKind,
} from '../types';

/**
 * Google's live speech-to-speech translation model over the Live API (one bidirectional
 * WebSocket per session). Audio goes in as it is captured; the translated voice and the
 * running words come back while the speaker is still talking.
 *
 * What the model does and does not do was measured, not read (see `.research/DESIGN.md`):
 * it has no field for the language being spoken, it holds the last clause back until it has
 * heard a second or two of silence, and the service ends every connection after about ten
 * minutes, announcing it with `goAway`.
 */

const DEFAULT_ENDPOINT =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
export const DEFAULT_LIVE_MODEL = 'gemini-3.5-live-translate-preview';
const INPUT_SAMPLE_RATE = 16_000;
const OUTPUT_SAMPLE_RATE = 24_000;
/** A connection that has stalled must not collect audio without bound: beyond this, frames are dropped. */
const MAX_QUEUED_BYTES = 1_000_000;
/** What `goAway` is taken to mean when its time cannot be read. */
const DEFAULT_TIME_LEFT_MS = 30_000;
/** How long the service gets to answer our close before the connection is cut. */
const CLOSE_GRACE_MS = 1_500;

/**
 * The model guesses the language it hears, and on a new session it took Urdu speech for
 * English three times out of three, which turns the translation into nonsense. One sentence
 * in the system instruction that names the language settles the guess (36 of 36 recordings
 * afterwards). It is written in the language the model is to speak, because an instruction in
 * any other language is itself a hint towards that language.
 */
const SPOKEN_LANGUAGE_NAME: Record<LangCode, Partial<Record<LangCode, string>>> = {
  de: { ur: 'Urdu', en: 'Englisch' },
  en: { ur: 'Urdu', de: 'German' },
  ur: { de: 'جرمن', en: 'انگریزی' },
};
const SPOKEN_LANGUAGE_HINT: Record<LangCode, (name: string) => string> = {
  de: (name) => `Der Sprecher spricht ${name}. Die Eingabe ist immer ${name}.`,
  en: (name) => `The speaker speaks ${name}. The input is always ${name}.`,
  ur: (name) => `بولنے والا ${name} بولتا ہے۔ ان پٹ ہمیشہ ${name} میں ہوتا ہے۔`,
};

/** The sentence that tells the model which language it hears, in the language it speaks. */
export function sourceLanguageHint(sourceLang: LangCode, targetLang: LangCode): string {
  const name = SPOKEN_LANGUAGE_NAME[targetLang][sourceLang] ?? languageName(sourceLang);
  return SPOKEN_LANGUAGE_HINT[targetLang](name);
}

/** The first message of a session. Its shape is the one the service was measured to accept. */
export function buildSetupMessage(model: string, sourceLang: LangCode, targetLang: LangCode): string {
  return JSON.stringify({
    setup: {
      model: `models/${model}`,
      generationConfig: {
        responseModalities: ['AUDIO'],
        translationConfig: { targetLanguageCode: targetLang, echoTargetLanguage: false },
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      systemInstruction: { parts: [{ text: sourceLanguageHint(sourceLang, targetLang) }] },
    },
  });
}

/** One piece of audio, in the frame the service expects. */
export function buildAudioMessage(pcm: Int16Array): string {
  const bytes = pcm16ToBytes(pcm);
  return JSON.stringify({
    realtimeInput: {
      audio: {
        data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
        mimeType: `audio/pcm;rate=${INPUT_SAMPLE_RATE}`,
      },
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The time `goAway` leaves, in ms. It is a protobuf duration, which arrives as "49s" or
 * "49.5s", or as `{seconds, nanos}` (with `seconds` as a number or a string).
 */
export function parseTimeLeft(value: unknown): number {
  let seconds: number | undefined;
  if (typeof value === 'string') {
    const match = /^\s*(\d+(?:\.\d+)?)\s*s?\s*$/.exec(value);
    if (match) seconds = Number(match[1]);
  } else if (typeof value === 'number') {
    seconds = value;
  } else if (isRecord(value)) {
    const whole = Number(value.seconds ?? 0);
    const nanos = Number(value.nanos ?? 0);
    if (value.seconds !== undefined || value.nanos !== undefined) seconds = whole + nanos / 1e9;
  }
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return DEFAULT_TIME_LEFT_MS;
  return Math.round(seconds * 1000);
}

function sampleRateOf(mimeType: unknown): number {
  const match = typeof mimeType === 'string' ? /rate=(\d+)/.exec(mimeType) : null;
  const rate = match ? Number(match[1]) : NaN;
  return Number.isFinite(rate) && rate > 0 ? rate : OUTPUT_SAMPLE_RATE;
}

function textOf(value: unknown): string {
  return isRecord(value) && typeof value.text === 'string' ? value.text : '';
}

/**
 * What a close of the connection by the service means. The code alone is not enough: the
 * service reports a rejected key as 1007 and a used-up quota as 1011, and says which it was
 * only in the reason text, so the text is read first.
 */
function closeKind(code: number, reason: string): ProviderErrorKind {
  const text = reason.toLowerCase();
  if (/quota|rate limit|resource[ _]?exhausted|too many/.test(text)) return 'rate_limit';
  if (/api[ _]?key|unauthenticated|unauthori[sz]ed|permission/.test(text)) return 'auth';
  if (code === 1007) return 'bad_request';
  if (code === 1008) return 'rate_limit';
  return 'unavailable';
}

function upgradeKind(status: number): ProviderErrorKind {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'unavailable';
  return 'bad_request';
}

export interface GeminiLiveOptions {
  getKey: () => string | undefined;
  /** Model id without the `models/` prefix. */
  model?: string;
  /** Override the endpoint (tests point this at a local stand-in). */
  endpoint?: string;
  /** HTTP(S) proxy to tunnel the WebSocket through (company networks), e.g. from HTTPS_PROXY. */
  proxyUrl?: string;
  /** Opens the socket. The default is the `ws` client. */
  createSocket?: (url: string, options: ClientOptions) => WebSocket;
  /** Deadline for the set-up to be confirmed. */
  timeoutMs?: number;
}

export class GeminiLiveProvider implements LiveProvider {
  readonly id = 'gemini-live-translate';
  readonly label: string;
  readonly requiresKey = true;
  readonly inputSampleRate = INPUT_SAMPLE_RATE;
  readonly timeoutMs: number;
  private readonly getKey: () => string | undefined;
  private readonly model: string;
  private readonly endpoint: string;
  private readonly agent: HttpsProxyAgent<string> | undefined;
  private readonly createSocket: (url: string, options: ClientOptions) => WebSocket;

  constructor(options: GeminiLiveOptions) {
    this.getKey = options.getKey;
    this.model = options.model?.trim().replace(/^models\//, '') || DEFAULT_LIVE_MODEL;
    this.label = `Google · ${this.model}`;
    this.endpoint = options.endpoint ?? DEFAULT_ENDPOINT;
    // Node's WebSocket client does not pick up a proxy from the environment by itself.
    this.agent = options.proxyUrl ? new HttpsProxyAgent(options.proxyUrl) : undefined;
    this.createSocket = options.createSocket ?? ((url, socketOptions) => new WebSocket(url, socketOptions));
    this.timeoutMs = options.timeoutMs ?? 8_000;
  }

  isConfigured(): boolean {
    return Boolean(this.getKey()?.trim());
  }

  supports(sourceLang: LangCode, targetLang: LangCode): boolean {
    return sourceLang !== targetLang;
  }

  open(request: LiveRequest, events: LiveEvents): Promise<LiveSession> {
    const key = this.getKey()?.trim();
    if (!key) return Promise.reject(new ProviderError(this.id, 'auth', 'GEMINI_API_KEY is not set'));
    if (request.signal.aborted) {
      return Promise.reject(new ProviderError(this.id, 'aborted', 'request aborted'));
    }
    if (!this.supports(request.sourceLang, request.targetLang)) {
      return Promise.reject(
        new ProviderError(
          this.id,
          'bad_request',
          'the live model translates between two different languages',
        ),
      );
    }

    return new Promise<LiveSession>((resolve, reject) => {
      let phase: 'opening' | 'open' | 'closed' = 'opening';
      let closedByUs = false;

      const socket = this.createSocket(this.endpoint, {
        handshakeTimeout: this.timeoutMs,
        agent: this.agent,
        // In a header, never in the address: addresses end up in logs and proxy records.
        headers: { 'x-goog-api-key': key },
        perMessageDeflate: false,
      });

      /** Everything that ends the session comes through here; only the first call counts. */
      const end = (error: ProviderError | undefined) => {
        if (phase === 'closed') return;
        const was = phase;
        phase = 'closed';
        clearTimeout(deadline);
        request.signal.removeEventListener('abort', onAbort);
        // terminate() is safe in every state; close() can throw before the socket is open.
        if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
        if (was === 'opening') {
          reject(
            error ?? new ProviderError(this.id, 'unavailable', 'the live session ended before it began'),
          );
        } else {
          events.onClose(error);
        }
      };

      const deadline = setTimeout(
        () =>
          end(
            new ProviderError(
              this.id,
              'timeout',
              `the live model did not confirm the session within ${Math.round(this.timeoutMs / 1000)} s`,
            ),
          ),
        this.timeoutMs,
      );
      const onAbort = () => end(new ProviderError(this.id, 'aborted', 'request aborted'));
      request.signal.addEventListener('abort', onAbort, { once: true });

      const session: LiveSession = {
        send: (pcm) => {
          if (phase !== 'open' || closedByUs || pcm.length === 0) return;
          if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > MAX_QUEUED_BYTES) return;
          socket.send(buildAudioMessage(pcm));
        },
        close: () => {
          if (phase !== 'open' || closedByUs) return;
          closedByUs = true;
          socket.close(1000);
          // A service that does not answer the close must not keep the session half open.
          const giveUp = setTimeout(() => socket.terminate(), CLOSE_GRACE_MS);
          giveUp.unref();
          socket.once('close', () => clearTimeout(giveUp));
        },
      };

      socket.on('open', () => {
        if (phase === 'opening')
          socket.send(buildSetupMessage(this.model, request.sourceLang, request.targetLang));
      });
      socket.on('unexpected-response', (_request, response) => {
        const status = response.statusCode ?? 0;
        response.resume();
        end(
          new ProviderError(
            this.id,
            upgradeKind(status),
            `the live service refused the connection (HTTP ${status})`,
            {
              status,
            },
          ),
        );
      });
      socket.on('message', (data) => {
        // Nothing is reported once we have asked for the end: the session is over for the caller.
        if (phase === 'closed' || closedByUs) return;
        // The service sends its JSON in text frames and, at times, in binary ones.
        const raw = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
        let message: unknown;
        try {
          message = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }
        if (!isRecord(message)) return;
        if (phase === 'opening') {
          if (!('setupComplete' in message)) return;
          phase = 'open';
          clearTimeout(deadline);
          // From here on the session belongs to the caller, who ends it with close().
          request.signal.removeEventListener('abort', onAbort);
          resolve(session);
          return;
        }
        dispatch(message, events);
      });
      socket.on('error', (error) => {
        if (closedByUs) return;
        end(
          new ProviderError(
            this.id,
            'unavailable',
            `connection to the live service failed: ${error.message}`,
            {
              cause: error,
            },
          ),
        );
      });
      socket.on('close', (code, reason) => {
        if (closedByUs) return end(undefined);
        const said = reason.toString('utf8').trim();
        // "Session closed due to client inactivity." (code 1008) after about two minutes in
        // which nobody spoke: an end, not a failure, and not the quota that 1008 can also mean.
        if (phase === 'open' && /inactivity/i.test(said)) return end(undefined);
        const when = phase === 'opening' ? 'refused the session' : 'ended the session';
        end(
          new ProviderError(
            this.id,
            closeKind(code, said),
            `the live service ${when} (code ${code})${said ? `: ${said}` : ''}`,
          ),
        );
      });
    });
  }
}

/** Hand one message of an open session to the caller. Unknown fields are skipped. */
function dispatch(message: Record<string, unknown>, events: LiveEvents): void {
  const content = message.serverContent;
  if (isRecord(content)) {
    const heard = textOf(content.inputTranscription);
    if (heard) events.onSourceText(heard);

    const parts =
      isRecord(content.modelTurn) && Array.isArray(content.modelTurn.parts) ? content.modelTurn.parts : [];
    for (const part of parts as unknown[]) {
      const inline = isRecord(part) ? part.inlineData : undefined;
      if (!isRecord(inline) || typeof inline.data !== 'string' || inline.data.length === 0) continue;
      if (typeof inline.mimeType === 'string' && !inline.mimeType.startsWith('audio/')) continue;
      const pcm = bytesToPcm16(Buffer.from(inline.data, 'base64'));
      if (pcm.length > 0) events.onAudio(pcm, sampleRateOf(inline.mimeType));
    }

    const said = textOf(content.outputTranscription);
    if (said) events.onTargetText(said);
  }
  if ('goAway' in message) {
    events.onClosing(parseTimeLeft(isRecord(message.goAway) ? message.goAway.timeLeft : undefined));
  }
}
