/**
 * A room: the Tarjuman apps of the people in one meeting, connected through a hub.
 *
 * A call carries one sound per speaker. Someone who speaks Urdu and lets the call hear German
 * is German for everybody, also for the colleague who would rather hear Urdu or English, and
 * that colleague's app could only translate the translation. In a room the apps pass each
 * other what was really said: the speaker's app sends the sentence as it understood it (its
 * text, its language, and the translations it made anyway), and every other app turns that
 * into its owner's language. One translation from the original, whatever each person chose.
 *
 * The hub only passes messages on between the members of a room. It keeps nothing and writes
 * no meeting text into its log.
 *
 * This module is dependency-free and runs unchanged in Node and in the browser.
 */

import { isLangCode, LANG_CODES, type LangCode } from './languages';

/** Where a hub answers its members. */
export const ROOM_PATH = '/room';

export const ROOM_PROTOCOL = 1;

export const ROOM_LIMITS = {
  nameChars: 40,
  /** A room holds one meeting. */
  members: 50,
  /** One sentence, as in the wire protocol of the app itself (`LIMITS.maxTextChars`). */
  textChars: 1_200,
  messageBytes: 16 * 1024,
  /** More than anyone says: a member that sends more is switched off as broken. */
  messagesPerMinute: 600,
} as const;

const ROOM_CODE_PATTERN = /^[a-z0-9][a-z0-9._-]{2,63}$/;

/**
 * The name of a room as it is compared: lower case, spaces as dashes. Null when it is not a
 * usable name (3 to 64 letters, digits, dots, dashes or underscores). People say a room name
 * to each other across a table, so it must survive capitals and a stray space.
 */
export function roomCode(raw: string): string | null {
  const code = raw.trim().toLowerCase().replace(/\s+/g, '-');
  return ROOM_CODE_PATTERN.test(code) ? code : null;
}

/** The name a member is shown by: one line, not longer than `ROOM_LIMITS.nameChars`. */
export function memberName(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, ROOM_LIMITS.nameChars);
}

export interface RoomMember {
  /** Given by the hub for this connection. */
  id: string;
  name: string;
  /** The language this person speaks. */
  speaks: LangCode;
  /** In the call right now (their app is listening or their microphone is on). */
  active: boolean;
  /** Heard in the call at this moment: their own voice, or their app speaking for them. */
  audible: boolean;
}

/** A sentence someone in the room said, as their own app understood it. */
export interface RoomSaying {
  /** The speaker's own id for the sentence; unique per member. */
  id: string;
  lang: LangCode;
  text: string;
  /** What the speaker's app translated it into anyway, by language. */
  translations: Partial<Record<LangCode, string>>;
  /**
   * The language the call hears this sentence in: the speaker's own when their own voice goes
   * into the call, the language of the translated voice otherwise. A listener's app tells by
   * it whether the call already carries the sentence in its owner's language.
   */
  callLang: LangCode;
}

/** Member to hub. */
export type RoomClientMessage =
  | { type: 'hello'; protocol: number; name: string; speaks: LangCode }
  | { type: 'presence'; active: boolean; audible: boolean }
  | ({ type: 'said' } & RoomSaying);

/** Hub to member. */
export type RoomServerMessage =
  /** The first answer: who you are, and who is there. */
  | { type: 'welcome'; you: string; members: RoomMember[] }
  /** Someone came, went, or their state changed. */
  | { type: 'members'; members: RoomMember[] }
  | { type: 'said'; from: string; name: string; saying: RoomSaying }
  | { type: 'error'; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTranslations(value: unknown): Partial<Record<LangCode, string>> {
  const translations: Partial<Record<LangCode, string>> = {};
  if (!isRecord(value)) return translations;
  for (const lang of LANG_CODES) {
    const text = value[lang];
    if (typeof text === 'string' && text.trim() !== '' && text.length <= ROOM_LIMITS.textChars) {
      translations[lang] = text;
    }
  }
  return translations;
}

/** A saying out of untrusted input, or null. */
export function parseSaying(value: unknown): RoomSaying | null {
  if (!isRecord(value)) return null;
  const { id, lang, text, translations, callLang } = value;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  if (!isLangCode(lang) || !isLangCode(callLang)) return null;
  if (typeof text !== 'string') return null;
  const said = text.replace(/\s+/g, ' ').trim();
  if (said === '' || said.length > ROOM_LIMITS.textChars) return null;
  return { id, lang, text: said, translations: parseTranslations(translations), callLang };
}

/** What a member sent, out of untrusted input, or null when it is not a message. */
export function parseRoomClientMessage(value: unknown): RoomClientMessage | null {
  if (!isRecord(value)) return null;
  switch (value.type) {
    case 'hello': {
      const name = typeof value.name === 'string' ? memberName(value.name) : '';
      if (typeof value.protocol !== 'number' || name === '' || !isLangCode(value.speaks)) return null;
      return { type: 'hello', protocol: value.protocol, name, speaks: value.speaks };
    }
    case 'presence':
      return { type: 'presence', active: value.active === true, audible: value.audible === true };
    case 'said': {
      const saying = parseSaying(value);
      return saying ? { type: 'said', ...saying } : null;
    }
    default:
      return null;
  }
}

function parseMember(value: unknown): RoomMember | null {
  if (!isRecord(value)) return null;
  const { id, name, speaks, active, audible } = value;
  if (typeof id !== 'string' || id === '' || typeof name !== 'string' || !isLangCode(speaks)) return null;
  return { id, name: memberName(name), speaks, active: active === true, audible: audible === true };
}

function parseMembers(value: unknown): RoomMember[] {
  if (!Array.isArray(value)) return [];
  return value.map(parseMember).filter((member): member is RoomMember => member !== null);
}

/** What the hub sent, out of untrusted input, or null. */
export function parseRoomServerMessage(value: unknown): RoomServerMessage | null {
  if (!isRecord(value)) return null;
  switch (value.type) {
    case 'welcome':
      if (typeof value.you !== 'string' || value.you === '') return null;
      return { type: 'welcome', you: value.you, members: parseMembers(value.members) };
    case 'members':
      return { type: 'members', members: parseMembers(value.members) };
    case 'said': {
      const saying = parseSaying(value.saying);
      if (!saying || typeof value.from !== 'string' || typeof value.name !== 'string') return null;
      return { type: 'said', from: value.from, name: memberName(value.name), saying };
    }
    case 'error':
      return { type: 'error', message: typeof value.message === 'string' ? value.message.slice(0, 300) : '' };
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------
// The same sentence twice
// ---------------------------------------------------------------------------------------

function words(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '');
}

/**
 * True when `heard` is (part of) `known` said again. A member's sentence reaches the others
 * twice: as text through the room, and as sound through the call, where their apps would
 * recognise and translate it a second time. Sound can lose its first or last words and a
 * recognizer writes numbers and names its own way, so this asks how many of the heard words
 * stand in the known sentence, not for equality. Very short remarks ("Ja.", "Okay.") are said
 * by everyone all the time and never count as a repeat.
 */
export function sameSaying(heard: string, known: string): boolean {
  const heardWords = words(heard);
  if (heardWords.length < 3) return false;
  const knownWords = new Set(words(known));
  if (knownWords.size === 0) return false;
  let found = 0;
  for (const word of heardWords) if (knownWords.has(word)) found += 1;
  return found / heardWords.length >= 0.7;
}
