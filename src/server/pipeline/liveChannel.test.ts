import { describe, expect, it } from 'vitest';

import { deferred, flushMicrotasks, tonePcm, type Deferred } from '../../../tests/unit/helpers';
import { ProviderError, type LiveEvents, type LiveProvider, type LiveRequest } from '../providers/types';
import {
  isAudible,
  judgeHeardLanguage,
  LiveChannel,
  type LiveLanguages,
  type LiveTimers,
} from './liveChannel';

// ---------------------------------------------------------------------------------------
// A clock that only moves when the test says so
// ---------------------------------------------------------------------------------------

class FakeClock {
  t = 1_000_000;
  private readonly scheduled = new Map<number, { at: number; run: () => void }>();
  private nextId = 1;

  readonly now = () => this.t;
  readonly timers: LiveTimers = {
    setTimeout: (run, ms) => {
      const id = this.nextId++;
      this.scheduled.set(id, { at: this.t + ms, run });
      return id;
    },
    clearTimeout: (handle) => void this.scheduled.delete(handle as number),
  };

  /** Move the clock forward, running every timer that falls due on the way, in order. */
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      let next: [number, { at: number; run: () => void }] | undefined;
      for (const entry of this.scheduled) {
        if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
      }
      if (!next) break;
      this.scheduled.delete(next[0]);
      this.t = Math.max(this.t, next[1].at);
      next[1].run();
      await flushMicrotasks();
    }
    this.t = end;
    await flushMicrotasks();
  }
}

// ---------------------------------------------------------------------------------------
// A scripted live model
// ---------------------------------------------------------------------------------------

interface FakeSession {
  request: LiveRequest;
  events: LiveEvents;
  /** Frames it was sent: length, whether they were pure silence, and when. */
  sent: { ms: number; zero: boolean; at: number }[];
  closed: boolean;
  gate: Deferred<void>;
}

function fakeLive(clock: FakeClock) {
  const sessions: FakeSession[] = [];
  const control = {
    configured: true,
    /** Opens wait for `gate.resolve()` instead of succeeding at once. */
    hold: false,
    /** The next open fails with this. */
    failNext: undefined as ProviderError | undefined,
    /** Every call of `open`, including the failed ones. */
    attempts: 0,
  };
  const provider: LiveProvider = {
    id: 'fake-live',
    label: 'Fake live model',
    requiresKey: true,
    inputSampleRate: 16_000,
    timeoutMs: 8_000,
    isConfigured: () => control.configured,
    supports: (source, target) => source !== target,
    open: (request, events) => {
      control.attempts += 1;
      if (control.failNext) {
        const error = control.failNext;
        control.failNext = undefined;
        return Promise.reject(error);
      }
      const record: FakeSession = { request, events, sent: [], closed: false, gate: deferred<void>() };
      sessions.push(record);
      const session = {
        send: (pcm: Int16Array) => {
          if (record.closed) return;
          record.sent.push({ ms: pcm.length / 16, zero: pcm.every((sample) => sample === 0), at: clock.t });
        },
        close: () => {
          if (record.closed) return;
          record.closed = true;
          queueMicrotask(() => events.onClose(undefined));
        },
      };
      if (!control.hold) return Promise.resolve(session);
      return new Promise((resolve, reject) => {
        request.signal.addEventListener('abort', () =>
          reject(new ProviderError('fake-live', 'aborted', 'request aborted')),
        );
        void record.gate.promise.then(() => resolve(session));
      });
    },
  };
  return { provider, sessions, control };
}

const voice = (ms = 250) => tonePcm(ms / 1000, 440, 0.2, 24_000);
const hush = (ms = 250) => new Int16Array((24_000 * ms) / 1000);
/** What the browser sends after speech: room noise, not digital silence. */
const room = () => new Int16Array(1600).fill(6);

function rig(languages: LiveLanguages = { sourceLang: 'de', targetLang: 'ur' }) {
  const clock = new FakeClock();
  const live = fakeLive(clock);
  const states: string[] = [];
  const audio: { seq: number; audible: boolean; sampleRate: number; at: number }[] = [];
  const captions: string[] = [];
  const logged: unknown[] = [];
  const log = (obj: object, msg: string) => void logged.push([obj, msg]);
  const channel = new LiveChannel({
    channel: 'incoming',
    provider: live.provider,
    logger: { debug: log, info: log, warn: log, error: log },
    unconfiguredDetail: 'Add the key.',
    now: clock.now,
    timers: clock.timers,
    onState: (state, detail) => void states.push(detail ? `${state}: ${detail}` : state),
    onAudio: (pcm, sampleRate, seq) =>
      void audio.push({ seq, audible: isAudible(pcm, sampleRate), sampleRate, at: clock.t }),
    onCaption: (kind, text) => void captions.push(`${kind}:${text}`),
  });
  channel.configure(languages);

  /** Audio as the browser sends it: 100 ms pieces in real time. */
  const say = async (ms: number, speech = true) => {
    for (let sent = 0; sent < ms; sent += 100) {
      channel.pushAudio(speech ? tonePcm(0.1) : room(), speech);
      await clock.advance(100);
    }
  };
  /** Open the channel and wait until the model has confirmed. */
  const ready = async () => {
    channel.open();
    await flushMicrotasks();
    expect(states.at(-1)).toBe('ready');
  };
  const session = (index: number) => {
    const found = live.sessions[index];
    if (!found) throw new Error(`no session ${index}`);
    return found;
  };
  const lost = (index: number, kind: ProviderError['kind'] = 'unavailable') =>
    session(index).events.onClose(new ProviderError('fake-live', kind, 'gone'));
  return { clock, channel, states, audio, captions, logged, say, ready, session, lost, ...live };
}

