import { beforeEach, describe, expect, it } from 'vitest';

import {
  addEntry,
  appendLiveCaption,
  clearTranscript,
  DEFAULT_LOCAL_SETTINGS,
  fitToEnvironment,
  initialState,
  MAX_TRANSCRIPT_ENTRIES,
  patchChannel,
  patchEntry,
  sanitizeLocalSettings,
  tailAtWord,
  transcriptForExport,
  useAppStore,
} from './store';
import { MAX_LIVE_CAPTION_CHARS, type TranscriptEntry } from './types';

function entry(index: number, fields: Partial<TranscriptEntry> = {}): TranscriptEntry {
  return {
    id: `u${index}`,
    channel: 'outgoing',
    speaker: null,
    createdAt: 1_000 + index,
    typed: false,
    status: 'done',
    sourceLang: 'ur',
    targetLang: 'de',
    sourceText: `sentence ${index}`,
    translations: { de: `Satz ${index}` },
    audioMs: 900,
    latencyMs: 700,
    textMs: 400,
    timings: null,
    providers: {},
    dropReason: null,
    error: null,
    spokenBy: null,
    ...fields,
  };
}

const onScreen = () => useAppStore.getState().transcript;

beforeEach(() => {
  clearTranscript();
});

describe('settings of the other side', () => {
  it('mute the captured tab and keep the original low unless chosen otherwise', () => {
    const fresh = sanitizeLocalSettings(undefined).incoming;
    expect(fresh.suppressLocalTabAudio).toBe(true);
    expect(fresh.originalGain).toBe(0.1);
    expect(fresh.duckOriginal).toBe(true);

    const saved = sanitizeLocalSettings({ incoming: { suppressLocalTabAudio: false, originalGain: 0.25 } });
    expect(saved.incoming.suppressLocalTabAudio).toBe(false);
    expect(saved.incoming.originalGain).toBe(0.25);
  });
});

describe('transcript', () => {
  it('caps what is on screen and keeps what scrolled out for the export, in order', () => {
    const total = MAX_TRANSCRIPT_ENTRIES + 25;
    for (let i = 0; i < total; i++) addEntry(entry(i));
    expect(onScreen()).toHaveLength(MAX_TRANSCRIPT_ENTRIES);
    expect(onScreen()[0]!.id).toBe('u25');
    expect(transcriptForExport().map((e) => e.id)).toEqual(Array.from({ length: total }, (_, i) => `u${i}`));
  });

  it('keeps an entry as it was when it scrolled out', () => {
    addEntry(entry(0, { status: 'transcribing', sourceText: null, translations: {} }));
    patchEntry('u0', { status: 'done', sourceText: 'understood later', translations: { de: 'später' } });
    for (let i = 1; i <= MAX_TRANSCRIPT_ENTRIES; i++) addEntry(entry(i));
    expect(onScreen().some((e) => e.id === 'u0')).toBe(false);
    expect(transcriptForExport()[0]).toMatchObject({ id: 'u0', sourceText: 'understood later' });
  });

  it('does not keep what an export would leave out anyway', () => {
    addEntry(entry(0, { sourceText: null })); // never understood
    addEntry(entry(1, { status: 'dropped', dropReason: 'no_speech' })); // rejected as noise
    addEntry(entry(2));
    for (let i = 3; i < MAX_TRANSCRIPT_ENTRIES + 3; i++) addEntry(entry(i));
    expect(transcriptForExport()).toHaveLength(MAX_TRANSCRIPT_ENTRIES + 1);
    expect(transcriptForExport()[0]!.id).toBe('u2');
  });

  it('counts every sentence once, when it first comes out interpreted, past what the screen keeps', () => {
    addEntry(entry(0, { status: 'translating', latencyMs: null }));
    expect(useAppStore.getState().interpreted).toBe(0);
    patchEntry('u0', { status: 'speaking', latencyMs: 1_400 });
    patchEntry('u0', { status: 'done' });
    expect(useAppStore.getState()).toMatchObject({ interpreted: 1, lastDelayMs: 1_400 });

    // A failed or rejected sentence is not interpreted.
    addEntry(entry(1, { status: 'translating', latencyMs: null }));
    patchEntry('u1', { status: 'error', error: 'Translation failed' });
    addEntry(entry(2, { status: 'dropped', dropReason: 'no_speech', latencyMs: null }));
    expect(useAppStore.getState().interpreted).toBe(1);

    // A long call: the total keeps growing after the screen has started to drop old rows.
    for (let i = 3; i < MAX_TRANSCRIPT_ENTRIES + 50; i++) addEntry(entry(i, { latencyMs: i }));
    expect(onScreen()).toHaveLength(MAX_TRANSCRIPT_ENTRIES);
    expect(useAppStore.getState()).toMatchObject({
      interpreted: MAX_TRANSCRIPT_ENTRIES + 48,
      lastDelayMs: MAX_TRANSCRIPT_ENTRIES + 49,
    });
  });

  it('clearTranscript() empties the screen and what was kept', () => {
    for (let i = 0; i < MAX_TRANSCRIPT_ENTRIES + 10; i++) addEntry(entry(i));
    clearTranscript();
    expect(onScreen()).toEqual([]);
    expect(transcriptForExport()).toEqual([]);
    expect(useAppStore.getState()).toMatchObject({ interpreted: 0, lastDelayMs: null });
    addEntry(entry(1_000));
    expect(transcriptForExport().map((e) => e.id)).toEqual(['u1000']);
  });

  it('counts a sentence the live engine spoke once it is done, and leaves the last delay alone', () => {
    addEntry(entry(0, { latencyMs: 1_400 }));
    // Its voice was heard while it was said: there is no delay from its end to its voice.
    addEntry(entry(1, { status: 'translating', latencyMs: null }));
    patchEntry('u1', { status: 'done', spokenBy: 'live' });
    expect(useAppStore.getState()).toMatchObject({ interpreted: 2, lastDelayMs: 1_400 });
    expect(onScreen()[1]).toMatchObject({ spokenBy: 'live', latencyMs: null });
  });
});

