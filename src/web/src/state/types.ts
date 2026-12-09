/**
 * Browser-side state model. This file is the contract between the engine
 * (audio + network + controller) and the React UI:
 *
 * - the engine is the only writer of `AppState` (through `store.ts`)
 * - the UI only reads `AppState` and calls methods on `AppController`
 */

import type { DiagnosticsReport, KeysResponse, SpeechCheckReport } from '../../../shared/api';
import type { AudioAppList } from '../../../shared/desktop';
import type { LangCode } from '../../../shared/languages';
import type {
  DropReason,
  LiveState,
  ProviderKind,
  ProviderStatus,
  RoomState,
  ServerInfo,
  UtteranceTimings,
} from '../../../shared/protocol';
import type { RoomMember } from '../../../shared/room';
import type { ChannelId, SessionSettings } from '../../../shared/settings';

// ---------------------------------------------------------------------------------------
// Persisted local settings (localStorage)
// ---------------------------------------------------------------------------------------

/** How the microphone decides when you are speaking. */
export type MicMode = 'auto' | 'push-to-talk';

/**
 * Where the other side's voice is captured from.
 * - `display`: the browser's screen-share picker (a Teams browser tab, or system audio)
 * - `device`: an audio input device, typically a virtual cable that Teams plays into
 * - `app`: the calling program itself (the Teams app, Zoom, ...); in the desktop app only,
 *   which in turn has no screen-share picker
 */
export type IncomingSourceKind = 'display' | 'device' | 'app';

export type VadSensitivity = 'low' | 'normal' | 'high';

/**
 * The calling apps the setup guide knows by name. Every one of them works the same way (the
 * translated voice goes in through a virtual microphone, the call's sound is captured), but
 * the settings have other names and other places in each, and that is where people get lost.
 */
export const CALL_APPS = [
  'teams-web',
  'teams-desktop',
  'meet',
  'zoom-desktop',
  'zoom-web',
  'webex',
  'slack',
  'discord',
  'whatsapp',
  'other',
] as const;
export type CallApp = (typeof CALL_APPS)[number];

export interface OutgoingLocalSettings {
  /** Microphone device id, '' = system default. */
  micDeviceId: string;
  /** Output device for the translated voice (the virtual microphone), '' = system default. */
  sinkId: string;
  micMode: MicMode;
  /** 0..1 — your own voice mixed quietly under the translation that the other side hears. */
  passthroughGain: number;
  /** 0..1 — how loudly you hear your own outgoing translation in your headphones. */
  monitorGain: number;
  /** 0..1.5 — volume of the translated voice. */
  volume: number;
}

export interface IncomingLocalSettings {
  sourceKind: IncomingSourceKind;
  /** Input device id when `sourceKind` is `device`, '' = system default. */
  deviceId: string;
  /**
   * The program to listen to when `sourceKind` is `app`: its file name ("ms-teams.exe"),
   * `EVERYTHING` (src/shared/desktop.ts), or '' for the calling app that is running.
   */
  appTarget: string;
  /** Output device for the translated voice (your headphones), '' = system default. */
  sinkId: string;
  /**
   * 0..1 — volume of the original voice where Tarjuman decides it: when it replays it (see
   * `ChannelRuntime.replaysOriginal`), or turns the calling program down to it
   * (`ChannelRuntime.turnsDownOriginal`).
   */
  originalGain: number;
  /** Lower the original voice while the translation is being spoken. */
  duckOriginal: boolean;
  /** For browser-tab capture: mute the tab itself so the original is only heard through Tarjuman's mix. */
  suppressLocalTabAudio: boolean;
  /** 0..1.5 — volume of the translated voice. */
  volume: number;
}

export interface UiSettings {
  /** The interface is dark by design; `light` is the daylight variant. `system`, saved by
      earlier versions, is shown dark. */
  theme: 'system' | 'light' | 'dark';
  /** Typeface for Urdu captions. Nastaliq is the traditional Urdu style; Naskh is more compact. */
  urduFont: 'nastaliq' | 'naskh';
  /** Caption size multiplier, 0.85..1.6. */
  captionScale: number;
}

/**
 * The room of a meeting (see shared/room.ts): what the person typed last, so that joining the
 * next meeting is one press. Whether they are in a room is not a setting: it ends with the app.
 */
export interface RoomLocalSettings {
  /** The name the colleagues see. */
  name: string;
  /** The name of the room, as the people of a meeting agreed on it. */
  code: string;
  /** Address and token of the hub; empty where the installation has its own. */
  server: string;
  token: string;
}

export interface LocalSettings {
  /** Version of this schema, for migrations of persisted data. */
  version: 1;
  /** The part that is sent to the server. */
  session: SessionSettings;
  outgoing: OutgoingLocalSettings;
  incoming: IncomingLocalSettings;
  /**
   * True when translated audio only reaches your ears (headset). When false the microphone
   * is paused while translated speech plays, so the translation is not re-translated.
   */
  headphones: boolean;
  vadSensitivity: VadSensitivity;
  /** Silence in ms that ends an utterance. Lower = faster but cuts sentences more often. */
  pauseMs: number;
  /** Use the browser's built-in voice when the server cannot synthesize speech. */
  browserTtsFallback: boolean;
  /** The calling app the setup guide gives its steps for. */
  callApp: CallApp;
  room: RoomLocalSettings;
  ui: UiSettings;
}

