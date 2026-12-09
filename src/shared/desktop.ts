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

/**
 * As a capture target: everything that plays on one output device, named the way Windows
 * and the page's device list name it ("output:Speakers (Realtek Audio)"). It is an output
 * nobody listens to, so what plays there reaches the person only through Tarjuman. It is
 * never muted: Teams plays the call as silence on an output that is muted or turned all the
 * way down (measured 2026-12-09 in a Teams call).
 */
const OUTPUT_PREFIX = 'output:';

export function outputTarget(deviceName: string): string {
  return `${OUTPUT_PREFIX}${deviceName}`;
}

/** The output device a target names, or null for a program or `EVERYTHING`. */
export function outputOfTarget(target: string): string | null {
  return target.startsWith(OUTPUT_PREFIX) && target.length > OUTPUT_PREFIX.length
    ? target.slice(OUTPUT_PREFIX.length)
    : null;
}

/**
 * Calling apps whose calls Windows does not hand over by program. With the Teams desktop app,
 * a capture of its processes (the one that owns the call's mixer entry included) and of
 * everything except one program stayed at zero through whole calls, while the output it
 * played on carried the call (measured 2026-12-09). Such an app is listened to on the output
 * its mixer entries play on instead: the person sets its Speaker to an output nobody listens
 * to, and the app finds that output by itself, also when the call only starts later.
 */
export const HEARD_ONLY_ON_AN_OUTPUT: ReadonlySet<string> = new Set(['ms-teams.exe']);

/** What a calling app heard on its output has to be told, in words for people. */
export function speakerAdvice(name: string): string {
  return (
    `In ${name}, set Speaker (Settings → Devices) to an output nobody hears, such as a monitor ` +
    'without speakers. Do not mute that output or turn it all the way down.'
  );
}

/**
 * The name Windows knows an output by. A page knows a USB device by that name followed by
 * the device's USB ids ("Speakers (USB Headset) (046d:0a37)").
 */
export function windowsOutputName(label: string): string {
  return label.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)$/i, '').trim();
}

export interface AppCaptureRequest {
  /** `AudioApp.exe` of the program to listen to, `EVERYTHING`, or an `outputTarget`. */
  target: string;
  /**
   * 0..1: how loud the program itself stays while it is listened to. It is turned down in the
   * Windows volume mixer and gets its volume back when the capture ends; what Tarjuman hears
   * keeps its full level. Null leaves the program alone (always so for `EVERYTHING` and for
   * an output).
   */
  volume: number | null;
  /**
   * For an app heard on its output (`HEARD_ONLY_ON_AN_OUTPUT`): the output the translated
   * voice plays on, as the page names it. The app's call is never listened to there.
   */
  avoidOutput?: string;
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
  /**
   * The program is, or is no longer, muted in the Windows volume mixer: muted, nothing of it
   * can be heard. For an output that is listened to (`output`, its Windows name): it is, or is
   * no longer, muted or turned all the way down, and Teams then plays the call as silence.
   */
  | { id: number; type: 'muted'; muted: boolean; output?: string }
  /**
   * An app heard on its output plays on `output` (its Windows name) now, and is listened to
   * there; or, `own`, it plays only where Tarjuman's own voice plays, and is not.
   */
  | { id: number; type: 'output'; output: string; own: boolean };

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
