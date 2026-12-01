import { describe, expect, it } from 'vitest';

import { LiveFeeder, type LiveFeederOptions } from './liveFeeder';

const FRAME_SAMPLES = 512; // 32 ms at 16 kHz
const FRAME_MS = 32;
const RATE = 16_000;

interface Sent {
  pcm: Int16Array;
  speech: boolean;
}

function harness(overrides: Partial<LiveFeederOptions> = {}) {
  const sent: Sent[] = [];
  const feeder = new LiveFeeder({
    sampleRate: RATE,
    leadMs: 320,
    tailMs: 2_500,
    batchMs: 100,
    send: (pcm, speech) => sent.push({ pcm, speech }),
    ...overrides,
  });
  let counter = 0;
  /**
   * Feed `frames` frames. Each is filled with its own number (1, 2, 3, ...) in 16-bit units,
   * so what was sent can be read back sample by sample.
   */
  const feed = (frames: number, speaking: boolean, ignored = false) => {
    for (let i = 0; i < frames; i++) {
      feeder.push(new Float32Array(FRAME_SAMPLES).fill(++counter / 0x7fff), speaking, ignored);
    }
  };
  /** Everything sent so far, as one run of samples per flag change. */
  const runs = () => {
    const out: { speech: boolean; samples: number[] }[] = [];
    for (const piece of sent) {
      const last = out.at(-1);
      if (last && last.speech === piece.speech) last.samples.push(...piece.pcm);
      else out.push({ speech: piece.speech, samples: [...piece.pcm] });
    }
    return out;
  };
  /** The numbers of the frames in a run of samples, and that each frame is whole. */
  const framesOf = (samples: number[]) => {
    const frames: number[] = [];
    for (let i = 0; i < samples.length; i += FRAME_SAMPLES) {
      const frame = samples.slice(i, i + FRAME_SAMPLES);
      expect(new Set(frame).size).toBe(1);
      frames.push(frame[0]!);
    }
    return frames;
  };
  const sentMs = () => (sent.reduce((sum, piece) => sum + piece.pcm.length, 0) / RATE) * 1000;
  return { feeder, sent, feed, runs, framesOf, sentMs };
}

