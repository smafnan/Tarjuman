import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { ConfigError, loadConfig, PROJECT_ROOT } from '../../src/server/config';
import { loadEnvFile } from '../../src/server/env';
import { InterpreterSession, type SessionTransport } from '../../src/server/pipeline/session';
import {
  ProviderError,
  type LiveSession,
  type ProviderBase,
  type TranslationJob,
} from '../../src/server/providers/types';
import { createServices, type Services } from '../../src/server/services';
import { LANG_CODES, type LangCode } from '../../src/shared/languages';
import {
  bytesToPcm16,
  decodeBinaryFrame,
  pcm16ToWav,
  UTTERANCE_SAMPLE_RATE,
  type ServerMessage,
  type SpeechChunkHeader,
} from '../../src/shared/protocol';
import { DEFAULT_SESSION_SETTINGS, type SessionSettings } from '../../src/shared/settings';
import { chunksOf, heardInSourceScript, realClock, virtualClock, VoiceTimeline } from './lib/live';
import { charErrorRate, chrfPlusPlus, mean, median, p90, wordErrorRate } from './lib/metrics';
import { readWav } from './lib/wav';

/**
 * `npm run bench` — measures the real providers and the whole pipeline (see README.md in this
 * folder). Providers are called directly for the stt, mt and tts suites, so a number belongs to
 * one provider and not to whatever the fallback chain happened to pick; the e2e suite runs the
 * app's own InterpreterSession with its real chains.
 */

const SUITES = ['stt', 'mt', 'tts', 'e2e', 'live'] as const;
type Suite = (typeof SUITES)[number];
/** What `all` means: the live suite streams audio at the pace it was spoken, so it is asked for by name. */
const DEFAULT_SUITES: readonly Suite[] = ['stt', 'mt', 'tts', 'e2e'];
type SetName = 'fleurs' | 'meeting';

const BENCH_DIR = path.join(PROJECT_ROOT, 'data', 'bench');
const CORPUS_DIR = path.join(import.meta.dirname, 'corpus');
const FALLBACK_FFMPEG = 'D:/ffmpeg-9.0.1-full_build/bin/ffmpeg.exe';

/** Requests a provider is kept below its declared per-minute budget, so a run never trips it. */
const RPM_MARGIN = 2;
const MIN_INTERVAL_MS = 1_000;
/** Pause between utterances of the e2e suite: it uses several providers per utterance. */
const E2E_GAP_MS = 8_000;
/** The browser announces speech about a second before the utterance arrives. */
const E2E_PREPARE_MS = 1_000;
/**
 * How long before its end the browser sends an utterance ahead: at 256 ms of silence, of the
 * 650 ms that end an utterance by default.
 */
const E2E_HEAD_START_MS = 400;
const E2E_TIMEOUT_MS = 120_000;
const STOP_AFTER_CONSECUTIVE_FAILURES = 3;
const MAX_REST_MS = 120_000;
const DEFAULT_REST_MS = 30_000;

// ---------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------

interface Options {
  suites: Suite[];
  set: SetName;
  langs: LangCode[];
  limit: number;
  providers: string[] | undefined;
  label: string;
  out: string | undefined;
  mock: boolean;
  verbose: boolean;
  sequential: boolean;
  /** e2e: send each utterance ahead of its end, as the browser does. */
  ahead: boolean;
}

const USAGE = `Usage: npm run bench -- [options]
  --suite stt|mt|tts|e2e|live|all   what to measure, one or several separated by commas (default all,
                               which leaves out live: it takes about 15 s per sentence)
  --set fleurs|meeting         test sentences (default fleurs; run npm run bench:fetch first)
  --langs ur,de,en             languages (default all)
  --limit N                    sentences per language or direction (default 6)
  --providers id,id            only these providers (default every configured one)
  --label text                 name of the run, part of the result file name
  --out file                   result file (default data/bench/results/<time>-<label>.json)
  --mock                       offline mock providers, to test the harness itself
  --sequential                 one provider at a time instead of all providers in parallel
  --no-ahead                   e2e: send each utterance only when it is over (the old behaviour)
  --verbose                    also print what was heard and translated`;

function fail(message: string): never {
  throw new ConfigError(message);
}

