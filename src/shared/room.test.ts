import { describe, expect, it } from 'vitest';

import {
  memberName,
  parseRoomClientMessage,
  parseRoomServerMessage,
  parseSaying,
  ROOM_LIMITS,
  roomCode,
  sameSaying,
} from './room';

describe('roomCode', () => {
  it('writes the name in capitals as lower case', () => {
    expect(roomCode('Weekly')).toBe('weekly');
  });

  it('turns spaces into dashes and trims the ends', () => {
    expect(roomCode('  Weekly Sync  ')).toBe('weekly-sync');
    expect(roomCode('a  b   c')).toBe('a-b-c');
  });

  it('accepts dots, dashes and underscores inside the name', () => {
    expect(roomCode('team_1.v2-x')).toBe('team_1.v2-x');
  });

  it('refuses a name shorter than 3 characters', () => {
    expect(roomCode('ab')).toBeNull();
    expect(roomCode('')).toBeNull();
    expect(roomCode('   ')).toBeNull();
  });

  it('refuses a name longer than 64 characters and accepts one of exactly 64', () => {
    expect(roomCode('a'.repeat(64))).toBe('a'.repeat(64));
    expect(roomCode('a'.repeat(65))).toBeNull();
  });

  it('refuses characters outside letters, digits, dot, dash and underscore', () => {
    for (const bad of ['room!', 'a/b/c', 'räume', 'room?x=1', 'ہم اگلے']) expect(roomCode(bad)).toBeNull();
  });

  it('refuses a name that starts with a dot or a dash', () => {
    expect(roomCode('.hidden')).toBeNull();
    expect(roomCode('-room')).toBeNull();
  });
});

describe('memberName', () => {
  it('puts the name on one line and trims it', () => {
    expect(memberName('  Anna \n  Khan  ')).toBe('Anna Khan');
  });

  it('cuts a long name to the limit', () => {
    expect(memberName('x'.repeat(100))).toHaveLength(ROOM_LIMITS.nameChars);
  });

  it('gives an empty name for blanks', () => {
    expect(memberName(' \n\t ')).toBe('');
  });
});

describe('parseSaying', () => {
  const good = {
    id: 'u1',
    lang: 'de',
    text: 'Guten Morgen zusammen.',
    translations: { en: 'Good morning.' },
    callLang: 'en',
  };

  it('accepts a good saying', () => {
    expect(parseSaying(good)).toEqual({
      id: 'u1',
      lang: 'de',
      text: 'Guten Morgen zusammen.',
      translations: { en: 'Good morning.' },
      callLang: 'en',
    });
  });

  it('refuses what is not an object', () => {
    for (const value of [null, undefined, 'text', 4, [good]]) expect(parseSaying(value)).toBeNull();
  });

  it('refuses a bad id', () => {
    for (const id of [undefined, 7, '', 'has space', 'x'.repeat(65), 'a/b']) {
      expect(parseSaying({ ...good, id })).toBeNull();
    }
  });

  it('refuses an unknown language', () => {
    expect(parseSaying({ ...good, lang: 'fr' })).toBeNull();
    expect(parseSaying({ ...good, lang: undefined })).toBeNull();
  });

  it('refuses empty and too long text and text that is not a string', () => {
    expect(parseSaying({ ...good, text: '   ' })).toBeNull();
    expect(parseSaying({ ...good, text: '' })).toBeNull();
    expect(parseSaying({ ...good, text: 'x'.repeat(ROOM_LIMITS.textChars + 1) })).toBeNull();
    expect(parseSaying({ ...good, text: 12 })).toBeNull();
  });

  it('puts the text on one line', () => {
    expect(parseSaying({ ...good, text: ' Guten\nMorgen  zusammen ' })?.text).toBe('Guten Morgen zusammen');
  });

  it('keeps only translations in known languages with non-empty text', () => {
    const saying = parseSaying({
      ...good,
      translations: { en: 'Good morning.', fr: 'Bonjour.', ur: '   ', de: 5 },
    });
    expect(saying?.translations).toEqual({ en: 'Good morning.' });
  });

  it('drops a translation that is too long', () => {
    const saying = parseSaying({ ...good, translations: { en: 'x'.repeat(ROOM_LIMITS.textChars + 1) } });
    expect(saying?.translations).toEqual({});
  });

  it('gives no translations when they are missing or not an object', () => {
    expect(parseSaying({ ...good, translations: undefined })?.translations).toEqual({});
    expect(parseSaying({ ...good, translations: ['x'] })?.translations).toEqual({});
  });

  it('refuses a saying that does not name the language the call hears', () => {
    expect(parseSaying({ ...good, callLang: 'de' })?.callLang).toBe('de');
    for (const callLang of ['xx', true, 1, null, undefined]) {
      expect(parseSaying({ ...good, callLang })).toBeNull();
    }
  });
});

