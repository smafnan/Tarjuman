import { describe, expect, it } from 'vitest';

import {
  arabicShare,
  chunksOf,
  heardInSourceScript,
  rmsOf,
  virtualClock,
  VoiceTimeline,
} from '../../scripts/bench/lib/live';

const tone = (samples: number, amplitude: number) =>
  new Int16Array(samples).fill(Math.round(amplitude * 32768));

describe('rmsOf', () => {
  it('is 0 for silence and for nothing, and the level for a constant signal', () => {
    expect(rmsOf(new Int16Array(10))).toBe(0);
    expect(rmsOf(new Int16Array(0))).toBe(0);
    expect(rmsOf(tone(100, 0.5))).toBeCloseTo(0.5, 5);
  });
});

describe('chunksOf', () => {
  it('cuts in equal pieces and keeps the short rest', () => {
    const pieces = chunksOf(new Int16Array(250), 100);
    expect(pieces.map((piece) => piece.length)).toEqual([100, 100, 50]);
    expect(chunksOf(new Int16Array(0), 100)).toEqual([]);
  });
});

describe('heardInSourceScript', () => {
  it('wants Urdu to be written in Arabic script', () => {
    expect(arabicShare('ہم کل ملیں گے')).toBeGreaterThan(0.9);
    expect(heardInSourceScript('ur', 'ہم کل ملیں گے')).toBe(true);
    expect(heardInSourceScript('ur', 'We meet tomorrow')).toBe(false);
  });

  it('wants German and English to be in Latin letters', () => {
    expect(heardInSourceScript('de', 'Wir treffen uns morgen')).toBe(true);
    expect(heardInSourceScript('en', 'ہم کل ملیں گے')).toBe(false);
  });

  it('counts a text without letters as not Urdu and not wrong for the others', () => {
    expect(arabicShare('123 !?')).toBe(0);
    expect(heardInSourceScript('ur', '')).toBe(false);
    expect(heardInSourceScript('de', '')).toBe(true);
  });
});

describe('VoiceTimeline', () => {
  it('ignores output at the noise floor', () => {
    const timeline = new VoiceTimeline();
    timeline.audio(tone(2400, 0.005), 24_000, 100);
    expect(timeline.firstVoiceAfter(0)).toBeNull();
    expect(timeline.lastVoiceAfter(0)).toBeNull();
  });

  it('reports the first voice from the start and the last as arrival plus its length', () => {
    const timeline = new VoiceTimeline();
    timeline.audio(tone(2400, 0.1), 24_000, 1_800);
    timeline.audio(tone(4800, 0.1), 24_000, 5_000);
    timeline.audio(new Int16Array(2400), 24_000, 9_000);
    expect(timeline.firstVoiceAfter(1_000)).toBe(800);
    // 5000 ms arrival + 200 ms of audio, against an end of 4000 ms.
    expect(timeline.lastVoiceAfter(4_000)).toBe(1_200);
  });

  it('measures the last word said from the end', () => {
    const timeline = new VoiceTimeline();
    expect(timeline.lastTextAfter(0)).toBeNull();
    timeline.text(3_200);
    timeline.text(4_900);
    expect(timeline.lastTextAfter(4_000)).toBe(900);
  });
});

describe('virtualClock', () => {
  it('moves only forward, and only when waited for', async () => {
    const clock = virtualClock();
    expect(clock.now()).toBe(0);
    await clock.until(300);
    await clock.until(100);
    expect(clock.now()).toBe(300);
  });
});