function parseOptions(argv: string[]): Options {
  const { values } = parseArgs({
    args: argv,
    options: {
      suite: { type: 'string', default: 'all' },
      set: { type: 'string', default: 'fleurs' },
      langs: { type: 'string' },
      limit: { type: 'string', default: '6' },
      providers: { type: 'string' },
      label: { type: 'string', default: 'run' },
      out: { type: 'string' },
      mock: { type: 'boolean', default: false },
      sequential: { type: 'boolean', default: false },
      'no-ahead': { type: 'boolean', default: false },
      verbose: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) fail(USAGE);

  const requested = (values.suite ?? 'all').split(',').map((name) => name.trim());
  for (const name of requested) {
    if (name !== 'all' && !(SUITES as readonly string[]).includes(name)) {
      fail(`--suite must be stt, mt, tts, e2e, live or all, not "${name}".
${USAGE}`);
    }
  }
  const set = values.set ?? 'fleurs';
  if (set !== 'fleurs' && set !== 'meeting') fail(`--set must be fleurs or meeting, not "${set}".`);
  const langs = values.langs ? values.langs.split(',').map((lang) => lang.trim()) : [...LANG_CODES];
  for (const lang of langs) {
    if (!(LANG_CODES as readonly string[]).includes(lang)) fail(`--langs: unknown language "${lang}".`);
  }
  const limit = Number(values.limit);
  if (!Number.isInteger(limit) || limit < 1) fail('--limit must be a whole number of at least 1.');

  return {
    suites: SUITES.filter(
      (suite) => requested.includes(suite) || (requested.includes('all') && DEFAULT_SUITES.includes(suite)),
    ),
    set,
    langs: langs as LangCode[],
    limit,
    providers: values.providers
      ? values.providers
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean)
      : undefined,
    label: (values.label ?? 'run').replace(/[^A-Za-z0-9_-]+/g, '-') || 'run',
    out: values.out,
    mock: values.mock ?? false,
    verbose: values.verbose ?? false,
    sequential: values.sequential ?? false,
    ahead: !(values['no-ahead'] ?? false),
  };
}

// ---------------------------------------------------------------------------------------
// Rows and summary (the shape of the result file)
// ---------------------------------------------------------------------------------------

interface RowError {
  kind: string;
  message: string;
}

interface RowBase {
  suite: Suite;
  provider: string;
  set: SetName;
  item: string;
  /** `skipped`: not asked, because the provider kept failing (see the notes of the run). */
  status: 'ok' | 'failed' | 'skipped';
  /** Wall time of the call (the whole utterance for e2e), without any pacing wait. */
  ms: number | null;
  error?: RowError;
}

interface SttRow extends RowBase {
  suite: 'stt';
  lang: LangCode;
  seconds: number;
  text?: string;
  wer?: number;
  cer?: number;
}

interface MtRow extends RowBase {
  suite: 'mt';
  direction: string;
  text?: string;
  chrf?: number;
}

interface TtsRow extends RowBase {
  suite: 'tts';
  lang: LangCode;
  chars: number;
  bytes?: number;
  mime?: string;
  voice?: string;
}

interface E2eRow extends RowBase {
  suite: 'e2e';
  direction: string;
  outcome: 'done' | 'dropped' | 'error' | 'timeout';
  detail?: string;
  transcriptMs: number | null;
  translationMs: number | null;
  speechMs: number | null;
  doneMs: number | null;
  answeredBy: { stt: string | null; mt: string | null; tts: string | null };
  transcript?: string;
  translation?: string;
  wer?: number;
  chrf?: number;
  notSpoken?: string;
}

interface LiveRow extends RowBase {
  suite: 'live';
  direction: string;
  audioMs: number;
  /** From the start of the audio to the first audible voice of the model. */
  firstVoiceMs: number | null;
  /** From the end of the audio to the last audible voice, and to the last word reported as said. */
  lastVoiceMs: number | null;
  lastTextMs: number | null;
  wer?: number;
  chrf?: number;
  /** What the model reported hearing, was it written in the language that was spoken. */
  heardRightLanguage?: boolean;
  heard?: string;
  said?: string;
}

type Row = SttRow | MtRow | TtsRow | E2eRow | LiveRow;

interface SummaryColumn {
  key: string;
  label: string;
  unit: 'ms' | 'pct' | 'score' | 'kb' | 'count';
  /** Which way is an improvement; null where neither is (sizes). */
  better: 'lower' | 'higher' | null;
}

interface SummaryRow {
  provider: string;
  group: string;
  n: number;
  failures: number;
  skipped: number;
  metrics: Record<string, number | null>;
  info?: string;
}

interface SuiteSummary {
  groupLabel: string;
  columns: SummaryColumn[];
  rows: SummaryRow[];
}

type Summary = Partial<Record<Suite, SuiteSummary>>;

const percent = (fraction: number | null) => (fraction === null ? null : fraction * 100);
const MS_COLUMNS: SummaryColumn[] = [
  { key: 'msMedian', label: 'ms p50', unit: 'ms', better: 'lower' },
  { key: 'msP90', label: 'ms p90', unit: 'ms', better: 'lower' },
];

function summarize<R extends Row>(
  rows: R[],
  groupOf: (row: R) => string,
  metrics: (ok: R[]) => Record<string, number | null>,
  info?: (ok: R[]) => string,
): SummaryRow[] {
  const providers = [...new Set(rows.map((row) => row.provider))];
  const out: SummaryRow[] = [];
  const add = (provider: string, group: string, subset: R[]) => {
    const ok = subset.filter((row) => row.status === 'ok');
    const infoText = info?.(ok);
    out.push({
      provider,
      group,
      n: ok.length,
      failures: subset.filter((row) => row.status === 'failed').length,
      skipped: subset.filter((row) => row.status === 'skipped').length,
      metrics: metrics(ok),
      ...(infoText ? { info: infoText } : {}),
    });
  };
  for (const provider of providers) {
    const own = rows.filter((row) => row.provider === provider);
    const groups = [...new Set(own.map(groupOf))];
    for (const group of groups)
      add(
        provider,
        group,
        own.filter((row) => groupOf(row) === group),
      );
    if (groups.length > 1) add(provider, 'all', own);
  }
  return out;
}

const msStats = (rows: Array<{ ms: number | null }>) => {
  const values = rows.flatMap((row) => (row.ms === null ? [] : [row.ms]));
  return { msMedian: median(values), msP90: p90(values) };
};

function timeStats(prefix: string, values: Array<number | null>): Record<string, number | null> {
  const present = values.flatMap((value) => (value === null ? [] : [value]));
  return { [`${prefix}Median`]: median(present), [`${prefix}P90`]: p90(present) };
}

function summarizeSuite(suite: Suite, rows: Row[]): SuiteSummary | undefined {
  if (rows.length === 0) return undefined;
  if (suite === 'stt') {
    const own = rows.filter((row): row is SttRow => row.suite === 'stt');
    return {
      groupLabel: 'language',
      columns: [
        { key: 'wer', label: 'WER %', unit: 'pct', better: 'lower' },
        { key: 'cer', label: 'CER %', unit: 'pct', better: 'lower' },
        ...MS_COLUMNS,
      ],
      rows: summarize(
        own,
        (row) => row.lang,
        (ok) => ({
          wer: percent(mean(ok.flatMap((row) => (row.wer === undefined ? [] : [row.wer])))),
          cer: percent(mean(ok.flatMap((row) => (row.cer === undefined ? [] : [row.cer])))),
          ...msStats(ok),
        }),
      ),
    };
  }
  if (suite === 'mt') {
    const own = rows.filter((row): row is MtRow => row.suite === 'mt');
    return {
      groupLabel: 'direction',
      columns: [{ key: 'chrf', label: 'chrF++', unit: 'score', better: 'higher' }, ...MS_COLUMNS],
      rows: summarize(
        own,
        (row) => row.direction,
        (ok) => ({
          chrf: mean(ok.flatMap((row) => (row.chrf === undefined ? [] : [row.chrf]))),
          ...msStats(ok),
        }),
      ),
    };
  }
  if (suite === 'tts') {
    const own = rows.filter((row): row is TtsRow => row.suite === 'tts');
    return {
      groupLabel: 'language',
      columns: [{ key: 'kb', label: 'audio kB', unit: 'kb', better: null }, ...MS_COLUMNS],
      rows: summarize(
        own,
        (row) => row.lang,
        (ok) => ({
          kb: mean(ok.flatMap((row) => (row.bytes === undefined ? [] : [row.bytes / 1024]))),
          ...msStats(ok),
        }),
      ),
    };
  }
  if (suite === 'live') {
    const own = rows.filter((row): row is LiveRow => row.suite === 'live');
    const stage = (key: string, label: string): SummaryColumn[] => [
      { key: `${key}Median`, label: `${label} p50`, unit: 'ms', better: 'lower' },
      { key: `${key}P90`, label: `${label} p90`, unit: 'ms', better: 'lower' },
    ];
    return {
      groupLabel: 'direction',
      columns: [
        { key: 'wrongLanguage', label: 'wrong language', unit: 'count', better: 'lower' },
        { key: 'wer', label: 'WER %', unit: 'pct', better: 'lower' },
        { key: 'chrf', label: 'chrF++', unit: 'score', better: 'higher' },
        ...stage('firstVoice', 'first voice'),
        ...stage('lastVoice', 'last voice'),
      ],
      rows: summarize(
        own,
        (row) => row.direction,
        (ok) => ({
          wrongLanguage: ok.filter((row) => row.heardRightLanguage === false).length,
          wer: percent(mean(ok.flatMap((row) => (row.wer === undefined ? [] : [row.wer])))),
          chrf: mean(ok.flatMap((row) => (row.chrf === undefined ? [] : [row.chrf]))),
          ...timeStats(
            'firstVoice',
            ok.map((row) => row.firstVoiceMs),
          ),
          ...timeStats(
            'lastVoice',
            ok.map((row) => row.lastVoiceMs),
          ),
        }),
      ),
    };
  }
  const own = rows.filter((row): row is E2eRow => row.suite === 'e2e');
  const stage = (key: string, label: string): SummaryColumn[] => [
    { key: `${key}Median`, label: `${label} p50`, unit: 'ms', better: 'lower' },
    { key: `${key}P90`, label: `${label} p90`, unit: 'ms', better: 'lower' },
  ];
  return {
    groupLabel: 'direction',
    columns: [
      { key: 'wer', label: 'WER %', unit: 'pct', better: 'lower' },
      { key: 'chrf', label: 'chrF++', unit: 'score', better: 'higher' },
      ...stage('transcript', 'text'),
      ...stage('translation', 'transl.'),
      ...stage('speech', 'speech'),
      ...stage('done', 'done'),
    ],
    rows: summarize(
      own,
      (row) => row.direction,
      (ok) => ({
        wer: percent(mean(ok.flatMap((row) => (row.wer === undefined ? [] : [row.wer])))),
        chrf: mean(ok.flatMap((row) => (row.chrf === undefined ? [] : [row.chrf]))),
        ...timeStats(
          'transcript',
          ok.map((row) => row.transcriptMs),
        ),
        ...timeStats(
          'translation',
          ok.map((row) => row.translationMs),
        ),
        ...timeStats(
          'speech',
          ok.map((row) => row.speechMs),
        ),
        ...timeStats(
          'done',
          ok.map((row) => row.doneMs),
        ),
      }),
      (ok) => {
        const counts = new Map<string, number>();
        for (const row of ok) {
          for (const id of [row.answeredBy.stt, row.answeredBy.mt, row.answeredBy.tts]) {
            if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
          }
        }
        return [...counts].map(([id, count]) => `${id} x${count}`).join(', ');
      },
    ),
  };
}

function formatValue(value: number | null | undefined, unit: SummaryColumn['unit']): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '-';
  return unit === 'ms' || unit === 'kb' || unit === 'count' ? String(Math.round(value)) : value.toFixed(1);
}

