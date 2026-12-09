import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';

import { waitFor } from '../../../../tests/unit/helpers';
import { ProviderError, type LiveEvents, type LiveSession } from '../types';
import {
  buildAudioMessage,
  buildSetupMessage,
  GeminiLiveProvider,
  parseTimeLeft,
  sourceLanguageHint,
  type GeminiLiveOptions,
} from './geminiLive';

// ---------------------------------------------------------------------------------------
// A local stand-in for the service, speaking the same protocol
// ---------------------------------------------------------------------------------------

interface StandIn {
  url: string;
  /** Upgrade requests seen, in order. */
  upgrades: IncomingMessage[];
  /** Messages received from the client, parsed, in order. */
  received: Record<string, unknown>[];
  /** The connection that is open right now. */
  socket(): WebSocket;
  /** Send one JSON message to the client. */
  say(message: unknown, binary?: boolean): void;
  close(): Promise<void>;
}

/**
 * `onSetup` decides what happens when the set-up message arrives; the default confirms it.
 * `refuse` answers the upgrade request with that HTTP status instead.
 */
async function standIn(
  options: { refuse?: number; onSetup?: (socket: WebSocket) => void } = {},
): Promise<StandIn> {
  const upgrades: IncomingMessage[] = [];
  const received: Record<string, unknown>[] = [];
  let current: WebSocket | undefined;
  const server = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    verifyClient: (info, done) => {
      upgrades.push(info.req);
      if (options.refuse) done(false, options.refuse, 'Refused');
      else done(true);
    },
  });
  server.on('connection', (socket) => {
    current = socket;
    socket.on('message', (data) => {
      const message = JSON.parse((data as Buffer).toString('utf8')) as Record<string, unknown>;
      received.push(message);
      if ('setup' in message) {
        if (options.onSetup) options.onSetup(socket);
        else socket.send(JSON.stringify({ setupComplete: {} }));
      }
    });
  });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}/ws/live`,
    upgrades,
    received,
    socket: () => {
      if (!current) throw new Error('no connection yet');
      return current;
    },
    say: (message, binary = false) => {
      const text = JSON.stringify(message);
      if (!current) throw new Error('no connection yet');
      current.send(binary ? Buffer.from(text, 'utf8') : text, { binary });
    },
    close: () =>
      new Promise((resolve) => {
        for (const client of server.clients) client.terminate();
        server.close(() => resolve());
      }),
  };
}

interface Recorded {
  events: LiveEvents;
  log: string[];
  audio: { pcm: Int16Array; sampleRate: number }[];
  closes: (ProviderError | undefined)[];
}

function recorder(): Recorded {
  const log: string[] = [];
  const audio: Recorded['audio'] = [];
  const closes: Recorded['closes'] = [];
  return {
    log,
    audio,
    closes,
    events: {
      onAudio: (pcm, sampleRate) => {
        audio.push({ pcm, sampleRate });
        log.push(`audio:${pcm.length}@${sampleRate}`);
      },
      onSourceText: (text) => void log.push(`source:${text}`),
      onTargetText: (text) => void log.push(`target:${text}`),
      onClosing: (msLeft) => void log.push(`closing:${msLeft}`),
      onClose: (error) => {
        closes.push(error);
        log.push(`close:${error?.kind ?? 'normal'}`);
      },
    },
  };
}

const KEY = 'test-key-123';

function provider(url: string, options: Partial<GeminiLiveOptions> = {}): GeminiLiveProvider {
  return new GeminiLiveProvider({ getKey: () => KEY, endpoint: url, ...options });
}

function request(
  overrides: { sourceLang?: 'ur' | 'de' | 'en'; targetLang?: 'ur' | 'de' | 'en'; signal?: AbortSignal } = {},
) {
  return {
    sourceLang: 'ur' as const,
    targetLang: 'de' as const,
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function failure(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderError);
    return error as ProviderError;
  }
  throw new Error('expected the session to fail');
}

function pcmBase64(samples: number[]): string {
  const buffer = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => buffer.writeInt16LE(sample, index * 2));
  return buffer.toString('base64');
}

let service: StandIn | undefined;
const sessions: LiveSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  await service?.close();
  service = undefined;
});

async function opened(
  options: Parameters<typeof standIn>[0] = {},
  providerOptions: Partial<GeminiLiveOptions> = {},
) {
  service = await standIn(options);
  const recorded = recorder();
  const session = await provider(service.url, providerOptions).open(request(), recorded.events);
  sessions.push(session);
  return { service, session, ...recorded };
}

// ---------------------------------------------------------------------------------------

describe('what is said to the live model', () => {
  it('names the spoken language in the language the model is to speak', () => {
    expect(sourceLanguageHint('ur', 'de')).toBe('Der Sprecher spricht Urdu. Die Eingabe ist immer Urdu.');
    expect(sourceLanguageHint('en', 'de')).toBe(
      'Der Sprecher spricht Englisch. Die Eingabe ist immer Englisch.',
    );
    expect(sourceLanguageHint('ur', 'en')).toBe('The speaker speaks Urdu. The input is always Urdu.');
    expect(sourceLanguageHint('de', 'en')).toBe('The speaker speaks German. The input is always German.');
    expect(sourceLanguageHint('de', 'ur')).toBe('بولنے والا جرمن بولتا ہے۔ ان پٹ ہمیشہ جرمن میں ہوتا ہے۔');
    expect(sourceLanguageHint('en', 'ur')).toBe(
      'بولنے والا انگریزی بولتا ہے۔ ان پٹ ہمیشہ انگریزی میں ہوتا ہے۔',
    );
  });

  it('builds the set-up in the shape the service was measured to accept', () => {
    expect(buildSetupMessage('gemini-3.5-live-translate-preview', 'ur', 'de')).toBe(
      '{"setup":{"model":"models/gemini-3.5-live-translate-preview","generationConfig":{"responseModalities":["AUDIO"],' +
        '"translationConfig":{"targetLanguageCode":"de","echoTargetLanguage":false}},"inputAudioTranscription":{},' +
        '"outputAudioTranscription":{},"systemInstruction":{"parts":[{"text":"Der Sprecher spricht Urdu. Die Eingabe ist immer Urdu."}]}}}',
    );
  });

  it('frames audio as base64 PCM at 16 kHz', () => {
    const message = JSON.parse(buildAudioMessage(Int16Array.from([1, -2, 32767, -32768]))) as {
      realtimeInput: { audio: { data: string; mimeType: string } };
    };
    expect(message.realtimeInput.audio.mimeType).toBe('audio/pcm;rate=16000');
    expect(message.realtimeInput.audio.data).toBe(pcmBase64([1, -2, 32767, -32768]));
  });

  it('reads the time a go-away leaves in every form a duration takes', () => {
    expect(parseTimeLeft('49s')).toBe(49_000);
    expect(parseTimeLeft('49.5s')).toBe(49_500);
    expect(parseTimeLeft({ seconds: 12, nanos: 500_000_000 })).toBe(12_500);
    expect(parseTimeLeft({ seconds: '7' })).toBe(7_000);
    expect(parseTimeLeft(3)).toBe(3_000);
    expect(parseTimeLeft(undefined)).toBe(30_000);
    expect(parseTimeLeft('soon')).toBe(30_000);
    expect(parseTimeLeft({})).toBe(30_000);
  });
});

describe('GeminiLiveProvider', () => {
  it('describes itself', () => {
    const live = new GeminiLiveProvider({ getKey: () => undefined, model: 'models/some-live-model' });
    expect(live).toMatchObject({
      id: 'gemini-live-translate',
      label: 'Google · some-live-model',
      requiresKey: true,
      inputSampleRate: 16_000,
      timeoutMs: 8_000,
    });
    expect(new GeminiLiveProvider({ getKey: () => 'k' }).label).toBe(
      'Google · gemini-3.5-live-translate-preview',
    );
    expect(live.isConfigured()).toBe(false);
    expect(new GeminiLiveProvider({ getKey: () => ' k ' }).isConfigured()).toBe(true);
    expect(live.supports('ur', 'de')).toBe(true);
    expect(live.supports('en', 'ur')).toBe(true);
    expect(live.supports('de', 'de')).toBe(false);
  });

  it('sends the key in a header, never in the address, and opens with the set-up', async () => {
    const { service } = await opened();
    const upgrade = service.upgrades[0]!;
    expect(upgrade.headers['x-goog-api-key']).toBe(KEY);
    expect(upgrade.url).toBe('/ws/live');
    expect(upgrade.url).not.toContain(KEY);
    expect(service.received).toHaveLength(1);
    expect(JSON.stringify(service.received[0])).toBe(
      buildSetupMessage('gemini-3.5-live-translate-preview', 'ur', 'de'),
    );
  });

  it('uses the configured model and the direction of the request', async () => {
    service = await standIn();
    const session = await provider(service.url, { model: 'live-next' }).open(
      request({ sourceLang: 'de', targetLang: 'ur' }),
      recorder().events,
    );
    sessions.push(session);
    expect(JSON.stringify(service.received[0])).toBe(buildSetupMessage('live-next', 'de', 'ur'));
  });

  it('accepts the confirmation in a binary frame', async () => {
    const { log } = await opened({
      onSetup: (socket) => socket.send(Buffer.from('{"setupComplete":{}}'), { binary: true }),
    });
    expect(log).toEqual([]);
  });

  it('reports voice, heard words, spoken words and the announced end, and skips the rest', async () => {
    const { service, log, audio } = await opened();
    service.say({ sessionResumptionUpdate: { newHandle: 'abc', resumable: true } });
    service.say({ serverContent: { inputTranscription: { text: 'ہم اگلے ' } } });
    service.say(
      {
        serverContent: {
          modelTurn: {
            parts: [
              { inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcmBase64([100, -100, 5]) } },
              { text: 'not audio' },
              { inlineData: { mimeType: 'audio/pcm', data: pcmBase64([7]) } },
              { inlineData: { mimeType: 'audio/pcm;rate=16000', data: pcmBase64([1, 2]) } },
              { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
            ],
          },
        },
      },
      true,
    );
    service.say({ serverContent: { outputTranscription: { text: 'Wir veröffentlichen ' } } });
    service.say({ usageMetadata: { totalTokenCount: 12 } });
    service.socket().send('this is not JSON');
    service.say({ serverContent: { turnComplete: true } });
    service.say({ somethingNew: { a: 1 } });
    service.say({ goAway: { timeLeft: '49s' } });
    service.say({ goAway: {} });
    await waitFor(() => log.length === 7, 'all messages');

    expect(log).toEqual([
      'source:ہم اگلے ',
      'audio:3@24000',
      'audio:1@24000',
      'audio:2@16000',
      'target:Wir veröffentlichen ',
      'closing:49000',
      'closing:30000',
    ]);
    expect([...audio[0]!.pcm]).toEqual([100, -100, 5]);
  });

  it('sends audio as realtime input, and nothing once the connection has more than a megabyte queued', async () => {
    let queued = 0;
    const { service, session } = await opened(
      {},
      {
        createSocket: (url, options) => {
          const socket = new WebSocket(url, options);
          Object.defineProperty(socket, 'bufferedAmount', { get: () => queued });
          return socket;
        },
      },
    );
    session.send(Int16Array.from([1, 2, 3]));
    session.send(new Int16Array(0));
    await waitFor(() => service.received.length === 2, 'the audio frame');
    expect(service.received[1]).toEqual({
      realtimeInput: { audio: { data: pcmBase64([1, 2, 3]), mimeType: 'audio/pcm;rate=16000' } },
    });

    queued = 1_200_000;
    session.send(Int16Array.from([4]));
    queued = 0;
    session.send(Int16Array.from([5]));
    await waitFor(() => service.received.length === 3, 'the frame after the stall');
    expect(service.received[2]).toEqual({
      realtimeInput: { audio: { data: pcmBase64([5]), mimeType: 'audio/pcm;rate=16000' } },
    });
  });

  it('ends normally when asked to, once, and is silent afterwards', async () => {
    const { service, session, log, closes } = await opened();
    const closedWith = new Promise<number>((resolve) =>
      service.socket().once('close', (code) => resolve(code)),
    );
    session.close();
    session.close();
    session.send(Int16Array.from([1]));
    expect(await closedWith).toBe(1000);
    await waitFor(() => closes.length === 1, 'onClose');
    expect(log).toEqual(['close:normal']);
    expect(service.received).toHaveLength(1);
  });

  it('reports nothing that arrives after it was asked to end', async () => {
    const { service, session, log } = await opened();
    service.socket().on('close', () => undefined);
    session.close();
    service.say({ serverContent: { outputTranscription: { text: 'late' } } });
    await waitFor(() => log.length === 1, 'onClose');
    expect(log).toEqual(['close:normal']);
  });

  it.each([
    [1011, 'internal error', 'unavailable'],
    [1008, 'policy', 'rate_limit'],
    [1007, 'Unknown name "nope" at \'setup\'', 'bad_request'],
    [1000, '', 'unavailable'],
    [1011, 'You exceeded your current quota, please check your plan and billing details.', 'rate_limit'],
    [1007, 'API key not valid. Please pass a valid API key.', 'auth'],
  ] as const)('reports a session the service ended with code %i (%s) as %s', async (code, reason, kind) => {
    const { service, closes, log } = await opened();
    service.say({ serverContent: { outputTranscription: { text: 'a' } } });
    service.socket().close(code, reason);
    await waitFor(() => closes.length === 1, 'onClose');
    expect(log).toEqual(['target:a', `close:${kind}`]);
    expect(closes[0]?.providerId).toBe('gemini-live-translate');
    if (reason) expect(closes[0]?.message).toContain(reason);
  });

  it('reports a session the service ended for inactivity as a normal end, not as a quota', async () => {
    const { service, closes, log } = await opened();
    // Word for word what the service said after two minutes in which nobody spoke.
    service.socket().close(1008, 'Session closed due to client inactivity.');
    await waitFor(() => log.length === 1, 'onClose');
    expect(log).toEqual(['close:normal']);
    expect(closes).toEqual([undefined]);
  });

  it('reports a connection that was cut as unavailable', async () => {
    const { service, closes } = await opened();
    service.socket().terminate();
    await waitFor(() => closes.length === 1, 'onClose');
    expect(closes[0]?.kind).toBe('unavailable');
  });
});

describe('a session that cannot be opened', () => {
  it.each([
    [401, 'auth'],
    [403, 'auth'],
    [429, 'rate_limit'],
    [503, 'unavailable'],
  ] as const)('maps a refused upgrade with HTTP %i to %s', async (status, kind) => {
    service = await standIn({ refuse: status });
    const recorded = recorder();
    const error = await failure(provider(service.url).open(request(), recorded.events));
    expect(error.kind).toBe(kind);
    expect(error.status).toBe(status);
    expect(error.message).not.toContain(KEY);
    expect(recorded.log).toEqual([]);
  });

  it.each([
    [1007, 'Invalid JSON payload received. Unknown name "sourceLanguageCode"', 'bad_request'],
    [1008, 'too many sessions', 'rate_limit'],
    [1011, 'internal', 'unavailable'],
    [1000, 'bye', 'unavailable'],
    [1007, 'API key not valid. Please pass a valid API key.', 'auth'],
    [1011, 'You exceeded your current quota', 'rate_limit'],
  ] as const)('maps a close with code %i (%s) before the confirmation to %s', async (code, reason, kind) => {
    service = await standIn({ onSetup: (socket) => socket.close(code, reason) });
    const recorded = recorder();
    const error = await failure(provider(service.url).open(request(), recorded.events));
    expect(error.kind).toBe(kind);
    // The reason names the field the service did not accept: it has to reach whoever reads the error.
    expect(error.message).toContain(reason);
    expect(recorded.log).toEqual([]);
  });

  it('gives up when the confirmation does not come in time', async () => {
    service = await standIn({ onSetup: () => undefined });
    const startedAt = Date.now();
    const error = await failure(provider(service.url, { timeoutMs: 80 }).open(request(), recorder().events));
    expect(error.kind).toBe('timeout');
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    const current = service;
    await waitFor(() => current.socket().readyState === WebSocket.CLOSED, 'the connection to be dropped');
  });

  it('stops when the caller gives up, before and during the opening', async () => {
    service = await standIn({ onSetup: () => undefined });
    const early = new AbortController();
    early.abort();
    expect(
      (await failure(provider(service.url).open(request({ signal: early.signal }), recorder().events))).kind,
    ).toBe('aborted');
    expect(service.upgrades).toHaveLength(0);

    const during = new AbortController();
    const pending = provider(service.url).open(request({ signal: during.signal }), recorder().events);
    const current = service;
    await waitFor(() => current.received.length === 1, 'the set-up');
    during.abort();
    expect((await failure(pending)).kind).toBe('aborted');
  });

  it('is not disturbed by an abort after the session is open', async () => {
    service = await standIn();
    const controller = new AbortController();
    const recorded = recorder();
    const session = await provider(service.url).open(request({ signal: controller.signal }), recorded.events);
    sessions.push(session);
    controller.abort();
    service.say({ serverContent: { inputTranscription: { text: 'still here' } } });
    await waitFor(() => recorded.log.length === 1, 'the next message');
    expect(recorded.log).toEqual(['source:still here']);
  });

  it('fails without a key, without a connection attempt', async () => {
    service = await standIn();
    const live = new GeminiLiveProvider({ getKey: () => undefined, endpoint: service.url });
    expect((await failure(live.open(request(), recorder().events))).kind).toBe('auth');
    expect(service.upgrades).toHaveLength(0);
  });

  it('refuses a request for one language on both sides', async () => {
    service = await standIn();
    const error = await failure(provider(service.url).open(request({ targetLang: 'ur' }), recorder().events));
    expect(error.kind).toBe('bad_request');
  });

  it('reports a service that cannot be reached as unavailable', async () => {
    service = await standIn();
    const url = service.url;
    await service.close();
    service = undefined;
    expect((await failure(provider(url).open(request(), recorder().events))).kind).toBe('unavailable');
  });
});