const never = () => new AbortController().signal;
const zeros = (frames: FakeSession['sent']) => frames.filter((frame) => frame.zero);

// ---------------------------------------------------------------------------------------

describe('LiveChannel: opening', () => {
  it('connects when the browser asks, and says so', async () => {
    const r = rig();
    expect(r.states).toEqual([]);
    r.channel.open();
    expect(r.states).toEqual(['connecting']);
    await flushMicrotasks();
    expect(r.states).toEqual(['connecting', 'ready']);
    expect(r.session(0).request).toMatchObject({ sourceLang: 'de', targetLang: 'ur' });

    // Asking again is answered again, without a second session.
    r.channel.open();
    expect(r.states).toEqual(['connecting', 'ready', 'ready']);
    expect(r.control.attempts).toBe(1);
  });

  it('does nothing with audio for a channel nobody asked for', async () => {
    const r = rig();
    await r.say(500);
    expect(r.control.attempts).toBe(0);
    expect(r.states).toEqual([]);
  });

  it('keeps audio that arrives while connecting, five seconds at most, and sends it first', async () => {
    const r = rig();
    r.control.hold = true;
    r.channel.open();
    await r.say(7_000);
    expect(r.session(0).sent).toHaveLength(0);

    r.session(0).gate.resolve();
    await flushMicrotasks();
    expect(r.states).toEqual(['connecting', 'ready']);
    expect(r.session(0).sent).toHaveLength(50);
    expect(r.session(0).sent.every((frame) => frame.ms === 100 && !frame.zero)).toBe(true);

    r.channel.pushAudio(tonePcm(0.1), true);
    expect(r.session(0).sent).toHaveLength(51);
    // What it was sent in one go does not count as speech it failed to answer.
    await r.say(3_000);
    expect(r.states.at(-1)).toBe('ready');
  });

  it('says which key is missing instead of connecting, and connects once it is there', async () => {
    const r = rig();
    r.control.configured = false;
    r.channel.open();
    expect(r.states).toEqual(['unavailable: Add the key.']);
    await r.say(300);
    expect(r.control.attempts).toBe(0);
    expect(r.states).toEqual(['unavailable: Add the key.']);

    r.control.configured = true;
    r.channel.resetHealth();
    await flushMicrotasks();
    expect(r.states).toEqual(['unavailable: Add the key.', 'connecting', 'ready']);
  });

  it('closes the session when the browser no longer wants live', async () => {
    const r = rig();
    await r.ready();
    r.channel.close();
    expect(r.session(0).closed).toBe(true);
    expect(r.states).toEqual(['connecting', 'ready', 'off']);
    await r.say(500);
    expect(r.control.attempts).toBe(1);
    r.channel.close();
    expect(r.states.at(-1)).toBe('off');
    expect(r.states).toHaveLength(3);
  });

  it('gives up a session that was still being opened', async () => {
    const r = rig();
    r.control.hold = true;
    r.channel.open();
    r.channel.close();
    await flushMicrotasks();
    expect(r.states).toEqual(['connecting', 'off']);
    expect(r.session(0).request.signal.aborted).toBe(true);
  });

  it('is silent and closed after dispose', async () => {
    const r = rig();
    await r.ready();
    const pending = r.channel.covered(r.clock.t, r.clock.t + 4_500, never());
    r.channel.dispose();
    expect(await pending).toBe(false);
    expect(r.session(0).closed).toBe(true);
    r.channel.open();
    await r.say(300);
    await r.clock.advance(60_000);
    expect(r.states).toEqual(['connecting', 'ready']);
    expect(r.control.attempts).toBe(1);
  });
});