function renderTable(header: string[], body: string[][]): string {
  const widths = header.map((cell, i) => Math.max(cell.length, ...body.map((row) => (row[i] ?? '').length)));
  const line = (cells: string[]) => `| ${cells.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join(' | ')} |`;
  return [
    line(header),
    `| ${widths.map((width) => '-'.repeat(width)).join(' | ')} |`,
    ...body.map(line),
  ].join('\n');
}

const SUITE_TITLE: Record<Suite, string> = {
  stt: 'Speech recognition (direct provider calls)',
  mt: 'Translation (direct provider calls)',
  tts: 'Voice (direct provider calls)',
  e2e: 'Whole pipeline (InterpreterSession, real chains)',
  live: 'Live engine (one session per direction; first voice after the start, last voice after the end of the audio)',
};

function renderMarkdown(summary: Summary): string {
  const parts: string[] = [];
  for (const suite of SUITES) {
    const section = summary[suite];
    if (!section) continue;
    const hasInfo = section.rows.some((row) => row.info);
    const header = [
      suite === 'e2e' ? '' : 'provider',
      section.groupLabel,
      'n',
      'failed',
      'skipped',
      ...section.columns.map((column) => column.label),
      ...(hasInfo ? ['answered by'] : []),
    ].filter((_, i) => !(suite === 'e2e' && i === 0));
    const body = section.rows.map((row) => [
      ...(suite === 'e2e' ? [] : [row.provider]),
      row.group,
      String(row.n),
      String(row.failures),
      String(row.skipped),
      ...section.columns.map((column) => formatValue(row.metrics[column.key], column.unit)),
      ...(hasInfo ? [row.info ?? ''] : []),
    ]);
    parts.push(`### ${SUITE_TITLE[suite]}\n\n${renderTable(header, body)}`);
  }
  return parts.join('\n\n');
}

// ---------------------------------------------------------------------------------------
// Calling providers: pacing, timing, failure handling
// ---------------------------------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const log = (message: string) => console.error(message);

/** Error texts end up in the result file: make sure no credential can. */
function redact(text: string): string {
  return text
    .replace(/([?&](?:key|api_key|token)=)[^&\s"']+/gi, '$1***')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer ***')
    .replace(/\b(?:AIza[\w-]{20,}|gsk_[\w]{20,}|sk-[\w-]{20,})/g, '***')
    .slice(0, 400);
}

/** Spaces the starts of a provider's requests apart. */
class Pacer {
  private nextAt = 0;
  constructor(private readonly intervalMs: number) {}

  async wait(): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.nextAt);
    this.nextAt = at + this.intervalMs;
    if (at > now) await sleep(at - now);
  }

  /** The provider asked to be left alone for a while. */
  rest(ms: number): void {
    this.nextAt = Math.max(this.nextAt, Date.now() + ms);
  }
}

