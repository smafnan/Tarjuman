import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

import { tonePcm, waitFor } from '../../../tests/unit/helpers';
import { currentUserSid, entriesBeyondOwner, windowsAcl } from '../../../tests/unit/helpers/windowsAcl';
import {
  SPEECH_CHECK_SENTENCES,
  type DiagnosticsReport,
  type KeysResponse,
  type SpeechCheckReport,
} from '../../shared/api';
import {
  decodeBinaryFrame,
  encodeBinaryFrame,
  pcm16ToBytes,
  PROTOCOL_VERSION,
  type LiveSpeechHeader,
  type ServerInfo,
  type ServerMessage,
  type SpeechChunkHeader,
} from '../../shared/protocol';
import { DEFAULT_SESSION_SETTINGS } from '../../shared/settings';
import { loadConfig } from '../config';
import { AbortedError } from '../providers/chain';
import { createServices, type Services } from '../services';
import { buildApp } from './app';

/** The real server, on a real socket, with the offline mock providers. */
interface Running {
  app: FastifyInstance;
  http: string;
  ws: string;
  dataDir: string;
  services: Services;
}

const running: Running[] = [];
const sockets: WebSocket[] = [];

async function start(
  env: Record<string, string> = {},
  logger?: Record<string, unknown>,
  onConnections?: (count: number) => void,
): Promise<Running> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'tarjuman-test-'));
  const fullEnv = { TARJUMAN_MOCK: '1', DATA_DIR: dataDir, ...env };
  const services = await createServices(loadConfig(fullEnv, dataDir), fullEnv);
  const app = await buildApp(services, { logger, onConnections });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const server = {
    app,
    services,
    http: `http://127.0.0.1:${port}`,
    ws: `ws://127.0.0.1:${port}/ws`,
    dataDir,
  };
  running.push(server);
  return server;
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const server of running.splice(0)) {
    await server.app.close();
    await rm(server.dataDir, { recursive: true, force: true });
  }
});

interface Call {
  socket: WebSocket;
  messages: ServerMessage[];
  speech: SpeechChunkHeader[];
  /** Pieces of the live voice, with the number of samples each one carried. */
  liveSpeech: { header: LiveSpeechHeader; samples: number }[];
  closed: Promise<number>;
  send(message: unknown): void;
  of<T extends ServerMessage['type']>(type: T): Extract<ServerMessage, { type: T }>[];
}

async function connect(
  url: string,
  options: { headers?: Record<string, string>; start?: boolean } = {},
): Promise<Call> {
  const socket = new WebSocket(url, { headers: options.headers });
  sockets.push(socket);
  const messages: ServerMessage[] = [];
  const speech: SpeechChunkHeader[] = [];
  const liveSpeech: Call['liveSpeech'] = [];
  socket.on('message', (data, isBinary) => {
    if (!isBinary) return void messages.push(JSON.parse((data as Buffer).toString()) as ServerMessage);
    const frame = decodeBinaryFrame(data as Buffer);
    const header = frame.header as SpeechChunkHeader | LiveSpeechHeader;
    if (header.type === 'live.speech') liveSpeech.push({ header, samples: frame.payload.byteLength / 2 });
    else speech.push(header);
  });
  const closed = new Promise<number>((resolve) => socket.on('close', (code) => resolve(code)));
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  const call: Call = {
    socket,
    messages,
    speech,
    liveSpeech,
    closed,
    send: (message) => socket.send(JSON.stringify(message)),
    of: (type) => messages.filter((m): m is Extract<ServerMessage, { type: typeof type }> => m.type === type),
  };
  if (options.start !== false) {
    call.send({ type: 'session.start', protocol: PROTOCOL_VERSION, settings: DEFAULT_SESSION_SETTINGS });
    await waitFor(() => call.of('session.ready').length === 1, 'session.ready');
  }
  return call;
}