describe('LiveChannel: replacing a session', () => {
  it('replaces a session older than eight minutes at the next pause, without a gap for the listener', async () => {
    const r = rig();
    await r.ready();
    await r.clock.advance(8 * 60_000 - 2_000);
    expect(r.control.attempts).toBe(1);

    // Somebody is speaking across the eight-minute mark: not now.
    for (let i = 0; i < 4; i++) {
      await r.say(1_000);
      r.session(0).events.onTargetText('und ');
    }
    expect(r.control.attempts).toBe(1);
    // One second without speech (the last speech frame was 100 ms ago).
    await r.clock.advance(899);
    expect(r.control.attempts).toBe(1);
    await r.clock.advance(1);
    expect(r.control.attempts).toBe(2);
    expect(r.states).toEqual(['connecting', 'ready']);
    expect(r.session(0).closed).toBe(false);

    // The new session takes the audio from here on.
    const before = r.session(0).sent.filter((frame) => !frame.zero).length;
    await r.say(300);
    expect(r.session(1).sent).toHaveLength(3);
    expect(r.session(0).sent.filter((frame) => !frame.zero)).toHaveLength(before);

    // The old one is closed once it has been quiet for two seconds.
    await r.clock.advance(1_600);
    expect(r.session(0).closed).toBe(false);
    await r.clock.advance(100);
    expect(r.session(0).closed).toBe(true);
    expect(r.states).toEqual(['connecting', 'ready']);
  });

  it('gives a replaced session the silence it needs to finish its sentence', async () => {
    const r = rig();
    await r.ready();
    await r.clock.advance(8 * 60_000 - 1_000);
    await r.say(500);
    r.session(0).events.onTargetText('a');
    await r.clock.advance(1_000);
    expect(r.sessions).toHaveLength(2);
    const replacedAt = r.clock.t;
    await r.say(1_000, false);
    await r.clock.advance(2_000);
    expect(r.session(0).closed).toBe(true);
    // Nothing but silence reaches it after its last speech, also after the replacement.
    const afterSpeech = r.session(0).sent.slice(5);
    expect(afterSpeech.every((frame) => frame.zero && frame.ms === 100)).toBe(true);
    expect(afterSpeech.filter((frame) => frame.at > replacedAt).length).toBeGreaterThanOrEqual(15);
    // What the browser sent after the replacement went to the new session.
    expect(r.session(1).sent.filter((frame) => !frame.zero)).toHaveLength(10);
  });

  it('lets the old session finish speaking before the new one is heard', async () => {
    const r = rig();
    await r.ready();
    await r.clock.advance(8 * 60_000 - 500);
    await r.say(500);
    r.session(0).events.onAudio(voice(), 24_000);
    await r.clock.advance(900);
    expect(r.sessions).toHaveLength(2);
    const replacedAt = r.clock.t;
    expect(r.audio.map((piece) => piece.seq)).toEqual([0]);

    await r.clock.advance(100);
    r.session(0).events.onAudio(voice(), 24_000);
    await r.clock.advance(100);
    r.session(1).events.onAudio(voice(), 24_000);
    await r.clock.advance(200);
    r.session(0).events.onAudio(voice(), 24_000);
    await r.clock.advance(50);
    r.session(1).events.onAudio(hush(), 24_000);
    // The old one spoke last at +400 ms: the new one is held back.
    expect(r.audio.map((piece) => piece.seq)).toEqual([0, 1, 2]);
    expect(r.session(0).closed).toBe(false);

    // Half a second of quiet from the old one hands the voice over.
    await r.clock.advance(449);
    expect(r.audio).toHaveLength(3);
    await r.clock.advance(1);
    expect(r.clock.t).toBe(replacedAt + 900);
    expect(r.session(0).closed).toBe(true);
    expect(r.audio.map((piece) => `${piece.seq}${piece.audible ? '' : '-'}`)).toEqual([
      '0',
      '1',
      '2',
      '0',
      '1-',
    ]);

    r.session(1).events.onAudio(voice(), 24_000);
    expect(r.audio.at(-1)).toMatchObject({ seq: 2, audible: true });
  });

  it('hands over at once when the old session is already quiet', async () => {
    const r = rig();
    await r.ready();
    await r.clock.advance(8 * 60_000);
    expect(r.sessions).toHaveLength(2);
    await r.clock.advance(100);
    r.session(1).events.onAudio(voice(), 24_000);
    expect(r.audio.map((piece) => piece.seq)).toEqual([0]);
    expect(r.session(0).closed).toBe(true);
  });

  it('closes a replaced session after six seconds even when it keeps talking', async () => {
    const r = rig();
    await r.ready();
    await r.clock.advance(8 * 60_000);
    expect(r.sessions).toHaveLength(2);
    for (let elapsed = 0; elapsed < 5_750; elapsed += 250) {
      r.session(0).events.onAudio(voice(), 24_000);
      await r.clock.advance(250);
    }
    expect(r.session(0).closed).toBe(false);
    r.session(0).events.onAudio(voice(), 24_000);
    await r.clock.advance(250);
    expect(r.session(0).closed).toBe(true);
  });

  it('replaces at once when the service announces the end within fifteen seconds', async () => {
    const r = rig();
    await r.ready();
    await r.clock.advance(60_000);
    await r.say(1_000);
    r.session(0).events.onTargetText('x');
    r.session(0).events.onClosing(10_000);
    await flushMicrotasks();
    expect(r.sessions).toHaveLength(2);
    expect(r.states).toEqual(['connecting', 'ready']);
    await r.say(200);
    expect(r.session(1).sent).toHaveLength(2);
  });

  it('waits with an announced end that is further away, until fifteen seconds are left', async () => {
    const r = rig();
    await r.ready();
    await r.clock.advance(60_000);
    r.session(0).events.onClosing(50_000);
    await r.clock.advance(34_999);
    expect(r.sessions).toHaveLength(1);
    await r.clock.advance(1);
    expect(r.sessions).toHaveLength(2);
  });

  it('replaces the session at the next pause when the languages change', async () => {
    const r = rig();
    await r.ready();
    await r.clock.advance(20_000);
    await r.say(500);
    r.channel.configure({ sourceLang: 'de', targetLang: 'en' });
    await r.say(500);
    expect(r.sessions).toHaveLength(1);
    await r.clock.advance(900);
    await flushMicrotasks();
    expect(r.sessions).toHaveLength(2);
    expect(r.session(0).closed).toBe(true);
    expect(r.session(1).request).toMatchObject({ sourceLang: 'de', targetLang: 'en' });
    expect(r.states).toEqual(['connecting', 'ready', 'connecting', 'ready']);

    // The same languages again change nothing.
    r.channel.configure({ sourceLang: 'de', targetLang: 'en' });
    await r.clock.advance(30_000);
    expect(r.sessions).toHaveLength(2);
  });

  it('never opens two sessions within twelve seconds, and keeps the audio meanwhile', async () => {
    const r = rig();
    await r.ready();
    await r.clock.advance(1_000);
    r.channel.close();
    await r.clock.advance(1_000);
    r.channel.open();
    expect(r.states).toEqual(['connecting', 'ready', 'off', 'connecting']);
    await r.say(9_900);
    expect(r.control.attempts).toBe(1);
    await r.clock.advance(100);
    expect(r.control.attempts).toBe(2);
    expect(r.states.at(-1)).toBe('ready');
    // The last five seconds of what was said while waiting.
    expect(r.session(1).sent.filter((frame) => !frame.zero)).toHaveLength(50);
  });

  it('waits the twelve seconds before replacing for new languages too', async () => {
    const r = rig();
    await r.ready();
    await r.clock.advance(2_000);
    r.channel.configure({ sourceLang: 'en', targetLang: 'ur' });
    await r.clock.advance(9_999);
    expect(r.sessions).toHaveLength(1);
    await r.clock.advance(1);
    expect(r.sessions).toHaveLength(2);
    expect(r.session(1).request).toMatchObject({ sourceLang: 'en' });
  });
});