export const PAUSE_MS_MIN = 350;
export const PAUSE_MS_MAX = 1500;

// ---------------------------------------------------------------------------------------
// Runtime state
// ---------------------------------------------------------------------------------------

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export type CaptureState = 'idle' | 'starting' | 'capturing' | 'error';

export interface ChannelRuntime {
  capture: CaptureState;
  /** Why capture failed or stopped unexpectedly (permission denied, sharing ended, ...). */
  captureError: string | null;
  /** Label of what is being captured ("Jabra Evolve2", "Tab: Microsoft Teams", "System audio"). */
  sourceLabel: string | null;
  /** Voice activity detected right now. */
  speaking: boolean;
  /** True while capture is deliberately ignored (echo guard, push-to-talk not held). */
  gated: boolean;
  /** Push-to-talk key or button currently held (outgoing channel only). */
  pttHeld: boolean;
  /** Input level 0..1 for the meter (smoothed, updated ~10x per second). */
  level: number;
  /** Translated speech for this channel is playing. */
  playing: boolean;
  /** Translated speech queued or playing, in ms. */
  queueMs: number;
  /** Utterances sent to the server and not yet finished. */
  pending: number;
  /** True when Tarjuman replays the original voice in its own mix (incoming channel only). */
  replaysOriginal: boolean;
  /**
   * True when Tarjuman keeps the calling program itself turned down in the Windows volume
   * mixer while it listens to it, and gives it its volume back afterwards (incoming only).
   */
  turnsDownOriginal: boolean;
  /** Label of the device translated speech is routed to. */
  sinkLabel: string | null;
  /** False when the chosen output device could not be selected and the default is used. */
  sinkOk: boolean;
  /**
   * True when translated speech cannot be played at all: the audio device stopped (headset
   * unplugged, driver restart) and the browser did not let playback resume by itself.
   * `AppController.resumeAudio()`, called from a click, tries again.
   */
  outputBlocked: boolean;
  /**
   * What the live engine is doing for this channel: `off` in sentence mode and while capture
   * is stopped, `ready` while speech is interpreted as it is spoken.
   */
  live: LiveState;
  /**
   * Why this channel is interpreted sentence by sentence although live was chosen, in words
   * for the user; null when there is nothing to say.
   */
  liveNote: string | null;
  /** The live engine's running words: the end of what it hears ... */
  liveSource: string;
  /** ... and the end of what it is saying. Both are short (see `MAX_LIVE_CAPTION_CHARS`). */
  liveTarget: string;
  /**
   * For the speech most recently interpreted live: how long after the speaker began the
   * translated voice began. Null until known.
   */
  liveLagMs: number | null;
  /**
   * Something about what is being captured that will go wrong and that the user can fix (the
   * microphone turned out to be the virtual cable, ...); null when all is well.
   */
  captureWarning: string | null;
}

/** How much of the live engine's running words a channel keeps: about two lines. */
export const MAX_LIVE_CAPTION_CHARS = 220;

export type EntryStatus = 'transcribing' | 'translating' | 'speaking' | 'done' | 'dropped' | 'error';

/** This person's place in a room of colleagues' apps. */
export interface RoomRuntime {
  state: RoomState;
  /** The room's name as the hub knows it; null outside a room. */
  code: string | null;
  /** This person's own member id. */
  you: string | null;
  /** Everyone in the room, this person included. */
  members: RoomMember[];
  /** Why it failed, in words for the person. */
  detail: string | null;
}

export interface TranscriptEntry {
  id: string;
  channel: ChannelId;
  /**
   * The colleague who said it, when it came as text through the room; null for what I said
   * and for what was heard in the call's sound.
   */
  speaker: string | null;
  /** Epoch ms: end of speech, or when the text was submitted. */
  createdAt: number;
  /** True when typed instead of spoken. */
  typed: boolean;
  status: EntryStatus;
  sourceLang: LangCode;
  targetLang: LangCode;
  /** Original words. Null until speech-to-text has finished. */
  sourceText: string | null;
  translations: Partial<Record<LangCode, string>>;
  /** Duration of the spoken audio in ms (0 for typed text). */
  audioMs: number;
  /** End of speech -> translated voice starts playing, in ms. Null until known. */
  latencyMs: number | null;
  /** End of speech -> the translated text was there, in ms. Null until known. */
  textMs: number | null;
  timings: UtteranceTimings | null;
  providers: Partial<Record<ProviderKind, string>>;
  dropReason: DropReason | null;
  /** Human-readable problem for `error` status, or a non-fatal note (e.g. voice unavailable). */
  error: string | null;
  /**
   * Whose voice spoke the translation: the live engine's while it was being said, or the
   * sentence pipeline's afterwards. Null when it was not (or not yet) spoken.
   */
  spokenBy: 'live' | 'sentence' | null;
}