function intervalFor(provider: ProviderBase, mock: boolean): number {
  if (mock) return 0;
  const budget = provider.requestsPerMinute;
  const fromBudget = budget ? Math.ceil(60_000 / Math.max(1, budget - RPM_MARGIN)) : 0;
  return Math.max(MIN_INTERVAL_MS, fromBudget);
}

type Outcome<T> =
  | { status: 'ok'; value: T; ms: number }
  | { status: 'failed'; ms: number; error: RowError }
  | { status: 'skipped' };

/** One provider's requests in one suite: paced, and given up on after repeated refusals. */
class Lane {
  private consecutive = 0;
  private stopped = false;
  private readonly pacer: Pacer;

  constructor(
    readonly provider: ProviderBase,
    private readonly suite: Suite,
    mock: boolean,
    private readonly notes: string[],
  ) {
    this.pacer = new Pacer(intervalFor(provider, mock));
  }

  async call<T>(task: (signal: AbortSignal) => Promise<T>): Promise<Outcome<T>> {
    if (this.stopped) return { status: 'skipped' };
    this.provider.prepare?.();
    await this.pacer.wait();
    const signal = AbortSignal.timeout(this.provider.timeoutMs);
    const startedAt = performance.now();
    try {
      const value = await task(signal);
      this.consecutive = 0;
      return { status: 'ok', value, ms: performance.now() - startedAt };
    } catch (error) {
      const ms = performance.now() - startedAt;
      const kind = error instanceof ProviderError ? error.kind : signal.aborted ? 'timeout' : 'unknown';
      const message = redact(error instanceof Error ? error.message : String(error));
      if (kind === 'rate_limit' || kind === 'auth') {
        this.consecutive += 1;
        if (kind === 'rate_limit') {
          const wanted = error instanceof ProviderError ? error.retryAfterMs : undefined;
          this.pacer.rest(Math.min(wanted ?? DEFAULT_REST_MS, MAX_REST_MS));
        }
      } else {
        this.consecutive = 0;
      }
      if (this.consecutive >= STOP_AFTER_CONSECUTIVE_FAILURES) {
        this.stopped = true;
        const note = `${this.suite}: ${this.provider.id} refused ${this.consecutive} requests in a row (${kind}); its remaining rows were skipped.`;
        this.notes.push(note);
        log(note);
      }
      return { status: 'failed', ms, error: { kind, message } };
    }
  }
}

// ---------------------------------------------------------------------------------------
// Corpus and audio
// ---------------------------------------------------------------------------------------

interface Item {
  id: string;
  texts: Record<LangCode, string>;
  /** Absolute paths of 16 kHz mono WAV files, where the set has audio. */
  audio?: Record<LangCode, string>;
}

/** `limit` items spread evenly over the list, so a short run still covers all of it. */
function pick<T>(items: T[], limit: number): T[] {
  if (items.length <= limit) return items;
  return Array.from({ length: limit }, (_, i) => items[Math.floor((i * items.length) / limit)] as T);
}

async function loadMeeting(): Promise<Item[]> {
  const items = JSON.parse(await readFile(path.join(CORPUS_DIR, 'meeting.json'), 'utf8')) as Item[];
  return items;
}

async function loadFleurs(): Promise<Item[]> {
  const root = path.join(BENCH_DIR, 'fleurs');
  const manifestPath = path.join(root, 'manifest.json');
  if (!existsSync(manifestPath)) fail('The FLEURS subset is missing. Run: npm run bench:fetch');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Array<{
    id: string;
    texts: Record<LangCode, string>;
    audio: Record<LangCode, string>;
  }>;
  return manifest.map((entry) => ({
    id: entry.id,
    texts: entry.texts,
    audio: Object.fromEntries(LANG_CODES.map((lang) => [lang, path.join(root, entry.audio[lang])])) as Record<
      LangCode,
      string
    >,
  }));
}

function findFfmpeg(): string | undefined {
  const candidates = [process.env.FFMPEG, 'ffmpeg', FALLBACK_FFMPEG].filter((value): value is string =>
    Boolean(value),
  );
  return candidates.find((command) => spawnSync(command, ['-version'], { stdio: 'ignore' }).status === 0);
}

/** Decode any audio file format to 16 kHz mono PCM. */
function decodeAudio(ffmpeg: string, audio: Uint8Array): Promise<Int16Array> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ffmpeg,
      [
        '-v',
        'error',
        '-i',
        'pipe:0',
        '-ar',
        String(UTTERANCE_SAMPLE_RATE),
        '-ac',
        '1',
        '-f',
        's16le',
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
    child.stdin.on('error', () => undefined);
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(bytesToPcm16(new Uint8Array(Buffer.concat(output))));
      else reject(new Error(`ffmpeg exited with ${code}: ${Buffer.concat(errors).toString().trim()}`));
    });
    child.stdin.end(audio);
  });
}

/** What each cached meeting recording was made from, so an edited sentence is spoken again. */
type AudioIndex = Record<string, { sha1: string; provider: string; voice: string }>;

/**
 * The meeting sentences have no recordings, so they are spoken once by the app's own voice
 * chain and kept. Returns false (after saying why) when that is not possible. Synthetic
 * speech is cleaner than a person on a call, so these scores are friendlier than real ones.
 */
