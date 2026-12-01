import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  env,
  FakeAudioContext,
  fakeStream,
  LIVE_VOICE_RATE,
  livePcm,
  microtasks,
  testAudio,
  uninstallBrowser,
  UNDECODABLE_AUDIO,
  wallClock,
} from '../testing/harness';
import { OutputBus, type OutputState, type SpeechItem } from './output';
import { LEAD_IN_S, TAIL_S } from './silence';

/** What the bus adds in front of speech that starts on an idle queue. */
const LEAD = 0.03;

function chunk(utteranceId: string, index: number, speechS: number, leadS = 0, tailS = 0): SpeechItem {
  return { utteranceId, index, bytes: testAudio(speechS, leadS, tailS) };
}

function setup() {
  const states: OutputState[] = [];
  const blocked: boolean[] = [];
  const starts: { id: string; at: number }[] = [];
  const streamStarts: number[] = [];
  const bus = new OutputBus({
    onState: (state) => states.push(state),
    onBlocked: (value) => blocked.push(value),
    onUtteranceStart: (id, at) => starts.push({ id, at }),
    onStreamStart: (at) => streamStarts.push(at),
  });
  return { bus, states, blocked, starts, streamStarts };
}

/** What the bus schedules the live voice ahead of the clock when it starts. */
const STREAM_LEAD = 0.1;
/** A piece of the live voice as the model sends it, and one in which it says nothing. */
const voice = (seconds = 0.25) => livePcm(seconds);
const hush = (seconds = 0.25) => livePcm(seconds, 0);

/** Longer than a resume() that does not answer is waited for (2 s). */
const GIVEN_UP_MS = 2_100;

/** Let promise chains run and `ms` of timer time pass. */
async function tick(ms = 5): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

/** A bus that has been unlocked by a click, with its context. */
async function unlocked() {
  const made = setup();
  await made.bus.unlock();
  const context = FakeAudioContext.instances[0]!;
  return { ...made, context };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  FakeAudioContext.instances = [];
  vi.stubGlobal('AudioContext', FakeAudioContext);
});

afterEach(() => {
  uninstallBrowser();
});

describe('OutputBus: what is played of each chunk', () => {
  it('plays a chunk without the silence it was delivered with', async () => {
    const { bus, context } = await unlocked();
    // What the voice service sends: 0.2 s of silence, the sentence, 1.2 s of silence.
    bus.enqueue(chunk('a', 0, 2, 0.2, 1.2));
    await tick();
    const [source] = context.sources;
    expect(source!.startedAt).toBeCloseTo(LEAD, 6);
    expect(source!.offset).toBeCloseTo(0.2 - LEAD_IN_S, 6);
    expect(source!.duration).toBeCloseTo(2 + LEAD_IN_S + TAIL_S, 6);
    // The queue ends with the audible part, not 1.2 s later.
    expect(bus.queueMs).toBe(Math.round((LEAD + 2 + LEAD_IN_S + TAIL_S) * 1000));
  });

  it('skips a chunk that is silent throughout, at no cost to the listener', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { bus, context, starts } = await unlocked();
    bus.enqueue(chunk('a', 0, 0, 0, 1.5));
    await tick();
    expect(context.sources).toHaveLength(0);
    expect(bus.queueMs).toBe(0);
    expect(starts).toEqual([]);
    // Silence is ordinary, not a failure worth a line in the console.
    expect(warn).not.toHaveBeenCalled();

    // The utterance then starts with its first audible chunk.
    bus.enqueue(chunk('a', 1, 1));
    await tick();
    expect(context.sources).toHaveLength(1);
    expect(context.sources[0]!.startedAt).toBeCloseTo(LEAD, 6);
    expect(starts.map((start) => start.id)).toEqual(['a']);
  });

  it('skips a chunk that cannot be decoded and carries on with the next', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { bus, context } = await unlocked();
    bus.enqueue({ utteranceId: 'a', index: 0, bytes: UNDECODABLE_AUDIO });
    bus.enqueue(chunk('a', 1, 1));
    await tick();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(context.live).toHaveLength(1);
  });

  it('reports when the first audio of each utterance will be heard, once', async () => {
    const { bus, starts } = await unlocked();
    bus.enqueue(chunk('a', 0, 1));
    bus.enqueue(chunk('a', 1, 1));
    bus.enqueue(chunk('b', 0, 1));
    const scheduledAt = Date.now();
    await tick();
    expect(starts.map((start) => start.id)).toEqual(['a', 'b']);
    // Scheduling lead plus the device's output latency (0.04 s in the fake context).
    expect(starts[0]!.at - scheduledAt).toBeCloseTo((LEAD + 0.04) * 1000, 3);
  });
});