export interface AudioDevice {
  deviceId: string;
  label: string;
  /** Matches a known virtual audio cable (VB-CABLE, VoiceMeeter, BlackHole, Loopback, null sink). */
  virtual: boolean;
}

export interface DeviceState {
  inputs: AudioDevice[];
  outputs: AudioDevice[];
  /** The name of the output that "System default" plays on, when the browser says. */
  defaultOutput?: string;
  /** False until microphone permission is granted (labels are hidden before that). */
  labelsAvailable: boolean;
  /** False in browsers that cannot route audio to a chosen output device. */
  canChooseOutput: boolean;
  /** False in browsers without screen-share audio capture, and in the desktop app. */
  canCaptureDisplayAudio: boolean;
  /** True in the desktop app, which can listen to one program. */
  canCaptureApps: boolean;
}

export type NoticeLevel = 'info' | 'success' | 'warning' | 'error';

export interface Notice {
  id: string;
  level: NoticeLevel;
  message: string;
  /** Epoch ms. */
  at: number;
}

export interface AppState {
  settings: LocalSettings;
  connection: ConnectionState;
  /** Null until the server has been reached once. */
  server: ServerInfo | null;
  providers: Record<ProviderKind, ProviderStatus[]>;
  channels: Record<ChannelId, ChannelRuntime>;
  room: RoomRuntime;
  /** Oldest first. */
  transcript: TranscriptEntry[];
  /**
   * How many sentences have come out interpreted (spoken, or shown when speaking is off) since
   * the transcript was last cleared, those that have scrolled off the screen included.
   */
  interpreted: number;
  /** How long the sentence most recently interpreted took, from its end to its voice. */
  lastDelayMs: number | null;
  devices: DeviceState;
  /** Transient messages shown as toasts, newest last. */
  notices: Notice[];
}

// ---------------------------------------------------------------------------------------
// Controller: every action the UI can trigger
// ---------------------------------------------------------------------------------------

export type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

export type TranscriptExportFormat = 'markdown' | 'json' | 'text';

export interface AppController {
  /** Connect to the server and load devices. Safe to call once on page load. */
  init(): Promise<void>;

  /**
   * Start capturing a channel. MUST be called from a click handler: it opens the
   * microphone / screen-share prompt and unlocks audio playback.
   * Never rejects; failures are reported in `channels[channel].captureError` and a notice.
   */
  startChannel(channel: ChannelId): Promise<void>;
  stopChannel(channel: ChannelId): void;

  /** Push-to-talk: call with true on press and false on release (outgoing channel). */
  setPushToTalk(held: boolean): void;

  /**
   * Interpret typed text as if it had been spoken on `channel`. Returns true once the server
   * has it. Otherwise the text must stay where it was typed, so that sending it again is one
   * press.
   */
  sendText(channel: ChannelId, text: string): boolean;

  /** Merge a patch into the local settings, persist it, and apply it live (devices, volumes, server session). */
  updateSettings(patch: DeepPartial<LocalSettings>): void;
  /** Swap who speaks which language (outgoing ur->de / incoming de->ur becomes the reverse). */
  swapLanguages(): void;

  /** Ask for microphone permission so device names become visible, then refresh the device list. */
  unlockDeviceLabels(): Promise<void>;
  refreshDevices(): Promise<void>;
  /** The programs that can be listened to right now (desktop app; an empty list elsewhere). */
  listAudioApps(): Promise<AudioAppList>;

  /** Join the room named in the settings (`settings.room`), leaving the one joined before. */
  joinRoom(): void;
  leaveRoom(): void;

  /** Stop and discard translated speech that is queued or playing ("skip to live"). */
  flushPlayback(channel: ChannelId): void;
  /** Get audio playback going again after `outputBlocked`. Must be called from a click handler. */
  resumeAudio(): Promise<void>;

  /**
   * Synthesize a short phrase in the channel's target language and play it on the channel's
   * output device. Used by the setup guide to verify routing. Must be called from a click handler.
   */
  playTestPhrase(channel: ChannelId): Promise<void>;

  clearTranscript(): void;
  /** Download the transcript as a file. */
  exportTranscript(format: TranscriptExportFormat): void;
  /** Forget the conversation context kept by the server (start of a new topic or meeting). */
  resetContext(): void;

  getKeys(): Promise<KeysResponse>;
  saveKeys(keys: Record<string, string | null>): Promise<KeysResponse>;
  runDiagnostics(): Promise<DiagnosticsReport>;
  /**
   * Have the app's voice say a known sentence in each language of the call, and every
   * recognizer write it down: how well each one recognizes speech, word by word.
   */
  runSpeechCheck(): Promise<SpeechCheckReport[]>;

  dismissNotice(id: string): void;
}
