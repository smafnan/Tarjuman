import { create } from 'zustand';

import { DEFAULT_SESSION_SETTINGS, sanitizeSessionSettings, type ChannelId } from '../../../shared/settings';
import { desktop } from '../desktop';
import {
  CALL_APPS,
  MAX_LIVE_CAPTION_CHARS,
  PAUSE_MS_MAX,
  PAUSE_MS_MIN,
  type AppState,
  type ChannelRuntime,
  type DeepPartial,
  type EntryStatus,
  type LocalSettings,
  type Notice,
  type NoticeLevel,
  type TranscriptEntry,
} from './types';

const STORAGE_KEY = 'tarjuman.settings.v1';

/**
 * The on-screen transcript is bounded, so a day-long session does not slow the page down.
 * What scrolls out of it is kept for the export (see `transcriptForExport`).
 */
export const MAX_TRANSCRIPT_ENTRIES = 500;
const MAX_NOTICES = 4;

export const DEFAULT_LOCAL_SETTINGS: LocalSettings = {
  version: 1,
  session: DEFAULT_SESSION_SETTINGS,
  outgoing: {
    micDeviceId: '',
    sinkId: '',
    micMode: 'auto',
    passthroughGain: 0,
    monitorGain: 0,
    volume: 1,
  },
  incoming: {
    sourceKind: 'display',
    deviceId: '',
    appTarget: '',
    sinkId: '',
    // The live voice runs about three seconds behind the speaker, so an unmuted call tab
    // talks over it the whole time. Muted, the call is replayed quietly under the voice.
    originalGain: 0.1,
    duckOriginal: true,
    suppressLocalTabAudio: true,
    volume: 1,
  },
  headphones: true,
  vadSensitivity: 'normal',
  pauseMs: 650,
  browserTtsFallback: true,
  callApp: 'teams-web',
  room: { name: '', code: '', server: '', token: '' },
  ui: { theme: 'dark', urduFont: 'nastaliq', captionScale: 1 },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Recursively merge `patch` into `base` without mutating either. Arrays are replaced, not merged. */
export function mergeDeep<T>(base: T, patch: DeepPartial<T> | undefined): T {
  if (patch === undefined) return base;
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch as T;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    out[key] = mergeDeep(out[key], value as DeepPartial<unknown>);
  }
  return out as T;
}