describe('LiveChannel: the silence after speech', () => {
  it('sends three seconds of silence itself when the browser stops after the speech', async () => {
    const r = rig();
    await r.ready();
    await r.say(1_000);
    const sent = r.session(0).sent;
    expect(sent).toHaveLength(10);
    // The last frame came 100 ms ago: nothing for another 149 ms.
    await r.clock.advance(149);
    expect(sent).toHaveLength(10);
    await r.clock.advance(1);
    expect(zeros(sent)).toHaveLength(1);
    await r.clock.advance(1_000);
    expect(zeros(sent)).toHaveLength(11);
    await r.clock.advance(10_000);
    expect(zeros(sent)).toHaveLength(30);
    expect(zeros(sent).every((frame) => frame.ms === 100)).toBe(true);
  });

  it('only completes what the browser left out', async () => {
    const r = rig();
    await r.ready();
    await r.say(1_000);
    await r.say(2_500, false);
    await r.clock.advance(10_000);
    expect(zeros(r.session(0).sent)).toHaveLength(5);
  });

  it('stops as soon as real audio arrives again', async () => {
    const r = rig();
    await r.ready();
    await r.say(1_000);
    // Silence was sent 250, 350, 450 and 550 ms after the last frame.
    await r.clock.advance(450);
    expect(zeros(r.session(0).sent)).toHaveLength(4);
    r.channel.pushAudio(room(), false);
    await r.clock.advance(249);
    expect(zeros(r.session(0).sent)).toHaveLength(4);
    await r.clock.advance(1);
    expect(zeros(r.session(0).sent)).toHaveLength(5);

    // New speech starts the count again.
    await r.say(200);
    await r.clock.advance(10_000);
    expect(zeros(r.session(0).sent)).toHaveLength(5 + 30);
  });

  it('sends nothing by itself when nobody has spoken', async () => {
    const r = rig();
    await r.ready();
    await r.say(1_000, false);
    await r.clock.advance(10_000);
    expect(zeros(r.session(0).sent)).toHaveLength(0);
  });
});

