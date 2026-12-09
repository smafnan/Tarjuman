import type { LangCode } from '../../shared/languages';
import type { RoomState } from '../../shared/protocol';
import {
  memberName,
  parseRoomServerMessage,
  ROOM_PATH,
  ROOM_PROTOCOL,
  roomCode,
  sameSaying,
  type RoomClientMessage,
  type RoomMember,
  type RoomSaying,
} from '../../shared/room';

/**
 * One app's place in a room: its connection to the hub (see shared/room.ts for what a room is
 * for). It keeps trying while the person wants to be in the room, tells the page who is
 * there, passes on what members say, and remembers their sentences for a moment so that the
 * same sentence, heard once more through the call's sound, can be recognised as a repeat.
 */

export interface RoomSocket {
  send(text: string): void;
  close(): void;
}

export interface RoomSocketEvents {
  onOpen(): void;
  onMessage(text: string): void;
  /** Also for a connection that never opened; `reason` is for the person. */
  onClose(reason: string): void;
}

/** Opens a connection to a hub. The real one is in socket.ts; tests give their own. */
export type RoomConnector = (url: string, token: string | undefined, events: RoomSocketEvents) => RoomSocket;

export interface RoomStatus {
  state: RoomState;
  code: string | null;
  you: string | null;
  members: RoomMember[];
  detail?: string;
}

export interface RoomTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface RoomLinkOptions {
  connect: RoomConnector;
  /** The installation's own hub (ROOM_SERVER, ROOM_TOKEN), used when the page names none. */
  defaults: { server: string | undefined; token: string | undefined };
  onStatus(status: RoomStatus): void;
  onSaid(from: string, name: string, saying: RoomSaying): void;
  now?: () => number;
  timers?: RoomTimers;
}

export interface RoomJoin {
  code: string;
  name: string;
  server?: string;
  token?: string;
}

/** How long a member's sentence is remembered for telling a repeat: the call's sound trails the text by seconds. */
const REPEAT_MEMORY_MS = 30_000;
const RETRY_MS = [2_000, 4_000, 8_000, 15_000, 30_000];

/** This computer, and the address ranges of office and home networks. */
const PRIVATE_ADDRESS = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/**
 * True for a computer of the office network: a name without a dot ("office-pc"), this
 * computer, or a private address. Such a hub is reached plainly and directly, not through a
 * proxy to the internet, which does not know it.
 */
export function isOfficeHost(hostname: string): boolean {
  return !hostname.includes('.') || hostname === '[::1]' || PRIVATE_ADDRESS.test(hostname);
}

/**
 * The address of a room on a hub, or null when `server` is not an address. People type
 * "hub.example.com" or "http://office-pc:8790"; a hub on the internet is reached securely
 * (wss) unless the address says otherwise.
 */
export function roomUrl(server: string, code: string): string | null {
  const typed = server.trim();
  if (typed === '') return null;
  const named = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed);
  let url: URL;
  try {
    url = new URL(named ? typed : `https://${typed}`);
  } catch {
    return null;
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return null;
  // Typed without "http": a computer of the office network (a name without a dot, or this
  // computer) speaks plainly, everything else is on the internet and is reached securely.
  const office = isOfficeHost(url.hostname);
  const plain = named ? url.protocol === 'http:' || url.protocol === 'ws:' : office;
  const scheme = plain ? 'ws:' : 'wss:';
  const base = url.pathname.replace(/\/+$/, '');
  return `${scheme}//${url.host}${base}${ROOM_PATH}?code=${encodeURIComponent(code)}`;
}

export class RoomLink {
  private readonly now: () => number;
  private readonly timers: RoomTimers;
  /** What the person asked for; null when they are in no room. */
  private wanted: { url: string; token: string | undefined; code: string; name: string } | null = null;
  private socket: RoomSocket | null = null;
  private status: RoomStatus = { state: 'off', code: null, you: null, members: [] };
  private speaks: LangCode;
  private presence = { active: false, audible: false };
  private retry: unknown = null;
  private attempts = 0;
  private readonly heard: { text: string; at: number }[] = [];
  private closed = false;

