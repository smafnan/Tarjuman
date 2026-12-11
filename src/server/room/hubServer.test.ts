import type { AddressInfo } from 'node:net';

import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

import { waitFor } from '../../../tests/unit/helpers';
import { ROOM_PROTOCOL, type RoomServerMessage } from '../../shared/room';
import { ConfigError } from '../config';
import { RoomLink, type RoomStatus } from './link';
import { buildHub, HUB_HEALTH_APP, loadHubConfig } from './hubServer';
import { roomConnector } from './socket';

const TOKEN = 'office-secret';

describe('loadHubConfig', () => {
  it('needs HUB_TOKEN and names it in the message', () => {
    expect(() => loadHubConfig({})).toThrow(ConfigError);
    expect(() => loadHubConfig({})).toThrow(/HUB_TOKEN/);
    expect(() => loadHubConfig({ HUB_TOKEN: '   ' })).toThrow(/HUB_TOKEN/);
  });

  it('refuses a token shorter than 8 characters', () => {
    expect(() => loadHubConfig({ HUB_TOKEN: 'short' })).toThrow(/HUB_TOKEN/);
    expect(loadHubConfig({ HUB_TOKEN: '12345678' }).token).toBe('12345678');
  });

  it('has defaults for the rest', () => {
    expect(loadHubConfig({ HUB_TOKEN: TOKEN })).toEqual({
      port: 8790,
      host: '0.0.0.0',
      token: TOKEN,
      logLevel: 'info',
    });
  });

  it('takes the values from the environment it is given', () => {
    expect(
      loadHubConfig({ HUB_TOKEN: TOKEN, HUB_PORT: '9001', HUB_HOST: '127.0.0.1', LOG_LEVEL: 'warn' }),
    ).toEqual({ port: 9001, host: '127.0.0.1', token: TOKEN, logLevel: 'warn' });
  });

  it('treats empty values as not set and refuses an impossible port', () => {
    expect(loadHubConfig({ HUB_TOKEN: TOKEN, HUB_PORT: '', HUB_HOST: '' }).port).toBe(8790);
    expect(() => loadHubConfig({ HUB_TOKEN: TOKEN, HUB_PORT: '70000' })).toThrow(ConfigError);
    expect(() => loadHubConfig({ HUB_TOKEN: TOKEN, HUB_PORT: '70000' })).toThrow(/HUB_PORT/);
  });
});

// ---------------------------------------------------------------------------------------
// The real hub on a real socket
// ---------------------------------------------------------------------------------------

interface Client {
  ws: WebSocket;
  messages: RoomServerMessage[];
  closed: boolean;
  send(message: unknown): void;
}

const apps: FastifyInstance[] = [];
const sockets: WebSocket[] = [];

