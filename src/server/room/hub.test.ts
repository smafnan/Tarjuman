import { describe, expect, it } from 'vitest';

import {
  ROOM_LIMITS,
  ROOM_PROTOCOL,
  type RoomMember,
  type RoomSaying,
  type RoomServerMessage,
} from '../../shared/room';
import { AUDIBLE_MAX_MS, RoomHub, type HubConnection, type HubHandlers } from './hub';

class FakeConnection implements HubConnection {
  readonly raw: string[] = [];
  closed = false;

  send(text: string): void {
    this.raw.push(text);
  }

  close(): void {
    this.closed = true;
  }

  get messages(): RoomServerMessage[] {
    return this.raw.map((text) => JSON.parse(text) as RoomServerMessage);
  }

  ofType<T extends RoomServerMessage['type']>(type: T) {
    return this.messages.filter(
      (message): message is Extract<RoomServerMessage, { type: T }> => message.type === type,
    );
  }

  get lastMembers(): RoomMember[] {
    const last = this.ofType('members').at(-1);
    return last?.members ?? [];
  }
}

interface Peer {
  connection: FakeConnection;
  handlers: HubHandlers;
  say(text: string, id?: string): void;
  send(message: unknown): void;
  hello(name: string, speaks?: string): void;
  presence(active: boolean, audible?: boolean): void;
}

function peer(hub: RoomHub, code = 'weekly'): Peer {
  const connection = new FakeConnection();
  const handlers = hub.connect(code, connection);
  if (!handlers) throw new Error('the hub refused the connection');
  const send = (message: unknown) => handlers.onMessage(JSON.stringify(message));
  return {
    connection,
    handlers,
    send,
    hello: (name, speaks = 'de') => send({ type: 'hello', protocol: ROOM_PROTOCOL, name, speaks }),
    presence: (active, audible = active) => send({ type: 'presence', active, audible }),
    say: (text, id = 's1') =>
      send({ type: 'said', id, lang: 'de', text, translations: { en: 'English.' }, callLang: 'en' }),
  };
}

/** A member that has said hello and is in a call. */
function active(hub: RoomHub, name: string, code = 'weekly'): Peer {
  const member = peer(hub, code);
  member.hello(name);
  member.presence(true);
  return member;
}

describe('RoomHub: coming in', () => {
  it('refuses a bad room name with a message and closes the connection', () => {
    const hub = new RoomHub();
    const connection = new FakeConnection();
    expect(hub.connect('x', connection)).toBeNull();
    expect(connection.closed).toBe(true);
    expect(connection.messages).toEqual([{ type: 'error', message: 'That is not a room name.' }]);
    expect(hub.stats).toEqual({ rooms: 0, members: 0 });
  });

  it('answers hello with a welcome that lists the member and gives it an id', () => {
    const hub = new RoomHub();
    const anna = peer(hub);
    anna.hello('Anna', 'ur');
    const welcome = anna.connection.ofType('welcome')[0];
    expect(welcome?.you).toBeTruthy();
    expect(welcome?.members).toEqual([
      { id: welcome?.you, name: 'Anna', speaks: 'ur', active: false, audible: false },
    ]);
  });

  it('shows a second member the first, and the first the second', () => {
    const hub = new RoomHub();
    const anna = peer(hub);
    anna.hello('Anna');
    const bob = peer(hub);
    bob.hello('Bob', 'en');
    expect(bob.connection.ofType('welcome')[0]?.members.map((member) => member.name)).toEqual([
      'Anna',
      'Bob',
    ]);
    expect(anna.connection.lastMembers.map((member) => member.name)).toEqual(['Anna', 'Bob']);
  });

  it('refuses a hello with another protocol number, tells why and closes', () => {
    const hub = new RoomHub();
    const anna = peer(hub);
    anna.send({ type: 'hello', protocol: ROOM_PROTOCOL + 1, name: 'Anna', speaks: 'de' });
    expect(anna.connection.closed).toBe(true);
    expect(anna.connection.ofType('error')[0]?.message).toMatch(/different versions/);
    expect(anna.connection.ofType('welcome')).toHaveLength(0);
  });

  it('does not list a member that has not said hello, and ignores its messages', () => {
    const hub = new RoomHub();
    const anna = active(hub, 'Anna');
    const silent = peer(hub);
    silent.presence(true);
    silent.say('Das ist ein ganzer Satz.');
    expect(silent.connection.raw).toEqual([]);
    expect(anna.connection.lastMembers.map((member) => member.name)).toEqual(['Anna']);
    expect(anna.connection.ofType('said')).toHaveLength(0);
    expect(hub.stats).toEqual({ rooms: 1, members: 2 });
  });

  it('takes a second hello as a change of name and language, and says welcome once', () => {
    const hub = new RoomHub();
    const anna = peer(hub);
    anna.hello('Anna', 'de');
    anna.presence(true);
    anna.hello('Anna K.', 'ur');
    expect(anna.connection.ofType('welcome')).toHaveLength(1);
    expect(anna.connection.lastMembers).toEqual([
      expect.objectContaining({ name: 'Anna K.', speaks: 'ur', active: true }),
    ]);
  });

  it('refuses a member when the room is full', () => {
    const hub = new RoomHub();
    for (let i = 0; i < ROOM_LIMITS.members; i += 1) peer(hub);
    const late = new FakeConnection();
    expect(hub.connect('weekly', late)).toBeNull();
    expect(late.closed).toBe(true);
    expect(late.messages[0]).toEqual({ type: 'error', message: 'The room is full.' });
    expect(hub.stats.members).toBe(ROOM_LIMITS.members);
    // Another room is not affected.
    expect(hub.connect('other', new FakeConnection())).not.toBeNull();
  });
});

