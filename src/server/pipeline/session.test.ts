import { describe, expect, it } from 'vitest';

import { deferred, flushMicrotasks, tonePcm, waitFor } from '../../../tests/unit/helpers';
import type { LangCode } from '../../shared/languages';
import {
  decodeBinaryFrame,
  type AudioUtteranceHeader,
  type LiveSpeechHeader,
  type ServerMessage,
  type SpeechChunkHeader,
} from '../../shared/protocol';
import {
  DEFAULT_SESSION_SETTINGS,
  type ChannelId,
  type ChannelSettings,
  type SessionSettings,
} from '../../shared/settings';
import { FallbackChain } from '../providers/chain';
import {
  ProviderError,
  type LiveEvents,
  type LiveProvider,
  type LiveRequest,
  type MtProvider,
  type MtRequest,
  type MtResult,
  type SttProvider,
  type SttRequest,
  type SttResult,
  type TtsProvider,
  type TtsRequest,
} from '../providers/types';
import { InterpreterSession } from './session';

// ---------------------------------------------------------------------------------------
// Scripted providers
// ---------------------------------------------------------------------------------------

type SttScript = (request: SttRequest, call: number) => Promise<SttResult> | SttResult;
type MtScript = (request: MtRequest, call: number) => Promise<MtResult> | MtResult;
type TtsScript = (request: TtsRequest, call: number) => Promise<Uint8Array> | Uint8Array;

const SENTENCE: Record<LangCode, string> = {
  ur: 'ہم اگلے ہفتے نیا ورژن جاری کریں گے۔',
  de: 'Wir veröffentlichen nächste Woche die neue Version.',
  en: 'We will release the new version next week.',
};

function harness(
  scripts: { stt?: SttScript; mt?: MtScript; tts?: TtsScript } = {},
  settings?: SessionSettings,
  options: {
    recognizerMayTranslate?: boolean;
    now?: () => number;
    ttsTimeoutMs?: number;
    /** Chunks of speech the transport fails to deliver, as the browser would not read them. */
    undelivered?: (header: SpeechChunkHeader) => boolean;
    live?: LiveProvider;
    liveNote?: string;
  } = {},
) {
  /** Providers that were told a request is coming, in order. */
  const prepared: string[] = [];
  const sttRequests: SttRequest[] = [];
  const mtRequests: MtRequest[] = [];
  const ttsRequests: TtsRequest[] = [];

  const stt: SttProvider = {
    id: 'stt',
    kind: 'stt',
    label: 'stt',
    requiresKey: false,
    timeoutMs: 5_000,
    isConfigured: () => true,
    supportsLanguage: () => true,
    prepare: () => void prepared.push('stt'),
    transcribe: async (request) => {
      sttRequests.push(request);
      return scripts.stt
        ? scripts.stt(request, sttRequests.length - 1)
        : { text: SENTENCE[request.language] };
    },
  };
  const mt: MtProvider = {
    id: 'mt',
    kind: 'mt',
    label: 'mt',
    requiresKey: false,
    contextAware: true,
    timeoutMs: 5_000,
    isConfigured: () => true,
    prepare: () => void prepared.push('mt'),
    translate: async (request) => {
      mtRequests.push(request);
      if (scripts.mt) return scripts.mt(request, mtRequests.length - 1);
      return { translations: Object.fromEntries(request.targetLangs.map((lang) => [lang, SENTENCE[lang]])) };
    },
  };
  const tts: TtsProvider = {
    id: 'tts',
    kind: 'tts',
    label: 'tts',
    requiresKey: false,
    timeoutMs: options.ttsTimeoutMs ?? 5_000,
    isConfigured: () => true,
    supportsLanguage: () => true,
    prepare: () => void prepared.push('tts'),
    voices: () => [],
    synthesize: async (request) => {
      ttsRequests.push(request);
      const audio = scripts.tts
        ? await scripts.tts(request, ttsRequests.length - 1)
        : new TextEncoder().encode(request.text);
      return { audio, mime: 'audio/mpeg', voice: request.voice ?? `default-${request.lang}` };
    },
  };

  const events: ServerMessage[] = [];
  const speech: { header: SpeechChunkHeader; text: string }[] = [];
  /** Pieces of the live voice that were relayed. */
  const liveSpeech: { header: LiveSpeechHeader; samples: number }[] = [];
  /** Everything in the order it was sent, as short labels: "transcript:u1", "speech:u1#0", ... */
  const order: string[] = [];

  const session = new InterpreterSession({
    chains: {
      stt: new FallbackChain('stt', [stt]),
      mt: new FallbackChain('mt', [mt]),
      tts: new FallbackChain('tts', [tts]),
      sttRank: () => 0,
      recognizerMayTranslate: options.recognizerMayTranslate ?? true,
      live: options.live,
      liveNote: options.liveNote,
    },
    logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    now: options.now,
    transport: {
      send: (message) => {
        events.push(message);
        order.push(
          'id' in message ? `${message.type.replace('utterance.', '')}:${message.id}` : message.type,
        );
      },
      sendBinary: (frame) => {
        const decoded = decodeBinaryFrame(frame);
        const header = decoded.header as SpeechChunkHeader | LiveSpeechHeader;
        if (header.type === 'live.speech') {
          liveSpeech.push({ header, samples: decoded.payload.byteLength / 2 });
          return true;
        }
        if (options.undelivered?.(header)) return false;
        speech.push({ header, text: new TextDecoder().decode(decoded.payload) });
        order.push(`speech:${header.id}#${header.index}`);
        return true;
      },
    },
  });
  session.updateSettings(settings ?? DEFAULT_SESSION_SETTINGS);

  // Four seconds by default: long enough for the sample sentences to be plausible speech.
  const audio = (
    id: string,
    channel: ChannelId = 'outgoing',
    overrides: Partial<AudioUtteranceHeader> = {},
    seconds = 4,
  ) => {
    const pcm = tonePcm(seconds);
    session.submitAudio(
      {
        type: 'utterance.audio',
        id,
        channel,
        sampleRate: 16_000,
        durationMs: seconds * 1000,
        endedAt: 0,
        forcedSplit: false,
        playbackLagMs: 0,
        ...overrides,
      },
      pcm,
    );
  };

  const of = <T extends ServerMessage['type']>(type: T) =>
    events.filter((event): event is Extract<ServerMessage, { type: T }> => event.type === type);

  return {
    session,
    events,
    speech,
    liveSpeech,
    order,
    audio,
    of,
    sttRequests,
    mtRequests,
    ttsRequests,
    prepared,
  };
}

