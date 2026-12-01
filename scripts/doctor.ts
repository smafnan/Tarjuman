import path from 'node:path';

import type { DiagnosticResult } from '../src/shared/api';
import type { ProviderKind } from '../src/shared/protocol';
import { ConfigError, loadConfig, PROJECT_ROOT } from '../src/server/config';
import { loadEnvFile } from '../src/server/env';
import { createServices } from '../src/server/services';

/**
 * `npm run doctor` — checks the setup from the command line: which keys are present,
 * and whether every provider actually answers. Sends one small real request per
 * configured provider, and opens (and closes) one session with the live model. Exit code 0
 * when speech recognition, translation and voice each have at least one working provider;
 * the live engine is an extra, and the app works without it.
 *
 *   npm run doctor            human-readable report
 *   npm run doctor -- --json  the raw report
 */

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code: number, text: string) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text);
const green = (text: string) => paint(32, text);
const red = (text: string) => paint(31, text);
const yellow = (text: string) => paint(33, text);
const dim = (text: string) => paint(2, text);
const bold = (text: string) => paint(1, text);

const KIND_TITLE: Record<ProviderKind, string> = {
  stt: 'Speech recognition',
  mt: 'Translation',
  tts: 'Voice',
};

const MARK: Record<DiagnosticResult['outcome'], string> = {
  ok: green('OK  '),
  warning: yellow('WARN'),
  failed: red('FAIL'),
  skipped: dim('skip'),
};

/** Answered: a warning is about the quality of the answer, not about the connection. */
const works = (result: DiagnosticResult) => result.outcome === 'ok' || result.outcome === 'warning';

const ADVICE: Record<ProviderKind, string> = {
  stt: 'add GROQ_API_KEY (free, https://console.groq.com/keys) or GEMINI_API_KEY (free, https://aistudio.google.com/apikey) to .env or under Settings in the app',
  mt: 'add GROQ_API_KEY or GEMINI_API_KEY (both free) to .env or under Settings in the app',
  tts: 'the keyless Edge voices need outbound access to speech.platform.bing.com; alternatively set AZURE_SPEECH_KEY',
};

async function main(): Promise<number> {
  const json = process.argv.includes('--json');
  const envFile = loadEnvFile(path.join(PROJECT_ROOT, '.env'));
  // stderr, so that --json output stays parseable.
  if (envFile.problem) console.error(red(envFile.problem));
  const config = loadConfig();
  const services = await createServices(config);

  if (!json) {
    console.log(bold('\nKeys'));
    for (const key of services.keys.status()) {
      const state = key.set
        ? green(`set (${key.source === 'env' ? 'environment' : 'saved in the app'}, ${key.hint})`)
        : dim('not set');
      console.log(`  ${key.name.padEnd(24)} ${state}`);
    }
    if (config.mock) console.log(dim('\n  TARJUMAN_MOCK is on: every provider below is an offline fake.'));
    for (const warning of services.warnings) console.log(red(`\n  ${warning}`));
    console.log(dim('\nTesting providers (one small request each)…'));
  }

  // Next to each other: the live model is a connection of its own.
  const [report, live] = await Promise.all([services.diagnose(), services.checkLive()]);
  if (json) {
    console.log(JSON.stringify({ ...report, live }, null, 2));
  }

  const kinds: ProviderKind[] = ['stt', 'mt', 'tts'];
  const missing: ProviderKind[] = [];
  for (const kind of kinds) {
    const results = report.results.filter((result) => result.kind === kind);
    if (!results.some(works)) missing.push(kind);
    if (json) continue;
    console.log(bold(`\n${KIND_TITLE[kind]}`));
    // The id in brackets is what STT_PROVIDERS / MT_PROVIDERS / TTS_PROVIDERS expect.
    const names = results.map((result) => `${result.label} ${dim(`[${result.id}]`)}`);
    const plain = results.map((result) => `${result.label} [${result.id}]`.length);
    const width = Math.max(0, ...plain);
    results.forEach((result, index) => {
      const time = result.outcome === 'skipped' ? '' : `${String(result.ms).padStart(5)} ms  `;
      const pad = ' '.repeat(width - (plain[index] ?? 0));
      console.log(`  ${MARK[result.outcome]}  ${names[index]}${pad}  ${dim(time)}${result.detail}`);
    });
    if (results.length === 0) console.log(dim('  (no provider selected)'));
  }

  if (!json) {
    console.log(bold('\nLive'));
    const name = live.label ?? 'Live engine';
    const time = live.outcome === 'skipped' ? '' : `${String(live.ms).padStart(5)} ms  `;
    console.log(`  ${MARK[live.outcome]}  ${name}  ${dim(time)}${live.detail}`);
    if (live.outcome !== 'ok') {
      console.log(
        dim(
          '  Without the live engine every sentence is interpreted once it has ended, as selected by "Sentence" in the app.',
        ),
      );
    }

    if (report.results.some((result) => result.kind === 'stt' && works(result))) {
      console.log(
        dim(
          '\n  Speech recognition was sent a tone without words: this shows that it answers and whether it\n  invents words, not how well it recognizes speech.',
        ),
      );
    }
    console.log('');
    if (missing.length === 0) {
      console.log(green('Everything needed for a call is working.'));
    } else {
      for (const kind of missing) {
        const selected = report.results.some((result) => result.kind === kind);
        const advice = selected
          ? ADVICE[kind]
          : `the provider list ${kind.toUpperCase()}_PROVIDERS in .env selects none that exists (see the ids in brackets above and docs/PROVIDERS.md)`;
        console.log(red(`${KIND_TITLE[kind]} has no working provider: `) + advice + '.');
      }
    }
    console.log('');
  }
  return missing.length === 0 ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(error instanceof ConfigError ? `\n${error.message}\n` : error);
    process.exit(1);
  });
