import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * The audio worklet that turns pieces of 16-bit sound into a steady stream. It is a plain
 * script for the audio thread, so it is run here the way the browser runs it: with the
 * worklet globals handed in.
 */

const SAMPLE_RATE = 48_000;
const CUSHION = Math.round(0.08 * SAMPLE_RATE);
const MOST = Math.round(0.5 * SAMPLE_RATE);
const RING = 2 * SAMPLE_RATE;
const BLOCK = 128;

interface Processor {
  port: { onmessage: ((event: { data: unknown }) => void) | null };
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

function loadProcessor(): Processor {
  const source = readFileSync(resolve(__dirname, '../../public/worklets/pcm-source.js'), 'utf8');
  let registered: (new () => Processor) | undefined;
  class AudioWorkletProcessor {
    port = { onmessage: null };
  }
  new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', source)(
    AudioWorkletProcessor,
    (_name: string, processor: new () => Processor) => {
      registered = processor;
    },
    SAMPLE_RATE,
  );
  const processor = new registered!();
  return processor;
}

/** A processor with a sound port connected, and the function the app feeds sound with. */
function connected() {
  const processor = loadProcessor();
  const feed: { onmessage: ((message: { data: unknown }) => void) | null } = { onmessage: null };
  processor.port.onmessage?.({ data: { feed } });
  const push = (samples: ArrayLike<number>) => {
    const pcm = Int16Array.from(samples);
    feed.onmessage?.({ data: pcm.buffer });
  };
  const pull = (): Float32Array => {
    // The browser hands the processor a zeroed block.
    const out = new Float32Array(BLOCK);
    processor.process([], [[out]]);
    return out;
  };
  return { processor, feed, push, pull };
}

function counting(length: number): number[] {
  return Array.from({ length }, (_, i) => i + 1);
}

describe('the program sound worklet', () => {
  it('registers itself under the name the page asks for', () => {
    let name = '';
    class Base {
      port = { onmessage: null };
    }
    const source = readFileSync(resolve(__dirname, '../../public/worklets/pcm-source.js'), 'utf8');
    new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', source)(
      Base,
      (registeredName: string) => {
        name = registeredName;
      },
      SAMPLE_RATE,
    );
    expect(name).toBe('tarjuman-pcm-source');
  });

  it('plays silence until the cushion is filled', () => {
    const { push, pull } = connected();
    push(counting(CUSHION - 1).map(() => 16384));
    expect([...pull()].every((sample) => sample === 0)).toBe(true);
  });

  it('plays the samples in order, scaled to the range of one, once the cushion is there', () => {
    const { push, pull } = connected();
    push(counting(CUSHION).map((n) => n));
    const block = pull();
    expect(block[0]).toBe(1 / 32768);
    expect(block[1]).toBe(2 / 32768);
    expect(block[BLOCK - 1]).toBe(BLOCK / 32768);
    expect(pull()[0]).toBe((BLOCK + 1) / 32768);
  });

  it('turns the extremes of 16-bit sound into -1 and just under 1', () => {
    const { push, pull } = connected();
    const samples = new Array<number>(CUSHION).fill(0);
    samples[0] = -32768;
    samples[1] = 32767;
    push(samples);
    const block = pull();
    expect(block[0]).toBe(-1);
    expect(block[1]).toBeCloseTo(1, 4);
    expect(block[1]).toBeLessThan(1);
  });

  it('gives silence for the rest of the block when it runs dry', () => {
    const { push, pull } = connected();
    push(new Array<number>(CUSHION + 10).fill(1000));
    for (let i = 0; i < CUSHION / BLOCK; i++) pull();
    const last = pull();
    expect([...last.slice(0, 10)].every((sample) => sample === 1000 / 32768)).toBe(true);
    expect([...last.slice(10)].every((sample) => sample === 0)).toBe(true);
  });

  it('needs a new cushion before it plays again after running dry', () => {
    const { push, pull } = connected();
    push(new Array<number>(CUSHION + 10).fill(1000));
    for (let i = 0; i <= CUSHION / BLOCK; i++) pull();
    push(new Array<number>(CUSHION - 1).fill(1000));
    expect([...pull()].every((sample) => sample === 0)).toBe(true);
    push([1000]);
    expect(pull()[0]).toBe(1000 / 32768);
  });

  it('skips ahead when more than half a second is waiting, so that only the cushion remains', () => {
    const { push, pull, processor } = connected();
    const total = MOST + 1000;
    push(Array.from({ length: total }, (_, i) => (i % 30000) + 1));
    const first = pull();
    // The oldest samples are gone: playing starts (total - CUSHION) samples in.
    expect(first[0]).toBe((((total - CUSHION) % 30000) + 1) / 32768);
    expect((processor as unknown as { waiting: number }).waiting).toBe(CUSHION - BLOCK);
  });

  it('keeps the newest samples when a piece does not fit next to what is waiting', () => {
    const { push, pull, processor } = connected();
    push(new Array<number>(20_000).fill(100));
    const piece = 80_000;
    push(Array.from({ length: piece }, (_, i) => (i % 30000) + 1));
    // Only the newest half second of the piece is kept, none of the old samples.
    expect((processor as unknown as { waiting: number }).waiting).toBe(MOST);
    expect(pull()[0]).toBe((((piece - MOST) % 30000) + 1) / 32768);
  });

  it('does not throw for one piece larger than the ring, and keeps its newest part', () => {
    const { push, pull, processor } = connected();
    const piece = RING + 5000;
    expect(() => push(Array.from({ length: piece }, (_, i) => (i % 30000) + 1))).not.toThrow();
    expect((processor as unknown as { waiting: number }).waiting).toBe(MOST);
    expect(pull()[0]).toBe((((piece - MOST) % 30000) + 1) / 32768);
  });

  it('plays a piece that arrives in a ring that has wrapped round', () => {
    const { push, pull } = connected();
    // Many small pieces move the read position round the ring several times.
    let next = 1;
    for (let round = 0; round < 40; round++) {
      push(Array.from({ length: 3000 }, () => (next++ % 30000) + 1));
      for (let i = 0; i < 23; i++) pull();
    }
    push([5, 6]);
    expect([...pull()].some((sample) => sample !== 0)).toBe(true);
  });

  it('ignores a message that is not an ArrayBuffer', () => {
    const { feed, pull } = connected();
    feed.onmessage?.({ data: 'hello' });
    feed.onmessage?.({ data: new Int16Array(CUSHION) });
    feed.onmessage?.({ data: null });
    expect([...pull()].every((sample) => sample === 0)).toBe(true);
  });

  it('ignores a first message that carries no port', () => {
    const processor = loadProcessor();
    expect(() => processor.port.onmessage?.({ data: null })).not.toThrow();
    expect(() => processor.port.onmessage?.({ data: {} })).not.toThrow();
  });

  it('keeps asking to be run, also without an output', () => {
    const processor = loadProcessor();
    expect(processor.process([], [])).toBe(true);
    expect(processor.process([], [[new Float32Array(BLOCK)]])).toBe(true);
  });
});
