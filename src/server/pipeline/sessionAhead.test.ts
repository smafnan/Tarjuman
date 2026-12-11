import { afterEach, describe, expect, it, vi } from 'vitest';

import { deferred, flushMicrotasks, tonePcm, waitFor } from '../../../tests/unit/helpers';
import type { LangCode } from '../../shared/languages';
import type { AudioUtteranceHeader, ServerMessage } from '../../shared/protocol';
import { DEFAULT_SESSION_SETTINGS, type ChannelId, type SessionSettings } from '../../shared/settings';
import { FallbackChain } from '../providers/chain';
import type { MtProvider, SttProvider, SttRequest, SttResult, TtsProvider } from '../providers/types';
import { InterpreterSession, type RecognizerRoles } from './session';

/**
 * Utterances that are sent ahead of their end, and the second recognizer's opinion: what is
 * started when, what is held back, and what happens when the speaker goes on after all.
 */

const HEARD: Record<LangCode, string> = {
  ur: 'ہم اگلے ہفتے نیا ورژن جاری کریں گے۔',
  de: 'Wir veröffentlichen nächste Woche die neue Version.',
  en: 'We will release the new version next week.',
};
const ROUGH = 'ہم اگلے ہفتے نیا ورجن جاری کرینگے';

type Script = (request: SttRequest) => Promise<SttResult> | SttResult;

function settingsFor(sourceLang: LangCode, targetLang: LangCode): SessionSettings {
  return {
    ...DEFAULT_SESSION_SETTINGS,
    channels: {
      ...DEFAULT_SESSION_SETTINGS.channels,
      outgoing: { ...DEFAULT_SESSION_SETTINGS.channels.outgoing, sourceLang, targetLang, engine: 'sentence' },
    },
  };
}

/**
 * Two recognizers, as in the real set-up: `first` hears and understands (tried first, takes a
 * second opinion, may not run ahead), `quick` is the pure recognizer (may run ahead, writes
 * the second opinion).
 */
