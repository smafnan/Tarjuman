import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

import {
  APP_VOLUME_MIN,
  CALL_PROGRAMS,
  EVERYTHING,
  HEARD_ONLY_ON_AN_OUTPUT,
  outputOfTarget,
  windowsOutputName,
  type AppCaptureEvent,
  type AppCaptureRequest,
  type AppCaptureStarted,
  type AudioApp,
  type AudioAppList,
} from '../shared/desktop';

/**
 * Listening to one program: starts TarjumanAudio.exe (see audio-helper/TarjumanAudio.cs) and
 * passes on what it captures. Nothing here touches audio itself.
 */

/** A program as the helper reports it: the root process of everything that belongs to it. */
export interface HelperApp {
  pid: number;
  exe: string;
  name: string;
  playing: boolean;
}

export interface HelperApps {
  supported: boolean;
  apps: HelperApp[];
}

/** The answer of `TarjumanAudio apps`. Anything unexpected counts as "nothing found". */
export function parseApps(stdout: string): HelperApps {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return { supported: false, apps: [] };
  }
  if (typeof raw !== 'object' || raw === null) return { supported: false, apps: [] };
  const { supported, apps } = raw as { supported?: unknown; apps?: unknown };
  const found: HelperApp[] = [];
  for (const entry of Array.isArray(apps) ? apps : []) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { pid, exe, name, playing } = entry as Record<string, unknown>;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) continue;
    if (typeof exe !== 'string' || exe === '') continue;
    found.push({ pid, exe, name: typeof name === 'string' ? name : '', playing: playing === true });
  }
  return { supported: supported === true, apps: found };
}

/** The name people know a program by: ours for the calling apps, else the program's own. */
export function programName(exe: string, reported = ''): string {
  const known = CALL_PROGRAMS.find((program) => program.exe === exe.toLowerCase());
  return known?.name ?? (reported.trim() || exe);
}

/**
 * What the page is offered, and the process to capture for each choice. A program that runs
 * twice is offered once; the one that is playing is the one that is captured.
 */
export function toAudioApps(apps: readonly HelperApp[]): { list: AudioApp[]; pids: Map<string, number> } {
  const byExe = new Map<string, HelperApp>();
  for (const app of apps) {
    const exe = app.exe.toLowerCase();
    const seen = byExe.get(exe);
    if (!seen || (app.playing && !seen.playing)) byExe.set(exe, { ...app, exe });
  }
  const rank = (exe: string) => {
    const index = CALL_PROGRAMS.findIndex((program) => program.exe === exe);
    return index === -1 ? CALL_PROGRAMS.length : index;
  };
  const list = [...byExe.values()]
    .map((app): AudioApp => ({ exe: app.exe, name: programName(app.exe, app.name), playing: app.playing }))
    .sort(
      (a, b) =>
        rank(a.exe) - rank(b.exe) || Number(b.playing) - Number(a.playing) || a.name.localeCompare(b.name),
    );
  return { list, pids: new Map([...byExe.values()].map((app) => [app.exe, app.pid])) };
}

/** One JSON line of the helper's stderr, or null for anything else. */
export function parseEvent(line: string): { event: string; [key: string]: unknown } | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as { event?: unknown }).event === 'string'
    ) {
      return parsed as { event: string };
    }
  } catch {
    // Not one of the helper's events.
  }
  return null;
}

/**
 * Cuts a byte stream into whole 16-bit samples: a pipe may hand over an odd number of bytes,
 * and half a sample would shift everything after it by one byte, turning speech into noise.
 */
export class SampleAligner {
  private carry: number | null = null;

  /** The whole samples in what has arrived so far, as a buffer of their own; null when there is none yet. */
  push(chunk: Uint8Array): ArrayBuffer | null {
    const total = chunk.length + (this.carry === null ? 0 : 1);
    const whole = total - (total % 2);
    if (whole === 0) {
      if (chunk.length === 1) this.carry = chunk[0] ?? null;
      return null;
    }
    const out = new Uint8Array(whole);
    let offset = 0;
    if (this.carry !== null) {
      out[0] = this.carry;
      offset = 1;
    }
    out.set(chunk.subarray(0, whole - offset), offset);
    this.carry = total > whole ? (chunk[chunk.length - 1] ?? null) : null;
    return out.buffer;
  }
}

/** Listening to everything that plays on one output. */
export function outputCaptureArgs(deviceName: string): string[] {
  return ['--device', windowsOutputName(deviceName)];
}

/**
 * Listening to an app on whichever output it plays on, never where Tarjuman's own voice
 * plays: the output the page names, and wherever this app's processes play.
 */