/** A live model that does what the test tells it to. */
function scriptedLive() {
  const sessions: { request: LiveRequest; events: LiveEvents; sent: number; closed: boolean }[] = [];
  const control = { configured: true, attempts: 0 };
  const provider: LiveProvider = {
    id: 'live',
    label: 'Scripted live model',
    requiresKey: true,
    inputSampleRate: 16_000,
    timeoutMs: 8_000,
    isConfigured: () => control.configured,
    supports: (source, target) => source !== target,
    open: (request, events) => {
      control.attempts += 1;
      const record = { request, events, sent: 0, closed: false };
      sessions.push(record);
      return Promise.resolve({
        send: (pcm: Int16Array) => void (record.sent += pcm.length),
        close: () => void (record.closed = true),
      });
    },
  };
  /** The newest session, speaking: one audible piece of voice. */
  const speak = () => sessions.at(-1)?.events.onAudio(tonePcm(0.25, 440, 0.2, 24_000), 24_000);
  return { provider, sessions, control, speak };
}

describe('InterpreterSession', () => {
  it('interprets a spoken utterance: transcript, translation, speech, done', async () => {
    const h = harness();
    h.audio('u1');
    await h.session.idle();

    expect(h.order).toEqual(['transcript:u1', 'translation:u1', 'speech:u1#0', 'done:u1']);
    expect(h.of('utterance.transcript')[0]).toMatchObject({ lang: 'ur', text: SENTENCE.ur, provider: 'stt' });
    expect(h.of('utterance.translation')[0]?.translations).toEqual({ de: SENTENCE.de, en: SENTENCE.en });
    expect(h.speech[0]).toMatchObject({
      text: SENTENCE.de,
      header: { channel: 'outgoing', lang: 'de', index: 0, last: true, mime: 'audio/mpeg', provider: 'tts' },
    });
    const timings = h.of('utterance.done')[0]?.timings;
    expect(timings?.totalMs).toBeGreaterThanOrEqual(0);
    expect(timings?.sttMs).toBeGreaterThanOrEqual(0);
    expect(h.session.pending).toBe(0);
  });

  it('asks the recognizer for the channel language and passes the translation job along', async () => {
    const h = harness();
    h.audio('u1', 'incoming');
    await h.session.idle();
    const request = h.sttRequests[0]!;
    expect(request.language).toBe('de');
    expect(request.translate).toMatchObject({
      sourceLang: 'de',
      targetLangs: ['ur', 'en'],
      formality: 'formal',
    });
    expect(h.mtRequests[0]).toMatchObject({ sourceLang: 'de', targetLangs: ['ur', 'en'], text: SENTENCE.de });
    expect(h.ttsRequests[0]).toMatchObject({ lang: 'ur', text: SENTENCE.ur });
  });

  it('skips the translation step when the recognizer already translated', async () => {
    const h = harness({
      stt: () => ({ text: SENTENCE.ur, translations: { de: 'Vom Erkenner.', en: 'From the recognizer.' } }),
    });
    h.audio('u1');
    await h.session.idle();
    expect(h.mtRequests).toHaveLength(0);
    expect(h.of('utterance.translation')[0]).toMatchObject({
      provider: 'stt',
      translations: { de: 'Vom Erkenner.' },
    });
    expect(h.speech[0]?.text).toBe('Vom Erkenner.');
  });

  it('keeps translation in the translation chain when the recognizer is not allowed to translate', async () => {
    const h = harness(
      {
        stt: () => ({ text: SENTENCE.ur, translations: { de: 'Vom Erkenner.', en: 'From the recognizer.' } }),
      },
      undefined,
      { recognizerMayTranslate: false },
    );
    h.audio('u1');
    await h.session.idle();
    // The recognizer is not asked to translate, and what it returns anyway is not used.
    expect(h.sttRequests[0]?.translate).toBeUndefined();
    expect(h.mtRequests).toHaveLength(1);
    expect(h.of('utterance.translation')[0]?.provider).toBe('mt');
  });

  it('speaks what the recognizer translated even when it left a caption language out', async () => {
    const h = harness({ stt: () => ({ text: SENTENCE.ur, translations: { de: 'Nur Deutsch.' } }) });
    h.audio('u1');
    await h.session.idle();
    // A missing English caption is not worth a second request and a second of delay.
    expect(h.mtRequests).toHaveLength(0);
    expect(h.of('utterance.translation')[0]).toMatchObject({
      provider: 'stt',
      translations: { de: 'Nur Deutsch.' },
    });
    expect(h.speech.map((s) => s.text)).toEqual(['Nur Deutsch.']);
  });

  it('translates itself when the recognizer left out the language that is spoken', async () => {
    const h = harness({ stt: () => ({ text: SENTENCE.ur, translations: { en: 'English only.' } }) });
    h.audio('u1');
    await h.session.idle();
    expect(h.mtRequests).toHaveLength(1);
    expect(h.of('utterance.translation')[0]?.provider).toBe('mt');
  });

  it('interprets typed text without calling the recognizer', async () => {
    const h = harness();
    h.session.submitText('t1', 'outgoing', '  یہ ایک ٹیسٹ ہے  ');
    await h.session.idle();
    expect(h.sttRequests).toHaveLength(0);
    expect(h.order).toEqual(['transcript:t1', 'translation:t1', 'speech:t1#0', 'done:t1']);
    expect(h.of('utterance.transcript')[0]).toMatchObject({ text: 'یہ ایک ٹیسٹ ہے', provider: 'keyboard' });
  });

  it('takes typed text as written, brackets and all', async () => {
    const h = harness();
    h.session.submitText(
      't1',
      'incoming',
      'Bitte senden Sie die Rechnung (Nr. 4711) bis Freitag [dringend] an *Herrn Khan*.',
    );
    await h.session.idle();
    expect(h.mtRequests[0]?.text).toBe(
      'Bitte senden Sie die Rechnung (Nr. 4711) bis Freitag [dringend] an *Herrn Khan*.',
    );
  });

  it('drops audio that cannot contain speech before spending any quota', async () => {
    const h = harness();
    h.audio('short', 'outgoing', {}, 0.1);
    h.audio('long', 'outgoing', {}, 31);
    h.session.submitAudio(
      {
        type: 'utterance.audio',
        id: 'silent',
        channel: 'outgoing',
        sampleRate: 16_000,
        durationMs: 1000,
        endedAt: 0,
        forcedSplit: false,
        playbackLagMs: 0,
      },
      new Int16Array(16_000),
    );
    await h.session.idle();
    expect(h.sttRequests).toHaveLength(0);
    expect(h.of('utterance.dropped').map((d) => [d.id, d.reason])).toEqual([
      ['short', 'too_short'],
      ['long', 'too_long'],
      ['silent', 'no_speech'],
    ]);
  });

  it('rejects audio with the wrong sample rate', async () => {
    const h = harness();
    h.audio('u1', 'outgoing', { sampleRate: 48_000 });
    await h.session.idle();
    expect(h.of('utterance.error')[0]).toMatchObject({ id: 'u1', stage: 'stt', code: 'bad_request' });
    expect(h.sttRequests).toHaveLength(0);
  });

  it('drops recognition artefacts instead of speaking them', async () => {
    const h = harness({ stt: () => ({ text: 'Untertitel der Amara.org-Community' }) });
    h.audio('u1', 'incoming');
    await h.session.idle();
    expect(h.order).toEqual(['dropped:u1']);
    expect(h.of('utterance.dropped')[0]?.reason).toBe('hallucination');
    expect(h.mtRequests).toHaveLength(0);
    expect(h.speech).toHaveLength(0);
  });

  it('drops a transcript that is longer than the audio could possibly hold', async () => {
    const h = harness();
    h.audio('u1', 'incoming', {}, 1); // one second of audio, a 52-character sentence
    await h.session.idle();
    expect(h.order).toEqual(['dropped:u1']);
  });

  it('drops the utterance when the translator says there is nothing to translate', async () => {
    const h = harness({ mt: () => ({ translations: {}, skipped: true }) });
    h.audio('u1');
    await h.session.idle();
    expect(h.order).toEqual(['transcript:u1', 'dropped:u1']);
    expect(h.speech).toHaveLength(0);
  });

  it('produces captions but no audio when speaking is switched off', async () => {
    const settings: SessionSettings = structuredClone(DEFAULT_SESSION_SETTINGS);
    settings.channels.outgoing.speak = false;
    const h = harness({}, settings);
    h.audio('u1');
    await h.session.idle();
    expect(h.order).toEqual(['transcript:u1', 'translation:u1', 'done:u1']);
    expect(h.ttsRequests).toHaveLength(0);
  });

  it('keeps arrival order on a channel even when an earlier utterance is recognized later', async () => {
    const slow = deferred<SttResult>();
    const h = harness({
      stt: (_request, call) => (call === 0 ? slow.promise : { text: 'Zweiter Satz ist schnell erkannt.' }),
    });
    h.audio('u1', 'incoming');
    h.audio('u2', 'incoming');
    // Both are being recognized in parallel; nothing may be sent for u2 before u1.
    await waitFor(() => h.sttRequests.length === 2, 'both recognitions to start');
    expect(h.order).toEqual([]);
    slow.resolve({ text: 'Erster Satz hat lange gebraucht.' });
    await h.session.idle();
    // Every event exactly once ...
    expect([...h.order].sort()).toEqual(
      ['transcript', 'translation', 'speech', 'done']
        .flatMap((kind) => [
          `${kind}:u1${kind === 'speech' ? '#0' : ''}`,
          `${kind}:u2${kind === 'speech' ? '#0' : ''}`,
        ])
        .sort(),
    );
    // ... and, per kind, u1 before u2.
    for (const kind of ['transcript', 'translation', 'speech', 'done']) {
      const first = h.order.findIndex((entry) => entry.startsWith(`${kind}:u1`));
      const second = h.order.findIndex((entry) => entry.startsWith(`${kind}:u2`));
      expect(first).toBeGreaterThanOrEqual(0);
      expect(second).toBeGreaterThan(first);
    }
  });

  it('translates the next utterance while the previous one is still being synthesized', async () => {
    const voice = deferred<Uint8Array>();
    const h = harness({ tts: (_request, call) => (call === 0 ? voice.promise : new Uint8Array([2])) });
    h.audio('u1');
    h.audio('u2');
    await waitFor(() => h.order.includes('translation:u2'), 'the second translation');
    expect(h.order).not.toContain('speech:u1#0');
    voice.resolve(new Uint8Array([1]));
    await h.session.idle();
    expect(h.order.indexOf('speech:u1#0')).toBeLessThan(h.order.indexOf('speech:u2#0'));
  });

  it('does not let one channel hold up the other', async () => {
    const stuck = deferred<SttResult>();
    const h = harness({
      stt: (request) => (request.language === 'ur' ? stuck.promise : { text: SENTENCE.de }),
    });
    h.audio('mine', 'outgoing');
    h.audio('theirs', 'incoming');
    await waitFor(() => h.order.includes('done:theirs'), 'the incoming utterance to finish');
    expect(h.order.some((entry) => entry.endsWith(':mine'))).toBe(false);
    stuck.resolve({ text: SENTENCE.ur });
    await h.session.idle();
    expect(h.order).toContain('done:mine');
  });

  it('splits long translations into ordered chunks and marks the last one', async () => {
    const long = Array.from(
      { length: 8 },
      (_, i) => `Das ist der Satz Nummer ${i + 1} in einer längeren Antwort.`,
    ).join(' ');
    const h = harness({
      mt: (request) => ({ translations: Object.fromEntries(request.targetLangs.map((l) => [l, long])) }),
    });
    h.audio('u1');
    await h.session.idle();
    expect(h.speech.length).toBeGreaterThan(1);
    expect(h.speech.map((chunk) => chunk.header.index)).toEqual(h.speech.map((_, i) => i));
    expect(h.speech.map((chunk) => chunk.header.last)).toEqual(
      h.speech.map((_, i) => i === h.speech.length - 1),
    );
    expect(h.speech.map((chunk) => chunk.text).join(' ')).toBe(long);
  });

  it('says when only part of a voice reached the browser, though its last chunk did', async () => {
    const long = Array.from(
      { length: 8 },
      (_, i) => `Das ist der Satz Nummer ${i + 1} in einer längeren Antwort.`,
    ).join(' ');
    const h = harness(
      { mt: (request) => ({ translations: Object.fromEntries(request.targetLangs.map((l) => [l, long])) }) },
      undefined,
      { undelivered: (header) => header.id === 'u1' && header.index === 1 },
    );
    h.audio('u1');
    h.audio('u2');
    await h.session.idle();

    const delivered = h.speech.filter((chunk) => chunk.header.id === 'u1');
    expect(delivered.length).toBeGreaterThan(2);
    expect(delivered.map((chunk) => chunk.header.index)).not.toContain(1);
    // The end of the sentence still arrived: that alone must not make it count as spoken.
    expect(delivered.at(-1)?.header.last).toBe(true);
    // The caption is complete; what was heard is not, and the browser is told so.
    expect(h.of('utterance.translation')[0]?.translations.de).toBe(long);
    expect(h.of('utterance.done').map((event) => [event.id, event.notSpoken])).toEqual([
      ['u1', 'incomplete'],
      ['u2', undefined],
    ]);
  });

  it('reports a failure of each stage exactly once, with the stage and a useful code', async () => {
    const rateLimited = () => {
      throw new ProviderError('x', 'rate_limit', 'HTTP 429');
    };
    for (const stage of ['stt', 'mt', 'tts'] as const) {
      const h = harness({ [stage]: rateLimited });
      h.audio('u1');
      await h.session.idle();
      const errors = h.of('utterance.error');
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ id: 'u1', stage, code: 'rate_limited' });
      expect(h.of('utterance.done')).toHaveLength(0);
      expect(h.session.pending).toBe(0);
      // What was achieved before the failure has still been delivered.
      expect(h.of('utterance.transcript')).toHaveLength(stage === 'stt' ? 0 : 1);
      expect(h.of('utterance.translation')).toHaveLength(stage === 'tts' ? 1 : 0);
    }
  });

  it('cancels an utterance in flight and tells the provider to stop', async () => {
    let aborted = false;
    const h = harness({
      stt: (request) =>
        new Promise<SttResult>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
    });
    h.audio('u1');
    await waitFor(() => h.sttRequests.length === 1, 'recognition to start');
    h.session.cancel('u1');
    await h.session.idle();
    expect(aborted).toBe(true);
    expect(h.order).toEqual(['dropped:u1']);
    expect(h.of('utterance.dropped')[0]?.reason).toBe('cancelled');
  });

  it('refuses duplicate ids and floods', async () => {
    const never = deferred<SttResult>();
    const h = harness({ stt: () => never.promise });
    h.audio('u1');
    h.audio('u1');
    expect(h.of('utterance.error')[0]).toMatchObject({ id: 'u1', code: 'bad_request' });
    for (let i = 2; i <= 13; i++) h.audio(`u${i}`);
    const flood = h.of('utterance.error').filter((error) => error.code === 'rate_limited');
    expect(flood).toHaveLength(1);
    expect(flood[0]?.id).toBe('u13');
    h.session.close();
  });

  it('feeds earlier turns of both channels to the translator, until the context is reset', async () => {
    const h = harness();
    h.audio('u1', 'outgoing');
    await h.session.idle();
    h.audio('u2', 'incoming');
    await h.session.idle();
    expect(h.mtRequests[1]?.history).toEqual([{ speaker: 'me', lang: 'ur', text: SENTENCE.ur }]);
    h.audio('u3', 'outgoing');
    await h.session.idle();
    expect(h.mtRequests[2]?.history.map((turn) => turn.speaker)).toEqual(['me', 'them']);

    h.session.resetContext();
    h.audio('u4', 'outgoing');
    await h.session.idle();
    expect(h.mtRequests[3]?.history).toEqual([]);
  });

  it('applies settings (glossary, voice, speed-up when speech is queued) to later utterances', async () => {
    const h = harness();
    const settings: SessionSettings = structuredClone(DEFAULT_SESSION_SETTINGS);
    settings.glossary = [{ term: 'Tarjuman', translation: '' }];
    settings.channels.outgoing.voice = 'de-DE-ConradNeural';
    settings.formality = 'informal';
    h.session.updateSettings(settings);

    h.audio('u1', 'outgoing', { playbackLagMs: 6_000, forcedSplit: true });
    await h.session.idle();
    expect(h.sttRequests[0]?.hints).toEqual(['Tarjuman']);
    expect(h.mtRequests[0]).toMatchObject({
      formality: 'informal',
      fragment: true,
      glossary: settings.glossary,
    });
    expect(h.ttsRequests[0]).toMatchObject({ voice: 'de-DE-ConradNeural', rate: 1.2 });
  });

  it('sends nothing after it has been closed', async () => {
    const slow = deferred<SttResult>();
    const h = harness({ stt: () => slow.promise });
    h.audio('u1');
    h.session.close();
    slow.resolve({ text: SENTENCE.ur });
    await h.session.idle();
    h.audio('u2');
    expect(h.events).toEqual([]);
    expect(h.speech).toEqual([]);
  });
});

