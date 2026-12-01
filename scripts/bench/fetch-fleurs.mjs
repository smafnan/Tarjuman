import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';

/**
 * Downloads a small N-way parallel subset of FLEURS (Conneau et al. 2022, google/fleurs on
 * Hugging Face, CC-BY-4.0) for `npm run bench`: the same sentences read aloud in Urdu,
 * German and English, with their written text, so one recording serves as test input for
 * recognition and its text as the reference for translation.
 *
 *   npm run bench:fetch
 *
 * Writes data/bench/fleurs/<lang>/<id>.wav (16 kHz, mono, 16-bit) and manifest.json.
 * Idempotent: files that exist are kept. No token needed. Levels are normalised (see TARGET_RMS).
 *
 * Source: the dataset's own test.tsv (sentence ids and texts) and audio/test.tar.gz per
 * language, streamed and unpacked in memory until the chosen recordings have been found.
 * The datasets-server row API would be lighter, but it refuses the German and English
 * splits (their audio is stored in one oversized Parquet row group).
 */

const ROOT = path.resolve(import.meta.dirname, '..', '..', 'data', 'bench', 'fleurs');
const CONFIGS = { ur: 'ur_pk', de: 'de_de', en: 'en_us' };
const BASE = 'https://huggingface.co/datasets/google/fleurs/resolve/main/data';
const LANGS = Object.keys(CONFIGS);
const COUNT = 30;
const MIN_SECONDS = 3;
const MAX_SECONDS = 12;
const TARGET_RATE = 16_000;
// Many FLEURS recordings (English above all) peak below -40 dBFS, which the app's silence gate
// would rightly discard. A call delivers normal speech levels, so every file is scaled to one.
const TARGET_RMS = 0.07;
const MAX_PEAK = 0.9;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withRetry(label, task) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      console.error(`  ${label} failed (${error instanceof Error ? error.message : error}); retrying`);
      await sleep(2_000 * 2 ** attempt);
    }
  }
  throw lastError;
}

async function open(url, timeoutMs) {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return response;
}

/**
 * Every recording of the test split with what is needed to choose sentences. Columns of
 * FLEURS' test.tsv: id, file name, raw transcription, normalized transcription, characters,
 * number of samples, gender.
 */
async function listRecordings(config) {
  const text = await withRetry(`${config} test.tsv`, async () =>
    (await open(`${BASE}/${config}/test.tsv`, 60_000)).text(),
  );
  const rows = [];
  for (const line of text.split('\n')) {
    const cells = line.replace(/\r$/, '').split('\t');
    if (cells.length < 6) continue;
    rows.push({ id: Number(cells[0]), file: cells[1], text: cells[2], samples: Number(cells[5]) });
  }
  return rows;
}

/**
 * Stream audio/test.tar.gz of one language and collect the named files, stopping as soon as
 * all are found. Returns a Map of file name to bytes.
 */
async function unpack(config, wanted) {
  const found = new Map();
  const response = await open(`${BASE}/${config}/audio/test.tar.gz`, 15 * 60_000);
  const source = Readable.fromWeb(response.body);
  const gunzip = createGunzip();
  source.pipe(gunzip);

  let pending = Buffer.alloc(0);
  let body; // the entry being read: { name, size, padding, chunks, keep }
  const text = (header, from, length) => header.toString('utf8', from, from + length).replace(/\0.*$/s, '');

  await new Promise((resolve, reject) => {
    const done = () => {
      source.destroy();
      gunzip.destroy();
      resolve();
    };
    gunzip.on('error', reject);
    source.on('error', reject);
    gunzip.on('end', resolve);
    gunzip.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (!body) {
          if (pending.length < 512) return;
          const header = pending.subarray(0, 512);
          pending = pending.subarray(512);
          const name = text(header, 0, 100);
          if (!name) continue; // end-of-archive blocks
          const size = parseInt(text(header, 124, 12).trim() || '0', 8);
          // Only regular files matter; extended-header entries are skipped like the rest.
          const type = String.fromCharCode(header[156] || 48);
          const base = name.slice(name.lastIndexOf('/') + 1);
          const keep = (type === '0' || type === '\0') && wanted.has(base);
          body = { base, size, remaining: size, padding: (512 - (size % 512)) % 512, chunks: [], keep };
        }
        if (body.remaining > 0) {
          if (pending.length === 0) return;
          const take = Math.min(body.remaining, pending.length);
          if (body.keep) body.chunks.push(pending.subarray(0, take));
          pending = pending.subarray(take);
          body.remaining -= take;
          if (body.remaining > 0) return;
        }
        if (pending.length < body.padding) return;
        pending = pending.subarray(body.padding);
        if (body.keep) {
          found.set(body.base, new Uint8Array(Buffer.concat(body.chunks)));
          if (found.size === wanted.size) return done();
        }
        body = undefined;
      }
    });
  });
  return found;
}

/** Read a WAV of any common layout into mono float samples and its sample rate. */
function decodeWav(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a WAV file');
  let format;
  let data;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (tag(offset) === 'fmt ') {
      format = {
        code: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        rate: view.getUint32(body + 4, true),
        bits: view.getUint16(body + 14, true),
      };
      // WAVE_FORMAT_EXTENSIBLE keeps the real format code in the sub-format GUID.
      if (format.code === 0xfffe) format.code = view.getUint16(body + 24, true);
    } else if (tag(offset) === 'data') {
      data = { start: body, length: Math.min(size, bytes.length - body) };
      break;
    }
    offset = body + size + (size % 2);
  }
  if (!format || !data) throw new Error('WAV file without fmt or data chunk');
  const { code, channels, rate, bits } = format;
  const bytesPerSample = bits / 8;
  const frames = Math.floor(data.length / (bytesPerSample * channels));
  const sample = (position) => {
    if (code === 1 && bits === 16) return view.getInt16(position, true) / 32768;
    if (code === 3 && bits === 32) return view.getFloat32(position, true);
    if (code === 1 && bits === 32) return view.getInt32(position, true) / 2147483648;
    if (code === 1 && bits === 8) return (view.getUint8(position) - 128) / 128;
    throw new Error(`unsupported WAV encoding (format ${code}, ${bits} bit)`);
  };
  const mono = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame++) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel++) {
      sum += sample(data.start + (frame * channels + channel) * bytesPerSample);
    }
    mono[frame] = sum / channels;
  }
  return { samples: mono, rate };
}

