/**
 * What the desktop app adds to the page.
 *
 * Tarjuman's page is the same in a browser and in the desktop app. In the desktop app it
 * additionally finds `window.tarjumanDesktop` (set up by the app's preload script), through
 * which it reaches what a browser page cannot: the sound of one program, and the window it
 * runs in. This file is the contract between the two.
 */

/** The name of the bridge object on `window`. */
export const DESKTOP_BRIDGE = 'tarjumanDesktop';

/** A program whose sound can be listened to. */
export interface AudioApp {
  /** File name of the program in lower case ("ms-teams.exe"): what a choice is saved by. */
  exe: string;
  /** The name people know it by ("Microsoft Teams"). */
  name: string;
  /** True while it is playing sound. */
  playing: boolean;
}

export interface AudioAppList {
  /** False when this Windows cannot hand over the sound of one program (older than Windows 10 2004). */
  supported: boolean;
  /** Programs that are playing sound or are known calling apps, without Tarjuman itself. */
  apps: AudioApp[];
  /** Set when the programs could not be looked up at all: why, in words for the person. */
  problem?: string;
}

/** As a capture target: everything this computer plays, except Tarjuman's own voice. */
export const EVERYTHING = '*';

export interface AppCaptureRequest {
  /** `AudioApp.exe` of the program to listen to, or `EVERYTHING`. */
  target: string;
  /**
   * 0..1: how loud the program itself stays while it is listened to. It is turned down in the
   * Windows volume mixer and gets its volume back when the capture ends; what Tarjuman hears
   * keeps its full level. Null leaves the program alone (always so for `EVERYTHING`).
   */
  volume: number | null;
}

/** The sound arrives as 16-bit mono PCM, little-endian, in whole samples. */
export interface AppCaptureStarted {
  id: number;
  /** What is being listened to, for people ("Microsoft Teams"). */
  label: string;
  /** Samples per second. */
  sampleRate: number;
}

export type AppCaptureEvent =
  /** The capture is over: the program was closed, or the capture failed. */
  | { id: number; type: 'ended'; reason: 'exited' | 'failed'; message: string }
  /** The program is, or is no longer, muted in the Windows volume mixer: muted, nothing of it can be heard. */
  | { id: number; type: 'muted'; muted: boolean };

/**
 * The lowest volume a program is turned down to. Below it nothing is left of it to listen to:
 * Windows hands over a program's sound after its own volume.
 */
export const APP_VOLUME_MIN = 0.02;

/**
 * How the sound of a capture reaches the page: the app posts a window message of this shape
 * to the page, with one transferred `MessagePort` on which the PCM arrives as `ArrayBuffer`s.
 */
export const CAPTURE_PORT_MESSAGE = 'tarjuman:capture-port';

export interface CapturePortMessage {
  type: typeof CAPTURE_PORT_MESSAGE;
  id: number;
}

/** The name the floating captions window is opened with; the app recognizes it by this. */
export const CAPTIONS_WINDOW_NAME = 'tarjuman-captions';

export interface DesktopBridge {
  /** Version of the desktop app. */
  readonly version: string;
  listAudioApps(): Promise<AudioAppList>;
  /**
   * Start listening to a program. Resolves once sound can flow; rejects with a message for
   * people when the program is not running or Windows refuses.
   */
  startAppCapture(request: AppCaptureRequest): Promise<AppCaptureStarted>;
  stopAppCapture(id: number): void;
  /** Change how loud the program itself stays (see `AppCaptureRequest.volume`). */
  setAppCaptureVolume(id: number, volume: number): void;
  /** Returns the function that removes the listener. */
  onAppCaptureEvent(listener: (event: AppCaptureEvent) => void): () => void;
  /** While a call is being interpreted, closing the window asks first. */
  setBusy(busy: boolean): void;
  /** The frame of the window follows the page's theme. */
  setTheme(theme: 'light' | 'dark'): void;
}

/**
 * The calling apps Tarjuman knows as programs, most likely first. They are offered for
 * listening as soon as they run, before they have played a sound, and the first of them that
 * runs is what "automatic" listens to.
 */
export const CALL_PROGRAMS: readonly { exe: string; name: string }[] = [
  { exe: 'ms-teams.exe', name: 'Microsoft Teams' },
  { exe: 'teams.exe', name: 'Microsoft Teams (classic)' },
  { exe: 'zoom.exe', name: 'Zoom' },
  { exe: 'webex.exe', name: 'Webex' },
  { exe: 'ciscocollabhost.exe', name: 'Webex' },
  { exe: 'slack.exe', name: 'Slack' },
  { exe: 'discord.exe', name: 'Discord' },
  { exe: 'whatsapp.exe', name: 'WhatsApp' },
  { exe: 'whatsapp.root.exe', name: 'WhatsApp' },
  { exe: 'skype.exe', name: 'Skype' },
  { exe: 'telegram.exe', name: 'Telegram' },
  { exe: 'signal.exe', name: 'Signal' },
];

/**
 * The program "automatic" listens to: the first known calling app that runs, a playing one
 * before a silent one. Undefined when none of them runs.
 */
export function pickCallProgram(apps: readonly AudioApp[]): AudioApp | undefined {
  const known = CALL_PROGRAMS.flatMap(({ exe }) => apps.filter((app) => app.exe === exe));
  return known.find((app) => app.playing) ?? known[0];
}