  constructor(
    private readonly options: RoomLinkOptions,
    speaks: LangCode,
  ) {
    this.now = options.now ?? Date.now;
    this.timers = options.timers ?? {
      set: (callback, ms) => setTimeout(callback, ms),
      clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    this.speaks = speaks;
  }

  get joined(): boolean {
    return this.status.state === 'joined';
  }

  /** Always answered with a status: a room that cannot be joined says why. */
  join(request: RoomJoin): void {
    if (this.closed) return;
    this.drop();
    const code = roomCode(request.code);
    const name = memberName(request.name);
    const server = request.server?.trim() || this.options.defaults.server;
    if (!code) {
      return this.fail(null, 'A room name has 3 to 64 letters, digits, dots or dashes.');
    }
    if (!name) return this.fail(code, 'Give the name the others will see you by.');
    if (!server)
      return this.fail(code, 'No room server is set. Ask whoever set up Tarjuman for its address.');
    const url = roomUrl(server, code);
    if (!url) return this.fail(code, `"${server}" is not the address of a room server.`);
    // A token typed for another server must not be sent to the installation's own, nor the other way round.
    const token = request.server?.trim() ? request.token?.trim() || undefined : this.options.defaults.token;
    this.wanted = { url, token, code, name };
    this.attempts = 0;
    this.open();
  }

  leave(): void {
    if (this.closed) return;
    this.drop();
    this.set({ state: 'off', code: null, you: null, members: [] });
  }

  /** The person's spoken language changed: the others see it. */
  setSpeaks(lang: LangCode): void {
    if (lang === this.speaks) return;
    this.speaks = lang;
    if (this.joined && this.wanted) this.sendHello(this.wanted.name);
  }

  setPresence(active: boolean, audible: boolean): void {
    if (this.presence.active === active && this.presence.audible === audible) return;
    this.presence = { active, audible };
    if (this.joined) this.send({ type: 'presence', active, audible });
  }

  /** Tell the room what this person said. Nothing happens outside a room. */
  say(saying: RoomSaying): void {
    if (this.joined) this.send({ type: 'said', ...saying });
  }

  /** True when `text`, heard in the call's sound, is a sentence a member's app already sent as text. */
  repeats(text: string): boolean {
    const since = this.now() - REPEAT_MEMORY_MS;
    while (this.heard.length > 0 && (this.heard[0]?.at ?? 0) < since) this.heard.shift();
    return this.heard.some((known) => sameSaying(text, known.text));
  }

  close(): void {
    this.closed = true;
    this.drop();
  }

  private open(): void {
    const wanted = this.wanted;
    if (!wanted) return;
    this.set({ state: 'connecting', code: wanted.code, you: null, members: [] });
    // Events of a connection that has been replaced meanwhile are of no interest.
    let current: RoomSocket | null = null;
    const mine = () => current !== null && this.socket === current;
    current = this.options.connect(wanted.url, wanted.token, {
      onOpen: () => {
        if (mine()) this.sendHello(wanted.name);
      },
      onMessage: (text) => {
        if (mine()) this.receive(text);
      },
      onClose: (reason) => {
        if (!mine()) return;
        this.socket = null;
        // A hub that refuses says why and then closes: its reason is the news, not the closing.
        const refused = this.status.state === 'failed' ? this.status.detail : undefined;
        this.fail(wanted.code, refused || reason || 'The connection to the room server was lost.');
        const wait = RETRY_MS[Math.min(this.attempts, RETRY_MS.length - 1)] ?? 30_000;
        this.attempts += 1;
        this.retry = this.timers.set(() => {
          this.retry = null;
          if (this.wanted === wanted) this.open();
        }, wait);
      },
    });
    this.socket = current;
  }

  private sendHello(name: string): void {
    this.send({ type: 'hello', protocol: ROOM_PROTOCOL, name, speaks: this.speaks });
  }

  private receive(text: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return;
    }
    const message = parseRoomServerMessage(raw);
    const wanted = this.wanted;
    if (!message || !wanted) return;
    switch (message.type) {
      case 'welcome':
        this.attempts = 0;
        this.set({ state: 'joined', code: wanted.code, you: message.you, members: message.members });
        // What the hub does not know yet of this member.
        if (this.presence.active || this.presence.audible) this.send({ type: 'presence', ...this.presence });
        return;
      case 'members':
        if (this.joined) this.set({ ...this.status, members: message.members });
        return;
      case 'said': {
        if (!this.joined || message.from === this.status.you) return;
        const at = this.now();
        this.heard.push({ text: message.saying.text, at });
        for (const translation of Object.values(message.saying.translations)) {
          this.heard.push({ text: translation, at });
        }
        this.options.onSaid(message.from, message.name, message.saying);
        return;
      }
      case 'error':
        // Said by the hub before it closes the connection; `onClose` follows and tries again.
        this.fail(wanted.code, message.message || 'The room server refused the connection.');
        return;
    }
  }

  private send(message: RoomClientMessage): void {
    this.socket?.send(JSON.stringify(message));
  }

  private fail(code: string | null, detail: string): void {
    this.set({ state: 'failed', code, you: null, members: [], detail });
  }

  private set(status: RoomStatus): void {
    this.status = status;
    if (!this.closed) this.options.onStatus(status);
  }

  /** End the connection and whatever was scheduled, without a word to the page. */
  private drop(): void {
    if (this.retry !== null) this.timers.clear(this.retry);
    this.retry = null;
    this.wanted = null;
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.heard.length = 0;
  }
}
