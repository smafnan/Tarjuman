import { describe, expect, it } from 'vitest';

import type { RoomSaying } from '../../shared/room';
import { ROOM_PROTOCOL } from '../../shared/room';
import { RoomLink, roomUrl, type RoomConnector, type RoomSocketEvents, type RoomStatus } from './link';

interface FakeSocket {
  url: string;
  token: string | undefined;
  events: RoomSocketEvents;
  sent: Record<string, unknown>[];
  closed: boolean;
}

interface Timer {
  callback: () => void;
  ms: number;
  cleared: boolean;
}

const GERMAN = 'Wir veröffentlichen nächste Woche die neue Version.';
const ENGLISH = 'We will release the new version next week.';

function setup(
  defaults: { server: string | undefined; token: string | undefined } = {
    server: undefined,
    token: undefined,
  },
) {
  const sockets: FakeSocket[] = [];
  const statuses: RoomStatus[] = [];
  const said: { from: string; name: string; saying: RoomSaying }[] = [];
  const timers: Timer[] = [];
  let time = 1_000_000;

  const connect: RoomConnector = (url, token, events) => {
    const socket: FakeSocket = { url, token, events, sent: [], closed: false };
    sockets.push(socket);
    return {
      send: (text) => void socket.sent.push(JSON.parse(text) as Record<string, unknown>),
      close: () => {
        socket.closed = true;
      },
    };
  };

  const link = new RoomLink(
    {
      connect,
      defaults,
      onStatus: (status) => void statuses.push(status),
      onSaid: (from, name, saying) => void said.push({ from, name, saying }),
      now: () => time,
      timers: {
        set: (callback, ms) => {
          const timer: Timer = { callback, ms, cleared: false };
          timers.push(timer);
          return timer;
        },
        clear: (handle) => {
          (handle as Timer).cleared = true;
        },
      },
    },
    'ur',
  );

  const last = () => sockets[sockets.length - 1] as FakeSocket;
  const lastStatus = () => statuses[statuses.length - 1] as RoomStatus;
  const deliver = (message: unknown, socket: FakeSocket = last()) =>
    socket.events.onMessage(JSON.stringify(message));
  const welcome = (socket: FakeSocket = last()) => {
    socket.events.onOpen();
    deliver(
      {
        type: 'welcome',
        you: 'me',
        members: [{ id: 'me', name: 'Bilal', speaks: 'ur', active: false, audible: false }],
      },
      socket,
    );
  };
  const pending = () => timers.filter((timer) => !timer.cleared);

  return {
    link,
    sockets,
    statuses,
    said,
    timers,
    last,
    lastStatus,
    deliver,
    welcome,
    pending,
    advance: (ms: number) => {
      time += ms;
    },
    now: () => time,
    joined: (server = 'hub.example.com') => {
      link.join({ code: 'weekly', name: 'Bilal', server });
      welcome();
    },
  };
}

function saying(overrides: Partial<RoomSaying> = {}): RoomSaying {
  return { id: 's1', lang: 'de', text: GERMAN, translations: { en: ENGLISH }, callLang: 'en', ...overrides };
}

const fromAnna = (overrides: Partial<RoomSaying> = {}, from = 'anna') => ({
  type: 'said',
  from,
  name: 'Anna',
  saying: saying(overrides),
});