/** Linear interpolation: good enough for speech that is already band-limited below 8 kHz. */
function resample(samples, from, to) {
  if (from === to) return samples;
  const length = Math.round((samples.length * to) / from);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const position = (i * from) / to;
    const left = Math.floor(position);
    const fraction = position - left;
    out[i] =
      (samples[left] ?? 0) * (1 - fraction) +
      (samples[Math.min(left + 1, samples.length - 1)] ?? 0) * fraction;
  }
  return out;
}

function normalizeLevel(samples) {
  let energy = 0;
  let peak = 0;
  for (const value of samples) {
    energy += value * value;
    peak = Math.max(peak, Math.abs(value));
  }
  const rms = Math.sqrt(energy / Math.max(1, samples.length));
  if (rms === 0) return samples;
  const gain = Math.min(TARGET_RMS / rms, MAX_PEAK / peak);
  return samples.map((value) => value * gain);
}

function encodeWav(samples, rate) {
  const wav = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(wav.buffer);
  const ascii = (offset, text) => [...text].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((value, i) => {
    const clipped = Math.max(-1, Math.min(1, value));
    view.setInt16(44 + i * 2, Math.round(clipped < 0 ? clipped * 0x8000 : clipped * 0x7fff), true);
  });
  return wav;
}

async function exists(file) {
  try {
    await readFile(file);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const manifestPath = path.join(ROOT, 'manifest.json');
  if (await exists(manifestPath)) {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    let complete = manifest.length === COUNT;
    for (const entry of manifest) {
      for (const lang of LANGS) if (!(await exists(path.join(ROOT, entry.audio[lang])))) complete = false;
    }
    if (complete) {
      console.log(`FLEURS subset already complete (${manifest.length} sentences in ${ROOT}).`);
      return;
    }
  }

  console.log('Reading the FLEURS test lists (ur, de, en)...');
  const byLang = {};
  for (const lang of LANGS) {
    const candidates = new Map();
    for (const row of await listRecordings(CONFIGS[lang])) {
      const seconds = row.samples / TARGET_RATE;
      // Several speakers read some sentences: the first recording of fitting length is enough.
      if (seconds >= MIN_SECONDS && seconds <= MAX_SECONDS && !candidates.has(row.id)) {
        candidates.set(row.id, row);
      }
    }
    byLang[lang] = candidates;
    console.log(`  ${lang}: ${candidates.size} sentences of ${MIN_SECONDS}-${MAX_SECONDS} s`);
  }

  const shared = [...byLang[LANGS[0]].keys()]
    .filter((id) => LANGS.every((lang) => byLang[lang].has(id)))
    .sort((a, b) => a - b);
  if (shared.length < COUNT) throw new Error(`only ${shared.length} sentences exist in all three languages`);
  // Evenly spread over the sorted ids rather than the first thirty, which come from one article.
  const chosen = Array.from({ length: COUNT }, (_, i) => shared[Math.floor((i * shared.length) / COUNT)]);

  for (const lang of LANGS) {
    await mkdir(path.join(ROOT, lang), { recursive: true });
    const missing = new Map();
    for (const id of chosen) {
      if (!(await exists(path.join(ROOT, lang, `${id}.wav`)))) missing.set(byLang[lang].get(id).file, id);
    }
    if (missing.size === 0) continue;
    console.log(
      `Downloading ${missing.size} recordings (${lang}); the archive is streamed until they are found...`,
    );
    const files = await withRetry(`${lang} audio`, () => unpack(CONFIGS[lang], new Set(missing.keys())));
    for (const [name, id] of missing) {
      const source = files.get(name);
      if (!source) throw new Error(`${name} is not in the ${lang} archive`);
      const { samples, rate } = decodeWav(source);
      const file = path.join(ROOT, lang, `${id}.wav`);
      // Written under another name first, so an interrupted run never leaves a truncated file.
      await writeFile(
        `${file}.part`,
        encodeWav(normalizeLevel(resample(samples, rate, TARGET_RATE)), TARGET_RATE),
      );
      await rename(`${file}.part`, file);
    }
  }

  const manifest = [];
  for (const id of chosen) {
    const entry = { id: String(id), texts: {}, audio: {}, seconds: {} };
    for (const lang of LANGS) {
      const relative = `${lang}/${id}.wav`;
      const bytes = await readFile(path.join(ROOT, relative));
      entry.texts[lang] = byLang[lang].get(id).text;
      entry.audio[lang] = relative;
      entry.seconds[lang] = Math.round(((bytes.length - 44) / 2 / TARGET_RATE) * 100) / 100;
    }
    manifest.push(entry);
    console.log(`  ${id}: ${LANGS.map((lang) => `${lang} ${entry.seconds[lang]} s`).join(', ')}`);
  }
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Done: ${manifest.length} sentences x ${LANGS.length} languages in ${ROOT}`);
  console.log('FLEURS: Conneau et al. 2022, CC-BY-4.0.');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
