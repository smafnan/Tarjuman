import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { ConfigError, loadConfig, PROJECT_ROOT } from './config';
import { loadEnvFile } from './env';
import { isTarjumanAt, localPageUrl, openInBrowser, startFailureText } from './launch';

/**
 * The start of the installed app: Tarjuman.exe runs this with the bundled Node, without a
 * window. It shows the page of a Tarjuman that already runs, or starts the server in the
 * background and waits until it answers (the server then opens the page itself, and ends by
 * itself once no page has been open for a while). What goes wrong is written to the file
 * named by --error-file, which Tarjuman.exe shows in a message box: there is no console.
 */

const START_TIMEOUT_MS = 30_000;
const POLL_MS = 250;

class StartError extends Error {}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

/** In the user's profile, not the program folder: an update or an uninstall keeps the keys. */
function userFolders(env: NodeJS.ProcessEnv): { data: string; logs: string } {
  const data = env.APPDATA ? path.join(env.APPDATA, 'Tarjuman') : path.join(PROJECT_ROOT, 'data');
  return { data, logs: env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Tarjuman') : data };
}

async function start(): Promise<void> {
  const envFile = loadEnvFile(path.join(PROJECT_ROOT, '.env'));
  if (envFile.problem) throw new StartError(envFile.problem);
  const folders = userFolders(process.env);
  // A DATA_DIR in .env was loaded above and wins.
  process.env.DATA_DIR ??= folders.data;
  const config = loadConfig();

  if (await isTarjumanAt(config.port)) {
    openInBrowser(localPageUrl(config.port, config.accessToken));
    return;
  }

  mkdirSync(folders.logs, { recursive: true });
  const logFile = path.join(folders.logs, 'tarjuman.log');
  const log = openSync(logFile, 'w');
  let exitCode: number | null = null;
  const server = spawn(
    process.execPath,
    ['--enable-source-maps', path.join(import.meta.dirname, 'index.js'), '--open', '--exit-when-idle'],
    // Detached and hidden: it outlives this launcher, and has no window to close by mistake.
    { cwd: PROJECT_ROOT, detached: true, windowsHide: true, stdio: ['ignore', log, log] },
  );
  closeSync(log);
  server.on('error', () => {
    exitCode ??= 1;
  });
  server.on('exit', (code) => {
    exitCode = code ?? 1;
  });
  server.unref();

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    // 0: another Tarjuman took the port in the meantime, and the server showed its page.
    if (exitCode === 0) return;
    if (exitCode !== null) throw new StartError(startFailureText(readFileSync(logFile, 'utf8'), logFile));
    if (await isTarjumanAt(config.port)) return;
    await sleep(POLL_MS);
  }
  throw new StartError(
    `Tarjuman did not start within ${START_TIMEOUT_MS / 1_000} seconds.\n\nDetails: ${logFile}`,
  );
}

const errorFile = argument('--error-file');
start().then(
  () => process.exit(0),
  (error: unknown) => {
    const message =
      error instanceof StartError || error instanceof ConfigError
        ? error.message
        : `Tarjuman could not start: ${error instanceof Error ? error.message : String(error)}`;
    if (errorFile) writeFileSync(errorFile, message, 'utf8');
    else console.error(message);
    process.exit(1);
  },
);