describe('parseRoomClientMessage', () => {
  it('accepts hello with the name made tidy', () => {
    expect(
      parseRoomClientMessage({ type: 'hello', protocol: 1, name: '  Anna  Khan ', speaks: 'ur' }),
    ).toEqual({
      type: 'hello',
      protocol: 1,
      name: 'Anna Khan',
      speaks: 'ur',
    });
  });

  it('refuses hello without a name, a protocol number or a known language', () => {
    expect(parseRoomClientMessage({ type: 'hello', protocol: 1, name: '  ', speaks: 'ur' })).toBeNull();
    expect(parseRoomClientMessage({ type: 'hello', protocol: '1', name: 'A', speaks: 'ur' })).toBeNull();
    expect(parseRoomClientMessage({ type: 'hello', protocol: 1, name: 'A', speaks: 'fr' })).toBeNull();
    expect(parseRoomClientMessage({ type: 'hello', protocol: 1, speaks: 'ur' })).toBeNull();
  });

  it('accepts presence and reads anything but true as false', () => {
    expect(parseRoomClientMessage({ type: 'presence', active: true, audible: true })).toEqual({
      type: 'presence',
      active: true,
      audible: true,
    });
    expect(parseRoomClientMessage({ type: 'presence', active: 'yes' })).toEqual({
      type: 'presence',
      active: false,
      audible: false,
    });
  });

  it('accepts said and keeps the saying next to its type', () => {
    expect(
      parseRoomClientMessage({ type: 'said', id: 's1', lang: 'ur', text: 'ہم اگلے ہفتے', callLang: 'ur' }),
    ).toEqual({
      type: 'said',
      id: 's1',
      lang: 'ur',
      text: 'ہم اگلے ہفتے',
      translations: {},
      callLang: 'ur',
    });
  });

  it('refuses a said with a bad saying', () => {
    expect(parseRoomClientMessage({ type: 'said', id: 's1', lang: 'xx', text: 'hello there' })).toBeNull();
  });

  it('refuses garbage', () => {
    for (const value of [null, 'hello', 3, [], {}, { type: 'welcome' }, { type: 'nope' }]) {
      expect(parseRoomClientMessage(value)).toBeNull();
    }
  });
});