describe('OutputBus: the pauses between chunks', () => {
  it('leaves 0.22 s between sentences of one utterance and 0.3 s between utterances', async () => {
    const { bus, context } = await unlocked();
    bus.enqueue(chunk('a', 0, 1));
    bus.enqueue(chunk('a', 1, 1));
    bus.enqueue(chunk('b', 0, 1));
    await tick();
    const [first, second, third] = context.sources;
    expect(second!.startedAt! - first!.endsAt).toBeCloseTo(0.22, 6);
    expect(third!.startedAt! - second!.endsAt).toBeCloseTo(0.3, 6);
  });

  it('halves the pauses while more than 2.5 s of speech is waiting', async () => {
    const { bus, context } = await unlocked();
    bus.enqueue(chunk('a', 0, 3));
    bus.enqueue(chunk('a', 1, 1));
    bus.enqueue(chunk('b', 0, 1));
    await tick();
    const [first, second, third] = context.sources;
    expect(second!.startedAt! - first!.endsAt).toBeCloseTo(0.11, 6);
    expect(third!.startedAt! - second!.endsAt).toBeCloseTo(0.15, 6);

    // Once the backlog has been played down, the pauses are whole again.
    context.advance(3);
    bus.enqueue(chunk('b', 1, 1));
    await tick();
    expect(context.sources[3]!.startedAt! - third!.endsAt).toBeCloseTo(0.22, 6);
  });

  it('keeps the pause when the next sentence arrives just after the previous one ended', async () => {
    const { bus, context } = await unlocked();
    bus.enqueue(chunk('a', 0, 1));
    await tick();
    const first = context.sources[0]!;
    context.advance(first.endsAt + 0.05);
    bus.enqueue(chunk('a', 1, 1));
    await tick();
    expect(context.sources[1]!.startedAt! - first.endsAt).toBeCloseTo(0.22, 6);

    // After a long silence there is nothing to keep a distance from.
    context.advance(30);
    bus.enqueue(chunk('b', 0, 1));
    await tick();
    expect(context.sources[2]!.startedAt).toBeCloseTo(context.currentTime + LEAD, 6);
  });
});

describe('OutputBus: switching the output device', () => {
  it('keeps everything that is queued and never reports an interruption', async () => {
    const { bus, context, blocked, states } = await unlocked();
    bus.enqueue(chunk('a', 0, 4));
    bus.enqueue(chunk('a', 1, 4));
    bus.enqueue(chunk('a', 2, 4));
    await tick();
    context.advance(1);
    const queueBefore = bus.queueMs;
    const playingDuringSwitch: boolean[] = [];
    context.addEventListener('statechange', () => playingDuringSwitch.push(bus.playing));

    const switching = bus.setSink('phones-id');
    await tick();
    expect(await switching).toBe(true);

    expect(context.sinkId).toBe('phones-id');
    expect(context.state).toBe('running');
    expect(context.live).toHaveLength(3);
    expect(bus.queueMs).toBe(queueBefore);
    expect(blocked).toEqual([]);
    // The context reported "suspended" and "running"; the bus never looked idle (which would
    // reopen the microphone gate in the middle of the translated speech).
    expect(playingDuringSwitch).toEqual([true, true]);
    expect(states.filter((state) => state.playing).length).toBeGreaterThan(0);
    expect(states.at(-1)!.playing).toBe(true);
    // The browser was not asked to resume: the stop was ours.
    expect(context.resumeCalls).toBe(0);
  });

  it('does not mistake the first device selection of a context that is just starting for a failure', async () => {
    // A new context reports "suspended", starts, and is stopped again for a moment by the
    // selection of its device; the promise resolves before it reports "running" once more.
    env.startSuspended = true;
    vi.spyOn(FakeAudioContext.prototype, 'setSinkId').mockImplementation(async function (
      this: FakeAudioContext,
      id: string,
    ) {
      await Promise.resolve();
      if (this.state === 'suspended') this.become('running');
      await Promise.resolve();
      this.become('suspended');
      await Promise.resolve();
      this.sinkId = id;
      setTimeout(() => this.become('running'), 3);
    });
    const { bus, blocked } = setup();
    await bus.setSink('phones-id');
    const unlocking = bus.unlock();
    await tick();
    await unlocking;
    const context = FakeAudioContext.instances[0]!;
    expect(context.sinkId).toBe('phones-id');
    expect(context.state).toBe('running');
    expect(blocked).toEqual([]);
  });

  it('plays speech that arrives during the switch', async () => {
    const { bus, context } = await unlocked();
    const switching = bus.setSink('phones-id');
    bus.enqueue(chunk('a', 0, 2));
    await tick();
    await switching;
    expect(context.live).toHaveLength(1);
    expect(bus.queueMs).toBeGreaterThan(1_900);
  });

  it('answers false for a device the browser refuses, and keeps playing where it was', async () => {
    const { bus, context, blocked } = await unlocked();
    bus.enqueue(chunk('a', 0, 4));
    await tick();
    const switching = bus.setSink('no-such-device');
    await tick();
    expect(await switching).toBe(false);
    expect(context.live).toHaveLength(1);
    expect(blocked).toEqual([]);
  });

  it('reports a device that never starts playing after the switch', async () => {
    const { bus, context, blocked } = await unlocked();
    bus.enqueue(chunk('a', 0, 4));
    await tick();
    context.dead = 'ignores';
    const switching = bus.setSink('phones-id');
    await tick(600);
    await switching;
    await tick(600);
    expect(blocked).toEqual([true]);
    expect(context.live).toHaveLength(0);
    expect(bus.queueMs).toBe(0);
  });
});