describe('RoomLink: joining', () => {
  it('fails with a reason for a bad room name', () => {
    const t = setup({ server: 'hub.example.com', token: undefined });
    t.link.join({ code: 'x', name: 'Bilal' });
    expect(t.lastStatus()).toMatchObject({ state: 'failed', code: null });
    expect(t.lastStatus().detail).toMatch(/room name/);
    expect(t.sockets).toHaveLength(0);
  });

  it('fails with a reason when there is no name', () => {
    const t = setup({ server: 'hub.example.com', token: undefined });
    t.link.join({ code: 'weekly', name: '   ' });
    expect(t.lastStatus()).toMatchObject({ state: 'failed', code: 'weekly' });
    expect(t.lastStatus().detail).toMatch(/name/);
    expect(t.sockets).toHaveLength(0);
  });

  it('fails with a reason when there is no server at all', () => {
    const t = setup();
    t.link.join({ code: 'weekly', name: 'Bilal', server: '  ' });
    expect(t.lastStatus()).toMatchObject({ state: 'failed', code: 'weekly' });
    expect(t.lastStatus().detail).toMatch(/No room server/);
  });

  it('fails with a reason when the server is not an address', () => {
    const t = setup();
    t.link.join({ code: 'weekly', name: 'Bilal', server: 'ftp://x' });
    expect(t.lastStatus().state).toBe('failed');
    expect(t.lastStatus().detail).toMatch(/ftp:\/\/x/);
  });

  it('reports connecting, then sends hello when the connection opens, then joined with the members', () => {
    const t = setup();
    t.link.join({ code: 'Weekly', name: ' Bilal ', server: 'hub.example.com' });
    expect(t.statuses.map((status) => status.state)).toEqual(['connecting']);
    expect(t.last().url).toBe('wss://hub.example.com/room?code=weekly');
    expect(t.last().sent).toEqual([]);
    t.last().events.onOpen();
    expect(t.last().sent).toEqual([{ type: 'hello', protocol: ROOM_PROTOCOL, name: 'Bilal', speaks: 'ur' }]);
    expect(t.link.joined).toBe(false);
    t.deliver({
      type: 'welcome',
      you: 'me',
      members: [{ id: 'me', name: 'Bilal', speaks: 'ur', active: false, audible: false }],
    });
    expect(t.lastStatus()).toMatchObject({ state: 'joined', code: 'weekly', you: 'me' });
    expect(t.lastStatus().members.map((member) => member.name)).toEqual(['Bilal']);
    expect(t.link.joined).toBe(true);
  });

  it('follows the members that the hub announces', () => {
    const t = setup();
    t.joined();
    t.deliver({
      type: 'members',
      members: [
        { id: 'me', name: 'Bilal', speaks: 'ur', active: true, audible: true },
        { id: 'a', name: 'Anna', speaks: 'de', active: false, audible: false },
      ],
    });
    expect(t.lastStatus().state).toBe('joined');
    expect(t.lastStatus().members.map((member) => member.name)).toEqual(['Bilal', 'Anna']);
  });

  it('ignores messages that are not JSON or not known', () => {
    const t = setup();
    t.joined();
    const count = t.statuses.length;
    t.last().events.onMessage('not json');
    t.deliver({ type: 'surprise' });
    expect(t.statuses).toHaveLength(count);
  });
});

describe('RoomLink: the token rule', () => {
  it('uses the token of the page for a server given by the page', () => {
    const t = setup({ server: 'office.example.com', token: 'install-token' });
    t.link.join({ code: 'weekly', name: 'Bilal', server: 'other.example.com', token: ' page-token ' });
    expect(t.last().url).toContain('other.example.com');
    expect(t.last().token).toBe('page-token');
  });

  it('sends no token to a server given by the page without one, not even the installation token', () => {
    const t = setup({ server: 'office.example.com', token: 'install-token' });
    t.link.join({ code: 'weekly', name: 'Bilal', server: 'other.example.com' });
    expect(t.last().token).toBeUndefined();
  });

  it('uses the installation server and token when the page names no server', () => {
    const t = setup({ server: 'office.example.com', token: 'install-token' });
    t.link.join({ code: 'weekly', name: 'Bilal' });
    expect(t.last().url).toContain('office.example.com');
    expect(t.last().token).toBe('install-token');
  });

  it('does not send a token typed by the page to the installation server', () => {
    const t = setup({ server: 'office.example.com', token: 'install-token' });
    t.link.join({ code: 'weekly', name: 'Bilal', token: 'page-token' });
    expect(t.last().token).toBe('install-token');
  });
});

