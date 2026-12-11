import { randomUUID } from 'node:crypto';

import {
  parseRoomClientMessage,
  ROOM_LIMITS,
  ROOM_PROTOCOL,
  roomCode,
  type RoomMember,
  type RoomServerMessage,
} from '../../shared/room';

/**
 * The hub: rooms and who is in them (see shared/room.ts). It passes a member's messages on to
 * the others of the same room and does nothing else: it holds no sentence longer than it
 * takes to send it on, and nothing here writes one into a log.
 *
 * Transport-free, so that it can be tested without a network: hubServer.ts gives it its
 * connections.
 */

export interface HubConnection {
  send(text: string): void;
  close(): void;
}

export interface HubHandlers {
  onMessage(text: string): void;
  onClose(): void;
}

/**
 * The longest a member counts as heard in the call without saying so again. While a member
 * is heard, every other app stops listening to the call; an app that stopped answering in
 * the middle of a sentence (a laptop gone to sleep) must not keep everyone deaf. No spoken
 * sentence lasts this long.
 */
export const AUDIBLE_MAX_MS = 120_000;

interface Member {
  connection: HubConnection;
  /** Null until the member has said hello. */
  info: RoomMember | null;
  /** Start of the minute that is being counted, and the messages in it. */
  minute: number;
  messages: number;
  /** When the member last became heard in the call. */
  audibleSince: number;
}

export class RoomHub {
  private readonly rooms = new Map<string, Set<Member>>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Rooms and members right now: all the hub ever says about itself. */
  get stats(): { rooms: number; members: number } {
    let members = 0;
    for (const room of this.rooms.values()) members += room.size;
    return { rooms: this.rooms.size, members };
  }

  /**
   * A connection asks for the room `rawCode`. Null when it is refused; it has then been told
   * why and closed.
   */
  connect(rawCode: string, connection: HubConnection): HubHandlers | null {
    const code = roomCode(rawCode);
    if (!code) return this.refuse(connection, 'That is not a room name.');
    let room = this.rooms.get(code);
    if (room && room.size >= ROOM_LIMITS.members) return this.refuse(connection, 'The room is full.');
    if (!room) {
      room = new Set();
      this.rooms.set(code, room);
    }
    const member: Member = { connection, info: null, minute: this.now(), messages: 0, audibleSince: 0 };
    room.add(member);
    const members = room;

    return {
      onMessage: (text) => this.receive(members, member, text),
      onClose: () => {
        if (!members.delete(member)) return;
        if (members.size === 0) this.rooms.delete(code);
        else if (member.info) this.announce(members);
      },
    };
  }

  /** Ends every "heard in the call" older than AUDIBLE_MAX_MS. Called now and then by the server. */
  expire(): void {
    const now = this.now();
    for (const room of this.rooms.values()) {
      let changed = false;
      for (const member of room) {
        if (member.info?.audible && now - member.audibleSince > AUDIBLE_MAX_MS) {
          member.info = { ...member.info, audible: false };
          changed = true;
        }
      }
      if (changed) this.announce(room);
    }
  }

  private refuse(connection: HubConnection, message: string): null {
    this.send(connection, { type: 'error', message });
    connection.close();
    return null;
  }

  private send(connection: HubConnection, message: RoomServerMessage): void {
    connection.send(JSON.stringify(message));
  }

  private present(room: Set<Member>): RoomMember[] {
    const members: RoomMember[] = [];
    for (const member of room) if (member.info) members.push(member.info);
    return members;
  }

  private announce(room: Set<Member>): void {
    const members = this.present(room);
    for (const member of room) {
      if (member.info) this.send(member.connection, { type: 'members', members });
    }
  }

  private expel(member: Member, message: string): void {
    this.send(member.connection, { type: 'error', message });
    // Its `onClose` takes it out of the room and tells the others.
    member.connection.close();
  }

  private receive(room: Set<Member>, member: Member, text: string): void {
    const now = this.now();
    if (now - member.minute >= 60_000) {
      member.minute = now;
      member.messages = 0;
    }
    member.messages += 1;
    if (member.messages > ROOM_LIMITS.messagesPerMinute) {
      return this.expel(member, 'Too many messages.');
    }
    if (text.length > ROOM_LIMITS.messageBytes) return;

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return;
    }
    const message = parseRoomClientMessage(raw);
    if (!message) return;

    if (message.type === 'hello') {
      if (message.protocol !== ROOM_PROTOCOL) {
        return this.expel(
          member,
          'This Tarjuman and the room server are of different versions. Update the older one.',
        );
      }
      const first = member.info === null;
      member.info = {
        id: member.info?.id ?? randomUUID(),
        name: message.name,
        speaks: message.speaks,
        active: member.info?.active ?? false,
        audible: member.info?.audible ?? false,
      };
      if (first) {
        this.send(member.connection, { type: 'welcome', you: member.info.id, members: this.present(room) });
      }
      this.announce(room);
      return;
    }

    const info = member.info;
    if (!info) return;
    if (message.type === 'presence') {
      // Heard in the call only while in it.
      const audible = message.active && message.audible;
      if (info.active === message.active && info.audible === audible) return;
      if (audible && !info.audible) member.audibleSince = now;
      member.info = { ...info, active: message.active, audible };
      this.announce(room);
      return;
    }

    // A sentence goes from someone who is in a call to those who are in one. Whoever forgot
    // to leave a room after their meeting hears nothing of the next one that uses its name.
    if (!info.active) return;
    const { type: _type, ...saying } = message;
    for (const other of room) {
      if (other === member || !other.info?.active) continue;
      this.send(other.connection, { type: 'said', from: info.id, name: info.name, saying });
    }
  }
}
