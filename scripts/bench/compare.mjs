import { readFileSync } from 'node:fs';

/**
 * `npm run bench:compare -- a.json b.json` — the summaries of two benchmark result files side
 * by side. Cells read "a -> b (difference)", followed by * when b is better than a and ! when
 * it is worse. Rows are matched by provider and language or direction.
 */

const SUITE_TITLE = {
  stt: 'Speech recognition',
  mt: 'Translation',
  tts: 'Voice',
  e2e: 'Whole pipeline',
  live: 'Live engine',
};

function load(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(`Cannot read ${file}: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}

const format = (value, unit) => {
  if (value === null || value === undefined) return '-';
  return unit === 'ms' || unit === 'kb' || unit === 'count' ? String(Math.round(value)) : value.toFixed(1);
};

function cell(a, b, column) {
  if (a === null || a === undefined || b === null || b === undefined) {
    return `${format(a, column.unit)} -> ${format(b, column.unit)}`;
  }
  const diff = b - a;
  const digits = column.unit === 'ms' || column.unit === 'kb' || column.unit === 'count' ? 0 : 1;
  const rounded = Number(diff.toFixed(digits));
  const sign = rounded > 0 ? '+' : '';
  let mark = '';
  if (rounded !== 0 && column.better) {
    const improved = column.better === 'lower' ? diff < 0 : diff > 0;
    mark = improved ? ' *' : ' !';
  }
  return `${format(a, column.unit)} -> ${format(b, column.unit)} (${sign}${rounded.toFixed(digits)})${mark}`;
}

function table(header, body) {
  const widths = header.map((text, i) => Math.max(text.length, ...body.map((row) => row[i].length)));
  const line = (cells) => `| ${cells.map((text, i) => text.padEnd(widths[i])).join(' | ')} |`;
  return [
    line(header),
    `| ${widths.map((width) => '-'.repeat(width)).join(' | ')} |`,
    ...body.map(line),
  ].join('\n');
}

function main() {
  const [fileA, fileB] = process.argv.slice(2);
  if (!fileA || !fileB) {
    console.error('Usage: npm run bench:compare -- a.json b.json');
    process.exit(1);
  }
  const a = load(fileA);
  const b = load(fileB);
  console.log(`A: "${a.label}" (${a.startedAt}, set ${a.options?.set}${a.options?.mock ? ', mock' : ''})`);
  console.log(`B: "${b.label}" (${b.startedAt}, set ${b.options?.set}${b.options?.mock ? ', mock' : ''})`);
  if (a.options?.set !== b.options?.set || a.options?.limit !== b.options?.limit) {
    console.log(
      'Warning: the runs used different sets or --limit values, so the numbers are not like for like.',
    );
  }

  for (const suite of Object.keys(SUITE_TITLE)) {
    const sa = a.summary?.[suite];
    const sb = b.summary?.[suite];
    if (!sa && !sb) continue;
    const columns = (sb ?? sa).columns;
    const key = (row) => `${row.provider}\u0000${row.group}`;
    const rowsA = new Map((sa?.rows ?? []).map((row) => [key(row), row]));
    const rowsB = new Map((sb?.rows ?? []).map((row) => [key(row), row]));
    const keys = [...new Set([...rowsA.keys(), ...rowsB.keys()])];
    const body = keys.map((k) => {
      const ra = rowsA.get(k);
      const rb = rowsB.get(k);
      const [provider, group] = k.split('\u0000');
      const counts = (field) => `${ra ? ra[field] : '-'} -> ${rb ? rb[field] : '-'}`;
      return [
        ...(suite === 'e2e' ? [] : [provider]),
        group,
        counts('n'),
        counts('failures'),
        ...columns.map((column) => cell(ra?.metrics?.[column.key], rb?.metrics?.[column.key], column)),
      ];
    });
    const header = [
      ...(suite === 'e2e' ? [] : ['provider']),
      (sb ?? sa).groupLabel,
      'n',
      'failed',
      ...columns.map((column) => column.label),
    ];
    console.log(`\n### ${SUITE_TITLE[suite]}\n\n${table(header, body)}`);
  }
  console.log(
    "\n* better, ! worse (by the metric's direction); a run that failed more often is not like for like.",
  );
}

main();