describe('RoomLink: presence', () => {
  it('sends nothing before the room is joined and tells the hub once it is', () => {
    const t = setup();
    t.link.setPresence(true, true);
    t.link.join({ code: 'weekly', name: 'Bilal', server: 'hub.example.com' });
    t.welcome();
    expect(t.last().sent.filter((message) => message.type === 'presence')).toEqual([
      { type: 'presence', active: true, audible: true },
    ]);
  });

  it('sends a message once per change', () => {
    const t = setup();
    t.joined();
    t.link.setPresence(false, false);
    t.link.setPresence(true, false);
    t.link.setPresence(true, false);
    t.link.setPresence(true, true);
    expect(t.last().sent.filter((message) => message.type === 'presence')).toEqual([
      { type: 'presence', active: true, audible: false },
      { type: 'presence', active: true, audible: true },
    ]);
  });

  it('sends it again after a re-join', () => {
    const t = setup();
    t.joined();
    t.link.setPresence(true, true);
    t.joined();
    expect(t.sockets).toHaveLength(2);
    expect(t.last().sent.filter((message) => message.type === 'presence')).toEqual([
      { type: 'presence', active: true, audible: true },
    ]);
  });
});

describe('RoomLink: saying and hearing', () => {
  it('sends a sentence only while joined', () => {
    const t = setup();
    t.link.say(saying());
    t.link.join({ code: 'weekly', name: 'Bilal', server: 'hub.example.com' });
    t.last().events.onOpen();
    t.link.say(saying());
    t.deliver({ type: 'welcome', you: 'me', members: [] });
    expect(t.last().sent.filter((message) => message.type === 'said')).toEqual([]);
    t.link.say(saying());
    expect(t.last().sent.filter((message) => message.type === 'said')).toEqual([
      { type: 'said', ...saying() },
    ]);
  });

  /** Anna is heard in the call (her app speaks for her), or no longer. */
  const annaHeard = (t: ReturnType<typeof setup>, audible: boolean) =>
    t.deliver({
      type: 'members',
      members: [
        { id: 'me', name: 'Bilal', speaks: 'ur', active: true, audible: false },
        { id: 'anna', name: 'Anna', speaks: 'de', active: true, audible },
      ],
    });
  /** Two seconds of the call's sound that end now. */
  const spokenNow = (t: ReturnType<typeof setup>, text: string) =>
    t.link.repeats(text, t.now() - 2_000, t.now());

  it('passes what another member said on, and recognises it and its translations as repeats', () => {
    const t = setup();
    t.joined();
    annaHeard(t, true);
    expect(spokenNow(t, GERMAN)).toBe(false);
    t.deliver(fromAnna());
    expect(t.said).toEqual([{ from: 'anna', name: 'Anna', saying: saying() }]);
    expect(spokenNow(t, GERMAN)).toBe(true);
    expect(spokenNow(t, 'wir veröffentlichen nächste woche')).toBe(true);
    expect(spokenNow(t, ENGLISH)).toBe(true);
    expect(spokenNow(t, 'Der Termin wurde auf Montag verschoben.')).toBe(false);
  });

  it('keeps the same words when nobody of the room was heard in the call', () => {
    const t = setup();
    t.joined();
    t.deliver(fromAnna());
    expect(spokenNow(t, GERMAN)).toBe(false);
  });

  it('keeps a guest reading a colleague back once the colleague is no longer heard', () => {
    const t = setup();
    t.joined();
    annaHeard(t, true);
    t.deliver(fromAnna());
    t.advance(3_000);
    annaHeard(t, false);
    // The call's sound of Anna's sentence, ending just after she stopped being heard.
    t.advance(1_500);
    expect(spokenNow(t, GERMAN)).toBe(true);
    // A guest repeats it, starting 3 s after Anna's voice ended.
    t.advance(4_000);
    expect(t.link.repeats(GERMAN, t.now() - 1_000, t.now())).toBe(false);
  });

  it('forgets a sentence after 30 seconds', () => {
    const t = setup();
    t.joined();
    annaHeard(t, true);
    t.deliver(fromAnna());
    t.advance(29_000);
    expect(spokenNow(t, GERMAN)).toBe(true);
    t.advance(2_000);
    expect(spokenNow(t, GERMAN)).toBe(false);
    expect(spokenNow(t, ENGLISH)).toBe(false);
  });

  it('remembers a bounded number of sentences, also in a call it does not listen to', () => {
    const t = setup();
    t.joined();
    annaHeard(t, true);
    t.deliver(fromAnna());
    for (let index = 0; index < 220; index++) {
      t.deliver(
        fromAnna({
          id: `s${index + 2}`,
          text: `Satz Nummer ${index} über etwas ganz anderes`,
          translations: {},
        }),
      );
    }
    // 221 sentences and a translation: more than are kept, so the oldest are gone.
    expect(spokenNow(t, GERMAN)).toBe(false);
    expect(spokenNow(t, 'Satz Nummer 219 über etwas ganz anderes')).toBe(true);
  });

  it('ignores a sentence from its own member id', () => {
    const t = setup();
    t.joined();
    annaHeard(t, true);
    t.deliver(fromAnna({}, 'me'));
    expect(t.said).toEqual([]);
    expect(spokenNow(t, GERMAN)).toBe(false);
  });

  it('ignores a sentence that arrives before it has joined', () => {
    const t = setup();
    t.link.join({ code: 'weekly', name: 'Bilal', server: 'hub.example.com' });
    t.last().events.onOpen();
    t.deliver(fromAnna());
    expect(t.said).toEqual([]);
  });

  it('forgets what it heard when the room is left', () => {
    const t = setup();
    t.joined();
    annaHeard(t, true);
    t.deliver(fromAnna());
    t.link.leave();
    expect(spokenNow(t, GERMAN)).toBe(false);
  });
});

