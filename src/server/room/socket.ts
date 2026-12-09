import { HttpsProxyAgent } from 'https-proxy-agent';
import WebSocket from 'ws';

import { ROOM_LIMITS } from '../../shared/room';
import { isOfficeHost, type RoomConnector } from './link';

/** A hub that says nothing for this long is taken for gone, so that the link can try again. */
const PING_MS = 25_000;

function isLocal(url: string): boolean {
  try {
    return isOfficeHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

function describe(error: Error & { code?: string }): string {
  switch (error.code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return 'The room server was not found under that address.';
    case 'ECONNREFUSED':
      return 'The room server does not answer: it may not be running.';
    case 'ETIMEDOUT':
    case 'ECONNRESET':
      return 'The room server could not be reached.';
    default:
      return `The room server could not be reached (${error.code ?? error.message}).`;
  }
}

/**
 * Connections to a room hub. `proxyUrl` is the company proxy, where there is one: Node's
 * WebSocket client does not pick it up from the environment by itself.
 */
export function roomConnector(proxyUrl: string | undefined): RoomConnector {
  const agent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
  return (url, token, events) => {
    const socket = new WebSocket(url, {
      agent: isLocal(url) ? undefined : agent,
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
      handshakeTimeout: 10_000,
      maxPayload: ROOM_LIMITS.messageBytes,
    });
    let over = false;
    let answered = true;
    const end = (reason: string) => {
      if (over) return;
      over = true;
      clearInterval(ping);
      events.onClose(reason);
    };
    const ping = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (!answered) return socket.terminate();
      answered = false;
      socket.ping();
    }, PING_MS);
    ping.unref();

    socket.on('open', () => events.onOpen());
    socket.on('pong', () => {
      answered = true;
    });
    socket.on('message', (data, isBinary) => {
      if (!isBinary) events.onMessage(data.toString());
    });
    socket.on('unexpected-response', (_request, response) => {
      end(
        response.statusCode === 401 || response.statusCode === 403
          ? 'The room server refused the token.'
          : `The room server answered with an error (${response.statusCode}).`,
      );
      socket.terminate();
    });
    socket.on('error', (error) => end(describe(error)));
    socket.on('close', () => end('The connection to the room server was lost.'));

    return {
      send: (text) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(text);
      },
      close: () => {
        over = true;
        clearInterval(ping);
        if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
        else socket.close();
      },
    };
  };
}