describe('OutputBus: the output device fails', () => {
  it('resumes a context the browser suspended and keeps what was queued', async () => {
    const { bus, context, blocked } = await unlocked();
    bus.enqueue(chunk('a', 0, 4));
    bus.enqueue(chunk('a', 1, 4));
    await tick();
    const queueBefore = bus.queueMs;

    context.fail();
    await tick();

    expect(context.resumeCalls).toBe(1);
    expect(context.state).toBe('running');
    expect(context.live).toHaveLength(2);
    expect(bus.queueMs).toBe(queueBefore);
    expect(blocked).toEqual([]);
  });

  for (const dead of ['ignores', 'hangs', 'rejects'] as const) {
    it(`gives up the queue and says so when resume() ${dead} (device gone for good)`, async () => {
      const { bus, context, blocked, states } = await unlocked();
      bus.enqueue(chunk('a', 0, 4));
      bus.enqueue(chunk('a', 1, 4));
      await tick();
      expect(bus.playing).toBe(true);

      context.fail(dead);
      await tick(GIVEN_UP_MS);

      expect(blocked).toEqual([true]);
      expect(context.live).toHaveLength(0);
      expect(bus.playing).toBe(false);
      expect(bus.queueMs).toBe(0);
      expect(states.at(-1)).toEqual({ playing: false, queueMs: 0 });

      // Ten minutes of further speech: none of it is scheduled on the clock that stands still.
      const resumeCalls = context.resumeCalls;
      for (let i = 0; i < 120; i++) bus.enqueue(chunk(`later-${i}`, 0, 5));
      await tick(600);
      expect(context.sources).toHaveLength(2);
      expect(bus.queueMs).toBe(0);
      expect(blocked).toEqual([true]);
      // Nor does each chunk wait for another attempt to resume: once the device is back,
      // such a backlog would be spoken long after it was said.
      expect(context.resumeCalls).toBe(resumeCalls);
    });
  }

  it('does not keep the caller of unlock() waiting on a device that does not answer', async () => {
    const { bus, context, blocked } = await unlocked();
    context.fail('hangs');
    await tick(GIVEN_UP_MS);
    let returned = false;
    void bus.unlock().then(() => {
      returned = true;
    });
    await tick(GIVEN_UP_MS);
    expect(returned).toBe(true);
    expect(blocked).toEqual([true]);
  });

  it('comes back when unlock() is called after the device works again', async () => {
    const { bus, context, blocked } = await unlocked();
    bus.enqueue(chunk('a', 0, 4));
    await tick();
    context.fail('ignores');
    await tick(600);
    expect(blocked).toEqual([true]);

    context.revive();
    await bus.unlock();
    expect(blocked).toEqual([true, false]);
    expect(context.state).toBe('running');

    bus.enqueue(chunk('b', 0, 2));
    await tick();
    expect(context.live).toHaveLength(1);
    expect(bus.playing).toBe(true);
  });

  it('comes back when a device is selected that plays', async () => {
    const { bus, context, blocked } = await unlocked();
    context.fail('ignores');
    await tick(600);
    expect(blocked).toEqual([true]);

    // The owner falls back to the default device, and this one renders.
    context.revive();
    const switching = bus.setSink('');
    await tick();
    expect(await switching).toBe(true);
    expect(blocked).toEqual([true, false]);
  });

  it('notices when the browser restarts the context by itself', async () => {
    const { context, blocked } = await unlocked();
    context.fail('ignores');
    await tick(600);
    context.revive();
    await context.resume(); // stands for Chrome resuming once the driver is back
    expect(blocked).toEqual([true, false]);
  });

  it('builds a new context on the configured device when the old one was closed', async () => {
    const { bus, context, blocked } = await unlocked();
    const stream = fakeStream('original voice');
    bus.setPassthrough(stream);
    const switching = bus.setSink('phones-id');
    await tick();
    await switching;
    bus.enqueue(chunk('a', 0, 4));
    await tick();

    await context.close();
    await tick();
    expect(blocked).toEqual([true]);
    expect(bus.queueMs).toBe(0);

    const unlocking = bus.unlock();
    await tick();
    await unlocking;
    const rebuilt = FakeAudioContext.instances[1]!;
    expect(rebuilt).not.toBe(context);
    expect(rebuilt.sinkId).toBe('phones-id');
    expect(rebuilt.streamSources).toHaveLength(1);
    expect(blocked).toEqual([true, false]);

    bus.enqueue(chunk('b', 0, 2));
    await tick();
    expect(rebuilt.live).toHaveLength(1);
    // The new clock starts at zero: nothing of the old queue is carried over.
    expect(rebuilt.live[0]!.startedAt).toBeCloseTo(LEAD, 6);
  });
});

