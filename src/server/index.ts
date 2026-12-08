import path from 'node:path';

import type { FastifyInstance } from 'fastify';

import { ConfigError, loadConfig, PROJECT_ROOT } from './config';
import { listenErrorMessage, loadEnvFile } from './env';
import { IDLE_EXIT_MS, IdleExit, isTarjumanAt, localPageUrl, openInBrowser } from './launch';
import { startServer } from './start';

/**
 * Flags:
 *   --open            show the app in the default browser once the server is listening, or
 *                     the running Tarjuman's page when one already uses the port
 *   --exit-when-idle  end once no page has been open for a while
 */
async function main(): Promise<void> {
  // Next to package.json, not in the working directory: a shortcut starts the server elsewhere.
  const envFile = loadEnvFile(path.join(PROJECT_ROOT, '.env'));
  if (envFile.problem)
    console.warn(`
${envFile.problem}
`);
  const config = loadConfig();
  const open = process.argv.includes('--open');
  const pageUrl = localPageUrl(config.port, config.accessToken);

  let shutdown: (reason: string) => void = () => undefined;
  const idle = process.argv.includes('--exit-when-idle')
    ? new IdleExit(IDLE_EXIT_MS, () => shutdown('no page open'))
    : null;

  let app: FastifyInstance;
  try {
    ({ app } = await startServer(config, {
      pretty: process.stdout.isTTY && process.env.NODE_ENV !== 'production',
      onConnections: (count) => idle?.update(count),
    }));
  } catch (error) {
    // Started a second time: show the Tarjuman that runs instead of failing.
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (open && code === 'EADDRINUSE' && (await isTarjumanAt(config.port))) {
      console.log(`Tarjuman is already running: ${pageUrl}`);
      openInBrowser(pageUrl);
      process.exit(0);
    }
    const message = listenErrorMessage(error, config.port);
    if (!message) throw error;
    console.error(`
${message}
`);
    process.exit(1);
  }

  shutdown = (reason: string) => {
    idle?.stop();
    app.log.info({ reason }, 'shutting down');
    // Open calls would otherwise keep the process alive forever.
    void app.close().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 3_000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // Always by the local name: "0.0.0.0" is where the server listens, not an address a
  // browser can open, and only localhost may use the microphone without HTTPS.
  if (open) openInBrowser(pageUrl);
  if (idle) {
    app.log.info(`ends by itself ${IDLE_EXIT_MS / 60_000} minutes after the last page closes`);
    idle.update(0);
  }
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(`\n${error.message}\n`);
  } else {
    console.error(error);
  }
  process.exit(1);
});