export function followCaptureArgs(exe: string, selfPid: number, avoidOutput?: string): string[] {
  const avoid = avoidOutput ? windowsOutputName(avoidOutput) : '';
  return ['--follow', exe, '--self', String(selfPid), ...(avoid ? ['--avoid', avoid] : [])];
}

export function clampAppVolume(volume: number): number {
  return Number.isFinite(volume) ? Math.min(1, Math.max(APP_VOLUME_MIN, volume)) : 1;
}

export interface CaptureSink {
  /** Whole 16-bit mono samples. */
  sound(pcm: ArrayBuffer): void;
  event(event: AppCaptureEvent): void;
}

interface Running {
  child: ChildProcessWithoutNullStreams;
  /** We ended it ourselves: its end is not news. */
  stopping: boolean;
  exited: Promise<void>;
}

const START_TIMEOUT_MS = 15_000;
const STOP_GRACE_MS = 2_000;

export interface AppAudioOptions {
  /** Path of TarjumanAudio.exe. */
  helper: string;
  /** Where the helper notes the volumes it still has to give back. */
  stateFile: string;
  /** This app's own process: never offered, and left out of "everything". */
  selfPid: number;
}

/** Said when the helper exists for this system but does not answer: not the same as a Windows that is too old. */
export const HELPER_PROBLEM =
  "Tarjuman's audio helper (TarjumanAudio.exe) could not be run. Security software may have blocked or " +
  'removed it: allow it there, or install Tarjuman again.';

const UNSUPPORTED = 'Listening to a program needs Windows 10 (version 2004) or newer.';

/** Said to a start that was overtaken by a stop: nobody is waiting for its sound any more. */
const CANCELLED = 'Listening was stopped before it began.';

export class AppAudio {
  private readonly captures = new Map<number, Running>();
  private nextId = 1;
  /** Counts `stopAll`: a capture that was asked for before the last one must not begin after it. */
  private stops = 0;

  constructor(private readonly options: AppAudioOptions) {}

  /** False where the helper does not exist: not on Windows, or not there (not built, or removed). */
  get available(): boolean {
    return process.platform === 'win32' && existsSync(this.options.helper);
  }