describe('OutputBus: the end of the speech, as the echo guard sees it', () => {
  /** A sentence as the voice service sends it, played to its last sample by the clock of the context. */
  async function spoken(outputLatency: number) {
    const made = await unlocked();
    made.context.outputLatency = outputLatency;
    made.bus.enqueue(chunk('a', 0, 2, 0.2, 1.2));
    await microtasks();
    const source = made.context.sources[0]!;
    made.context.advance(source.endsAt);
    expect(source.ended).toBe(true);
    return { ...made, source };
  }

  it.each([
    ['a wired device', 0.04, 40],
    ['a Bluetooth loudspeaker', 0.2, 200],
    ['a device that reports no latency', Number.NaN, 0],
    ['a device that reports nonsense', 30, 500],
  ])('counts as playing until the last sample has left %s', async (_device, latency, expectedMs) => {
    const { context, states } = await spoken(latency);
    // No timer fires here: the moment has to be found by the audio clock alone.
    let heldMs = 0;
    while (states.at(-1)!.playing && heldMs < 2_000) {
      context.advance(0.01);
      heldMs += 10;
    }
    expect(heldMs).toBeGreaterThanOrEqual(expectedMs);
    expect(heldMs).toBeLessThanOrEqual(expectedMs + 10);
    expect(states.at(-1)).toEqual({ playing: false, queueMs: 0 });
  });

  it('does not report an end while the next sentence follows within that moment', async () => {
    const { bus, context, states } = await spoken(0.2);
    context.advance(0.05);
    const from = states.length;
    bus.enqueue(chunk('a', 1, 1));
    await microtasks();
    // The moment the first sentence would have left the device passes.
    context.advance(0.3);
    expect(states.slice(from).every((state) => state.playing)).toBe(true);

    const second = context.sources[1]!;
    context.advance(second.endsAt - context.currentTime + 0.25);
    expect(states.at(-1)).toEqual({ playing: false, queueMs: 0 });
  });

  it('ends at once with "skip to live"', async () => {
    const { bus, context, states } = await spoken(0.2);
    expect(states.at(-1)!.playing).toBe(true);
    bus.flush();
    expect(states.at(-1)).toEqual({ playing: false, queueMs: 0 });
    expect(context.marks.every((mark) => mark.stopped)).toBe(true);
  });
});