describe('LiveChannel: giving up and resting', () => {
  it('closes a session that takes more than six seconds of speech without answering, and rests', async () => {
    const r = rig();
    await r.ready();
    await r.say(6_000);
    expect(r.states.at(-1)).toBe('ready');
    await r.say(100);
    expect(r.session(0).closed).toBe(true);
    expect(r.states.at(-1)).toBe(
      'unavailable: The live model stopped answering. Each sentence is interpreted once it has ended; live is tried again in 30 seconds.',
    );

    // Resting: audio opens nothing.
    await r.say(5_000);
    await r.clock.advance(24_800);
    expect(r.control.attempts).toBe(1);
    r.channel.pushAudio(tonePcm(0.1), true);
    expect(r.control.attempts).toBe(1);

    // The rest is over; nothing happens by itself, the next audio opens a session.
    await r.clock.advance(5_000);
    expect(r.control.attempts).toBe(1);
    expect(r.states.at(-1)).toMatch(/^unavailable/);
    r.channel.pushAudio(tonePcm(0.1), true);
    await flushMicrotasks();
    expect(r.control.attempts).toBe(2);
    expect(r.states.slice(-2)).toEqual(['connecting', 'ready']);
    expect(r.session(1).sent).toHaveLength(1);
  });

  it.each([
    ['words it heard', (events: LiveEvents) => events.onSourceText('Guten Morgen ')],
    ['words it said', (events: LiveEvents) => events.onTargetText('صبح بخیر ')],
    ['audible voice', (events: LiveEvents) => events.onAudio(voice(), 24_000)],
  ])('takes %s as a sign of life', async (_name, answer) => {
    const r = rig();
    await r.ready();
    await r.say(5_000);
    answer(r.session(0).events);
    await r.say(5_000);
    expect(r.states.at(-1)).toBe('ready');
  });

  it('does not take silence from the model as an answer', async () => {
    const r = rig();
    await r.ready();
    await r.say(5_000);
    r.session(0).events.onAudio(hush(), 24_000);
    await r.say(1_100);
    expect(r.states.at(-1)).toMatch(/^unavailable: The live model stopped answering/);
  });

  it('does not count the audio around the speech', async () => {
    const r = rig();
    await r.ready();
    await r.say(4_000);
    await r.say(20_000, false);
    await r.say(1_900);
    expect(r.states.at(-1)).toBe('ready');
  });

  it('doubles the rest up to five minutes, and starts over after two healthy minutes', async () => {
    const r = rig();
    await r.ready();
    const rests: string[] = [];
    for (let round = 0; round < 6; round++) {
      r.lost(round);
      const detail = r.states.at(-1) ?? '';
      expect(detail).toMatch(/^unavailable: The connection to the live model was lost\./);
      rests.push(/tried again in (.*)\.$/.exec(detail)?.[1] ?? '');
      await r.clock.advance(5 * 60_000);
      r.channel.pushAudio(room(), false);
      await flushMicrotasks();
      expect(r.states.at(-1)).toBe('ready');
    }
    expect(rests).toEqual(['30 seconds', 'a minute', '2 minutes', '4 minutes', '5 minutes', '5 minutes']);

    // Output over two minutes without a failure clears the record.
    r.session(6).events.onTargetText('a');
    await r.clock.advance(119_000);
    r.session(6).events.onTargetText('b');
    r.lost(6);
    expect(r.states.at(-1)).toMatch(/tried again in 5 minutes\.$/);

    await r.clock.advance(5 * 60_000);
    r.channel.pushAudio(room(), false);
    await flushMicrotasks();
    r.session(7).events.onTargetText('a');
    await r.clock.advance(120_000);
    r.session(7).events.onTargetText('b');
    r.lost(7);
    expect(r.states.at(-1)).toMatch(/tried again in 30 seconds\.$/);
  });

  it.each([
    ['rate_limit', 'The live model is not taking more for the moment'],
    ['timeout', 'The live model did not answer.'],
    ['unavailable', 'The live model could not be reached.'],
    ['bad_request', 'The live model refused the session: models/nope is not found.'],
  ] as const)('rests when a session cannot be opened (%s)', async (kind, words) => {
    const r = rig();
    r.control.failNext = new ProviderError('fake-live', kind, 'models/nope is not found');
    r.channel.open();
    await flushMicrotasks();
    expect(r.states).toHaveLength(2);
    expect(r.states[1]).toContain(`unavailable: ${words}`);
    expect(r.states[1]).toContain(
      'Each sentence is interpreted once it has ended; live is tried again in 30 seconds.',
    );
    await r.say(500);
    expect(r.control.attempts).toBe(1);
  });

  it('rests after a rejected key until the keys change', async () => {
    const r = rig();
    r.control.failNext = new ProviderError('fake-live', 'auth', 'API key not valid');
    r.channel.open();
    await flushMicrotasks();
    expect(r.states.at(-1)).toBe(
      'unavailable: The live model did not accept the API key. Each sentence is interpreted once it has ended, until the key is changed.',
    );
    await r.clock.advance(3_600_000);
    await r.say(500);
    expect(r.control.attempts).toBe(1);

    r.channel.resetHealth();
    await flushMicrotasks();
    expect(r.control.attempts).toBe(2);
    expect(r.states.at(-1)).toBe('ready');
  });

  it('keeps resting through a close and a new open', async () => {
    const r = rig();
    await r.ready();
    r.lost(0);
    r.channel.close();
    r.channel.open();
    expect(r.states.at(-1)).toMatch(/^unavailable: The connection to the live model was lost/);
    expect(r.control.attempts).toBe(1);
  });

  it('does not rest when the service ends a session in which nobody spoke, and opens the next at once', async () => {
    const r = rig();
    await r.ready();
    // What the service does after about two minutes without anything to interpret.
    r.session(0).events.onClose(undefined);
    await flushMicrotasks();
    expect(r.states.at(-1)).toBe('ready');
    expect(r.states.some((state) => state.startsWith('unavailable'))).toBe(false);

    await r.clock.advance(60_000);
    await r.say(300);
    await flushMicrotasks();
    expect(r.control.attempts).toBe(2);
    expect(r.states.at(-1)).toBe('ready');
    // The speech that opened it reaches it.
    expect(r.session(1).sent.filter((frame) => !frame.zero).length).toBeGreaterThan(0);
  });
});