async function ensureMeetingAudio(
  items: Item[],
  langs: LangCode[],
  services: Services,
  options: Options,
  notes: string[],
): Promise<boolean> {
  // A run with fake voices must not poison the cache of the real ones.
  const root = path.join(BENCH_DIR, options.mock ? 'meeting-mock' : 'meeting');
  const indexPath = path.join(root, 'index.json');
  const index: AudioIndex = existsSync(indexPath)
    ? (JSON.parse(await readFile(indexPath, 'utf8')) as AudioIndex)
    : {};
  const sha = (text: string) => createHash('sha1').update(text).digest('hex');
  const fileOf = (lang: LangCode, id: string) => path.join(root, lang, `${id}.wav`);
  const missing = items.flatMap((item) =>
    langs
      .filter(
        (lang) =>
          !existsSync(fileOf(lang, item.id)) || index[`${lang}/${item.id}`]?.sha1 !== sha(item.texts[lang]),
      )
      .map((lang) => ({ item, lang })),
  );

  if (missing.length > 0) {
    const ffmpeg = findFfmpeg();
    if (!ffmpeg) {
      const note =
        'meeting audio: ffmpeg was not found (set FFMPEG to its path), so the stt and e2e suites are skipped for this set.';
      notes.push(note);
      log(note);
      return false;
    }
    log(`Speaking ${missing.length} meeting sentence(s) with the app's voice chain (cached afterwards)...`);
    for (const { item, lang } of missing) {
      const text = item.texts[lang];
      let run;
      try {
        run = await services.chains.tts.run(
          (tts, signal) => tts.synthesize({ text, lang, voice: undefined, rate: 1, signal }),
          { signal: AbortSignal.timeout(60_000), filter: (tts) => tts.supportsLanguage(lang) },
        );
      } catch (error) {
        const note = `meeting audio: could not speak ${lang}/${item.id}: ${redact(error instanceof Error ? error.message : String(error))}`;
        notes.push(note);
        log(note);
        return false;
      }
      const pcm = await decodeAudio(ffmpeg, run.value.audio);
      await mkdir(path.dirname(fileOf(lang, item.id)), { recursive: true });
      await writeFile(fileOf(lang, item.id), pcm16ToWav(pcm, UTTERANCE_SAMPLE_RATE));
      index[`${lang}/${item.id}`] = { sha1: sha(text), provider: run.provider.id, voice: run.value.voice };
      if (!options.mock) await sleep(MIN_INTERVAL_MS);
    }
    await mkdir(root, { recursive: true });
    await writeFile(indexPath, `${JSON.stringify(index, null, 2)}\n`);
  }
  for (const item of items) {
    item.audio = Object.fromEntries(LANG_CODES.map((lang) => [lang, fileOf(lang, item.id)])) as Record<
      LangCode,
      string
    >;
  }
  return true;
}

const audioCache = new Map<string, Int16Array>();
async function loadPcm(item: Item, lang: LangCode): Promise<Int16Array> {
  const file = item.audio?.[lang];
  if (!file) throw new Error(`item ${item.id} has no ${lang} audio`);
  let pcm = audioCache.get(file);
  if (!pcm) {
    pcm = await readWav(file);
    audioCache.set(file, pcm);
  }
  return pcm;
}

// ---------------------------------------------------------------------------------------
// Suites
// ---------------------------------------------------------------------------------------

interface Context {
  options: Options;
  services: Services;
  notes: string[];
  verbose: (message: string) => void;
}

/** Run `work` for every provider: all at once (they do not share quota), or one by one. */
async function forEachProvider<P extends ProviderBase>(
  context: Context,
  suite: Suite,
  providers: P[],
  work: (provider: P, lane: Lane) => Promise<void>,
): Promise<void> {
  const run = async (provider: P) => {
    await work(provider, new Lane(provider, suite, context.options.mock, context.notes));
    log(`  ${suite}: ${provider.id} done`);
  };
  if (context.options.sequential) for (const provider of providers) await run(provider);
  else await Promise.all(providers.map(run));
}

function selectProviders<P extends ProviderBase>(context: Context, all: readonly P[]): P[] {
  const wanted = context.options.providers;
  return all.filter((provider) => provider.isConfigured() && (!wanted || wanted.includes(provider.id)));
}

const failedRow = (outcome: Extract<Outcome<unknown>, { status: 'failed' | 'skipped' }>) =>
  outcome.status === 'failed'
    ? ({ status: 'failed', ms: outcome.ms, error: outcome.error } as const)
    : ({ status: 'skipped', ms: null } as const);

async function runStt(context: Context, items: Item[]): Promise<SttRow[]> {
  const rows: SttRow[] = [];
  const providers = selectProviders(context, context.services.chains.stt.providers);
  await forEachProvider(context, 'stt', providers, async (provider, lane) => {
    for (const lang of context.options.langs) {
      if (!provider.supportsLanguage(lang)) continue;
      for (const item of items) {
        const pcm = await loadPcm(item, lang);
        const base = {
          suite: 'stt',
          provider: provider.id,
          set: context.options.set,
          item: item.id,
          lang,
          seconds: Math.round((pcm.length / UTTERANCE_SAMPLE_RATE) * 100) / 100,
        } as const;
        const outcome = await lane.call((signal) =>
          provider.transcribe({ pcm, sampleRate: UTTERANCE_SAMPLE_RATE, language: lang, hints: [], signal }),
        );
        if (outcome.status !== 'ok') {
          rows.push({ ...base, ...failedRow(outcome) });
          continue;
        }
        const reference = item.texts[lang];
        const text = outcome.value.text.trim();
        const wer = wordErrorRate(reference, text);
        rows.push({ ...base, status: 'ok', ms: outcome.ms, text, wer, cer: charErrorRate(reference, text) });
        context.verbose(
          `stt ${provider.id} ${lang} ${item.id}: WER ${(wer * 100).toFixed(0)}%\n  ref: ${reference}\n  got: ${text}`,
        );
      }
    }
  });
  return rows;
}

function directionsOf(langs: LangCode[]): Array<{ source: LangCode; target: LangCode }> {
  return langs.flatMap((source) =>
    langs.filter((target) => target !== source).map((target) => ({ source, target })),
  );
}

/** The job as the app builds it: the target first, English as a caption when it is neither side. */
function translationJob(source: LangCode, target: LangCode): TranslationJob {
  return {
    sourceLang: source,
    targetLangs: source === 'en' || target === 'en' ? [target] : [target, 'en'],
    formality: 'formal',
    glossary: [],
    meetingContext: '',
    history: [],
    fragment: false,
  };
}