describe('OutputBus: the device stops in a hidden window, where timers do not fire', () => {
  it('says at once that nothing is heard, before it is known whether the device comes back', async () => {
    const { bus, context, blocked, states } = await unlocked();
    bus.enqueue(chunk('a', 0, 4));
    await microtasks();
    expect(states.at(-1)!.playing).toBe(true);

    context.fail('hangs');
    expect(states.at(-1)!.playing).toBe(false);
    expect(blocked).toEqual([]);
  });

  it('gives the device up when the next speech arrives after the wait is over', async () => {
    const clock = wallClock();
    const { bus, context, blocked, states } = await unlocked();
    bus.enqueue(chunk('a', 0, 4));
    await microtasks();
    context.fail('hangs');

    // Within the wait: held, neither played nor given up.
    clock.advance(1_000);
    bus.enqueue(chunk('b', 0, 2));
    await microtasks();
    expect(blocked).toEqual([]);
    expect(context.sources).toHaveLength(1);

    clock.advance(1_100);
    bus.enqueue(chunk('b', 1, 2));
    await microtasks();
    expect(blocked).toEqual([true]);
    expect(context.live).toHaveLength(0);
    expect(context.sources).toHaveLength(1);
    expect(bus.queueMs).toBe(0);
    expect(states.at(-1)).toEqual({ playing: false, queueMs: 0 });

    // What arrives from now on is dropped without another wait.
    const resumeCalls = context.resumeCalls;
    bus.enqueue(chunk('c', 0, 2));
    await microtasks();
    expect(context.sources).toHaveLength(1);
    expect(context.resumeCalls).toBe(resumeCalls);
  });

  for (const dead of ['ignores', 'rejects'] as const) {
    it(`gives the device up at once when resume() ${dead}`, async () => {
      const { bus, context, blocked } = await unlocked();
      bus.enqueue(chunk('a', 0, 4));
      await microtasks();
      context.fail(dead);
      await microtasks();
      expect(blocked).toEqual([true]);
      expect(context.live).toHaveLength(0);
    });
  }

  it('speaks nothing late when the device comes back after the wait was over', async () => {
    const clock = wallClock();
    const { bus, context, blocked, starts } = await unlocked();
    bus.enqueue(chunk('a', 0, 4));
    bus.enqueue(chunk('a', 1, 4));
    await microtasks();
    context.advance(1);
    context.fail('hangs');

    clock.advance(100);
    bus.enqueue(chunk('b', 0, 2));
    await microtasks();

    // Five seconds later the driver is back. No timer has fired and no speech has arrived.
    clock.advance(5_000);
    context.revive();
    context.become('running');
    await microtasks();
    // Neither the rest of "a" nor the held "b" is spoken five seconds after it was due.
    expect(context.live).toHaveLength(0);
    expect(starts.map((start) => start.id)).toEqual(['a']);
    expect(blocked).toEqual([]);

    // The bus plays what is said from now on.
    bus.enqueue(chunk('c', 0, 2));
    await microtasks();
    expect(context.live).toHaveLength(1);
    expect(context.live[0]!.startedAt).toBeCloseTo(context.currentTime + LEAD, 6);
  });

  it('drops speech that waited more than three seconds for a device switch, and plays the rest', async () => {
    const clock = wallClock();
    const { bus, context, starts } = await unlocked();
    let finishSwitch: () => void = () => undefined;
    vi.spyOn(context, 'setSinkId').mockImplementation(
      (id: string) =>
        new Promise<void>((resolve) => {
          finishSwitch = () => {
            context.sinkId = id;
            resolve();
          };
        }),
    );

    const switching = bus.setSink('phones-id');
    bus.enqueue(chunk('old', 0, 2));
    clock.advance(2_000);
    bus.enqueue(chunk('recent', 0, 2));
    clock.advance(1_500);
    finishSwitch();
    await microtasks();
    expect(await switching).toBe(true);

    expect(starts.map((start) => start.id)).toEqual(['recent']);
    expect(context.live).toHaveLength(1);
  });
});