describe('LiveFeeder', () => {
  it('sends nothing while nobody speaks', () => {
    const { sent, feed } = harness();
    feed(300, false);
    expect(sent).toEqual([]);
  });

  it('sends the last 320 ms before the speech, then the speech, then 2.5 s after it', () => {
    const { feed, runs, framesOf } = harness();
    feed(50, false); // frames 1..50
    feed(40, true); // frames 51..90
    feed(200, false); // frames 91..290
    const [lead, speech, tail, ...rest] = runs();
    expect(rest).toEqual([]);

    expect(lead!.speech).toBe(false);
    expect(framesOf(lead!.samples)).toEqual([41, 42, 43, 44, 45, 46, 47, 48, 49, 50]);

    expect(speech!.speech).toBe(true);
    expect(framesOf(speech!.samples)).toEqual(Array.from({ length: 40 }, (_, i) => 51 + i));

    // 2.5 s are 78.1 frames: the frame in which the time runs out is still sent.
    expect(tail!.speech).toBe(false);
    expect(framesOf(tail!.samples)).toEqual(Array.from({ length: 79 }, (_, i) => 91 + i));
  });

  it('sends pieces of 100 ms, and what is left over when the flag changes or the time is up', () => {
    const { sent, feed } = harness();
    feed(20, false);
    feed(10, true);
    // The lead-in (320 ms) went out when the speech began: three whole pieces and the rest.
    expect(sent.slice(0, 4).map((piece) => [piece.pcm.length, piece.speech])).toEqual([
      [1_600, false],
      [1_600, false],
      [1_600, false],
      [320, false],
    ]);
    // The speech so far: 320 ms, of which 20 ms wait for the next frame.
    expect(sent.slice(4).map((piece) => [piece.pcm.length, piece.speech])).toEqual([
      [1_600, true],
      [1_600, true],
      [1_600, true],
    ]);

    // The utterance ends: the 20 ms go out before the first piece of what follows.
    feed(1, false);
    expect(sent.at(-1)!.speech).toBe(true);
    expect(sent.at(-1)!.pcm.length).toBe(320);
    feed(100, false);
    expect(sent.at(-1)!.speech).toBe(false);
    // Whole pieces only until the last one.
    const tail = sent.filter((piece, index) => index > 7 && !piece.speech);
    expect(tail.slice(0, -1).every((piece) => piece.pcm.length === 1_600)).toBe(true);
    expect(tail.reduce((sum, piece) => sum + piece.pcm.length, 0)).toBe(79 * FRAME_SAMPLES);
  });

  it('does not make the end of the tail wait for the next utterance', () => {
    const { feed, sentMs } = harness();
    feed(10, true);
    feed(79, false);
    // Everything that was fed has been sent, although the last piece is not full.
    expect(sentMs()).toBe(89 * FRAME_MS);
    feed(500, false);
    expect(sentMs()).toBe(89 * FRAME_MS);
  });

  it('keeps sending through a pause shorter than the tail, without a second lead-in', () => {
    const { feed, runs, framesOf } = harness();
    feed(20, false); // 1..20
    feed(10, true); // 21..30
    feed(30, false); // 31..60, about a second
    feed(10, true); // 61..70
    feed(100, false); // 71..170
    const flags = runs().map((run) => run.speech);
    expect(flags).toEqual([false, true, false, true, false]);
    const all = runs().flatMap((run) => framesOf(run.samples));
    // Every frame from the lead-in on, once and in order, until the tail of the second utterance ends.
    expect(all).toEqual(Array.from({ length: 149 - 10 }, (_, i) => 11 + i));
  });

  it('sends a shorter lead-in when the next utterance starts right after the tail', () => {
    const { feed, runs, framesOf } = harness();
    feed(10, true); // 1..10
    feed(79, false); // 11..89: the whole tail
    feed(3, false); // 90..92: remembered, not sent
    feed(5, true); // 93..97
    feed(1, false);
    const sentRuns = runs();
    expect(sentRuns.map((run) => run.speech)).toEqual([true, false, true]);
    // The tail and the three frames after it are one run of silence; nothing is sent twice.
    expect(framesOf(sentRuns[1]!.samples)).toEqual(Array.from({ length: 82 }, (_, i) => 11 + i));
    expect(framesOf(sentRuns[2]!.samples)).toEqual([93, 94, 95, 96, 97]);
  });

  it('sends ignored frames as silence of the same length, and not as speech', () => {
    const { feed, runs } = harness();
    feed(5, false, true); // behind the gate: remembered as silence
    feed(5, false); // 6..10
    feed(4, true); // 11..14
    feed(3, true, true); // the gate closes in the middle of the utterance
    feed(2, true); // 18..19
    feed(1, false);
    const sentRuns = runs();
    expect(sentRuns.map((run) => run.speech)).toEqual([false, true, false, true]);
    const [lead, , gated] = sentRuns;
    expect(lead!.samples).toHaveLength(10 * FRAME_SAMPLES);
    expect(lead!.samples.slice(0, 5 * FRAME_SAMPLES).every((sample) => sample === 0)).toBe(true);
    expect(lead!.samples[5 * FRAME_SAMPLES]).toBe(6);
    expect(gated!.samples).toHaveLength(3 * FRAME_SAMPLES);
    expect(gated!.samples.every((sample) => sample === 0)).toBe(true);
  });

  it('sends silence for what the gate hides after an utterance as well', () => {
    const { feed, runs } = harness();
    feed(5, true);
    feed(10, false, true);
    feed(100, false);
    const tail = runs()[1]!;
    expect(tail.speech).toBe(false);
    expect(tail.samples.slice(0, 10 * FRAME_SAMPLES).every((sample) => sample === 0)).toBe(true);
    expect(tail.samples[10 * FRAME_SAMPLES]).toBe(16);
  });

  it('copies the samples it is given', () => {
    const { feeder, sent } = harness({ batchMs: 32 });
    const frame = new Float32Array(FRAME_SAMPLES).fill(0.5);
    feeder.push(frame, true, false);
    frame.fill(-0.5);
    feeder.push(frame, true, false);
    expect(sent[0]!.pcm[0]).toBeGreaterThan(16_000);
    expect(sent[1]!.pcm[0]).toBeLessThan(-16_000);
  });

  it('forgets everything on reset', () => {
    const { feeder, sent, feed, runs, framesOf } = harness();
    feed(20, false); // 1..20
    feed(5, true); // 21..25; 60 ms of it wait in the piece being filled
    const before = sent.length;
    feeder.reset();
    expect(sent).toHaveLength(before);

    // Neither the tail of the old utterance nor its lead-in comes back.
    feed(100, false); // 26..125
    expect(sent).toHaveLength(before);
    sent.length = 0;
    feed(2, true); // 126..127
    feed(1, false);
    const [lead, speech] = runs();
    expect(framesOf(lead!.samples)).toEqual(Array.from({ length: 10 }, (_, i) => 116 + i));
    expect(framesOf(speech!.samples)).toEqual([126, 127]);
  });

  it('starts without a lead-in when it is first fed in the middle of an utterance', () => {
    const { feed, runs } = harness();
    feed(4, true);
    feed(1, false);
    expect(runs()[0]!.speech).toBe(true);
    expect(runs()[0]!.samples).toHaveLength(4 * FRAME_SAMPLES);
  });
});