  private run(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(this.options.helper, args, { windowsHide: true, timeout: 10_000 }, (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      });
    });
  }

  /** @throws an Error with `HELPER_PROBLEM` when the helper should be there and does not answer. */
  private async apps(): Promise<HelperApps> {
    if (process.platform !== 'win32') return { supported: false, apps: [] };
    const args = [
      'apps',
      '--self',
      String(this.options.selfPid),
      '--also',
      CALL_PROGRAMS.map((program) => program.exe).join(','),
    ];
    // With the file the helper also gives back volumes that are still owed. Never while a
    // capture runs: it would give back what that capture is holding down.
    if (this.captures.size === 0) args.push('--state-file', this.options.stateFile);
    try {
      return parseApps(await this.run(args));
    } catch {
      throw new Error(HELPER_PROBLEM);
    }
  }

  async list(): Promise<AudioAppList> {
    try {
      const { supported, apps } = await this.apps();
      return { supported, apps: toAudioApps(apps).list };
    } catch (error) {
      return { supported: true, apps: [], problem: error instanceof Error ? error.message : HELPER_PROBLEM };
    }
  }

  /**
   * Give other programs back the volume a capture could not give back itself: it was killed,
   * or the program was closed while it played. That only works once the program has a sound
   * entry again, so this is asked now and then for as long as something is owed, and never
   * while a capture runs (see `apps`).
   */
  async restore(): Promise<void> {
    if (!this.available || this.captures.size > 0 || !existsSync(this.options.stateFile)) return;
    await this.run(['restore', '--state-file', this.options.stateFile]).catch(() => undefined);
  }

  /** @throws an Error whose message is for the person in front of the app. */
  async start(request: AppCaptureRequest, sink: CaptureSink): Promise<AppCaptureStarted> {
    if (process.platform !== 'win32') throw new Error(UNSUPPORTED);
    if (!this.available) throw new Error(HELPER_PROBLEM);
    const stops = this.stops;
    // One at a time: a capture that is ending is still giving its program's volume back.
    await Promise.all(
      [...this.captures.values()].filter((running) => running.stopping).map((running) => running.exited),
    );
    let label: string;
    const args = ['capture'];
    const output = outputOfTarget(request.target);
    if (output !== null) {
      label = output;
      args.push(...outputCaptureArgs(output));
    } else if (request.target === EVERYTHING) {
      label = 'Everything on this computer';
      args.push('--exclude', String(this.options.selfPid));
    } else if (HEARD_ONLY_ON_AN_OUTPUT.has(request.target.toLowerCase())) {
      // Found by the helper on the output it plays on, also when the call starts later.
      const exe = request.target.toLowerCase();
      label = programName(exe);
      args.push(...followCaptureArgs(exe, this.options.selfPid, request.avoidOutput));
    } else {
      const { supported, apps } = await this.apps();
      if (!supported) throw new Error(UNSUPPORTED);
      const exe = request.target.toLowerCase();
      const { list, pids } = toAudioApps(apps);
      const pid = pids.get(exe);
      if (pid === undefined) {
        throw new Error(`${programName(exe)} is not running. Start it, then press the button again.`);
      }
      label = list.find((app) => app.exe === exe)?.name ?? programName(exe);
      args.push('--include', String(pid), '--state-file', this.options.stateFile);
      if (request.volume !== null) args.push('--volume', clampAppVolume(request.volume).toFixed(3));
    }
    // The page reloaded or the app is quitting while the programs were being looked up.
    if (stops !== this.stops) throw new Error(CANCELLED);

    const id = this.nextId++;
    const child = spawn(this.options.helper, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let exit: () => void = () => undefined;
    const running: Running = { child, stopping: false, exited: new Promise((resolve) => (exit = resolve)) };
    this.captures.set(id, running);

    const aligner = new SampleAligner();
    child.stdout.on('data', (chunk: Buffer) => {
      const whole = aligner.push(chunk);
      if (whole) sink.sound(whole);
    });
    // A closed pipe is reported through `exit`; without a listener it would be an uncaught error.
    child.stdin.on('error', () => undefined);

    return new Promise<AppCaptureStarted>((resolve, reject) => {
      let started = false;
      let problem: string | null = null;
      let reason = '';
      let muted = false;

      const timer = setTimeout(() => {
        problem ??= 'Windows did not start the capture in time.';
        child.kill();
      }, START_TIMEOUT_MS);

      createInterface({ input: child.stderr }).on('line', (line) => {
        const event = parseEvent(line);
        if (!event) return;
        if (event.event === 'started') {
          started = true;
          clearTimeout(timer);
          resolve({ id, label, sampleRate: typeof event.rate === 'number' ? event.rate : 48_000 });
        } else if (event.event === 'error') {
          problem = typeof event.message === 'string' ? event.message : null;
        } else if (event.event === 'ended') {
          reason = typeof event.reason === 'string' ? event.reason : '';
        } else if (event.event === 'silenced' && typeof event.name === 'string') {
          sink.event({ id, type: 'muted', muted: event.silenced === true, output: event.name });
        } else if (event.event === 'output' && typeof event.name === 'string') {
          sink.event({ id, type: 'output', output: event.name, own: event.own === true });
        } else if (event.event === 'mixer' && (event.muted === true) !== muted) {
          muted = event.muted === true;
          sink.event({ id, type: 'muted', muted });
        }
      });

      child.on('error', (error) => {
        problem ??= error.message;
      });
      child.on('close', () => {
        clearTimeout(timer);
        this.captures.delete(id);
        exit();
        if (!started) {
          reject(new Error(problem ?? 'Listening to the program could not start.'));
        } else if (!running.stopping) {
          sink.event(
            reason === 'exited'
              ? { id, type: 'ended', reason: 'exited', message: `${label} was closed.` }
              : {
                  id,
                  type: 'ended',
                  reason: 'failed',
                  message: problem ?? 'Listening to the program stopped unexpectedly.',
                },
          );
        }
      });
    });
  }

  stop(id: number): void {
    const running = this.captures.get(id);
    if (!running || running.stopping) return;
    running.stopping = true;
    // Asked rather than killed: it gives the program its volume back before it ends.
    running.child.stdin.end('quit\n');
    const timer = setTimeout(() => running.child.kill(), STOP_GRACE_MS);
    void running.exited.then(() => clearTimeout(timer));
  }

  setVolume(id: number, volume: number): void {
    const running = this.captures.get(id);
    if (!running || running.stopping) return;
    running.child.stdin.write(`volume ${clampAppVolume(volume).toFixed(3)}\n`);
  }

  /**
   * Ends every capture and waits until each has given its program's volume back. A capture
   * that is still being started (see `stops`) ends before it begins.
   */
  async stopAll(): Promise<void> {
    this.stops += 1;
    const ending = [...this.captures.values()].map((running) => running.exited);
    for (const id of [...this.captures.keys()]) this.stop(id);
    await Promise.all(ending);
  }
}