describe('InterpreterSession: staying live', () => {
  /** A voice request that never answers but honours its abort signal. */
  const hang = (request: TtsRequest): Promise<Uint8Array> =>
    new Promise((_resolve, reject) => {
      request.signal.addEventListener('abort', () => reject(new ProviderError('tts', 'aborted', 'aborted')));
    });

  it('lets the providers open their connections when somebody starts to speak', () => {
    const h = harness();
    h.session.prepare('incoming');
    expect(h.prepared).toEqual(['stt', 'mt', 'tts']);
  });

  it('does not prepare a voice for a channel that only shows captions', () => {
    const settings: SessionSettings = {
      ...DEFAULT_SESSION_SETTINGS,
      channels: {
        ...DEFAULT_SESSION_SETTINGS.channels,
        incoming: { ...DEFAULT_SESSION_SETTINGS.channels.incoming, speak: false },
      },
    };
    const h = harness({}, settings);
    h.session.prepare('incoming');
    expect(h.prepared).toEqual(['stt', 'mt']);
  });

  it('opens the voice connection as soon as an utterance arrives', async () => {
    const h = harness();
    h.audio('u1');
    expect(h.prepared).toEqual(['tts']);
    h.session.submitText('t1', 'incoming', 'Guten Morgen.');
    expect(h.prepared).toEqual(['tts', 'tts']);
    await h.session.idle();
  });

  it('keeps captioning both directions while the voice service hangs', async () => {
    const h = harness({ tts: hang }, undefined, { ttsTimeoutMs: 60_000 });
    // Twenty sentences from the other side, one after another, then one of my own.
    for (let i = 0; i < 20; i++) {
      h.session.submitText(`them${i}`, 'incoming', 'Guten Morgen.');
      await waitFor(() => h.of('utterance.translation').length === i + 1, `caption ${i}`);
    }
    h.session.submitText('mine', 'outgoing', 'یہ ایک ٹیسٹ ہے');

    await waitFor(() => h.of('utterance.translation').length === 21, 'every caption');
    expect(h.of('utterance.error')).toEqual([]);
    expect(h.of('utterance.translation').map((event) => event.id)).toContain('mine');
    h.session.close();
  });

  it('still refuses a flood of utterances that are not translated yet', async () => {
    const pending = deferred<MtResult>();
    const h = harness({ mt: () => pending.promise });
    for (let i = 0; i < 14; i++) h.session.submitText(`t${i}`, 'incoming', 'Guten Morgen.');
    expect(h.of('utterance.error').map((event) => [event.id, event.code])).toEqual([
      ['t12', 'rate_limited'],
      ['t13', 'rate_limited'],
    ]);
    h.session.close();
  });

  it('stops the request made ahead for the next sentence when a sentence cannot be spoken', async () => {
    const signals: AbortSignal[] = [];
    const long = Array.from(
      { length: 5 },
      (_, i) => `Dies ist der Satz Nummer ${i + 1} von fünf in einer langen Antwort.`,
    );
    const h = harness({
      mt: () => ({ translations: { de: long.join(' '), en: 'Five sentences.' } }),
      tts: (request, call) => {
        signals.push(request.signal);
        if (call === 0) return new TextEncoder().encode('first');
        if (call === 1) throw new ProviderError('tts', 'unavailable', 'HTTP 503');
        return hang(request);
      },
    });
    h.audio('u1');
    await h.session.idle();

    expect(h.of('utterance.error')[0]).toMatchObject({ id: 'u1', stage: 'tts' });
    expect(h.ttsRequests.length).toBeGreaterThanOrEqual(3);
    expect(signals.slice(2).every((signal) => signal.aborted)).toBe(true);
  });

  it('does not speak a translation whose turn comes far too late', async () => {
    let time = 1_000_000;
    const first = deferred<Uint8Array>();
    const h = harness(
      { tts: (_request, call) => (call === 0 ? first.promise : new Uint8Array([1])) },
      undefined,
      {
        now: () => time,
      },
    );
    h.session.submitText('t1', 'incoming', 'Guten Morgen.');
    h.session.submitText('t2', 'incoming', 'Wie geht es Ihnen?');
    await waitFor(() => h.of('utterance.translation').length === 2, 'both captions');

    // The voice needs 16 s for the first sentence; the second one is stale by then.
    time += 16_000;
    first.resolve(new Uint8Array([1]));
    await h.session.idle();

    expect(h.speech.map((chunk) => chunk.header.id)).toEqual(['t1']);
    // The browser is told, so that nobody believes the other side heard the sentence.
    expect(h.of('utterance.done').map((event) => [event.id, event.notSpoken])).toEqual([
      ['t1', undefined],
      ['t2', 'late'],
    ]);
    expect(h.of('utterance.error')).toEqual([]);
  });

  it('gives the voice nothing to say when the translation has no words', async () => {
    const h = harness({ mt: () => ({ translations: { de: '…', en: '...' } }) });
    h.audio('u1');
    await h.session.idle();
    expect(h.ttsRequests).toEqual([]);
    expect(h.order).toEqual(['transcript:u1', 'translation:u1', 'done:u1']);
  });

  it('speeds up by the newest report of the playback queue', async () => {
    const recognized = deferred<SttResult>();
    const h = harness({ stt: (_request, call) => (call === 0 ? recognized.promise : { text: SENTENCE.ur }) });
    // The first sentence reports an empty queue; while it is still being recognized, the
    // next one reports six seconds of speech waiting in the browser.
    h.audio('u1', 'outgoing', { playbackLagMs: 0 });
    h.audio('u2', 'outgoing', { playbackLagMs: 6_000 });
    recognized.resolve({ text: SENTENCE.ur });
    await h.session.idle();
    expect(h.ttsRequests.map((request) => request.rate)).toEqual([1.2, 1.2]);
  });
});