describe('RoomHub: presence', () => {
  it('announces a change to everybody who said hello', () => {
    const hub = new RoomHub();
    const anna = peer(hub);
    anna.hello('Anna');
    const bob = peer(hub);
    bob.hello('Bob');
    anna.presence(true, true);
    expect(bob.connection.lastMembers.find((member) => member.name === 'Anna')).toMatchObject({
      active: true,
      audible: true,
    });
  });

  it('is audible only while active', () => {
    const hub = new RoomHub();
    const anna = peer(hub);
    anna.hello('Anna');
    anna.presence(true, true);
    anna.presence(false, true);
    expect(anna.connection.lastMembers[0]).toMatchObject({ active: false, audible: false });
    const before = anna.connection.raw.length;
    anna.presence(true, false);
    expect(anna.connection.lastMembers[0]).toMatchObject({ active: true, audible: false });
    expect(anna.connection.raw.length).toBe(before + 1);
  });

  it('says nothing when nothing changed', () => {
    const hub = new RoomHub();
    const anna = peer(hub);
    anna.hello('Anna');
    anna.presence(false, false);
    anna.presence(false, true);
    expect(anna.connection.ofType('members')).toHaveLength(1);
    anna.presence(true, true);
    const count = anna.connection.raw.length;
    anna.presence(true, true);
    expect(anna.connection.raw.length).toBe(count);
  });

  it('ends "heard in the call" after AUDIBLE_MAX_MS, so one silent member cannot keep the others deaf', () => {
    let time = 1_000;
    const hub = new RoomHub(() => time);
    const anna = active(hub, 'Anna');
    const bob = active(hub, 'Bob');
    anna.presence(true, true);
    time += AUDIBLE_MAX_MS;
    hub.expire();
    expect(bob.connection.lastMembers.find((member) => member.name === 'Anna')).toMatchObject({
      audible: true,
    });
    time += 1;
    hub.expire();
    expect(bob.connection.lastMembers.find((member) => member.name === 'Anna')).toMatchObject({
      active: true,
      audible: false,
    });
    // Heard again with her next sentence.
    anna.presence(true, false);
    anna.presence(true, true);
    expect(bob.connection.lastMembers.find((member) => member.name === 'Anna')).toMatchObject({
      audible: true,
    });
  });

  it('announces nothing when nobody was heard for too long', () => {
    let time = 1_000;
    const hub = new RoomHub(() => time);
    const anna = peer(hub);
    anna.hello('Anna');
    anna.presence(true, false);
    const count = anna.connection.raw.length;
    time += AUDIBLE_MAX_MS * 2;
    hub.expire();
    expect(anna.connection.raw.length).toBe(count);
  });
});

describe('RoomHub: sentences', () => {
  it('passes a sentence from an active member to the other active members only', () => {
    const hub = new RoomHub();
    const anna = active(hub, 'Anna');
    const bob = active(hub, 'Bob');
    const idle = peer(hub);
    idle.hello('Idle');
    anna.say('Wir veröffentlichen nächste Woche die neue Version.');
    const said = bob.connection.ofType('said');
    expect(said).toHaveLength(1);
    expect(said[0]).toMatchObject({
      name: 'Anna',
      saying: {
        id: 's1',
        lang: 'de',
        text: 'Wir veröffentlichen nächste Woche die neue Version.',
        translations: { en: 'English.' },
        callLang: 'en',
      },
    });
    expect(said[0]?.from).toBe(anna.connection.ofType('welcome')[0]?.you);
    expect(anna.connection.ofType('said')).toHaveLength(0);
    expect(idle.connection.ofType('said')).toHaveLength(0);
  });

  it('never passes a sentence into another room', () => {
    const hub = new RoomHub();
    const anna = active(hub, 'Anna', 'weekly');
    const carl = active(hub, 'Carl', 'other-room');
    const bob = active(hub, 'Bob', 'weekly');
    anna.say('Das ist ein ganzer Satz hier.');
    expect(carl.connection.ofType('said')).toHaveLength(0);
    expect(bob.connection.ofType('said')).toHaveLength(1);
  });

  it('takes a room name with other capitals and spaces for the same room', () => {
    const hub = new RoomHub();
    const anna = active(hub, 'Anna', 'Weekly Sync');
    const bob = active(hub, 'Bob', 'weekly-sync');
    anna.say('Das ist ein ganzer Satz hier.');
    expect(bob.connection.ofType('said')).toHaveLength(1);
    expect(hub.stats.rooms).toBe(1);
  });

  it('drops a sentence from a member that is not in a call', () => {
    const hub = new RoomHub();
    const bob = active(hub, 'Bob');
    const anna = peer(hub);
    anna.hello('Anna');
    anna.say('Das ist ein ganzer Satz hier.');
    expect(bob.connection.ofType('said')).toHaveLength(0);
    anna.presence(true);
    anna.say('Das ist ein ganzer Satz hier.');
    expect(bob.connection.ofType('said')).toHaveLength(1);
  });

  it('does not carry the message type into the relayed saying', () => {
    const hub = new RoomHub();
    const anna = active(hub, 'Anna');
    const bob = active(hub, 'Bob');
    anna.say('Das ist ein ganzer Satz hier.');
    const saying: RoomSaying = bob.connection.ofType('said')[0]?.saying as RoomSaying;
    expect(Object.keys(saying).sort()).toEqual(['callLang', 'id', 'lang', 'text', 'translations']);
  });
});