describe('RoomLink: trouble and leaving', () => {
  it('shows an error message of the hub as failed', () => {
    const t = setup();
    t.joined();
    t.deliver({ type: 'error', message: 'The room is full.' });
    expect(t.lastStatus()).toMatchObject({ state: 'failed', code: 'weekly', detail: 'The room is full.' });
    expect(t.link.joined).toBe(false);
  });

  it('shows a closed connection as failed and tries again after the first delay', () => {
    const t = setup();
    t.joined();
    t.last().events.onClose('The room server does not answer.');
    expect(t.lastStatus()).toMatchObject({ state: 'failed', detail: 'The room server does not answer.' });
    expect(t.pending()).toHaveLength(1);
    expect(t.pending()[0]?.ms).toBe(2_000);
    t.pending()[0]?.callback();
    expect(t.sockets).toHaveLength(2);
    expect(t.lastStatus().state).toBe('connecting');
    t.last().events.onClose('');
    expect(t.lastStatus().detail).toMatch(/lost/);
    expect(t.pending().at(-1)?.ms).toBe(4_000);
  });

  it('starts with the first delay again after a success', () => {
    const t = setup();
    t.joined();
    t.last().events.onClose('x');
    t.pending()[0]?.callback();
    t.welcome();
    t.last().events.onClose('x');
    expect(t.timers.at(-1)?.ms).toBe(2_000);
  });

  it('does not try again after leave()', () => {
    const t = setup();
    t.joined();
    t.last().events.onClose('gone');
    const retry = t.pending()[0];
    t.link.leave();
    expect(retry?.cleared).toBe(true);
    expect(t.pending()).toHaveLength(0);
    expect(t.sockets).toHaveLength(1);
    expect(t.lastStatus()).toMatchObject({ state: 'off', code: null, you: null, members: [] });
  });

  it('closes the socket on leave() and ignores what the old socket says afterwards', () => {
    const t = setup();
    t.joined();
    const old = t.last();
    t.link.leave();
    expect(old.closed).toBe(true);
    const count = t.statuses.length;
    old.events.onClose('late');
    old.events.onMessage(JSON.stringify({ type: 'members', members: [] }));
    expect(t.statuses).toHaveLength(count);
    expect(t.pending()).toHaveLength(0);
  });

  it('closes the old connection when it joins another room', () => {
    const t = setup();
    t.joined();
    const old = t.last();
    t.link.join({ code: 'other', name: 'Bilal', server: 'hub.example.com' });
    expect(old.closed).toBe(true);
    expect(t.sockets).toHaveLength(2);
    expect(t.last().url).toContain('code=other');
  });

  it('sends a new hello when the spoken language changes, only while joined', () => {
    const t = setup();
    t.link.setSpeaks('en');
    t.link.setSpeaks('ur');
    t.link.join({ code: 'weekly', name: 'Bilal', server: 'hub.example.com' });
    t.link.setSpeaks('en');
    expect(t.last().sent).toEqual([]);
    t.welcome();
    expect(t.last().sent[0]).toMatchObject({ type: 'hello', speaks: 'en' });
    t.link.setSpeaks('en');
    t.link.setSpeaks('de');
    expect(t.last().sent.filter((message) => message.type === 'hello')).toEqual([
      { type: 'hello', protocol: ROOM_PROTOCOL, name: 'Bilal', speaks: 'en' },
      { type: 'hello', protocol: ROOM_PROTOCOL, name: 'Bilal', speaks: 'de' },
    ]);
  });

  it('ends everything silently on close()', () => {
    const t = setup();
    t.joined();
    t.last().events.onClose('gone');
    const retry = t.pending()[0];
    const socket = t.last();
    const count = t.statuses.length;
    t.link.close();
    expect(retry?.cleared).toBe(true);
    t.link.join({ code: 'weekly', name: 'Bilal', server: 'hub.example.com' });
    t.link.leave();
    socket.events.onClose('late');
    expect(t.statuses).toHaveLength(count);
    expect(t.sockets).toHaveLength(1);
  });

  it('closes the socket and says nothing on close() while joined', () => {
    const t = setup();
    t.joined();
    const count = t.statuses.length;
    t.link.close();
    expect(t.last().closed).toBe(true);
    expect(t.statuses).toHaveLength(count);
  });
});