describe('parseRoomServerMessage', () => {
  const member = { id: 'm1', name: 'Anna', speaks: 'de', active: true, audible: false };

  it('accepts welcome with its members', () => {
    expect(parseRoomServerMessage({ type: 'welcome', you: 'm1', members: [member] })).toEqual({
      type: 'welcome',
      you: 'm1',
      members: [member],
    });
  });

  it('refuses welcome without an id for this member', () => {
    expect(parseRoomServerMessage({ type: 'welcome', you: '', members: [] })).toBeNull();
    expect(parseRoomServerMessage({ type: 'welcome', members: [] })).toBeNull();
  });

  it('skips members that are not members and reads missing flags as false', () => {
    const parsed = parseRoomServerMessage({
      type: 'members',
      members: [
        member,
        { id: 'm2', name: 'Bob', speaks: 'fr' },
        { id: '', name: 'X', speaks: 'en' },
        5,
        { id: 'm3', name: 'Cem', speaks: 'en' },
      ],
    });
    expect(parsed).toEqual({
      type: 'members',
      members: [member, { id: 'm3', name: 'Cem', speaks: 'en', active: false, audible: false }],
    });
  });

  it('gives an empty list when members is not a list', () => {
    expect(parseRoomServerMessage({ type: 'members', members: 'x' })).toEqual({
      type: 'members',
      members: [],
    });
  });

  it('accepts said from a member', () => {
    const saying = {
      id: 's1',
      lang: 'de',
      text: 'Guten Morgen zusammen.',
      translations: {},
      callLang: 'en',
    };
    expect(parseRoomServerMessage({ type: 'said', from: 'm1', name: ' Anna ', saying })).toEqual({
      type: 'said',
      from: 'm1',
      name: 'Anna',
      saying,
    });
  });

  it('refuses said with a bad saying or without a sender', () => {
    expect(parseRoomServerMessage({ type: 'said', from: 'm1', name: 'A', saying: { id: 'x' } })).toBeNull();
    const saying = { id: 's1', lang: 'de', text: 'Guten Morgen zusammen.' };
    expect(parseRoomServerMessage({ type: 'said', name: 'A', saying })).toBeNull();
    expect(parseRoomServerMessage({ type: 'said', from: 'm1', saying })).toBeNull();
  });

  it('accepts an error and cuts a long message', () => {
    expect(parseRoomServerMessage({ type: 'error', message: 'Nope.' })).toEqual({
      type: 'error',
      message: 'Nope.',
    });
    expect(parseRoomServerMessage({ type: 'error', message: 'x'.repeat(500) })).toEqual({
      type: 'error',
      message: 'x'.repeat(300),
    });
    expect(parseRoomServerMessage({ type: 'error' })).toEqual({ type: 'error', message: '' });
  });

  it('refuses garbage', () => {
    for (const value of [null, 'welcome', 3, [], {}, { type: 'hello' }, { type: 'nope' }]) {
      expect(parseRoomServerMessage(value)).toBeNull();
    }
  });
});

describe('sameSaying', () => {
  const german = 'Wir veröffentlichen nächste Woche die neue Version.';
  const urdu = 'ہم اگلے ہفتے نیا ورژن جاری کریں گے۔';

  it('knows the same sentence', () => {
    expect(sameSaying(german, german)).toBe(true);
  });

  it('knows a sentence that lost its first words', () => {
    expect(sameSaying('nächste Woche die neue Version.', german)).toBe(true);
  });

  it('knows a sentence that lost its last words', () => {
    expect(sameSaying('Wir veröffentlichen nächste Woche die', german)).toBe(true);
  });

  it('ignores punctuation and capitals', () => {
    expect(sameSaying('WIR VERÖFFENTLICHEN, nächste Woche: die neue Version!', german)).toBe(true);
  });

  it('ignores diacritics', () => {
    expect(sameSaying('Wir veroffentlichen nachste Woche die neue Version', german)).toBe(true);
  });

  it('does not take a different sentence for the same', () => {
    expect(sameSaying('Der Termin wurde auf Montag verschoben.', german)).toBe(false);
  });

  it('does not count a sentence that shares only a few words', () => {
    expect(sameSaying('Wir sehen uns nächste Woche im Büro wieder', german)).toBe(false);
  });

  it('never counts remarks of fewer than three words', () => {
    expect(sameSaying('Ja.', 'Ja.')).toBe(false);
    expect(sameSaying('Okay, gut.', 'Okay, gut.')).toBe(false);
    expect(sameSaying('Ja okay gut', 'Ja okay gut')).toBe(true);
  });

  it('never counts anything against an empty known sentence', () => {
    expect(sameSaying(german, '')).toBe(false);
    expect(sameSaying(german, '...')).toBe(false);
  });

  it('works for Urdu in Arabic script', () => {
    expect(sameSaying(urdu, urdu)).toBe(true);
    expect(sameSaying('نیا ورژن جاری کریں گے', urdu)).toBe(true);
    expect(sameSaying('آج موسم بہت اچھا ہے', urdu)).toBe(false);
  });

  it('works for German', () => {
    expect(sameSaying('die neue Version', german)).toBe(true);
    expect(sameSaying('Bitte senden Sie die Rechnung', german)).toBe(false);
  });
});