describe('LiveChannel: a model that hears the wrong language', () => {
  const urdu = { sourceLang: 'ur', targetLang: 'de' } as const;
  const LATIN = 'We will release the new version next week. ';
  const URDU = 'ہم اگلے ہفتے نیا ورژن جاری کریں گے۔ ';
  const URDU_IN_DEVANAGARI = 'हम अगले हफ्ते नया वर्ज़न जारी करेंगे। ';

  it('judges by the script of what was heard, and not from a few letters', () => {
    expect(judgeHeardLanguage(LATIN, 'ur')).toBe('wrong');
    expect(judgeHeardLanguage(URDU, 'ur')).toBe('right');
    expect(judgeHeardLanguage(`${URDU} Microsoft Teams`, 'ur')).toBe('right');
    expect(judgeHeardLanguage(URDU, 'de')).toBe('wrong');
    expect(judgeHeardLanguage(URDU, 'en')).toBe('wrong');
    expect(judgeHeardLanguage(LATIN, 'en')).toBe('right');
    expect(judgeHeardLanguage('Okay, yes.', 'ur')).toBe('unknown');
    // Urdu in the Hindi spelling is understood, but a few such words do not make English Urdu.
    expect(judgeHeardLanguage(URDU_IN_DEVANAGARI, 'ur')).toBe('right');
    expect(judgeHeardLanguage(`${URDU_IN_DEVANAGARI} Microsoft Teams`, 'ur')).toBe('right');
    expect(judgeHeardLanguage(`${LATIN} ${LATIN} हम कल`, 'ur')).toBe('wrong');
    expect(judgeHeardLanguage('… 12 34', 'de')).toBe('unknown');
  });

  /** One stretch of speech during which the model reports `heard` and speaks. */
  async function stretch(r: ReturnType<typeof rig>, index: number, heard: string) {
    const startedAt = r.clock.t;
    await r.say(1_000);
    r.session(index).events.onSourceText(heard);
    r.session(index).events.onAudio(voice(), 24_000);
    const covered = r.channel.covered(startedAt, startedAt + 4_500, never());
    await r.say(1_000);
    await r.clock.advance(4_000);
    return covered;
  }

  it('logs which letters the model wrote when it misheard, and none of its words', async () => {
    const r = rig(urdu);
    await r.ready();
    await stretch(r, 0, 'ক্যায়া হম কল সুবহ মিল সকতে হ্যাঁয়, okay?');
    const strike = r.logged.find(
      (entry) => (entry as [object, string])[1] === 'live model heard another language',
    );
    expect(strike).toEqual([
      { channel: 'incoming', strikes: 1, letters: { Bengali: 18, Latin: 4 } },
      expect.any(String),
    ]);
    expect(JSON.stringify(r.logged)).not.toMatch(/okay|সুবহ/);
  });

  it('does not count a stretch it misheard as covered, and gives up after two in a row', async () => {
    const r = rig(urdu);
    await r.ready();
    expect(await stretch(r, 0, LATIN)).toBe(false);
    expect(r.states.at(-1)).toBe('ready');
    expect(await stretch(r, 0, LATIN)).toBe(false);
    expect(r.session(0).closed).toBe(true);
    expect(r.states.at(-1)).toBe(
      'unavailable: The live model did not recognise the language being spoken (Urdu). Each sentence is interpreted once it has ended; live is tried again in 30 seconds.',
    );
  });

  it('keeps interpreting when the model writes Urdu in the Hindi spelling', async () => {
    const r = rig(urdu);
    await r.ready();
    for (let index = 0; index < 3; index++) expect(await stretch(r, 0, URDU_IN_DEVANAGARI)).toBe(true);
    expect(r.states.at(-1)).toBe('ready');
    expect(r.session(0).closed).toBe(false);
    expect(JSON.stringify(r.logged)).not.toMatch(/another language/);
  });

  it('forgets a slip when the next stretch is heard right', async () => {
    const r = rig(urdu);
    await r.ready();
    expect(await stretch(r, 0, LATIN)).toBe(false);
    expect(await stretch(r, 0, URDU)).toBe(true);
    expect(await stretch(r, 0, LATIN)).toBe(false);
    expect(await stretch(r, 0, 'Okay.')).toBe(true);
    expect(r.states.at(-1)).toBe('ready');
    // The short one said nothing either way: the next slip is the second in a row.
    await stretch(r, 0, LATIN);
    expect(r.states.at(-1)).toMatch(/did not recognise the language being spoken \(Urdu\)/);
  });

  it('expects Latin letters for German and English', async () => {
    const r = rig({ sourceLang: 'de', targetLang: 'ur' });
    await r.ready();
    expect(await stretch(r, 0, LATIN)).toBe(true);
    expect(await stretch(r, 0, URDU)).toBe(false);
    expect(await stretch(r, 0, URDU)).toBe(false);
    expect(r.states.at(-1)).toMatch(/did not recognise the language being spoken \(German\)/);
  });

  it('judges a monologue while it lasts', async () => {
    const r = rig(urdu);
    await r.ready();
    for (let second = 0; second < 45 && r.states.at(-1) === 'ready'; second++) {
      await r.say(1_000);
      r.session(0).events.onSourceText(LATIN);
    }
    expect(r.states.at(-1)).toMatch(/did not recognise the language/);
    // Two stretches of twenty seconds, not the whole speech.
    expect(r.clock.t - 1_000_000).toBeLessThanOrEqual(41_000);
  });
});