describe('roomUrl', () => {
  it('reaches a name with a dot securely', () => {
    expect(roomUrl('hub.example.com', 'weekly')).toBe('wss://hub.example.com/room?code=weekly');
  });

  it('keeps plain http as plain ws', () => {
    expect(roomUrl('http://office-pc:8790', 'weekly')).toBe('ws://office-pc:8790/room?code=weekly');
  });

  it('keeps https and wss secure, and ws plain', () => {
    expect(roomUrl('https://hub.example.com', 'weekly')).toBe('wss://hub.example.com/room?code=weekly');
    expect(roomUrl('wss://hub.example.com', 'weekly')).toBe('wss://hub.example.com/room?code=weekly');
    expect(roomUrl('ws://hub.example.com:80', 'weekly')).toBe('ws://hub.example.com/room?code=weekly');
  });

  it('reaches a computer of the office network plainly when no scheme is typed', () => {
    expect(roomUrl('office-pc:8790', 'weekly')).toBe('ws://office-pc:8790/room?code=weekly');
    expect(roomUrl('192.168.1.20:8790', 'weekly')).toBe('ws://192.168.1.20:8790/room?code=weekly');
    expect(roomUrl('10.0.0.5:8790', 'weekly')).toBe('ws://10.0.0.5:8790/room?code=weekly');
    expect(roomUrl('localhost:8790', 'weekly')).toBe('ws://localhost:8790/room?code=weekly');
  });

  it('reaches a public address typed without a scheme securely', () => {
    expect(roomUrl('8.8.8.8:8790', 'weekly')).toBe('wss://8.8.8.8:8790/room?code=weekly');
    expect(roomUrl('172.32.0.1', 'weekly')).toBe('wss://172.32.0.1/room?code=weekly');
  });

  it('treats a name that only starts like a private address as a name on the internet', () => {
    expect(roomUrl('10.example.com', 'weekly')).toBe('wss://10.example.com/room?code=weekly');
    expect(roomUrl('127.0.0.1.example.com', 'weekly')).toBe('wss://127.0.0.1.example.com/room?code=weekly');
    expect(roomUrl('192.168.1.example.com:8790', 'weekly')).toBe(
      'wss://192.168.1.example.com:8790/room?code=weekly',
    );
  });

  it('keeps a path and drops the slash at its end', () => {
    expect(roomUrl('https://x.example/tarjuman/', 'weekly')).toBe(
      'wss://x.example/tarjuman/room?code=weekly',
    );
  });

  it('gives null for an empty string and for another scheme', () => {
    expect(roomUrl('', 'weekly')).toBeNull();
    expect(roomUrl('   ', 'weekly')).toBeNull();
    expect(roomUrl('ftp://x', 'weekly')).toBeNull();
  });

  it('encodes the code', () => {
    expect(roomUrl('hub.example.com', 'a b&c=d')).toBe('wss://hub.example.com/room?code=a%20b%26c%3Dd');
  });
});
