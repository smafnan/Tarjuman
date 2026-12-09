import path from 'node:path';

import { ConfigError, PROJECT_ROOT } from './config';
import { loadEnvFile } from './env';
import { buildHub, loadHubConfig } from './room/hubServer';

/**
 * npm run hub: the room hub of an office (see src/shared/room.ts and docs/DEPLOYMENT.md).
 * One of these runs where every Tarjuman can reach it; it needs no API keys and hears no
 * audio. Settings: HUB_TOKEN (required), HUB_PORT (8790), HUB_HOST (0.0.0.0).
 */
async function main(): Promise<void> {
  const envFile = loadEnvFile(path.join(PROJECT_ROOT, '.env'));
  if (envFile.problem) console.warn(`\n${envFile.problem}\n`);
  const config = loadHubConfig();
  const { app } = await buildHub(config, {
    logger: {
      level: config.logLevel,
      redact: ['req.headers.authorization'],
      serializers: {
        // The path only: the room's name is in the query string.
        req: (request: { method?: string; url?: string; ip?: string }) => ({
          method: request.method,
          url: request.url?.split('?')[0],
          remoteAddress: request.ip,
        }),
      },
    },
  });

  const shutdown = () => {
    void app.close().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 3_000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  try {
    await app.listen({ port: config.port, host: config.host });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error;
    console.error(
      `\nPort ${config.port} cannot be used (${code === 'EADDRINUSE' ? 'another program has it' : 'not allowed'}). ` +
        'Set HUB_PORT=<another number> and start the hub again.\n',
    );
    process.exit(1);
  }
  app.log.info(`Tarjuman hub is ready on port ${config.port}. Apps reach it as ROOM_SERVER with ROOM_TOKEN.`);
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) console.error(`\n${error.message}\n`);
  else console.error(error);
  process.exit(1);
});