describe('LiveChannel: the voice', () => {
  it('passes on what can be heard, numbered per session, and squeezes long silences', async () => {
    const r = rig();
    await r.ready();
    const { events } = r.session(0);
    // Silence before the first word is left out altogether.
    events.onAudio(hush(), 24_000);
    events.onAudio(hush(), 24_000);
    expect(r.audio).toHaveLength(0);

    events.onAudio(voice(), 24_000);
    for (let i = 0; i < 5; i++) events.onAudio(hush(), 24_000);
    events.onAudio(voice(), 24_000);
    events.onAudio(hush(), 24_000);
    events.onAudio(voice(), 16_000);
    expect(r.audio.map((piece) => `${piece.seq}${piece.audible ? '' : '-'}`)).toEqual([
      '0',
      '1-',
      '2-',
      '3',
      '4-',
      '5',
    ]);
    expect(r.audio.map((piece) => piece.sampleRate)).toEqual([
      24_000, 24_000, 24_000, 24_000, 24_000, 16_000,
    ]);
  });

  it('hears a word that starts at the very end of a piece', () => {
    const late = hush();
    late.set(tonePcm(0.03, 440, 0.2, 24_000), late.length - 720);
    expect(isAudible(late, 24_000)).toBe(true);
    expect(isAudible(hush(), 24_000)).toBe(false);
    expect(isAudible(tonePcm(0.25, 440, 0.005, 24_000), 24_000)).toBe(false);
  });

  it('passes on the running words of both kinds', async () => {
    const r = rig();
    await r.ready();
    r.session(0).events.onSourceText('Guten ');
    r.session(0).events.onTargetText('صبح ');
    r.session(0).events.onSourceText('Morgen');
    expect(r.captions).toEqual(['source:Guten ', 'target:صبح ', 'source:Morgen']);
  });

  it('starts numbering again for a new session', async () => {
    const r = rig();
    await r.ready();
    r.session(0).events.onAudio(voice(), 24_000);
    r.session(0).events.onAudio(voice(), 24_000);
    r.lost(0);
    await r.clock.advance(30_000);
    r.channel.pushAudio(room(), false);
    await flushMicrotasks();
    r.session(1).events.onAudio(voice(), 24_000);
    expect(r.audio.map((piece) => piece.seq)).toEqual([0, 1, 0]);
  });

  it('ignores a session that speaks after it was closed', async () => {
    const r = rig();
    await r.ready();
    r.channel.close();
    r.session(0).events.onAudio(voice(), 24_000);
    r.session(0).events.onTargetText('late');
    expect(r.audio).toHaveLength(0);
    expect(r.captions).toHaveLength(0);
  });
});