describe('server over a real socket', () => {
  it('serves health and server information', async () => {
    const server = await start();
    expect(await (await fetch(`${server.http}/api/health`)).json()).toEqual({ ok: true, app: 'tarjuman' });
    const info = (await (await fetch(`${server.http}/api/info`)).json()) as ServerInfo;
    expect(info).toMatchObject({
      name: 'tarjuman',
      protocol: PROTOCOL_VERSION,
      keysWritable: true,
      authRequired: false,
    });
    expect(info.providers.stt[0]).toMatchObject({ id: 'mock-stt', state: 'ready' });
    expect(info.voices.length).toBeGreaterThan(0);
  });

  it('counts the open pages, once per page that closes', async () => {
    const counts: number[] = [];
    const server = await start({}, undefined, (count) => counts.push(count));
    const first = await connect(server.ws);
    const second = await connect(server.ws);
    expect(counts).toEqual([1, 2]);

    first.socket.close();
    await first.closed;
    second.socket.terminate();
    await second.closed;
    await waitFor(() => counts.length === 4, 'both pages closed');
    expect(counts).toEqual([1, 2, 1, 0]);
  });

  it('interprets typed and spoken utterances end to end', async () => {
    const server = await start();
    const call = await connect(server.ws);
    expect(call.of('session.ready')[0]?.info.providers.tts[0]?.id).toBe('mock-tts');

    call.send({ type: 'utterance.text', id: 'typed1', channel: 'outgoing', text: 'یہ ایک ٹیسٹ ہے' });
    await waitFor(
      () => call.of('utterance.done').some((m) => m.id === 'typed1'),
      'typed utterance to finish',
    );

    const pcm = tonePcm(3);
    call.socket.send(
      encodeBinaryFrame(
        {
          type: 'utterance.audio',
          id: 'spoken1',
          channel: 'incoming',
          sampleRate: 16_000,
          durationMs: 3000,
          endedAt: Date.now(),
          forcedSplit: false,
          playbackLagMs: 0,
        },
        pcm16ToBytes(pcm),
      ),
    );
    await waitFor(
      () => call.of('utterance.done').some((m) => m.id === 'spoken1'),
      'spoken utterance to finish',
    );

    expect(call.of('utterance.transcript').map((m) => [m.id, m.lang])).toEqual([
      ['typed1', 'ur'],
      ['spoken1', 'de'],
    ]);
    const translation = call.of('utterance.translation').find((m) => m.id === 'spoken1');
    expect(Object.keys(translation?.translations ?? {}).sort()).toEqual(['en', 'ur']);
    expect(call.speech.map((s) => [s.id, s.lang, s.last])).toEqual([
      ['typed1', 'de', true],
      ['spoken1', 'ur', true],
    ]);
    expect(call.speech[0]?.mime).toBe('audio/wav');
  });

  it('interprets live: the voice and the words while somebody speaks, and no second voice afterwards', async () => {
    const server = await start();
    const call = await connect(server.ws);
    expect(call.of('session.ready')[0]?.info.live).toEqual({
      available: true,
      label: 'Mock live interpreter (offline tone)',
    });

    // The incoming channel is live by default.
    call.send({ type: 'live.open', channel: 'incoming' });
    await waitFor(() => call.of('live.state').some((m) => m.state === 'ready'), 'the live engine');
    expect(call.of('live.state').map((m) => [m.channel, m.state])).toEqual([
      ['incoming', 'connecting'],
      ['incoming', 'ready'],
    ]);

    // Three seconds of speech, a tenth of a second at a time, then the utterance itself.
    const piece = pcm16ToBytes(tonePcm(0.1));
    for (let i = 0; i < 30; i++) {
      call.socket.send(
        encodeBinaryFrame(
          { type: 'live.audio', channel: 'incoming', sampleRate: 16_000, speech: true },
          piece,
        ),
      );
    }
    call.socket.send(
      encodeBinaryFrame(
        {
          type: 'utterance.audio',
          id: 'live1',
          channel: 'incoming',
          sampleRate: 16_000,
          durationMs: 3_000,
          endedAt: Date.now(),
          forcedSplit: false,
          playbackLagMs: 0,
        },
        pcm16ToBytes(tonePcm(3)),
      ),
    );
    await waitFor(() => call.of('utterance.done').some((m) => m.id === 'live1'), 'the utterance to finish');

    // The live voice: a gapless run of numbered pieces of PCM for the channel.
    expect(call.liveSpeech.length).toBeGreaterThanOrEqual(10);
    expect(call.liveSpeech.map((piece) => piece.header.seq)).toEqual(
      call.liveSpeech.map((_, index) => index),
    );
    expect(call.liveSpeech[0]).toEqual({
      header: { type: 'live.speech', channel: 'incoming', sampleRate: 24_000, seq: 0 },
      samples: 6_000,
    });
    // Its running words, for both lines under the pipeline.
    const captions = call.of('live.caption');
    expect(captions.map((m) => [m.channel, m.kind])).toEqual([
      ['incoming', 'source'],
      ['incoming', 'target'],
    ]);
    expect(captions[0]?.text).toMatch(/^\[live\] heard German/);
    expect(captions[1]?.text).toMatch(/^\[live\] Urdu/);

    // The pipeline wrote the conversation and left the speaking to the live engine.
    expect(call.of('utterance.transcript').map((m) => m.id)).toEqual(['live1']);
    expect(call.of('utterance.translation').map((m) => m.id)).toEqual(['live1']);
    expect(call.of('utterance.done')[0]).toMatchObject({ id: 'live1', spokenBy: 'live' });
    expect(call.speech).toEqual([]);

    call.send({ type: 'live.close', channel: 'incoming' });
    await waitFor(() => call.of('live.state').at(-1)?.state === 'off', 'the live engine to close');
  });

  it('leaves a sentence-by-sentence channel alone, and refuses malformed live audio without ending the call', async () => {
    const server = await start();
    const call = await connect(server.ws);

    // The outgoing channel is interpreted sentence by sentence by default.
    call.send({ type: 'live.open', channel: 'outgoing' });
    await waitFor(() => call.of('live.state').length === 1, 'the answer');
    expect(call.of('live.state')[0]).toEqual({ type: 'live.state', channel: 'outgoing', state: 'off' });

    const live = { type: 'live.audio', channel: 'incoming', sampleRate: 16_000, speech: true } as const;
    call.socket.send(encodeBinaryFrame(live, new Uint8Array(3)));
    call.socket.send(encodeBinaryFrame(live, new Uint8Array(40_000)));
    call.socket.send(encodeBinaryFrame({ ...live, sampleRate: 8_000 }, new Uint8Array(320)));
    await waitFor(() => call.of('error').length === 3, 'three protocol errors');
    expect(call.of('error').map((m) => [m.code, m.fatal])).toEqual([
      ['protocol', false],
      ['protocol', false],
      ['protocol', false],
    ]);
    expect(call.of('error')[0]?.message).toMatch(/even number of bytes/);
    expect(call.of('error')[1]?.message).toMatch(/at most 1000 ms/);

    // Audio for a channel that was never opened is dropped quietly.
    call.socket.send(encodeBinaryFrame(live, pcm16ToBytes(tonePcm(0.1))));
    call.send({ type: 'ping', t: 7 });
    await waitFor(() => call.of('pong').length === 1, 'pong');
    expect(call.liveSpeech).toEqual([]);
    expect(call.of('error')).toHaveLength(3);
  });

  it('speaks every sentence itself when the live engine is switched off on the server', async () => {
    const server = await start({ LIVE_ENGINE: 'off' });
    const call = await connect(server.ws);
    expect(call.of('session.ready')[0]?.info.live).toMatchObject({ available: false, label: null });

    call.send({ type: 'live.open', channel: 'incoming' });
    await waitFor(() => call.of('live.state').length === 1, 'the answer');
    expect(call.of('live.state')[0]).toMatchObject({ channel: 'incoming', state: 'unavailable' });
    expect(call.of('live.state')[0]?.detail).toMatch(/LIVE_ENGINE=off/);

    const piece = pcm16ToBytes(tonePcm(0.1));
    for (let i = 0; i < 10; i++) {
      call.socket.send(
        encodeBinaryFrame(
          { type: 'live.audio', channel: 'incoming', sampleRate: 16_000, speech: true },
          piece,
        ),
      );
    }
    call.socket.send(
      encodeBinaryFrame(
        {
          type: 'utterance.audio',
          id: 'plain1',
          channel: 'incoming',
          sampleRate: 16_000,
          durationMs: 3_000,
          endedAt: Date.now(),
          forcedSplit: false,
          playbackLagMs: 0,
        },
        pcm16ToBytes(tonePcm(3)),
      ),
    );
    await waitFor(() => call.of('utterance.done').some((m) => m.id === 'plain1'), 'the utterance to finish');
    expect(call.of('utterance.done')[0]?.spokenBy).toBeUndefined();
    expect(call.speech.map((header) => header.id)).toContain('plain1');
    expect(call.liveSpeech).toEqual([]);
    expect(call.of('live.caption')).toEqual([]);
  });

  it('answers pings and insists on session.start first', async () => {
    const server = await start();
    const call = await connect(server.ws, { start: false });
    call.send({ type: 'ping', t: 42 });
    call.send({ type: 'utterance.text', id: 'x', channel: 'outgoing', text: 'hello' });
    await waitFor(() => call.of('error').length === 1, 'a protocol error');
    expect(call.of('pong')[0]?.t).toBe(42);
    expect(call.of('error')[0]).toMatchObject({ code: 'protocol', fatal: false });
  });

  it('closes the connection for an incompatible protocol version', async () => {
    const server = await start();
    const call = await connect(server.ws, { start: false });
    call.send({ type: 'session.start', protocol: 999, settings: DEFAULT_SESSION_SETTINGS });
    await call.closed;
    expect(call.of('error')[0]).toMatchObject({ code: 'protocol', fatal: true });
  });

  it('survives malformed frames', async () => {
    const server = await start();
    const call = await connect(server.ws);
    call.socket.send('{not json');
    call.socket.send(Buffer.from([0, 0, 0, 9, 1, 2]));
    call.socket.send(
      encodeBinaryFrame(
        { type: 'utterance.audio', id: 'bad id!', channel: 'outgoing' } as never,
        new Uint8Array(4),
      ),
    );
    await waitFor(() => call.of('error').length === 3, 'three protocol errors');
    call.send({ type: 'ping', t: 1 });
    await waitFor(() => call.of('pong').length === 1, 'the connection to still work');
  });

  it('rejects cross-site and DNS-rebinding requests', async () => {
    const server = await start();
    const evil = await connect(server.ws, { headers: { Origin: 'https://evil.example' }, start: false });
    expect(await evil.closed).toBe(1008);
    expect(evil.of('error')[0]).toMatchObject({ code: 'unauthorized', fatal: true });

    const put = await fetch(`${server.http}/api/keys`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ keys: { GROQ_API_KEY: 'gsk_stolen' } }),
    });
    expect(put.status).toBe(403);

    // fetch() refuses to send a custom Host header, so speak HTTP directly: a page on
    // attacker.example whose DNS was re-pointed at 127.0.0.1 would arrive with this Host.
    const rebindingStatus = await new Promise<number>((resolve, reject) => {
      const url = new URL(`${server.http}/api/info`);
      httpRequest(
        {
          host: url.hostname,
          port: url.port,
          path: url.pathname,
          headers: { Host: 'attacker.example:8787' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      )
        .on('error', reject)
        .end();
    });
    expect(rebindingStatus).toBe(403);
  });

  it('requires the access token when one is configured', async () => {
    const server = await start({ ACCESS_TOKEN: 'correct-horse-battery' });
    expect((await fetch(`${server.http}/api/health`)).status).toBe(200);
    expect((await fetch(`${server.http}/api/info`)).status).toBe(401);
    expect(
      (await fetch(`${server.http}/api/info`, { headers: { authorization: 'Bearer wrong-token-value' } }))
        .status,
    ).toBe(401);
    const ok = await fetch(`${server.http}/api/info`, {
      headers: { authorization: 'Bearer correct-horse-battery' },
    });
    expect(((await ok.json()) as ServerInfo).authRequired).toBe(true);

    const refused = await connect(server.ws, { start: false });
    expect(await refused.closed).toBe(1008);
    const accepted = await connect(`${server.ws}?token=correct-horse-battery`);
    expect(accepted.of('session.ready')).toHaveLength(1);
  });

  it('saves keys to a private file, masks them, and refuses when read-only', async () => {
    const server = await start();
    const put = (keys: Record<string, unknown>, base = server.http) =>
      fetch(`${base}/api/keys`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ keys }),
      });

    const secret = 'gsk_abcdefghijklmnopqrstuvwxyz0123456789';
    const saved = (await (await put({ GROQ_API_KEY: secret })).json()) as KeysResponse;
    const groq = saved.keys.find((key) => key.name === 'GROQ_API_KEY');
    expect(groq).toMatchObject({ set: true, source: 'file', hint: 'gsk_…6789' });
    expect(JSON.stringify(saved)).not.toContain(secret);
    // A short value gets no hint at all: half of it would be the hint.
    const short = (await (await put({ OPENAI_COMPAT_API_KEY: 'short-key-123' })).json()) as KeysResponse;
    expect(short.keys.find((key) => key.name === 'OPENAI_COMPAT_API_KEY')?.hint).toBe('••••');
    await put({ OPENAI_COMPAT_API_KEY: null });

    const file = path.join(server.dataDir, 'keys.json');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ GROQ_API_KEY: secret });
    if (process.platform === 'win32') {
      // File modes mean nothing on Windows: the protection is the access-control list.
      const owner = await currentUserSid();
      const acl = await windowsAcl(file, owner);
      expect(acl.protected, acl.sddl).toBe(true);
      expect(acl.entries, acl.sddl).toContainEqual({ trustee: owner, rights: 'FA', inherited: false });
      expect(entriesBeyondOwner(acl, owner), acl.sddl).toEqual([]);
    } else {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }

    expect((await put({ NOT_A_KEY: 'x' })).status).toBe(400);
    expect((await put({ GROQ_API_KEY: 'has spaces in it' })).status).toBe(400);
    const removed = (await (await put({ GROQ_API_KEY: null })).json()) as KeysResponse;
    expect(removed.keys.find((key) => key.name === 'GROQ_API_KEY')?.set).toBe(false);

    const readOnly = await start({ KEYS_WRITABLE: '0' });
    expect((await put({ GROQ_API_KEY: secret }, readOnly.http)).status).toBe(403);
  });

  it('previews a voice and validates the request', async () => {
    const server = await start();
    const post = (body: unknown) =>
      fetch(`${server.http}/api/tts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const ok = await post({ text: 'Guten Morgen', lang: 'de', voice: 'auto' });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('audio/wav');
    expect(ok.headers.get('x-tarjuman-provider')).toBe('mock-tts');
    expect(ok.headers.get('x-tarjuman-voice')).toBe('mock-de');
    expect(
      Buffer.from(await ok.arrayBuffer())
        .subarray(0, 4)
        .toString(),
    ).toBe('RIFF');

    expect((await post({ text: '', lang: 'de' })).status).toBe(400);
    expect((await post({ text: 'hello', lang: 'xx' })).status).toBe(400);
    expect((await post({ text: 'x'.repeat(301), lang: 'de' })).status).toBe(400);
  });

  it('answers quietly when the browser cancels a voice preview', async () => {
    const lines: string[] = [];
    const server = await start(
      {},
      { level: 'error', stream: { write: (line: string) => void lines.push(line) } },
    );
    let started!: () => void;
    const hasStarted = new Promise<void>((resolve) => (started = resolve));
    let finish!: () => void;
    const hasFinished = new Promise<void>((resolve) => (finish = resolve));
    server.services.chains.tts.run = (async (_task: unknown, options?: { signal?: AbortSignal }) => {
      started();
      await new Promise<void>((done) => options?.signal?.addEventListener('abort', () => done()));
      finish();
      throw new AbortedError();
    }) as typeof server.services.chains.tts.run;

    const controller = new AbortController();
    const request = fetch(`${server.http}/api/tts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Guten Morgen', lang: 'de' }),
      signal: controller.signal,
    }).catch(() => undefined);
    await hasStarted;
    controller.abort();
    await request;
    await hasFinished;
    // Give the error handler the time it would have needed to log.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lines.join('')).not.toContain('request failed');
    expect((await fetch(`${server.http}/api/health`)).status).toBe(200);
  });

  it('names the file that could not be written when saving keys fails', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'tarjuman-test-'));
    const blocker = path.join(base, 'not-a-folder');
    await writeFile(blocker, 'x');
    const server = await start({ DATA_DIR: path.join(blocker, 'data') });
    // start() made a folder of its own; the one that holds the blocker is cleaned up instead.
    await rm(server.dataDir, { recursive: true, force: true });
    running[running.length - 1] = { ...server, dataDir: base };

    const secret = 'gsk_abcdefghijklmnopqrstuvwxyz0123456789';
    const response = await fetch(`${server.http}/api/keys`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ keys: { GROQ_API_KEY: secret } }),
    });
    expect(response.status).toBe(500);
    const { error } = (await response.json()) as { error: { code: string; message: string } };
    expect(error.message).toContain(path.join(blocker, 'data', 'keys.json'));
    expect(error.message).not.toContain(secret);
    expect(error.message).not.toBe('internal error');
  });

  it('has every recognizer write down the speech check sentence, and refuses what is not speech', async () => {
    const server = await start();
    const post = (body: unknown) =>
      fetch(`${server.http}/api/diagnostics/speech`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const pcm = Buffer.from(new Int16Array(16_000 * 3).buffer).toString('base64');
    const response = await post({ lang: 'de', pcm });
    expect(response.status).toBe(200);
    const report = (await response.json()) as SpeechCheckReport;
    expect(report).toMatchObject({ lang: 'de', expected: SPEECH_CHECK_SENTENCES.de });
    expect(report.results).toEqual([
      expect.objectContaining({
        id: 'mock-stt',
        outcome: 'ok',
        heard: expect.any(String),
        accuracy: expect.any(Number),
      }),
    ]);

    expect((await post({ lang: 'xx', pcm })).status).toBe(400);
    expect((await post({ lang: 'de', pcm: Buffer.from([1, 2, 3]).toString('base64') })).status).toBe(400);
    // Nine seconds is longer than the check ever needs.
    const long = Buffer.alloc(16_000 * 2 * 9).toString('base64');
    expect([400, 413]).toContain((await post({ lang: 'de', pcm: long })).status);
  });

  it('runs diagnostics against every provider', async () => {
    const server = await start();
    const report = (await (
      await fetch(`${server.http}/api/diagnostics`, { method: 'POST' })
    ).json()) as DiagnosticsReport;
    expect(report.results.map((r) => [r.kind, r.id, r.outcome])).toEqual([
      // The fake recognizer makes a sentence out of any sound, the test tone included.
      ['stt', 'mock-stt', 'warning'],
      ['mt', 'mock-mt', 'ok'],
      ['tts', 'mock-tts', 'ok'],
    ]);
  });
});