describe('OutputBus: a device that is slow to start', () => {
  it('waits two seconds for a resume() that has not answered, and plays what arrived meanwhile', async () => {
    const { bus, context, blocked } = await unlocked();
    bus.enqueue(chunk('a', 0, 4));
    await tick();
    // A Bluetooth headset changes its profile because the microphone opened.
    context.fail('hangs');
    await tick(700);
    expect(blocked).toEqual([]);
    bus.enqueue(chunk('a', 1, 2));
    await tick(800);
    expect(blocked).toEqual([]);
    expect(context.sources).toHaveLength(1);

    context.revive();
    context.become('running');
    await tick();
    expect(blocked).toEqual([]);
    expect(context.live).toHaveLength(2);
    expect(bus.playing).toBe(true);
  });

  it('holds speech that arrives while a click is starting a blocked bus', async () => {
    const { bus, context, blocked } = await unlocked();
    context.fail('hangs');
    await tick(GIVEN_UP_MS);
    expect(blocked).toEqual([true]);

    // "Resume audio": the headset needs a second to wake up.
    const unlocking = bus.unlock();
    bus.enqueue(chunk('a', 0, 2));
    await tick(1_000);
    expect(context.sources).toHaveLength(0);
    context.revive();
    context.become('running');
    await tick();
    await unlocking;
    expect(blocked).toEqual([true, false]);
    expect(context.live).toHaveLength(1);
  });

  it('drops that speech when the click does not start the bus either', async () => {
    const { bus, context, blocked } = await unlocked();
    context.fail('hangs');
    await tick(GIVEN_UP_MS);

    const unlocking = bus.unlock();
    bus.enqueue(chunk('a', 0, 2));
    await tick(GIVEN_UP_MS);
    await unlocking;
    expect(blocked).toEqual([true]);

    // Not kept for whenever the device returns.
    context.revive();
    await bus.unlock();
    await tick();
    expect(blocked).toEqual([true, false]);
    expect(context.sources).toHaveLength(0);
  });
});

describe('OutputBus: audio that was never allowed to start', () => {
  it('reports it instead of queueing speech nobody hears, and starts with the first click', async () => {
    env.autoplayBlocked = true;
    const { bus, blocked } = setup();
    bus.enqueue(chunk('a', 0, 3));
    bus.enqueue(chunk('a', 1, 3));
    await tick(GIVEN_UP_MS);
    const context = FakeAudioContext.instances[0]!;
    expect(context.state).toBe('suspended');
    expect(context.sources).toHaveLength(0);
    expect(bus.queueMs).toBe(0);
    expect(blocked).toEqual([true]);

    context.revive(); // a click makes resume() work
    await bus.unlock();
    expect(blocked).toEqual([true, false]);
    bus.enqueue(chunk('b', 0, 2));
    await tick();
    expect(context.live).toHaveLength(1);
  });
});

describe('OutputBus: skip to live', () => {
  it('stops and discards everything, including chunks still being decoded', async () => {
    const { bus, context, states } = await unlocked();
    bus.enqueue(chunk('a', 0, 4));
    await tick();
    bus.enqueue(chunk('a', 1, 4));
    bus.flush();
    await tick();
    expect(context.live).toHaveLength(0);
    expect(context.sources).toHaveLength(1);
    expect(states.at(-1)).toEqual({ playing: false, queueMs: 0 });
  });

  it('treats whatever is heard next as a new start, even from the same utterance', async () => {
    const { bus, context, starts } = await unlocked();
    bus.enqueue(chunk('a', 0, 4));
    await tick();
    bus.flush();
    context.advance(1);
    bus.enqueue(chunk('a', 1, 2));
    await tick();
    expect(starts.map((start) => start.id)).toEqual(['a', 'a']);
    expect(context.sources[1]!.startedAt).toBeCloseTo(context.currentTime + LEAD, 6);
  });
});

