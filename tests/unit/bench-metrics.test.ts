import { describe, expect, it } from 'vitest';

import {
  charErrorRate,
  chrfPlusPlus,
  mean,
  median,
  normalizeWords,
  p90,
  wordErrorRate,
} from '../../scripts/bench/lib/metrics';
import { parseWav } from '../../scripts/bench/lib/wav';
import { pcm16ToWav } from '../../src/shared/protocol';
import { wordAccuracy } from '../../src/server/speechCheck';

describe('normalizeWords', () => {
  it('ignores case, punctuation, Urdu marks and Arabic letter variants', () => {
    expect(normalizeWords('Hello, World!')).toEqual(['hello', 'world']);
    expect(normalizeWords('کیا آپ سن سکتے ہیں؟')).toEqual(['کیا', 'آپ', 'سن', 'سکتے', 'ہیں']);
    expect(normalizeWords('كيا')).toEqual(normalizeWords('کیا'));
  });
});

describe('word and character error rate', () => {
  it('is 0 for equal texts, however they are written', () => {
    expect(wordErrorRate('Guten Morgen, Herr Weber.', 'guten morgen herr weber')).toBe(0);
    expect(charErrorRate('Guten Morgen, Herr Weber.', 'guten morgen herr weber')).toBe(0);
  });

  it('counts substitutions, insertions and deletions over the reference words', () => {
    expect(wordErrorRate('the cat sat', 'the dog sat')).toBeCloseTo(1 / 3, 10);
    expect(wordErrorRate('the cat sat', 'the cat sat on the mat')).toBe(1);
    expect(wordErrorRate('the cat sat', 'the sat')).toBeCloseTo(1 / 3, 10);
    expect(wordErrorRate('the cat sat', '')).toBe(1);
  });

  it('handles an empty reference', () => {
    expect(wordErrorRate('', '')).toBe(0);
    expect(wordErrorRate('', 'something')).toBe(1);
  });

  it('computes the character error rate (kitten to sitting is 3 edits over 6 characters)', () => {
    expect(charErrorRate('kitten', 'sitting')).toBeCloseTo(0.5, 10);
  });

  it('agrees with the app speech check, which is 1 minus the word error rate', () => {
    const pairs: Array<[string, string]> = [
      ['we ship the new version next week', 'we ship a new version next'],
      ['ہم اگلے ہفتے نیا ورژن جاری کریں گے', 'ہم اگلے ہفتے ورژن جاری کریں'],
    ];
    for (const [reference, heard] of pairs) {
      expect(1 - wordErrorRate(reference, heard)).toBeCloseTo(wordAccuracy(reference, heard), 10);
    }
  });
});

describe('chrF++', () => {
  it('is 100 for identical texts and 0 for texts with nothing in common', () => {
    expect(chrfPlusPlus('Wir veröffentlichen nächste Woche.', 'Wir veröffentlichen nächste Woche.')).toBe(
      100,
    );
    expect(chrfPlusPlus('abc', 'xyz')).toBe(0);
  });

  it('is 100 for two empty texts and 0 when only one is empty', () => {
    expect(chrfPlusPlus('', '')).toBe(100);
    expect(chrfPlusPlus('abc', '')).toBe(0);
    expect(chrfPlusPlus('', 'abc')).toBe(0);
  });

  it('matches a hand calculation: abcd against abce', () => {
    // Character precision (= recall) by order: 3/4, 2/3, 1/2, 0/1 (5- and 6-grams do not exist),
    // word unigram 0/1, no word bigrams: five orders in all, so (0.75 + 2/3 + 0.5) / 5.
    expect(chrfPlusPlus('abce', 'abcd')).toBeCloseTo(((0.75 + 2 / 3 + 0.5) / 5) * 100, 8);
  });

  it('weights recall twice as much as precision', () => {
    // Hypothesis "a", reference "a b": character unigram 1/1 precision, 1/2 recall; word unigram the same;
    // F2 of (1, 0.5) = 5 * 1 * 0.5 / (4 * 1 + 0.5).
    expect(chrfPlusPlus('a b', 'a')).toBeCloseTo((2.5 / 4.5) * 100, 8);
    // The other way round, precision 1/2 and recall 1: F2 = 5 * 0.5 * 1 / (4 * 0.5 + 1).
    expect(chrfPlusPlus('a', 'a b')).toBeCloseTo((2.5 / 3) * 100, 8);
  });

  it('ignores spaces for characters, is case-sensitive, and splits punctuation off words', () => {
    expect(chrfPlusPlus('ab cd', 'abc d')).toBeLessThan(100);
    expect(chrfPlusPlus('Hello', 'hello')).toBeLessThan(100);
    // "Hallo," is the tokens "Hallo" and ",": the word unigram "Hallo" is found in "Hallo Welt".
    expect(chrfPlusPlus('Hallo, Welt', 'Hallo Welt')).toBeGreaterThan(chrfPlusPlus('Hallo, Welt', 'Welt'));
  });

  it('rewards a closer translation', () => {
    const reference = 'Die Deadline für das Release ist der 15. März.';
    const close = 'Die Deadline für das Release ist am 15. März.';
    const far = 'Das Treffen findet morgen statt.';
    expect(chrfPlusPlus(reference, close)).toBeGreaterThan(chrfPlusPlus(reference, far));
  });
});

describe('summary statistics', () => {
  it('computes mean, median and p90', () => {
    expect(mean([1, 2, 3, 6])).toBe(3);
    expect(median([5, 1, 3])).toBe(3);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(p90([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toBeCloseTo(9.1, 10);
    expect(p90([7])).toBe(7);
  });

  it('returns null for no values', () => {
    expect(mean([])).toBeNull();
    expect(median([])).toBeNull();
    expect(p90([])).toBeNull();
  });
});

describe('parseWav', () => {
  it('reads 16 kHz mono 16-bit PCM', () => {
    const pcm = Int16Array.from([0, 1000, -1000, 32767]);
    expect(Array.from(parseWav(pcm16ToWav(pcm, 16_000)))).toEqual(Array.from(pcm));
  });

  it('rejects other sample rates with a clear message', () => {
    expect(() => parseWav(pcm16ToWav(new Int16Array(10), 24_000), 'x.wav')).toThrow(
      /x\.wav must be 16 kHz mono/,
    );
  });

  it('rejects data that is not a WAV file', () => {
    expect(() => parseWav(new Uint8Array(20), 'x.wav')).toThrow(/not a RIFF\/WAVE/);
  });
});