describe('tailAtWord', () => {
  it('returns a text that fits as it is', () => {
    expect(tailAtWord('Guten Tag', 20)).toBe('Guten Tag');
    expect(tailAtWord('', 20)).toBe('');
  });

  it('keeps the end and starts it at a word', () => {
    //                 0         1         2
    //                 0123456789012345678901234
    const text = 'eins zwei drei vier fünf';
    // The last 12 characters are "rei vier fünf": the halved word goes.
    expect(tailAtWord(text, 12)).toBe('vier fünf');
    // A cut that falls between two words halves nothing.
    expect(tailAtWord(text, 9)).toBe('vier fünf');
    expect(tailAtWord(text, 10)).toBe('vier fünf');
    expect(tailAtWord(text, 14)).toBe('drei vier fünf');
  });

  it('never returns more than it may, and never nothing', () => {
    const text = 'ایک دو تین چار پانچ چھ سات آٹھ نو دس';
    for (let max = 1; max <= text.length; max++) {
      const tail = tailAtWord(text, max);
      expect(tail.length).toBeGreaterThan(0);
      expect(tail.length).toBeLessThanOrEqual(max);
      expect(text.endsWith(tail)).toBe(true);
    }
  });

  it('halves a word that is longer than the line rather than dropping it', () => {
    expect(tailAtWord('Donaudampfschifffahrtsgesellschaft', 10)).toBe('sellschaft');
    expect(tailAtWord('ein Donaudampfschifffahrtsgesellschaft', 10)).toBe('sellschaft');
  });
});

describe("the live engine's running words", () => {
  const lines = () => {
    const { liveSource, liveTarget } = useAppStore.getState().channels.incoming;
    return { liveSource, liveTarget };
  };

  beforeEach(() => {
    patchChannel('incoming', { liveSource: '', liveTarget: '' });
    patchChannel('outgoing', { liveSource: '', liveTarget: '' });
  });

  it('continues each line with the words that arrive for it', () => {
    appendLiveCaption('incoming', 'source', ' Guten');
    appendLiveCaption('incoming', 'source', ' Tag,');
    appendLiveCaption('incoming', 'target', 'السلام');
    appendLiveCaption('incoming', 'source', ' wie geht es Ihnen?');
    appendLiveCaption('incoming', 'target', ' علیکم');
    appendLiveCaption('incoming', 'target', '');
    expect(lines()).toEqual({ liveSource: 'Guten Tag, wie geht es Ihnen?', liveTarget: 'السلام علیکم' });
    // The other channel has lines of its own.
    expect(useAppStore.getState().channels.outgoing.liveSource).toBe('');
  });

  it('keeps the end of a long turn, from a whole word on', () => {
    for (let i = 1; i <= 80; i++) appendLiveCaption('incoming', 'target', ` Wort${i}`);
    const { liveTarget } = lines();
    expect(liveTarget.length).toBeLessThanOrEqual(MAX_LIVE_CAPTION_CHARS);
    expect(liveTarget.length).toBeGreaterThan(MAX_LIVE_CAPTION_CHARS - 10);
    expect(liveTarget.endsWith('Wort79 Wort80')).toBe(true);
    expect(liveTarget).toMatch(/^Wort\d+ /);
  });
});