describe('OutputBus: the live voice, a stream of raw audio', () => {
  it('plays the pieces one after the other without a gap, a tenth of a second ahead of the clock', async () => {
    const { bus, context } = await unlocked();
    context.advance(3);
    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    bus.streamPcm(voice(0.5), LIVE_VOICE_RATE);
    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    await microtasks();
    const [first, second, third] = context.pieces;
    expect(first!.startedAt).toBeCloseTo(3 + STREAM_LEAD, 6);
    expect(second!.startedAt).toBeCloseTo(first!.endsAt, 6);
    expect(third!.startedAt).toBeCloseTo(second!.endsAt, 6);
    // At the stream's own rate, whole, and as loud as it was sent.
    expect(first!.buffer!.sampleRate).toBe(LIVE_VOICE_RATE);
    expect(first!.duration).toBeCloseTo(0.25, 6);
    expect(second!.duration).toBeCloseTo(0.5, 6);
    expect(first!.peak).toBeCloseTo(0.25, 3);
    // Nothing of it went to the decoder.
    expect(context.sources).toHaveLength(0);
  });

  it('starts ahead of the clock again when the next piece comes after the last one has ended', async () => {
    const { bus, context } = await unlocked();
    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    await microtasks();
    // The next piece is late: the network held it back.
    context.advance(0.5);
    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    await microtasks();
    expect(context.pieces[1]!.startedAt).toBeCloseTo(0.5 + STREAM_LEAD, 6);
  });

  it('counts as playing from the first audible piece until that has left the device', async () => {
    const { bus, context, states } = await unlocked();
    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    await microtasks();
    expect(bus.playing).toBe(true);
    expect(states.at(-1)).toEqual({ playing: true, queueMs: 350 });

    context.advance(context.pieces[0]!.endsAt);
    // No timer fires here: the moment has to be found by the audio clock alone.
    let heldMs = 0;
    while (states.at(-1)!.playing && heldMs < 2_000) {
      context.advance(0.01);
      heldMs += 10;
    }
    // The output latency of the fake device.
    expect(heldMs).toBeGreaterThanOrEqual(40);
    expect(heldMs).toBeLessThanOrEqual(50);
    expect(states.at(-1)).toEqual({ playing: false, queueMs: 0 });
  });

  it('does not count the silence between two sentences as speech', async () => {
    const { bus, context, states } = await unlocked();
    // The pieces arrive as the model sends them: a quarter of a second each, one every quarter.
    const arrive = async (pcm: Int16Array) => {
      bus.streamPcm(pcm, LIVE_VOICE_RATE);
      await microtasks();
      context.advance(0.25);
    };
    await arrive(hush());
    await arrive(hush());
    // Played for its length, so that a pause stays as long as it was, but nothing is "playing".
    expect(context.pieces).toHaveLength(2);
    expect(bus.playing).toBe(false);
    expect(bus.queueMs).toBe(0);
    expect(states.every((state) => !state.playing)).toBe(true);

    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    await microtasks();
    const spoken = context.pieces[2]!;
    expect(spoken.startedAt).toBeCloseTo(STREAM_LEAD + 0.5, 6);
    expect(bus.playing).toBe(true);
    context.advance(0.2);
    bus.streamPcm(hush(), LIVE_VOICE_RATE);
    await microtasks();
    expect(context.pieces).toHaveLength(4);
    // The queue ends with the voice, not with the silence after it.
    expect(bus.queueMs).toBe(Math.round((spoken.endsAt - context.currentTime) * 1000));

    // The echo guard hears the end when the voice has left the device, although silence is
    // still being played.
    context.advance(spoken.endsAt - context.currentTime);
    expect(states.at(-1)!.playing).toBe(true);
    let heldMs = 0;
    while (states.at(-1)!.playing && heldMs < 2_000) {
      context.advance(0.01);
      heldMs += 10;
    }
    expect(heldMs).toBeLessThanOrEqual(50);
    expect(context.streaming.length).toBeGreaterThan(0);
  });

  it('judges a piece by its level: a whisper of noise is not a voice', async () => {
    const { bus } = await unlocked();
    bus.streamPcm(livePcm(0.25, 0.008), LIVE_VOICE_RATE);
    await microtasks();
    expect(bus.playing).toBe(false);
    bus.streamPcm(livePcm(0.25, 0.012), LIVE_VOICE_RATE);
    await microtasks();
    expect(bus.playing).toBe(true);
  });

  it('says when the voice starts after it had been quiet, and when that will be heard', async () => {
    const { bus, context, streamStarts } = await unlocked();
    bus.streamPcm(hush(), LIVE_VOICE_RATE);
    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    const scheduledAt = Date.now();
    await microtasks();
    // Once for the sentence, not once per piece: after the silence, the lead and the device's latency.
    expect(streamStarts).toHaveLength(1);
    expect(streamStarts[0]! - scheduledAt).toBeCloseTo((STREAM_LEAD + 0.25 + 0.04) * 1000, 3);

    // The next sentence follows after a pause.
    context.advance(0.5);
    bus.streamPcm(hush(), LIVE_VOICE_RATE);
    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    await microtasks();
    expect(streamStarts).toHaveLength(2);
    const fromNow = context.pieces[4]!.startedAt! - context.currentTime;
    expect(streamStarts[1]! - scheduledAt).toBeCloseTo((fromNow + 0.04) * 1000, 3);
  });

  it('does not take a piece that arrived a moment late for a new start', async () => {
    const { bus, context, streamStarts } = await unlocked();
    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    await microtasks();
    context.advance(0.3);
    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    await microtasks();
    // It starts 50 ms after the first one ended: a hiccup, not a pause.
    expect(context.pieces[1]!.startedAt! - context.pieces[0]!.endsAt).toBeCloseTo(0.05, 6);
    expect(streamStarts).toHaveLength(1);
  });

  it('stops and forgets the stream with "skip to live"', async () => {
    const { bus, context, states } = await unlocked();
    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    bus.streamPcm(hush(), LIVE_VOICE_RATE);
    await microtasks();
    // A piece that has arrived but is not scheduled yet goes as well.
    bus.streamPcm(voice(1), LIVE_VOICE_RATE);
    bus.flush();
    await microtasks();
    expect(context.pieces).toHaveLength(2);
    expect(context.pieces.every((piece) => piece.stopped)).toBe(true);
    expect(states.at(-1)).toEqual({ playing: false, queueMs: 0 });

    // What the model says from now on starts ahead of the clock, not behind what was dropped.
    context.advance(0.2);
    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    await microtasks();
    expect(context.pieces[2]!.startedAt).toBeCloseTo(0.2 + STREAM_LEAD, 6);
    expect(bus.playing).toBe(true);
  });

  it('lets a sentence wait for the live voice, and the live voice for a sentence', async () => {
    const { bus, context } = await unlocked();
    bus.streamPcm(voice(1), LIVE_VOICE_RATE);
    await microtasks();
    bus.enqueue(chunk('a', 0, 1));
    await tick();
    const sentence = context.sources[0]!;
    expect(sentence.startedAt).toBeCloseTo(context.pieces[0]!.endsAt + 0.3, 6);

    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    await microtasks();
    expect(context.pieces[1]!.startedAt).toBeCloseTo(sentence.endsAt + 0.22, 6);
    // One queue for the listener: its length is all of it.
    expect(bus.queueMs).toBe(Math.round(context.pieces[1]!.endsAt * 1000));
  });

  it('leaves the pauses out while the voice is running late', async () => {
    const { bus, context } = await unlocked();
    // A second of voice arrives at once after the network had stalled.
    for (let i = 0; i < 4; i++) bus.streamPcm(voice(), LIVE_VOICE_RATE);
    bus.streamPcm(hush(), LIVE_VOICE_RATE);
    bus.streamPcm(hush(), LIVE_VOICE_RATE);
    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    await microtasks();
    expect(context.pieces).toHaveLength(5);
    expect(context.pieces[4]!.startedAt).toBeCloseTo(context.pieces[3]!.endsAt, 6);

    // Back in step with the clock, a pause is a pause again.
    context.advance(context.pieces[4]!.endsAt - 0.1);
    bus.streamPcm(hush(), LIVE_VOICE_RATE);
    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    await microtasks();
    expect(context.pieces).toHaveLength(7);
    expect(context.pieces[6]!.startedAt! - context.pieces[4]!.endsAt).toBeCloseTo(0.25, 6);
  });

  it('builds the audio graph for the first piece when nothing was played before', async () => {
    const { bus } = setup();
    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    await tick();
    expect(FakeAudioContext.instances[0]!.streaming).toHaveLength(1);
    expect(bus.playing).toBe(true);
  });

  it('plays what arrives during a device switch, on the new device', async () => {
    const { bus, context } = await unlocked();
    const switching = bus.setSink('phones-id');
    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    await tick();
    await switching;
    expect(context.sinkId).toBe('phones-id');
    expect(context.streaming).toHaveLength(1);
  });

  it('gives the stream up with the device, and drops what arrives while nothing can be heard', async () => {
    const { bus, context, blocked, states } = await unlocked();
    bus.streamPcm(voice(4), LIVE_VOICE_RATE);
    await tick();
    expect(bus.playing).toBe(true);

    context.fail('ignores');
    await tick(600);
    expect(blocked).toEqual([true]);
    expect(context.streaming).toHaveLength(0);
    expect(states.at(-1)).toEqual({ playing: false, queueMs: 0 });

    for (let i = 0; i < 40; i++) bus.streamPcm(voice(), LIVE_VOICE_RATE);
    await tick(600);
    expect(context.pieces).toHaveLength(1);
    expect(bus.queueMs).toBe(0);

    // The device is back: the voice goes on from what is said now.
    context.revive();
    await bus.unlock();
    bus.streamPcm(voice(), LIVE_VOICE_RATE);
    await tick();
    expect(context.streaming).toHaveLength(1);
    expect(context.streaming[0]!.startedAt).toBeCloseTo(context.currentTime + STREAM_LEAD, 6);
  });

  it('ignores a piece without samples', async () => {
    const { bus, context } = await unlocked();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    bus.streamPcm(new Int16Array(0), LIVE_VOICE_RATE);
    bus.streamPcm(voice(), 0);
    await microtasks();
    expect(context.pieces).toHaveLength(0);
    expect(warn).not.toHaveBeenCalled();
  });
});
