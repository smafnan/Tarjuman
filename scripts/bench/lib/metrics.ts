/**
 * Accuracy and timing statistics for the benchmark. Pure functions, no I/O.
 *
 * Recognition is scored with word and character error rates after the same normalisation
 * the app's speech check uses (src/server/speechCheck.ts, which does not export it), so a
 * recognizer is not punished for case, punctuation or vowel marks. Translation is scored
 * with chrF++ as sacreBLEU defines it, which unlike BLEU stays meaningful for single
 * sentences and for Urdu.
 */

/** The words of a text as a recognizer may fairly write them. */
export function normalizeWords(text: string): string[] {
  return (
    text
      .normalize('NFKC')
      .toLowerCase()
      // Arabic letter forms that recognizers sometimes write for their Urdu twins.
      .replace(/[يى]/g, 'ی')
      .replace(/ك/g, 'ک')
      // Vowel marks, and the joiners that only change how letters connect.
      .replace(/[\p{M}‌‍]/gu, '')
      // Punctuation and symbols, the Urdu full stop, comma and question mark included.
      .replace(/[\p{P}\p{S}]/gu, ' ')
      .split(/\s+/)
      .filter(Boolean)
  );
}

/** Levenshtein distance between two sequences (insertions, deletions and substitutions cost 1). */
function editDistance<T>(a: readonly T[], b: readonly T[]): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length] ?? a.length;
}

function errorRate(reference: readonly string[], hypothesis: readonly string[]): number {
  if (reference.length === 0) return hypothesis.length === 0 ? 0 : 1;
  return editDistance(reference, hypothesis) / reference.length;
}

/** Word error rate, 0 = perfect. Can exceed 1 when the recognizer adds many words. */
export function wordErrorRate(reference: string, hypothesis: string): number {
  return errorRate(normalizeWords(reference), normalizeWords(hypothesis));
}

/** Character error rate on the normalised text with single spaces between words. */
export function charErrorRate(reference: string, hypothesis: string): number {
  return errorRate([...normalizeWords(reference).join(' ')], [...normalizeWords(hypothesis).join(' ')]);
}

// ---------------------------------------------------------------------------------------
// chrF++
// ---------------------------------------------------------------------------------------

const CHAR_ORDER = 6;
const WORD_ORDER = 2;
const BETA = 2;

function countNgrams(items: readonly string[], n: number): Map<string, number> {
  const counts = new Map<string, number>();
  for (let i = 0; i + n <= items.length; i++) {
    const gram = items.slice(i, i + n).join('\u0001');
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return counts;
}

/** The characters of a text without any whitespace, which chrF does not count. */
function chrfCharacters(text: string): string[] {
  return [...text.replace(/\s+/g, '')];
}

/**
 * sacreBLEU's word tokenisation for chrF++: split on whitespace, then cut one punctuation
 * mark off the end of a word, or else off its start ("Hallo," becomes "Hallo" and ",").
 */
function chrfWords(text: string): string[] {
  const tokens: string[] = [];
  const isPunctuation = (character: string) => /[\p{P}\p{S}]/u.test(character);
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const characters = [...word];
    const first = characters[0] ?? '';
    const last = characters[characters.length - 1] ?? '';
    if (characters.length > 1 && isPunctuation(last)) tokens.push(characters.slice(0, -1).join(''), last);
    else if (characters.length > 1 && isPunctuation(first)) tokens.push(first, characters.slice(1).join(''));
    else tokens.push(word);
  }
  return tokens;
}

/**
 * chrF++ (Popovic 2017) as sacreBLEU 2 computes it: character n-grams 1 to 6 and word
 * n-grams 1 to 2, case-sensitive, beta 2 (recall counts twice as much as precision).
 * Precision and recall are averaged over the orders that exist in both texts, and the
 * F-score is taken of those averages. Scale 0 to 100.
 */
export function chrfPlusPlus(reference: string, hypothesis: string): number {
  const refChars = chrfCharacters(reference);
  const hypChars = chrfCharacters(hypothesis);
  if (refChars.length === 0 || hypChars.length === 0) return refChars.length === hypChars.length ? 100 : 0;
  const refWords = chrfWords(reference);
  const hypWords = chrfWords(hypothesis);

  let precisionSum = 0;
  let recallSum = 0;
  let orders = 0;
  const addOrder = (ref: Map<string, number>, hyp: Map<string, number>) => {
    const refTotal = [...ref.values()].reduce((sum, count) => sum + count, 0);
    const hypTotal = [...hyp.values()].reduce((sum, count) => sum + count, 0);
    if (refTotal === 0 || hypTotal === 0) return;
    let matches = 0;
    for (const [gram, count] of hyp) matches += Math.min(count, ref.get(gram) ?? 0);
    precisionSum += matches / hypTotal;
    recallSum += matches / refTotal;
    orders += 1;
  };
  for (let n = 1; n <= CHAR_ORDER; n++) addOrder(countNgrams(refChars, n), countNgrams(hypChars, n));
  for (let n = 1; n <= WORD_ORDER; n++) addOrder(countNgrams(refWords, n), countNgrams(hypWords, n));

  const precision = precisionSum / orders;
  const recall = recallSum / orders;
  if (precision + recall === 0) return 0;
  const factor = BETA * BETA;
  return (100 * (1 + factor) * precision * recall) / (factor * precision + recall);
}

// ---------------------------------------------------------------------------------------
// Summary statistics
// ---------------------------------------------------------------------------------------

export function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Percentile with linear interpolation between ranks (as numpy's default). `p` is 0 to 100. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = ((sorted.length - 1) * p) / 100;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  const lower = sorted[low] ?? 0;
  const upper = sorted[high] ?? lower;
  return lower + (upper - lower) * (position - low);
}

export const median = (values: readonly number[]): number | null => percentile(values, 50);
export const p90 = (values: readonly number[]): number | null => percentile(values, 90);
