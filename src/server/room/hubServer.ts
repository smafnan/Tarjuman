import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';

import { ROOM_LIMITS, ROOM_PATH } from '../../shared/room';
import { ConfigError } from '../config';
import { bearerToken, safeEqual } from '../http/security';
import { RoomHub } from './hub';

/**
 * The hub as a program: one address that every Tarjuman of the office can reach. It answers
 * two things: `/room` (a WebSocket, see shared/room.ts) and `/api/health`.
 *
 * Everyone who knows the token can join any room whose name they know, so the token is
 * always required, and the hub belongs behind TLS (a reverse proxy) as soon as it is reached
 * over anything but the office network: the sentences of a meeting pass through it.
 */

export interface HubConfig {
  port: number;
  host: string;
  token: string;
  logLevel: string;
}

export const HUB_HEALTH_APP = 'tarjuman-hub';

const hubEnv = z.object({
  HUB_PORT: z.coerce.number().int().min(1).max(65535).default(8790),
  /** Every interface by default: a hub that only this computer reaches is of no use. */
  HUB_HOST: z.string().min(1).default('0.0.0.0'),
  HUB_TOKEN: z.string().min(8),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export function loadHubConfig(env: NodeJS.ProcessEnv = process.env): HubConfig {
  const provided = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== ''),
  );
  const parsed = hubEnv.safeParse(provided);
  if (!parsed.success) {
    const missingToken = parsed.error.issues.some((issue) => issue.path[0] === 'HUB_TOKEN');
    throw new ConfigError(
      missingToken
        ? 'The hub needs a token that the apps send with every connection: set HUB_TOKEN to a secret of ' +
            'at least 8 characters (in .env, or in the environment), and give the same value to the apps as ROOM_TOKEN.'
        : `Invalid configuration: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
    );
  }
  const e = parsed.data;
  return { port: e.HUB_PORT, host: e.HUB_HOST, token: e.HUB_TOKEN, logLevel: e.LOG_LEVEL };
}

export async function buildHub(
  config: HubConfig,
  options: { logger?: boolean | Record<string, unknown> } = {},
): Promise<{ app: FastifyInstance; hub: RoomHub }> {
  const hub = new RoomHub();
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: 16 * 1024 });
  await app.register(fastifyWebsocket, { options: { maxPayload: ROOM_LIMITS.messageBytes } });

  app.get('/api/health', async () => ({ ok: true, app: HUB_HEALTH_APP, ...hub.stats }));

  app.get(ROOM_PATH, { websocket: true }, (socket, request) => {
    const refuse = (message: string) => {
      socket.send(JSON.stringify({ type: 'error', message }));
      socket.close(1008, 'refused');
    };
    // An app's engine connects, never a web page: a page that tries carries an Origin.
    if (request.headers.origin) return refuse('Rooms are joined from the Tarjuman app.');
    const token = bearerToken(request.headers.authorization);
    if (!token || !safeEqual(token, config.token)) {
      request.log.warn('room connection refused: missing or wrong token');
      return refuse('The room server refused the token.');
    }
    const code = (request.query as Record<string, unknown> | undefined)?.code;
    const handlers = hub.connect(typeof code === 'string' ? code : '', {
      send: (text) => {
        if (socket.readyState === socket.OPEN) socket.send(text);
      },
      close: () => socket.close(1008, 'closed by the hub'),
    });
    if (!handlers) return;
    // Counts only: who said what in which room is nobody's business here.
    request.log.info(hub.stats, 'member connected');
    socket.on('message', (data, isBinary) => {
      if (!isBinary) handlers.onMessage(data.toString());
    });
    socket.on('close', () => {
      handlers.onClose();
      request.log.info(hub.stats, 'member left');
    });
    socket.on('error', () => socket.terminate());
  });

  return { app, hub };
}