describe('RoomHub: leaving', () => {
  it('announces the rest, and removes an empty room', () => {
    const hub = new RoomHub();
    const anna = active(hub, 'Anna');
    const bob = active(hub, 'Bob');
    expect(hub.stats).toEqual({ rooms: 1, members: 2 });
    bob.handlers.onClose();
    expect(hub.stats).toEqual({ rooms: 1, members: 1 });
    expect(anna.connection.lastMembers.map((member) => member.name)).toEqual(['Anna']);
    anna.handlers.onClose();
    expect(hub.stats).toEqual({ rooms: 0, members: 0 });
  });

  it('announces nothing when a member that never said hello leaves', () => {
    const hub = new RoomHub();
    const anna = active(hub, 'Anna');
    const silent = peer(hub);
    const count = anna.connection.raw.length;
    silent.handlers.onClose();
    expect(anna.connection.raw.length).toBe(count);
  });

  it('takes a second close for nothing', () => {
    const hub = new RoomHub();
    const anna = active(hub, 'Anna');
    const bob = active(hub, 'Bob');
    bob.handlers.onClose();
    bob.handlers.onClose();
    expect(hub.stats).toEqual({ rooms: 1, members: 1 });
    anna.handlers.onClose();
    expect(hub.stats.rooms).toBe(0);
  });

  it('lets a room name be used again after the room is gone', () => {
    const hub = new RoomHub();
    const anna = active(hub, 'Anna');
    anna.handlers.onClose();
    const bob = active(hub, 'Bob');
    expect(bob.connection.ofType('welcome')[0]?.members).toHaveLength(1);
  });
});

describe('RoomHub: limits and rubbish', () => {
  it('closes the connection of a member that sends too many messages in a minute', () => {
    const now = 1_000_000;
    const hub = new RoomHub(() => now);
    const anna = peer(hub);
    anna.hello('Anna');
    for (let i = 1; i < ROOM_LIMITS.messagesPerMinute; i += 1) anna.presence(i % 2 === 0);
    expect(anna.connection.closed).toBe(false);
    anna.presence(true);
    expect(anna.connection.closed).toBe(true);
    expect(anna.connection.ofType('error').at(-1)?.message).toBe('Too many messages.');
  });

  it('counts again from zero in the next minute', () => {
    let now = 1_000_000;
    const hub = new RoomHub(() => now);
    const anna = peer(hub);
    anna.hello('Anna');
    for (let i = 1; i < ROOM_LIMITS.messagesPerMinute; i += 1) anna.presence(i % 2 === 0);
    now += 60_000;
    for (let i = 0; i < 10; i += 1) anna.presence(i % 2 === 0);
    expect(anna.connection.closed).toBe(false);
  });

  it('ignores messages that are not JSON or not valid', () => {
    const hub = new RoomHub();
    const anna = peer(hub);
    anna.hello('Anna');
    const count = anna.connection.raw.length;
    anna.handlers.onMessage('not json {');
    anna.handlers.onMessage('"just a string"');
    anna.handlers.onMessage('[]');
    anna.send({ type: 'unknown' });
    anna.send({ type: 'said', id: 'bad id', lang: 'de', text: 'Ein ganzer Satz hier.' });
    anna.send({ type: 'hello', protocol: ROOM_PROTOCOL, name: '', speaks: 'de' });
    expect(anna.connection.raw.length).toBe(count);
    expect(anna.connection.closed).toBe(false);
  });

  it('ignores a message longer than the limit', () => {
    const hub = new RoomHub();
    const anna = active(hub, 'Anna');
    const bob = active(hub, 'Bob');
    anna.handlers.onMessage(
      JSON.stringify({
        type: 'said',
        id: 's1',
        lang: 'de',
        text: 'Ein Satz.',
        pad: 'x'.repeat(ROOM_LIMITS.messageBytes),
      }),
    );
    expect(bob.connection.ofType('said')).toHaveLength(0);
  });
});