function num(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

/** Turn anything (old localStorage content, a partial patch result) into valid settings. */
export function sanitizeLocalSettings(input: unknown): LocalSettings {
  const d = DEFAULT_LOCAL_SETTINGS;
  const raw = isPlainObject(input) ? input : {};
  const out = isPlainObject(raw.outgoing) ? raw.outgoing : {};
  const inc = isPlainObject(raw.incoming) ? raw.incoming : {};
  const ui = isPlainObject(raw.ui) ? raw.ui : {};
  const room = isPlainObject(raw.room) ? raw.room : {};
  return {
    version: 1,
    session: sanitizeSessionSettings(raw.session ?? d.session),
    outgoing: {
      micDeviceId: str(out.micDeviceId, d.outgoing.micDeviceId),
      sinkId: str(out.sinkId, d.outgoing.sinkId),
      micMode: oneOf(out.micMode, ['auto', 'push-to-talk'] as const, d.outgoing.micMode),
      passthroughGain: num(out.passthroughGain, d.outgoing.passthroughGain, 0, 1),
      monitorGain: num(out.monitorGain, d.outgoing.monitorGain, 0, 1),
      volume: num(out.volume, d.outgoing.volume, 0, 1.5),
    },
    incoming: {
      sourceKind: oneOf(inc.sourceKind, ['display', 'device', 'app'] as const, d.incoming.sourceKind),
      deviceId: str(inc.deviceId, d.incoming.deviceId),
      // A file name, never longer than Windows allows one to be.
      appTarget: str(inc.appTarget, d.incoming.appTarget).slice(0, 260),
      sinkId: str(inc.sinkId, d.incoming.sinkId),
      originalGain: num(inc.originalGain, d.incoming.originalGain, 0, 1),
      duckOriginal: bool(inc.duckOriginal, d.incoming.duckOriginal),
      suppressLocalTabAudio: bool(inc.suppressLocalTabAudio, d.incoming.suppressLocalTabAudio),
      volume: num(inc.volume, d.incoming.volume, 0, 1.5),
    },
    headphones: bool(raw.headphones, d.headphones),
    vadSensitivity: oneOf(raw.vadSensitivity, ['low', 'normal', 'high'] as const, d.vadSensitivity),
    pauseMs: num(raw.pauseMs, d.pauseMs, PAUSE_MS_MIN, PAUSE_MS_MAX),
    browserTtsFallback: bool(raw.browserTtsFallback, d.browserTtsFallback),
    callApp: oneOf(raw.callApp, CALL_APPS, d.callApp),
    room: {
      name: str(room.name, '').slice(0, 40),
      code: str(room.code, '').slice(0, 64),
      server: str(room.server, '').slice(0, 300),
      token: str(room.token, '').slice(0, 300),
    },
    ui: {
      theme: oneOf(ui.theme, ['system', 'light', 'dark'] as const, d.ui.theme),
      urduFont: oneOf(ui.urduFont, ['nastaliq', 'naskh'] as const, d.ui.urduFont),
      captionScale: num(ui.captionScale, d.ui.captionScale, 0.85, 1.6),
    },
  };
}

/**
 * Settings that fit where the page runs. The desktop app listens to the calling program and
 * has no sharing dialog; a browser has the dialog and cannot listen to a program. `fresh`:
 * nothing was saved yet, so the defaults are the desktop app's own.
 */
export function fitToEnvironment(
  settings: LocalSettings,
  inDesktopApp: boolean,
  fresh: boolean,
): LocalSettings {
  const { sourceKind } = settings.incoming;
  if (inDesktopApp) {
    return {
      ...settings,
      incoming: { ...settings.incoming, sourceKind: sourceKind === 'display' ? 'app' : sourceKind },
      callApp: fresh ? 'teams-desktop' : settings.callApp,
    };
  }
  if (sourceKind !== 'app') return settings;
  return { ...settings, incoming: { ...settings.incoming, sourceKind: 'display' } };
}

const CABLE_ADOPTED_KEY = 'tarjuman.cable-adopted';

/** True once the desktop app has sent the translated voice to a virtual cable by itself. */
export function cableWasAdopted(): boolean {
  try {
    return globalThis.localStorage?.getItem(CABLE_ADOPTED_KEY) === '1';
  } catch {
    // Without storage it cannot be remembered either: better not at all than at every start.
    return true;
  }
}

export function rememberCableAdopted(): void {
  try {
    globalThis.localStorage?.setItem(CABLE_ADOPTED_KEY, '1');
  } catch {
    // See cableWasAdopted.
  }
}

export function loadSettings(): LocalSettings {
  const inDesktopApp = desktop() !== null;
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (raw) return fitToEnvironment(sanitizeLocalSettings(JSON.parse(raw)), inDesktopApp, false);
  } catch {
    // Corrupt or inaccessible storage: fall through to defaults.
  }
  return fitToEnvironment(sanitizeLocalSettings(undefined), inDesktopApp, true);
}

export function saveSettings(settings: LocalSettings): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Storage can be unavailable (private mode, quota). Settings then last for this page load only.
  }
}

export function initialChannelRuntime(): ChannelRuntime {
  return {
    capture: 'idle',
    captureError: null,
    sourceLabel: null,
    speaking: false,
    gated: false,
    pttHeld: false,
    level: 0,
    playing: false,
    queueMs: 0,
    pending: 0,
    replaysOriginal: false,
    turnsDownOriginal: false,
    sinkLabel: null,
    sinkOk: true,
    outputBlocked: false,
    live: 'off',
    liveNote: null,
    liveSource: '',
    liveTarget: '',
    liveLagMs: null,
    captureWarning: null,
  };
}

export function initialState(): AppState {
  return {
    settings: loadSettings(),
    connection: 'connecting',
    server: null,
    providers: { stt: [], mt: [], tts: [] },
    channels: { outgoing: initialChannelRuntime(), incoming: initialChannelRuntime() },
    room: { state: 'off', code: null, you: null, members: [], detail: null },
    transcript: [],
    interpreted: 0,
    lastDelayMs: null,
    devices: {
      inputs: [],
      outputs: [],
      labelsAvailable: false,
      canChooseOutput: false,
      canCaptureDisplayAudio: false,
      // Known before the first look at the devices: the choices of the two places differ.
      canCaptureApps: desktop() !== null,
    },
    notices: [],
  };
}

/** The single store. The UI reads it with `useAppStore(selector)`; only the engine writes. */
export const useAppStore = create<AppState>(() => initialState());

// ---------------------------------------------------------------------------------------
// Mutators used by the engine. Kept here so every state transition is in one place.
// ---------------------------------------------------------------------------------------

export function patchChannel(channel: ChannelId, patch: Partial<ChannelRuntime>): void {
  useAppStore.setState((state) => {
    const current = state.channels[channel];
    let changed = false;
    for (const key of Object.keys(patch) as (keyof ChannelRuntime)[]) {
      if (current[key] !== patch[key]) {
        changed = true;
        break;
      }
    }
    if (!changed) return state;
    return { channels: { ...state.channels, [channel]: { ...current, ...patch } } };
  });
}

