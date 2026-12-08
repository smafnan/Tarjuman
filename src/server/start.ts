import type { FastifyInstance } from 'fastify';

import { isLoopbackHost, type AppConfig } from './config';
import { buildApp } from './http/app';
import { createServices, type Services } from './services';

export interface StartOptions {
  /** Readable lines for a terminal instead of JSON lines. */
  pretty?: boolean;
  /** Told the number of open pages whenever it changes. */
  onConnections?: (count: number) => void;
}

export interface RunningServer {
  app: FastifyInstance;
  services: Services;
}

/**
 * Builds the server and starts listening: what `npm start` and the desktop app have in common.
 * Rejects with the error of `listen` when the port cannot be used (see `listenErrorMessage`).
 */
export async function startServer(config: AppConfig, options: StartOptions = {}): Promise<RunningServer> {
  const services = await createServices(config);
  const app = await buildApp(services, {
    onConnections: options.onConnections,
    logger: {
      level: config.logLevel,
      // Never let a key that ends up in an error object reach the log.
      redact: ['req.headers.authorization', 'req.headers.cookie', '*.apiKey', '*.key'],
      serializers: {
        // Log the path only: the WebSocket URL carries the access token in its query string.
        req: (request: { method?: string; url?: string; ip?: string }) => ({
          method: request.method,
          url: request.url?.split('?')[0],
          remoteAddress: request.ip,
        }),
      },
      ...(options.pretty
        ? {
            transport: {
              target: 'pino-pretty',
              options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' },
            },
          }
        : {}),
    },
  });

  try {
    await app.listen({ port: config.port, host: config.host });
  } catch (error) {
    await app.close().catch(() => undefined);
    throw error;
  }

  const status = services.providerStatus();
  const ready = (kind: 'stt' | 'mt' | 'tts') =>
    status[kind]
      .filter((p) => p.state === 'ready')
      .map((p) => p.id)
      .join(', ') || 'NONE';
  const displayHost = isLoopbackHost(config.host) ? 'localhost' : config.host;
  app.log.info(`Tarjuman is ready: http://${displayHost}:${config.port}`);
  app.log.info(`speech recognition: ${ready('stt')}`);
  app.log.info(`translation:        ${ready('mt')}`);
  app.log.info(`voice:              ${ready('tts')}`);
  if (config.mock) app.log.warn('TARJUMAN_MOCK is on: all providers are offline fakes.');
  for (const warning of services.warnings) app.log.warn(warning);
  if (!services.chains.stt.hasConfigured()) {
    app.log.warn(
      'No speech-recognition key yet. Open the app and add a free Groq or Gemini key under Settings (typing still works without one).',
    );
  }
  return { app, services };
}