describe('settings that fit where the page runs', () => {
  const withSource = (
    sourceKind: 'display' | 'device' | 'app',
    callApp = DEFAULT_LOCAL_SETTINGS.callApp,
  ) => ({
    ...DEFAULT_LOCAL_SETTINGS,
    callApp,
    incoming: { ...DEFAULT_LOCAL_SETTINGS.incoming, sourceKind },
  });

  it('listens to a program in the desktop app instead of the sharing dialog', () => {
    expect(fitToEnvironment(withSource('display'), true, false).incoming.sourceKind).toBe('app');
  });

  it('starts a fresh desktop app with the Teams app as the calling app', () => {
    expect(fitToEnvironment(withSource('display'), true, true).callApp).toBe('teams-desktop');
  });

  it('keeps the calling app of saved settings in the desktop app', () => {
    expect(fitToEnvironment(withSource('display', 'teams-web'), true, false).callApp).toBe('teams-web');
  });

  it('keeps a saved audio device in the desktop app', () => {
    expect(fitToEnvironment(withSource('device'), true, false).incoming.sourceKind).toBe('device');
  });

  it('keeps a saved program in the desktop app', () => {
    expect(fitToEnvironment(withSource('app'), true, false).incoming.sourceKind).toBe('app');
  });

  it('goes back to the sharing dialog in a browser when the saved choice was a program', () => {
    expect(fitToEnvironment(withSource('app'), false, false).incoming.sourceKind).toBe('display');
  });

  it('leaves everything else untouched in a browser', () => {
    const device = withSource('device');
    expect(fitToEnvironment(device, false, false)).toBe(device);
    const display = withSource('display', 'teams-desktop');
    expect(fitToEnvironment(display, false, true)).toBe(display);
  });
});

describe('the program that is listened to, as a saved setting', () => {
  const incoming = (patch: Record<string, unknown>) => sanitizeLocalSettings({ incoming: patch }).incoming;

  it('keeps the file name of the program', () => {
    expect(incoming({ appTarget: 'ms-teams.exe' }).appTarget).toBe('ms-teams.exe');
  });

  it('cuts a name longer than Windows allows to 260 characters', () => {
    expect(incoming({ appTarget: 'a'.repeat(400) }).appTarget).toHaveLength(260);
  });

  it('turns anything that is not text into automatic', () => {
    expect(incoming({ appTarget: 12 }).appTarget).toBe('');
    expect(incoming({ appTarget: null }).appTarget).toBe('');
  });

  it('accepts the program as the source of their audio', () => {
    expect(incoming({ sourceKind: 'app' }).sourceKind).toBe('app');
  });

  it('still refuses a source that does not exist', () => {
    expect(incoming({ sourceKind: 'radio' }).sourceKind).toBe('display');
  });
});

describe('the room, as a saved setting', () => {
  const room = (patch: unknown) => sanitizeLocalSettings({ room: patch }).room;

  it('starts empty', () => {
    expect(sanitizeLocalSettings(undefined).room).toEqual({ name: '', code: '', server: '', token: '' });
    expect(sanitizeLocalSettings({}).room).toEqual({ name: '', code: '', server: '', token: '' });
  });

  it('keeps what was typed', () => {
    const saved = { name: 'Bilal', code: 'standup', server: 'wss://hub.example/room', token: 'abc' };
    expect(room(saved)).toEqual(saved);
  });

  it('cuts the name to 40, the room to 64, the server and the token to 300 characters', () => {
    const long = room({
      name: 'n'.repeat(100),
      code: 'c'.repeat(100),
      server: 's'.repeat(400),
      token: 't'.repeat(400),
    });
    expect(long.name).toHaveLength(40);
    expect(long.code).toHaveLength(64);
    expect(long.server).toHaveLength(300);
    expect(long.token).toHaveLength(300);
  });

  it('turns anything that is not text into nothing', () => {
    expect(room({ name: 5, code: null, server: {}, token: ['x'] })).toEqual({
      name: '',
      code: '',
      server: '',
      token: '',
    });
  });

  it('falls back to nothing when the saved room is not an object', () => {
    expect(sanitizeLocalSettings({ room: 'standup' }).room).toEqual({
      name: '',
      code: '',
      server: '',
      token: '',
    });
  });
});

describe('the room of a fresh page', () => {
  it('is not joined', () => {
    expect(initialState().room).toEqual({ state: 'off', code: null, you: null, members: [], detail: null });
  });
});