describe('LiveChannel: did the live voice cover it?', () => {
  it('says yes as soon as the model has spoken after the speech began', async () => {
    const r = rig();
    await r.ready();
    const since = r.clock.t;
    await r.say(200);
    // Output this early still belongs to what was said before.
    r.session(0).events.onAudio(voice(), 24_000);
    let answer: boolean | undefined;
    void r.channel.covered(since, since + 4_500, never()).then((covered) => (answer = covered));
    await r.say(800);
    expect(answer).toBeUndefined();
    r.session(0).events.onTargetText('صبح ');
    await flushMicrotasks();
    expect(answer).toBe(true);

    // Known at once when it has already happened.
    expect(await r.channel.covered(since, since + 4_500, never())).toBe(true);
    expect(await r.channel.covered(since, since - 1, never())).toBe(true);
  });

  it('says no when the deadline passes without a word from the model', async () => {
    const r = rig();
    await r.ready();
    const since = r.clock.t;
    await r.say(1_000);
    let answer: boolean | undefined;
    void r.channel.covered(since, since + 4_500, never()).then((covered) => (answer = covered));
    await r.clock.advance(3_499);
    expect(answer).toBeUndefined();
    await r.clock.advance(1);
    expect(answer).toBe(false);
    // Past the deadline the answer is immediate.
    expect(await r.channel.covered(since, since + 4_500, never())).toBe(false);
  });

  it('is not satisfied by the model only writing down what it heard', async () => {
    const r = rig();
    await r.ready();
    const since = r.clock.t;
    await r.say(1_000);
    r.session(0).events.onSourceText('Guten Morgen zusammen');
    const answer = r.channel.covered(since, since + 4_500, never());
    await r.clock.advance(4_000);
    expect(await answer).toBe(false);
  });

  it('says no at once when the channel is not live', async () => {
    const r = rig();
    expect(await r.channel.covered(r.clock.t - 1_000, r.clock.t + 4_500, never())).toBe(false);

    await r.ready();
    await r.say(500);
    r.session(0).events.onAudio(voice(), 24_000);
    r.lost(0);
    expect(await r.channel.covered(r.clock.t - 1_000, r.clock.t + 4_500, never())).toBe(false);
  });

  it('answers no to whoever is waiting when the session is lost', async () => {
    const r = rig();
    await r.ready();
    await r.say(500);
    const answer = r.channel.covered(r.clock.t - 500, r.clock.t + 4_000, never());
    r.lost(0, 'rate_limit');
    expect(await answer).toBe(false);
  });

  it('waits for a session that is being opened', async () => {
    const r = rig();
    r.control.hold = true;
    r.channel.open();
    const since = r.clock.t;
    await r.say(1_000);
    let answer: boolean | undefined;
    void r.channel.covered(since, since + 4_500, never()).then((covered) => (answer = covered));
    await flushMicrotasks();
    expect(answer).toBeUndefined();
    r.session(0).gate.resolve();
    await flushMicrotasks();
    expect(answer).toBeUndefined();
    r.session(0).events.onAudio(voice(), 24_000);
    await flushMicrotasks();
    expect(answer).toBe(true);
  });

  it('stops waiting when the utterance is cancelled', async () => {
    const r = rig();
    await r.ready();
    await r.say(500);
    const cancel = new AbortController();
    const answer = r.channel.covered(r.clock.t - 500, r.clock.t + 4_000, cancel.signal);
    cancel.abort();
    expect(await answer).toBe(false);
  });
});

describe('LiveChannel: privacy', () => {
  it('never logs what was said', async () => {
    const r = rig({ sourceLang: 'ur', targetLang: 'de' });
    await r.ready();
    for (let round = 0; round < 2; round++) {
      await r.say(1_000);
      r.session(0).events.onSourceText('Das Kennwort lautet Geheimnis und noch mehr');
      r.session(0).events.onTargetText('Vertraulich');
      await r.clock.advance(2_000);
    }
    expect(r.states.at(-1)).toMatch(/did not recognise the language/);
    const text = JSON.stringify(r.logged);
    expect(r.logged.length).toBeGreaterThan(3);
    expect(text).not.toContain('Geheimnis');
    expect(text).not.toContain('Vertraulich');
  });
});