function harness(
  options: {
    first?: Script;
    quick?: Script;
    source?: LangCode;
    /** Languages the first recognizer wants a second opinion for. */
    opinionFor?: LangCode[];
    firstConfigured?: boolean;
    /** Languages `first` is tried first for; for the others `quick` is. */
    firstFor?: LangCode[];
  } = {},
) {
  const requests: { provider: 'first' | 'quick'; request: SttRequest }[] = [];
  const recognizer = (id: 'first' | 'quick', script: Script | undefined, configured = true): SttProvider => ({
    id,
    kind: 'stt',
    label: id,
    requiresKey: false,
    timeoutMs: 5_000,
    isConfigured: () => configured,
    supportsLanguage: () => true,
    transcribe: async (request) => {
      requests.push({ provider: id, request });
      return script ? script(request) : { text: HEARD[request.language] };
    },
  });
  const first = recognizer('first', options.first, options.firstConfigured ?? true);
  const quick = recognizer('quick', options.quick);
  const firstFor = options.firstFor ?? ['ur'];
  const roles: RecognizerRoles = {
    ahead: (provider) => provider.id === 'quick',
    opinionRank: () => 0,
    wantsSecondOpinion: (lang) => (options.opinionFor ?? ['ur']).includes(lang),
    takesSecondOpinion: (provider) => provider.id === 'first',
  };
  const mt: MtProvider = {
    id: 'mt',
    kind: 'mt',
    label: 'mt',
    requiresKey: false,
    contextAware: true,
    timeoutMs: 5_000,
    isConfigured: () => true,
    translate: async (request) => ({
      translations: Object.fromEntries(request.targetLangs.map((lang) => [lang, HEARD[lang]])),
    }),
  };
  const tts: TtsProvider = {
    id: 'tts',
    kind: 'tts',
    label: 'tts',
    requiresKey: false,
    timeoutMs: 5_000,
    isConfigured: () => true,
    supportsLanguage: () => true,
    voices: () => [],
    synthesize: async (request) => ({
      audio: new TextEncoder().encode(request.text),
      mime: 'audio/mpeg',
      voice: 'v',
    }),
  };

  const events: ServerMessage[] = [];
  let speechFrames = 0;
  const session = new InterpreterSession({
    chains: {
      stt: new FallbackChain('stt', [first, quick]),
      mt: new FallbackChain('mt', [mt]),
      tts: new FallbackChain('tts', [tts]),
      sttRank: (provider, lang) => ((provider.id === 'first') === firstFor.includes(lang) ? 0 : 1),
      recognizerMayTranslate: false,
      recognizers: roles,
    },
    logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    transport: {
      send: (message) => void events.push(message),
      sendBinary: () => {
        speechFrames += 1;
        return true;
      },
    },
  });
  session.updateSettings(settingsFor(options.source ?? 'de', options.source === 'de' ? 'ur' : 'de'));

  const header = (id: string, early: boolean, channel: ChannelId = 'outgoing'): AudioUtteranceHeader => ({
    type: 'utterance.audio',
    id,
    channel,
    sampleRate: 16_000,
    durationMs: 3_000,
    endedAt: 0,
    forcedSplit: false,
    playbackLagMs: 0,
    ...(early ? { early: true } : {}),
  });
  return {
    session,
    events,
    requests,
    speechFrames: () => speechFrames,
    ahead: (id: string, channel: ChannelId = 'outgoing') =>
      session.submitAudio(header(id, true, channel), tonePcm(3)),
    whole: (id: string) => session.submitAudio(header(id, false), tonePcm(3)),
    types: () => events.map((event) => ('id' in event ? `${event.type}:${event.id}` : event.type)),
    by: (provider: 'first' | 'quick') => requests.filter((entry) => entry.provider === provider),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('an utterance sent ahead of its end', () => {
  it('is recognized at once by a recognizer that may run ahead, and nothing is shown until it is confirmed', async () => {
    const h = harness({ source: 'de', firstFor: [] });
    h.ahead('u1');
    await flushMicrotasks();
    expect(h.by('quick')).toHaveLength(1);
    expect(h.by('first')).toHaveLength(0);
    expect(h.events).toEqual([]);
    expect(h.session.pending).toBe(0);

    h.session.commit('u1', 'outgoing');
    await h.session.idle();
    expect(h.types()).toEqual(['utterance.transcript:u1', 'utterance.translation:u1', 'utterance.done:u1']);
    expect(h.speechFrames()).toBe(1);
    // The answer that was already there is the one that is used: no second request.
    expect(h.requests).toHaveLength(1);
  });

  it('gives up what it started when the speaker goes on', async () => {
    const answer = deferred<SttResult>();
    const h = harness({ source: 'de', firstFor: [], quick: () => answer.promise });
    h.ahead('u1');
    await flushMicrotasks();
    const signal = h.by('quick')[0]!.request.signal;
    expect(signal.aborted).toBe(false);

    h.session.cancel('u1');
    expect(signal.aborted).toBe(true);
    answer.resolve({ text: HEARD.de });
    await flushMicrotasks();
    expect(h.events).toEqual([]);
  });

  it('says so when an utterance is confirmed whose audio it does not have', async () => {
    const h = harness({ source: 'de', firstFor: [] });
    h.session.commit('u9', 'outgoing');
    expect(h.events).toEqual([
      expect.objectContaining({ type: 'utterance.error', id: 'u9', channel: 'outgoing', stage: 'stt' }),
    ]);

    // Withdrawn, then confirmed after all (a browser that changed its mind): the same answer.
    h.ahead('u1');
    h.session.cancel('u1');
    h.session.commit('u1', 'outgoing');
    expect(h.events).toHaveLength(2);
    expect(h.events[1]).toMatchObject({ type: 'utterance.error', id: 'u1' });
  });

  it('lets a newer one on the same channel replace the older, and leaves the other channel alone', async () => {
    const never = () => new Promise<SttResult>(() => undefined);
    const h = harness({ source: 'de', firstFor: [], quick: never });
    h.ahead('u1');
    h.ahead('other', 'incoming');
    await flushMicrotasks();
    h.ahead('u2');
    await flushMicrotasks();
    const [u1, other, u2] = h.by('quick').map((entry) => entry.request.signal);
    expect([u1!.aborted, other!.aborted, u2!.aborted]).toEqual([true, false, false]);
  });

  it('is recognized afresh, by everybody, when the recognizer that ran ahead failed', async () => {
    const h = harness({
      source: 'de',
      firstFor: [],
      quick: () => {
        throw new Error('down');
      },
    });
    h.ahead('u1');
    await flushMicrotasks();
    h.session.commit('u1', 'outgoing');
    await h.session.idle();
    expect(h.by('first')).toHaveLength(1);
    expect(h.types()).toContain('utterance.transcript:u1');
  });

  it('reports audio that cannot be used when it is confirmed, not before', async () => {
    const h = harness({ source: 'de', firstFor: [] });
    h.session.submitAudio(
      {
        type: 'utterance.audio',
        id: 'quiet',
        channel: 'outgoing',
        sampleRate: 16_000,
        durationMs: 3_000,
        endedAt: 0,
        forcedSplit: false,
        playbackLagMs: 0,
        early: true,
      },
      new Int16Array(48_000),
    );
    await flushMicrotasks();
    expect(h.requests).toHaveLength(0);
    expect(h.events).toEqual([]);
    h.session.commit('quiet', 'outgoing');
    expect(h.events).toEqual([expect.objectContaining({ type: 'utterance.dropped', reason: 'no_speech' })]);
  });
});

describe('a second opinion for the recognizer that is tried first', () => {
  it('is asked for ahead, and handed over when the utterance is confirmed', async () => {
    const h = harness({ source: 'ur', quick: () => ({ text: ROUGH }) });
    h.ahead('u1');
    await flushMicrotasks();
    // Only the quick recognizer has run: the first one's quota is not spent on speech that may go on.
    expect(h.by('quick')).toHaveLength(1);
    expect(h.by('first')).toHaveLength(0);

    h.session.commit('u1', 'outgoing');
    await h.session.idle();
    expect(h.by('first')).toHaveLength(1);
    expect(h.by('first')[0]!.request.secondOpinion).toBe(ROUGH);
    expect(h.by('quick')).toHaveLength(1);
    const transcript = h.events.find((event) => event.type === 'utterance.transcript');
    expect(transcript).toMatchObject({ text: HEARD.ur, provider: 'first' });
  });

  it('is asked for when a whole utterance arrives without having been sent ahead', async () => {
    const h = harness({ source: 'ur', quick: () => ({ text: ROUGH }) });
    h.whole('u1');
    await h.session.idle();
    expect(h.requests.map((entry) => entry.provider)).toEqual(['quick', 'first']);
    expect(h.by('first')[0]!.request.secondOpinion).toBe(ROUGH);
  });

  it('is not waited for longer than it is worth', async () => {
    vi.useFakeTimers();
    const h = harness({ source: 'ur', quick: () => new Promise<SttResult>(() => undefined) });
    h.whole('u1');
    await vi.advanceTimersByTimeAsync(650);
    expect(h.by('first')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(h.by('first')).toHaveLength(1);
    expect(h.by('first')[0]!.request.secondOpinion).toBeUndefined();
  });

  it('is done without when the quick recognizer wrote Latin letters neither English nor German uses', async () => {
    const h = harness({ source: 'ur', quick: () => ({ text: 'ہم ðað er gott veður í dag, þú veist það' }) });
    h.whole('u1');
    await h.session.idle();
    expect(h.by('first')).toHaveLength(1);
    expect(h.by('first')[0]!.request.secondOpinion).toBeUndefined();
  });

  it('is done without when the quick recognizer wrote Urdu in the letters of another script', async () => {
    const h = harness({ source: 'ur', quick: () => ({ text: 'ক্যায়া হম কল সুবহ মিল সকতে হ্যাঁয়?' }) });
    h.whole('u1');
    await h.session.idle();
    expect(h.by('first')).toHaveLength(1);
    expect(h.by('first')[0]!.request.secondOpinion).toBeUndefined();
  });

  it('is done without when the quick recognizer fails', async () => {
    const h = harness({
      source: 'ur',
      quick: () => {
        throw new Error('down');
      },
    });
    h.whole('u1');
    await waitFor(() => h.by('first').length === 1);
    expect(h.by('first')[0]!.request.secondOpinion).toBeUndefined();
    await h.session.idle();
    expect(h.types()).toContain('utterance.done:u1');
  });

  it('is not asked for in a language that does not want one, or when nobody could use it', async () => {
    const german = harness({ source: 'de', firstFor: [] });
    german.whole('u1');
    await german.session.idle();
    expect(german.requests.map((entry) => entry.provider)).toEqual(['quick']);

    const alone = harness({ source: 'ur', firstConfigured: false });
    alone.whole('u1');
    await alone.session.idle();
    // The pure recognizer is the only one there is: it recognizes, once.
    expect(alone.requests.map((entry) => entry.provider)).toEqual(['quick']);
  });

  it('is given up together with the utterance', async () => {
    const answer = deferred<SttResult>();
    const h = harness({ source: 'ur', quick: () => answer.promise });
    h.ahead('u1');
    await flushMicrotasks();
    h.session.commit('u1', 'outgoing');
    await flushMicrotasks();
    h.session.cancel('u1');
    expect(h.by('quick')[0]!.request.signal.aborted).toBe(true);
    await h.session.idle();
    expect(h.by('first')).toHaveLength(0);
    expect(h.types()).toEqual(['utterance.dropped:u1']);
  });
});