/**
 * The end of `text`, at most `maxChars` long and starting at a word: a running line shows the
 * latest words, and half a word at its start reads as a mistake.
 */
export function tailAtWord(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.length - maxChars;
  const tail = text.slice(cut);
  // The cut fell between two words: nothing is halved.
  if (/\s/.test(text.charAt(cut - 1))) return tail.trimStart();
  const space = tail.search(/\s/);
  // One word longer than the line (or a script written without spaces): better halved than gone.
  if (space === -1) return tail;
  const fromNextWord = tail.slice(space).trimStart();
  return fromNextWord === '' ? tail : fromNextWord;
}

/**
 * Add the live engine's next words to a channel's running line: what it hears (`source`) or
 * what it is saying (`target`). Only the end of the line is kept.
 */
export function appendLiveCaption(channel: ChannelId, kind: 'source' | 'target', text: string): void {
  if (text === '') return;
  const key = kind === 'source' ? 'liveSource' : 'liveTarget';
  const line = useAppStore.getState().channels[channel][key];
  patchChannel(channel, { [key]: tailAtWord((line + text).trimStart(), MAX_LIVE_CAPTION_CHARS) });
}

/**
 * Entries that have scrolled out of the on-screen transcript, oldest first. Outside the store
 * on purpose: nothing renders them, they are only read when the transcript is exported.
 */
let scrolledOut: TranscriptEntry[] = [];

/** A sentence counts as interpreted once it is being spoken, or is done. */
export function isInterpreted(status: EntryStatus): boolean {
  return status === 'speaking' || status === 'done';
}

export function addEntry(entry: TranscriptEntry): void {
  const state = useAppStore.getState();
  const transcript = [...state.transcript, entry];
  if (transcript.length > MAX_TRANSCRIPT_ENTRIES) {
    const removed = transcript.splice(0, transcript.length - MAX_TRANSCRIPT_ENTRIES);
    // Only what an export would contain is worth keeping: words that were understood.
    for (const old of removed) if (old.sourceText && old.status !== 'dropped') scrolledOut.push(old);
  }
  useAppStore.setState({
    transcript,
    interpreted: state.interpreted + (isInterpreted(entry.status) ? 1 : 0),
    lastDelayMs: entry.latencyMs ?? state.lastDelayMs,
  });
}

/** Everything that was said since the transcript was last cleared, oldest first. */
export function transcriptForExport(): TranscriptEntry[] {
  return [...scrolledOut, ...useAppStore.getState().transcript];
}

/** Empty the transcript, on screen and in what is kept for the export, and its totals. */
export function clearTranscript(): void {
  scrolledOut = [];
  useAppStore.setState({ transcript: [], interpreted: 0, lastDelayMs: null });
}

/** Update one entry. `patch` may be a function of the current entry. Unknown ids are ignored. */
export function patchEntry(
  id: string,
  patch: Partial<TranscriptEntry> | ((entry: TranscriptEntry) => Partial<TranscriptEntry>),
): void {
  useAppStore.setState((state) => {
    const index = state.transcript.findIndex((entry) => entry.id === id);
    const current = state.transcript[index];
    if (!current) return state;
    const next = { ...current, ...(typeof patch === 'function' ? patch(current) : patch) };
    const transcript = state.transcript.slice();
    transcript[index] = next;
    return {
      transcript,
      // Counted once: the first time the sentence comes out interpreted.
      interpreted: state.interpreted + (!isInterpreted(current.status) && isInterpreted(next.status) ? 1 : 0),
      lastDelayMs:
        next.latencyMs !== null && next.latencyMs !== current.latencyMs ? next.latencyMs : state.lastDelayMs,
    };
  });
}

export function removeEntry(id: string): void {
  useAppStore.setState((state) => ({ transcript: state.transcript.filter((entry) => entry.id !== id) }));
}

let noticeCounter = 0;

export function pushNotice(level: NoticeLevel, message: string): string {
  const notice: Notice = { id: `n${++noticeCounter}`, level, message, at: Date.now() };
  useAppStore.setState((state) => {
    // Do not stack identical messages (e.g. repeated rate-limit errors).
    const notices = state.notices.filter((existing) => existing.message !== message);
    notices.push(notice);
    return { notices: notices.slice(-MAX_NOTICES) };
  });
  return notice.id;
}

export function dismissNotice(id: string): void {
  useAppStore.setState((state) => ({ notices: state.notices.filter((notice) => notice.id !== id) }));
}