async function start(heartbeatMs?: number) {
  const { app, hub } = await buildHub(
    { port: 0, host: '127.0.0.1', token: TOKEN, logLevel: 'silent' },
    heartbeatMs === undefined ? {} : { heartbeatMs },
  );
  await app.listen({ host: '127.0.0.1', port: 0 });
  apps.push(app);
  const { port } = app.server.address() as AddressInfo;
  return { app, hub, port, http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/room` };
}

function connect(
  url: string,
  options: { token?: string | null; origin?: string; answersPings?: boolean } = {},
): Client {
  const token = options.token === undefined ? TOKEN : options.token;
  const ws = new WebSocket(url, {
    headers: token ? { authorization: `Bearer ${token}` } : undefined,
    origin: options.origin,
    // A computer that went to sleep: its connection is open, and nothing answers.
    autoPong: options.answersPings ?? true,
  });
  sockets.push(ws);
  const client: Client = {
    ws,
    messages: [],
    closed: false,
    send: (message) => ws.send(JSON.stringify(message)),
  };
  ws.on('message', (data) => client.messages.push(JSON.parse(data.toString()) as RoomServerMessage));
  ws.on('close', () => {
    client.closed = true;
  });
  // A refused connection also errors in some cases; the test looks at what it received.
  ws.on('error', () => {
    client.closed = true;
  });
  return client;
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const app of apps.splice(0)) await app.close();
});

describe('the hub as a server', () => {
  it('drops a member that no longer answers, and keeps one that does', async () => {
    const hub = await start(40);
    const asleep = connect(`${hub.ws}?code=weekly`, { answersPings: false });
    const awake = connect(`${hub.ws}?code=weekly`);
    await waitFor(() => hub.hub.stats.members === 2, 'both members to be in the room');
    await waitFor(() => asleep.closed, 'the silent member to be dropped');
    // Several heartbeats later the one that answers is still there.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(awake.closed).toBe(false);
    expect(hub.hub.stats).toEqual({ rooms: 1, members: 1 });
  });

  it('answers /api/health with its counts', async () => {
    const hub = await start();
    const response = await fetch(`${hub.http}/api/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, app: HUB_HEALTH_APP, rooms: 0, members: 0 });
    expect(HUB_HEALTH_APP).toBe('tarjuman-hub');
  });

  it('answers a connection without a token with an error and closes it', async () => {
    const hub = await start();
    const client = connect(`${hub.ws}?code=weekly`, { token: null });
    await waitFor(() => client.closed, 'the connection to be closed');
    expect(client.messages).toEqual([{ type: 'error', message: 'The room server refused the token.' }]);
    expect(hub.hub.stats).toEqual({ rooms: 0, members: 0 });
  });

  it('answers a connection with a wrong token with an error and closes it', async () => {
    const hub = await start();
    const client = connect(`${hub.ws}?code=weekly`, { token: 'not-the-token' });
    await waitFor(() => client.closed, 'the connection to be closed');
    expect(client.messages[0]).toMatchObject({ type: 'error' });
    expect(hub.hub.stats.members).toBe(0);
  });

  it('refuses a connection that carries an Origin header, also with the right token', async () => {
    const hub = await start();
    const client = connect(`${hub.ws}?code=weekly`, { origin: 'http://evil.example' });
    await waitFor(() => client.closed, 'the connection to be closed');
    expect(client.messages[0]).toMatchObject({ type: 'error', message: expect.stringMatching(/app/) });
    expect(hub.hub.stats.members).toBe(0);
  });

  it('refuses a bad room name', async () => {
    const hub = await start();
    const client = connect(`${hub.ws}?code=x`);
    await waitFor(() => client.closed, 'the connection to be closed');
    expect(client.messages).toEqual([{ type: 'error', message: 'That is not a room name.' }]);
  });

  it('lets two members with the right token exchange a sentence once both are active', async () => {
    const hub = await start();
    const anna = connect(`${hub.ws}?code=weekly`);
    const bob = connect(`${hub.ws}?code=weekly`);
    await Promise.all([
      new Promise((resolve) => anna.ws.once('open', resolve)),
      new Promise((resolve) => bob.ws.once('open', resolve)),
    ]);
    anna.send({ type: 'hello', protocol: ROOM_PROTOCOL, name: 'Anna', speaks: 'de' });
    bob.send({ type: 'hello', protocol: ROOM_PROTOCOL, name: 'Bob', speaks: 'ur' });
    await waitFor(
      () =>
        bob.messages.some((message) => message.type === 'welcome') &&
        anna.messages.some((message) => message.type === 'welcome'),
      'both to be welcomed',
    );
    anna.send({ type: 'presence', active: true, audible: true });
    bob.send({ type: 'presence', active: true, audible: false });
    await waitFor(() => hub.hub.stats.members === 2, 'both members');
    await waitFor(() => {
      const last = anna.messages.filter((message) => message.type === 'members').at(-1);
      return last?.type === 'members' && last.members.every((member) => member.active);
    }, 'both to be active');

    anna.send({
      type: 'said',
      id: 's1',
      lang: 'de',
      text: 'Wir veröffentlichen nächste Woche die neue Version.',
      translations: { en: 'We release next week.' },
      callLang: 'en',
    });
    await waitFor(() => bob.messages.some((message) => message.type === 'said'), 'the sentence');
    const said = bob.messages.find((message) => message.type === 'said');
    expect(said).toMatchObject({
      type: 'said',
      name: 'Anna',
      saying: { id: 's1', lang: 'de', translations: { en: 'We release next week.' }, callLang: 'en' },
    });
    expect(anna.messages.some((message) => message.type === 'said')).toBe(false);

    const health = await (await fetch(`${hub.http}/api/health`)).json();
    expect(health).toMatchObject({ rooms: 1, members: 2 });
    anna.ws.close();
    await waitFor(() => hub.hub.stats.members === 1, 'Anna to be gone');
  });
});

describe('RoomLink on a real hub through the real connector', () => {
  it('joins the room', async () => {
    const hub = await start();
    const statuses: RoomStatus[] = [];
    const link = new RoomLink(
      {
        connect: roomConnector(undefined),
        defaults: { server: undefined, token: undefined },
        onStatus: (status) => void statuses.push(status),
        onSaid: () => undefined,
      },
      'ur',
    );
    try {
      link.join({ code: 'weekly', name: 'Bilal', server: hub.http, token: TOKEN });
      await waitFor(() => statuses.at(-1)?.state === 'joined', 'the room to be joined');
      expect(statuses[0]?.state).toBe('connecting');
      expect(statuses.some((status) => status.state === 'failed')).toBe(false);
      expect(statuses.at(-1)?.members).toEqual([
        expect.objectContaining({ name: 'Bilal', speaks: 'ur', active: false }),
      ]);
      expect(hub.hub.stats).toEqual({ rooms: 1, members: 1 });
    } finally {
      link.close();
    }
  });

  it('fails with a detail that mentions the token when the token is wrong', async () => {
    const hub = await start();
    const statuses: RoomStatus[] = [];
    const link = new RoomLink(
      {
        connect: roomConnector(undefined),
        defaults: { server: undefined, token: undefined },
        onStatus: (status) => void statuses.push(status),
        onSaid: () => undefined,
      },
      'ur',
    );
    try {
      link.join({ code: 'weekly', name: 'Bilal', server: hub.http, token: 'wrong-token' });
      await waitFor(() => statuses.some((status) => status.state === 'failed'), 'a failed state');
      // Give the closing of the connection time to arrive: it must not hide the reason.
      await new Promise((resolve) => setTimeout(resolve, 150));
      const last = statuses.at(-1);
      expect(last?.state).toBe('failed');
      expect(last?.detail).toMatch(/token/);
    } finally {
      link.close();
    }
  });
});