async function runMt(context: Context, items: Item[]): Promise<MtRow[]> {
  const rows: MtRow[] = [];
  const providers = selectProviders(context, context.services.chains.mt.providers);
  const directions = directionsOf(context.options.langs);
  await forEachProvider(context, 'mt', providers, async (provider, lane) => {
    for (const { source, target } of directions) {
      for (const item of items) {
        const base = {
          suite: 'mt',
          provider: provider.id,
          set: context.options.set,
          item: item.id,
          direction: `${source}>${target}`,
        } as const;
        const outcome = await lane.call((signal) =>
          provider.translate({ ...translationJob(source, target), text: item.texts[source], signal }),
        );
        if (outcome.status !== 'ok') {
          rows.push({ ...base, ...failedRow(outcome) });
          continue;
        }
        const text = outcome.value.translations[target]?.trim();
        if (!text || outcome.value.skipped) {
          const message = outcome.value.skipped
            ? 'the provider found nothing to translate'
            : `no ${target} text in the answer`;
          rows.push({ ...base, status: 'failed', ms: outcome.ms, error: { kind: 'bad_response', message } });
          continue;
        }
        const chrf = chrfPlusPlus(item.texts[target], text);
        rows.push({ ...base, status: 'ok', ms: outcome.ms, text, chrf });
        context.verbose(
          `mt ${provider.id} ${base.direction} ${item.id}: chrF++ ${chrf.toFixed(1)}\n  ref: ${item.texts[target]}\n  got: ${text}`,
        );
      }
    }
  });
  return rows;
}

/** The shortest, a middle and the longest sentence, to see how the time grows with length. */
function pickByLength(items: Item[], lang: LangCode): Item[] {
  const sorted = [...items].sort((a, b) => a.texts[lang].length - b.texts[lang].length);
  const chosen = [sorted[0], sorted[Math.floor((sorted.length - 1) / 2)], sorted[sorted.length - 1]];
  return [...new Set(chosen)].flatMap((item) => (item ? [item] : []));
}

async function runTts(context: Context, items: Item[]): Promise<TtsRow[]> {
  const rows: TtsRow[] = [];
  const providers = selectProviders(context, context.services.chains.tts.providers);
  await forEachProvider(context, 'tts', providers, async (provider, lane) => {
    for (const lang of context.options.langs) {
      if (!provider.supportsLanguage(lang)) continue;
      for (const item of pickByLength(items, lang)) {
        const text = item.texts[lang];
        const base = {
          suite: 'tts',
          provider: provider.id,
          set: 'meeting',
          item: item.id,
          lang,
          chars: [...text].length,
        } as const;
        const outcome = await lane.call((signal) =>
          provider.synthesize({ text, lang, voice: undefined, rate: 1, signal }),
        );
        if (outcome.status !== 'ok') {
          rows.push({ ...base, ...failedRow(outcome) });
          continue;
        }
        const { audio, mime, voice } = outcome.value;
        rows.push({ ...base, status: 'ok', ms: outcome.ms, bytes: audio.byteLength, mime, voice });
      }
    }
  });
  return rows;
}

/** Everything the session sends, with the moment it was sent. */
class RecordingTransport implements SessionTransport {
  messages: Array<{ at: number; message: ServerMessage }> = [];
  speech: Array<{ at: number; header: SpeechChunkHeader }> = [];

  send(message: ServerMessage): void {
    this.messages.push({ at: performance.now(), message });
  }

  sendBinary(frame: Uint8Array): boolean {
    const at = performance.now();
    this.speech.push({ at, header: decodeBinaryFrame(frame).header as SpeechChunkHeader });
    return true;
  }

  reset(): void {
    this.messages = [];
    this.speech = [];
  }
}

const silentLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function sessionSettings(source: LangCode, target: LangCode): SessionSettings {
  return {
    ...DEFAULT_SESSION_SETTINGS,
    channels: {
      ...DEFAULT_SESSION_SETTINGS.channels,
      // The sentence pipeline is what this suite measures, whatever the app's default engine is.
      outgoing: {
        sourceLang: source,
        targetLang: target,
        voice: 'auto',
        speak: true,
        speechRate: 1,
        engine: 'sentence',
      },
    },
  };
}