describe('InterpreterSession with the live engine', () => {
  const settingsWith = (
    patch: Partial<Record<ChannelId, Partial<ChannelSettings>>>,
    base: SessionSettings = DEFAULT_SESSION_SETTINGS,
  ): SessionSettings => ({
    ...base,
    channels: {
      outgoing: { ...base.channels.outgoing, ...patch.outgoing },
      incoming: { ...base.channels.incoming, ...patch.incoming },
    },
  });

  /**
   * A call whose incoming channel (German to Urdu, live by default) is open and ready, with
   * half a second of speech streamed to the model already.
   */
  async function liveCall(settings?: SessionSettings, options: { now?: () => number } = {}) {
    const live = scriptedLive();
    // Short enough to be plausible for one second of audio.
    const h = harness({ stt: () => ({ text: 'Guten Morgen.' }) }, settings, {
      live: live.provider,
      liveNote: 'Add GEMINI_API_KEY.',
      now: options.now,
    });
    h.session.openLive('incoming');
    await flushMicrotasks();
    for (let i = 0; i < 5; i++) h.session.pushLiveAudio('incoming', tonePcm(0.1), true);
    const states = () => h.of('live.state').map((m) => `${m.channel}:${m.state}`);
    return { h, live, states };
  }

  it('opens a session for the channel and relays its state, its words and its voice', async () => {
    const { h, live, states } = await liveCall();
    expect(states()).toEqual(['incoming:connecting', 'incoming:ready']);
    expect(live.sessions[0]?.request).toMatchObject({ sourceLang: 'de', targetLang: 'ur' });
    expect(live.sessions[0]?.sent).toBe(5 * 1_600);

    live.sessions[0]?.events.onSourceText('Guten ');
    live.sessions[0]?.events.onTargetText('صبح ');
    live.speak();
    live.speak();
    expect(h.of('live.caption')).toEqual([
      { type: 'live.caption', channel: 'incoming', kind: 'source', text: 'Guten ' },
      { type: 'live.caption', channel: 'incoming', kind: 'target', text: 'صبح ' },
    ]);
    expect(h.liveSpeech.map((piece) => piece.header)).toEqual([
      { type: 'live.speech', channel: 'incoming', sampleRate: 24_000, seq: 0 },
      { type: 'live.speech', channel: 'incoming', sampleRate: 24_000, seq: 1 },
    ]);
    expect(h.liveSpeech[0]?.samples).toBe(6_000);
  });

  it('does not say again what the live voice covered, and reports who spoke', async () => {
    const { h, live } = await liveCall();
    live.speak();
    h.audio('u1', 'incoming', {}, 1);
    await h.session.idle();

    expect(h.ttsRequests).toEqual([]);
    expect(h.speech).toEqual([]);
    expect(h.order.filter((label) => label.endsWith(':u1'))).toEqual([
      'transcript:u1',
      'translation:u1',
      'done:u1',
    ]);
    const done = h.of('utterance.done')[0];
    expect(done).toMatchObject({ id: 'u1', channel: 'incoming', spokenBy: 'live' });
    expect(done?.notSpoken).toBeUndefined();
    expect(h.session.pending).toBe(0);
  });

  it('waits a moment for the live voice when the sentence has only just been said', async () => {
    const { h, live } = await liveCall();
    h.audio('u1', 'incoming', {}, 1);
    await waitFor(() => h.of('utterance.translation').length === 1, 'the translation');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.of('utterance.done')).toEqual([]);
    expect(h.ttsRequests).toEqual([]);

    live.sessions[0]?.events.onTargetText('ہم ');
    await h.session.idle();
    expect(h.ttsRequests).toEqual([]);
    expect(h.of('utterance.done')[0]).toMatchObject({ id: 'u1', spokenBy: 'live' });
  });

  it('speaks a sentence the live voice did not cover, as before', async () => {
    const { h } = await liveCall();
    // Five seconds of speech and not a word from the model: its time is up.
    h.audio('u1', 'incoming', {}, 5);
    await h.session.idle();
    expect(h.ttsRequests.map((request) => request.text)).toEqual([SENTENCE.ur]);
    expect(h.speech.map((chunk) => chunk.header.id)).toEqual(['u1']);
    const done = h.of('utterance.done')[0];
    expect(done).toMatchObject({ id: 'u1' });
    expect(done && 'spokenBy' in done).toBe(false);
  });

  it('speaks as before while the live engine is unavailable, without waiting for it', async () => {
    const { h, live, states } = await liveCall();
    live.speak();
    live.sessions[0]?.events.onClose(new ProviderError('live', 'unavailable', 'gone'));
    expect(states().at(-1)).toBe('incoming:unavailable');
    expect(h.of('live.state').at(-1)?.detail).toMatch(/Each sentence is interpreted once it has ended/);

    const startedAt = Date.now();
    h.audio('u1', 'incoming', {}, 1);
    await h.session.idle();
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(h.speech.map((chunk) => chunk.header.id)).toEqual(['u1']);
    expect(h.of('utterance.done')[0]?.spokenBy).toBeUndefined();
  });

  it('always speaks typed text itself: the live model never heard it', async () => {
    const { h, live } = await liveCall();
    live.speak();
    h.session.submitText('t1', 'incoming', 'Guten Morgen zusammen');
    await h.session.idle();
    expect(h.ttsRequests).toHaveLength(1);
    expect(h.of('utterance.done')[0]?.spokenBy).toBeUndefined();
  });

  it('stops waiting for the live voice when the utterance is cancelled', async () => {
    const { h } = await liveCall();
    h.audio('u1', 'incoming', {}, 1);
    await waitFor(() => h.of('utterance.translation').length === 1, 'the translation');
    h.session.cancel('u1');
    await h.session.idle();
    expect(h.of('utterance.dropped')[0]).toMatchObject({ id: 'u1', reason: 'cancelled' });
    expect(h.ttsRequests).toEqual([]);
    expect(h.session.pending).toBe(0);
  });

  it('never opens a session for a channel whose engine is sentence', async () => {
    const live = scriptedLive();
    const h = harness({}, undefined, { live: live.provider });
    h.session.openLive('outgoing');
    h.session.pushLiveAudio('outgoing', tonePcm(0.1), true);
    await flushMicrotasks();
    expect(h.of('live.state')).toEqual([{ type: 'live.state', channel: 'outgoing', state: 'off' }]);
    expect(live.control.attempts).toBe(0);

    h.audio('u1', 'outgoing');
    await h.session.idle();
    expect(h.speech.map((chunk) => chunk.header.id)).toEqual(['u1']);
    expect(h.of('utterance.done')[0]?.spokenBy).toBeUndefined();
  });

  it('follows the settings: new languages, and the engine switched off and on again', async () => {
    let t = 1_000_000;
    const { h, live, states } = await liveCall(undefined, { now: () => t });
    expect(live.control.attempts).toBe(1);

    // Something else changed: the live session is left alone.
    h.session.updateSettings({ ...DEFAULT_SESSION_SETTINGS, formality: 'informal' });
    await flushMicrotasks();
    expect(live.control.attempts).toBe(1);
    expect(states()).toEqual(['incoming:connecting', 'incoming:ready']);

    // They speak English now: a new session, at a pause.
    t += 20_000;
    h.session.updateSettings(settingsWith({ incoming: { sourceLang: 'en' } }));
    await flushMicrotasks();
    expect(live.sessions[0]?.closed).toBe(true);
    expect(live.sessions[1]?.request).toMatchObject({ sourceLang: 'en', targetLang: 'ur' });
    expect(states().slice(2)).toEqual(['incoming:connecting', 'incoming:ready']);

    // The engine is switched to sentence by sentence: the session is closed.
    h.session.updateSettings(settingsWith({ incoming: { sourceLang: 'en', engine: 'sentence' } }));
    expect(live.sessions[1]?.closed).toBe(true);
    expect(states().at(-1)).toBe('incoming:off');
    h.session.pushLiveAudio('incoming', tonePcm(0.1), true);
    await flushMicrotasks();
    expect(live.control.attempts).toBe(2);

    // And back: the browser asked for live when capture started, and that still stands.
    t += 20_000;
    h.session.updateSettings(settingsWith({ incoming: { sourceLang: 'en', engine: 'live' } }));
    await flushMicrotasks();
    expect(live.control.attempts).toBe(3);
    expect(states().slice(-2)).toEqual(['incoming:connecting', 'incoming:ready']);

    // The other channel can be made live as well.
    t += 20_000;
    h.session.updateSettings(
      settingsWith({ incoming: { sourceLang: 'en', engine: 'live' }, outgoing: { engine: 'live' } }),
    );
    h.session.openLive('outgoing');
    await flushMicrotasks();
    expect(live.sessions[3]?.request).toMatchObject({ sourceLang: 'ur', targetLang: 'de' });
    expect(states().slice(-2)).toEqual(['outgoing:connecting', 'outgoing:ready']);
  });

  it('closes the session when capture stops, and answers a close for a channel that was not open', async () => {
    const { h, live, states } = await liveCall();
    h.session.closeLive('incoming');
    expect(live.sessions[0]?.closed).toBe(true);
    expect(states().at(-1)).toBe('incoming:off');
    h.session.closeLive('outgoing');
    expect(states().at(-1)).toBe('outgoing:off');

    // Capture stopped for good: a later change of the settings does not bring it back.
    h.session.updateSettings(settingsWith({ incoming: { speechRate: 1.2 } }));
    await flushMicrotasks();
    expect(live.control.attempts).toBe(1);
  });

  it('says why live is not possible when the server has no live model', async () => {
    const h = harness({ stt: () => ({ text: 'Guten Morgen.' }) }, undefined, {
      liveNote: 'Live interpreting is switched off on this server.',
    });
    h.session.openLive('incoming');
    h.session.pushLiveAudio('incoming', tonePcm(0.1), true);
    expect(h.of('live.state')).toEqual([
      {
        type: 'live.state',
        channel: 'incoming',
        state: 'unavailable',
        detail: 'Live interpreting is switched off on this server.',
      },
    ]);
    h.audio('u1', 'incoming', {}, 1);
    await h.session.idle();
    expect(h.speech.map((chunk) => chunk.header.id)).toEqual(['u1']);

    const bare = harness();
    bare.session.openLive('incoming');
    expect(bare.of('live.state')[0]).toMatchObject({ state: 'unavailable' });
    expect(bare.of('live.state')[0]?.detail).toMatch(/no live model/);
  });

  it('names the missing key, and goes live once the keys have changed', async () => {
    const live = scriptedLive();
    live.control.configured = false;
    const h = harness({}, undefined, { live: live.provider, liveNote: 'Add GEMINI_API_KEY.' });
    h.session.openLive('incoming');
    expect(h.of('live.state')).toEqual([
      { type: 'live.state', channel: 'incoming', state: 'unavailable', detail: 'Add GEMINI_API_KEY.' },
    ]);

    live.control.configured = true;
    h.session.resetLiveHealth();
    await flushMicrotasks();
    expect(h.of('live.state').map((m) => m.state)).toEqual(['unavailable', 'connecting', 'ready']);
  });

  it('relays the words but not the voice of a channel that is not spoken', async () => {
    const { h, live } = await liveCall(settingsWith({ incoming: { speak: false } }));
    live.speak();
    live.sessions[0]?.events.onTargetText('صبح ');
    expect(h.liveSpeech).toEqual([]);
    expect(h.of('live.caption')).toHaveLength(1);
    h.audio('u1', 'incoming', {}, 1);
    await h.session.idle();
    expect(h.ttsRequests).toEqual([]);
    expect(h.of('utterance.done')[0]?.spokenBy).toBeUndefined();
  });

  it('closes the live sessions with the call and sends nothing afterwards', async () => {
    const { h, live } = await liveCall();
    const sent = h.events.length;
    h.session.close();
    expect(live.sessions[0]?.closed).toBe(true);
    live.speak();
    live.sessions[0]?.events.onTargetText('late');
    h.session.openLive('incoming');
    h.session.pushLiveAudio('incoming', tonePcm(0.1), true);
    await flushMicrotasks();
    expect(h.events).toHaveLength(sent);
    expect(h.liveSpeech).toEqual([]);
    expect(live.control.attempts).toBe(1);
  });
});