async function runE2e(context: Context, items: Item[]): Promise<E2eRow[]> {
  const rows: E2eRow[] = [];
  const { options, services } = context;
  const transport = new RecordingTransport();
  const session = new InterpreterSession({ chains: services.chains, transport, logger: silentLogger });
  const pause = (ms: number) => (options.mock ? Promise.resolve() : sleep(ms));
  let rateLimited = 0;

  directions: for (const { source, target } of directionsOf(options.langs)) {
    const direction = `${source}>${target}`;
    session.updateSettings(sessionSettings(source, target));
    for (const item of items) {
      // Each sentence stands alone: earlier ones must not change how it is translated.
      session.resetContext();
      transport.reset();
      const id = `${source}-${target}-${item.id}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64);
      const pcm = await loadPcm(item, source);

      session.prepare('outgoing');
      await pause(E2E_PREPARE_MS);
      const header = {
        type: 'utterance.audio' as const,
        id,
        channel: 'outgoing' as const,
        sampleRate: UTTERANCE_SAMPLE_RATE,
        durationMs: Math.round((pcm.length / UTTERANCE_SAMPLE_RATE) * 1000),
        endedAt: Date.now(),
        forcedSplit: false,
        playbackLagMs: 0,
      };
      // As the browser does it: the utterance goes ahead at the first short pause and is
      // confirmed when the pause that ends it has passed. Times count from that moment, as
      // they always did, so runs with and without the head start can be compared.
      if (options.ahead) {
        session.submitAudio({ ...header, early: true }, pcm);
        await pause(E2E_HEAD_START_MS);
      }
      const startedAt = performance.now();
      if (options.ahead) session.commit(id, 'outgoing');
      else session.submitAudio(header, pcm);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        session.cancel(id);
      }, E2E_TIMEOUT_MS);
      await session.idle();
      clearTimeout(timer);

      const events = transport.messages.filter(({ message }) => 'id' in message && message.id === id);
      const find = <T extends ServerMessage['type']>(type: T) =>
        events.find(({ message }) => message.type === type) as
          { at: number; message: Extract<ServerMessage, { type: T }> } | undefined;
      const transcript = find('utterance.transcript');
      const translation = find('utterance.translation');
      const done = find('utterance.done');
      const dropped = find('utterance.dropped');
      const errored = find('utterance.error');
      const firstSpeech = transport.speech[0];
      const since = (at: number | undefined) => (at === undefined ? null : at - startedAt);

      const outcome: E2eRow['outcome'] = done ? 'done' : timedOut ? 'timeout' : errored ? 'error' : 'dropped';
      const detail = errored
        ? redact(`${errored.message.stage}/${errored.message.code}: ${errored.message.message}`)
        : dropped
          ? `${dropped.message.reason}${dropped.message.detail ? `: ${dropped.message.detail}` : ''}`
          : undefined;
      const heard = transcript?.message.text;
      const translated = translation?.message.translations[target];
      rateLimited = errored?.message.code === 'rate_limited' ? rateLimited + 1 : 0;

      rows.push({
        suite: 'e2e',
        provider: 'pipeline',
        set: options.set,
        item: item.id,
        direction,
        status: outcome === 'done' ? 'ok' : 'failed',
        ms: since(done?.at),
        outcome,
        ...(detail ? { detail, error: { kind: outcome, message: detail } } : {}),
        transcriptMs: since(transcript?.at),
        translationMs: since(translation?.at),
        speechMs: since(firstSpeech?.at),
        doneMs: since(done?.at),
        answeredBy: {
          stt: transcript?.message.provider ?? null,
          mt: translation?.message.provider ?? null,
          tts: firstSpeech?.header.provider ?? null,
        },
        ...(heard === undefined ? {} : { transcript: heard, wer: wordErrorRate(item.texts[source], heard) }),
        ...(translated === undefined
          ? {}
          : { translation: translated, chrf: chrfPlusPlus(item.texts[target], translated) }),
        ...(done?.message.notSpoken ? { notSpoken: done.message.notSpoken } : {}),
      });
      context.verbose(
        `e2e ${direction} ${item.id}: ${outcome}${detail ? ` (${detail})` : ''}\n  heard: ${heard ?? '-'}\n  said:  ${translated ?? '-'}`,
      );

      if (rateLimited >= STOP_AFTER_CONSECUTIVE_FAILURES) {
        const note = `e2e: ${rateLimited} utterances in a row were refused for rate limits; the remaining ones were skipped.`;
        context.notes.push(note);
        log(note);
        break directions;
      }
      await pause(E2E_GAP_MS);
    }
  }
  session.close();
  return rows;
}

// ---------------------------------------------------------------------------------------
// Live engine
// ---------------------------------------------------------------------------------------

/** The pieces the audio goes out in, as a microphone delivers it. */
const LIVE_CHUNK_MS = 100;
/** The model reports the end of a sentence only after it has heard silence this long. */
const LIVE_SILENCE_MS = 5_000;
/** New sessions opened right after another are reported to start slowly. */
const LIVE_DIRECTION_GAP_MS = 3_000;

/** What the harness knows about the sentence being sent while the events of a session arrive. */
interface LiveClip {
  timeline: VoiceTimeline;
  heard: string;
  said: string;
}

async function runLive(context: Context, items: Item[]): Promise<LiveRow[]> {
  const { options, services } = context;
  const provider = services.chains.live;
  const rows: LiveRow[] = [];
  if (!provider || !provider.isConfigured()) {
    context.notes.push(
      `live: ${provider ? 'no GEMINI_API_KEY' : 'the live engine is switched off (LIVE_ENGINE=off)'}; skipped.`,
    );
    log(context.notes[context.notes.length - 1] ?? '');
    return rows;
  }
  // The mock answers input with output and has no clock, so its run is paced by a virtual one.
  const clock = options.mock ? virtualClock() : realClock();
  const base = { suite: 'live' as const, provider: provider.id, set: options.set };
  const failedRow = (direction: string, item: Item, kind: string, message: string): LiveRow => ({
    ...base,
    item: item.id,
    direction,
    status: 'failed',
    ms: null,
    audioMs: 0,
    firstVoiceMs: null,
    lastVoiceMs: null,
    lastTextMs: null,
    error: { kind, message: redact(message) },
  });

  let first = true;
  for (const { source, target } of directionsOf(options.langs)) {
    const direction = `${source}>${target}`;
    if (!first && !options.mock) await sleep(LIVE_DIRECTION_GAP_MS);
    first = false;
    if (!provider.supports(source, target)) {
      context.notes.push(`live: ${direction} is not supported by ${provider.id}; skipped.`);
      continue;
    }

    let clip: LiveClip | null = null;
    let closedWith: { kind: string; message: string } | null = null;
    let session: LiveSession;
    try {
      session = await provider.open(
        { sourceLang: source, targetLang: target, signal: AbortSignal.timeout(provider.timeoutMs + 5_000) },
        {
          onAudio: (pcm, sampleRate) => clip?.timeline.audio(pcm, sampleRate, clock.now()),
          onSourceText: (text) => {
            if (clip) clip.heard += text;
          },
          onTargetText: (text) => {
            if (!clip) return;
            clip.said += text;
            clip.timeline.text(clock.now());
          },
          onClosing: () => undefined,
          onClose: (error) => {
            closedWith = error
              ? { kind: error.kind, message: error.message }
              : { kind: 'closed', message: 'the session was closed' };
          },
        },
      );
    } catch (error) {
      const kind = error instanceof ProviderError ? error.kind : 'error';
      const message = error instanceof Error ? error.message : String(error);
      log(`live ${direction}: could not open (${kind}): ${redact(message)}`);
      for (const item of items) rows.push(failedRow(direction, item, kind, message));
      continue;
    }

    const chunkSamples = Math.round((provider.inputSampleRate * LIVE_CHUNK_MS) / 1000);
    const silence = new Int16Array(chunkSamples);
    for (const item of items) {
      if (closedWith) {
        const { kind, message } = closedWith;
        rows.push(failedRow(direction, item, kind, message));
        continue;
      }
      if (provider.inputSampleRate !== UTTERANCE_SAMPLE_RATE) {
        rows.push(
          failedRow(
            direction,
            item,
            'unsupported',
            `the recordings are ${UTTERANCE_SAMPLE_RATE} Hz and the provider takes ${provider.inputSampleRate} Hz`,
          ),
        );
        continue;
      }
      const pcm = await loadPcm(item, source);
      const current: LiveClip = { timeline: new VoiceTimeline(), heard: '', said: '' };
      clip = current;
      const start = clock.now();
      let sent = 0;
      for (const piece of chunksOf(pcm, chunkSamples)) {
        session.send(piece);
        sent += piece.length;
        await clock.until(start + (sent / provider.inputSampleRate) * 1000);
      }
      const end = clock.now();
      for (let i = 1; i <= LIVE_SILENCE_MS / LIVE_CHUNK_MS; i++) {
        session.send(silence);
        await clock.until(end + i * LIVE_CHUNK_MS);
      }
      clip = null;

      const heard = current.heard.trim();
      const said = current.said.trim();
      const firstVoiceMs = current.timeline.firstVoiceAfter(start);
      const row: LiveRow = {
        ...base,
        item: item.id,
        direction,
        status: closedWith ? 'failed' : 'ok',
        ms: firstVoiceMs,
        audioMs: Math.round((pcm.length / provider.inputSampleRate) * 1000),
        firstVoiceMs,
        lastVoiceMs: current.timeline.lastVoiceAfter(end),
        lastTextMs: current.timeline.lastTextAfter(end),
        wer: wordErrorRate(item.texts[source], heard),
        chrf: said ? chrfPlusPlus(item.texts[target], said) : 0,
        heardRightLanguage: heardInSourceScript(source, heard),
        heard,
        said,
        ...(closedWith ? { error: closedWith } : {}),
      };
      rows.push(row);
      log(
        `  live ${direction} ${item.id}: WER ${((row.wer ?? 1) * 100).toFixed(0)}%  chrF++ ${(row.chrf ?? 0).toFixed(1)}  first voice ${row.firstVoiceMs ?? '-'} ms after the start, last voice ${row.lastVoiceMs ?? '-'} ms after the end${row.heardRightLanguage ? '' : '  (heard in the wrong language)'}`,
      );
      context.verbose(`  heard: ${heard || '-'}\n  said:  ${said || '-'}`);
    }
    session.close();
  }
  return rows;
}

// ---------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const startedAt = new Date();

  let env = process.env;
  if (options.mock) env = { ...process.env, TARJUMAN_MOCK: '1' };
  else {
    const envFile = loadEnvFile(path.join(PROJECT_ROOT, '.env'));
    if (envFile.problem) log(envFile.problem);
  }
  const services = await createServices(loadConfig(env), env);
  for (const warning of services.warnings) log(`warning: ${redact(warning)}`);

  const notes: string[] = [];
  const context: Context = {
    options,
    services,
    notes,
    verbose: (message) => {
      if (options.verbose) log(message);
    },
  };

  const known = new Set(
    [services.chains.stt, services.chains.mt, services.chains.tts].flatMap((chain) =>
      chain.providers.map((p) => p.id),
    ),
  );
  const unknown = (options.providers ?? []).filter((id) => !known.has(id));
  if (unknown.length > 0)
    fail(`--providers: unknown id(s) ${unknown.join(', ')}. Known ids: ${[...known].join(', ')}.`);

  const configured = {
    stt: selectProviders(context, services.chains.stt.providers).map((provider) => provider.id),
    mt: selectProviders(context, services.chains.mt.providers).map((provider) => provider.id),
    tts: selectProviders(context, services.chains.tts.providers).map((provider) => provider.id),
  };
  log(
    `Providers: stt ${configured.stt.join(', ') || '(none)'} | mt ${configured.mt.join(', ') || '(none)'} | tts ${configured.tts.join(', ') || '(none)'}`,
  );

  const items = options.set === 'fleurs' ? await loadFleurs() : await loadMeeting();
  const chosen = pick(items, options.limit);
  const meetingItems = options.set === 'meeting' ? items : await loadMeeting();

  const needsAudio = options.suites.some((suite) => suite === 'stt' || suite === 'e2e' || suite === 'live');
  let audioReady = true;
  if (needsAudio && options.set === 'meeting') {
    audioReady = await ensureMeetingAudio(chosen, options.langs, services, options, notes);
  }

  const rows: Row[] = [];
  for (const suite of options.suites) {
    if (suite !== 'e2e' && suite !== 'live' && configured[suite].length === 0) {
      notes.push(
        `${suite}: no configured provider${options.providers ? ' among --providers' : ''}; skipped.`,
      );
      log(notes[notes.length - 1] ?? '');
      continue;
    }
    if ((suite === 'stt' || suite === 'e2e' || suite === 'live') && !audioReady) continue;
    if (suite === 'e2e' && options.providers) {
      notes.push(
        'e2e: --providers is ignored; the app chains are used as configured (STT_PROVIDERS, MT_PROVIDERS, TTS_PROVIDERS).',
      );
    }
    if (suite === 'live' && options.providers) {
      notes.push('live: --providers is ignored; the live engine is the one the app uses.');
    }
    if ((suite === 'e2e' || suite === 'live') && directionsOf(options.langs).length === 0) {
      notes.push(`${suite}: needs at least two languages.`);
      continue;
    }
    log(
      `Running ${suite} (${chosen.length} sentence(s) per ${suite === 'mt' || suite === 'e2e' || suite === 'live' ? 'direction' : 'language'})...`,
    );
    if (suite === 'stt') rows.push(...(await runStt(context, chosen)));
    else if (suite === 'mt') rows.push(...(await runMt(context, chosen)));
    else if (suite === 'tts') rows.push(...(await runTts(context, meetingItems)));
    else if (suite === 'live') rows.push(...(await runLive(context, chosen)));
    else rows.push(...(await runE2e(context, chosen)));
  }

  const summary: Summary = {};
  for (const suite of options.suites) {
    const section = summarizeSuite(
      suite,
      rows.filter((row) => row.suite === suite),
    );
    if (section) summary[suite] = section;
  }

  const out =
    options.out ??
    path.join(BENCH_DIR, 'results', `${startedAt.toISOString().replace(/[:.]/g, '-')}-${options.label}.json`);
  await mkdir(path.dirname(out), { recursive: true });
  await writeFile(
    out,
    `${JSON.stringify({ label: options.label, startedAt: startedAt.toISOString(), options, providers: configured, notes, rows, summary }, null, 2)}\n`,
  );

  console.log(`\n# Benchmark "${options.label}" (${options.set}${options.mock ? ', mock providers' : ''})\n`);
  console.log(renderMarkdown(summary));
  if (notes.length > 0) console.log(`\nNotes:\n${notes.map((note) => `- ${note}`).join('\n')}`);
  console.log(`\nResult file: ${out}`);
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(error instanceof ConfigError ? `\n${error.message}\n` : error);
    process.exit(1);
  });
