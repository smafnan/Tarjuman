import {
  EVERYTHING,
  pickCallProgram,
  type AppCaptureEvent,
  type AppCaptureStarted,
} from '../../../shared/desktop';
import { capturePort, collectCapturePorts, desktop } from '../desktop';
import { SourceError, type OpenedSource } from './sources';

/**
 * The other side's voice taken straight from the calling program (desktop app only): the
 * Teams app, Zoom, or whatever plays the call, without a screen share and without a second
 * virtual cable. The app captures the program's sound; here it becomes an ordinary stream.
 */

/** Where Vite puts the file from src/web/public/worklets. */
const WORKLET_URL = '/worklets/pcm-source.js';
const WORKLET_NAME = 'tarjuman-pcm-source';

export interface AppAudioOptions {
  /** `AudioApp.exe` of the program, `EVERYTHING`, or '' for the calling app that is running. */
  target: string;
  /** 0..1: how loud the program itself stays while it is listened to. */
  level: number;
  /** The program turned out to be muted in the Windows volume mixer, or no longer is. */
  onMuted(muted: boolean, label: string): void;
}

/** A context whose clock does not depend on a loudspeaker being there, where the browser has one. */
function captureContext(sampleRate: number): AudioContext {
  try {
    return new AudioContext({ sampleRate, sinkId: { type: 'none' } } as AudioContextOptions);
  } catch {
    return new AudioContext({ sampleRate });
  }
}

async function resolveTarget(target: string): Promise<string> {
  if (target !== '') return target;
  const bridge = desktop();
  const list = bridge ? await bridge.listAudioApps() : undefined;
  // The programs could not even be looked up: that, not "nothing is running", is the news.
  if (list?.problem) throw new SourceError(list.problem);
  const found = list ? pickCallProgram(list.apps) : undefined;
  if (!found) {
    throw new SourceError(
      'No calling app is running. Start Teams (or the app your call is in) and press the button again, ' +
        'or choose a program yourself under Devices and voice.',
    );
  }
  return found.exe;
}

export async function openAppAudio(options: AppAudioOptions): Promise<OpenedSource> {
  const bridge = desktop();
  if (!bridge) throw new SourceError('Listening to a program needs the Tarjuman desktop app.');
  collectCapturePorts();

  const target = await resolveTarget(options.target);
  // Listened to from before the start: the first news of a capture can come together with
  // the answer that names it (the program is muted), and would fall between the two.
  const early: AppCaptureEvent[] = [];
  let deliver = (event: AppCaptureEvent): void => {
    early.push(event);
  };
  const stopListening = bridge.onAppCaptureEvent((event) => deliver(event));
  let started: AppCaptureStarted;
  try {
    started = await bridge.startAppCapture({
      target,
      // Everything cannot be turned down: Tarjuman's own voice is part of what plays.
      volume: target === EVERYTHING ? null : options.level,
    });
  } catch (error) {
    stopListening();
    // The app words these for people already.
    throw new SourceError(error instanceof Error ? error.message : String(error));
  }

  let context: AudioContext | null = null;
  const release = () => {
    stopListening();
    bridge.stopAppCapture(started.id);
    void context?.close().catch(() => undefined);
  };

  try {
    context = captureContext(started.sampleRate);
    if (context.sampleRate !== started.sampleRate) throw new Error('the audio rate was not accepted');
    await context.audioWorklet.addModule(WORKLET_URL);
    const feed = await capturePort(started.id);
    const node = new AudioWorkletNode(context, WORKLET_NAME, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    node.port.postMessage({ feed }, [feed]);
    const destination = context.createMediaStreamDestination();
    node.connect(destination);
    if (context.state === 'suspended') void context.resume().catch(() => undefined);

    const source: OpenedSource = {
      kind: 'app',
      stream: destination.stream,
      label: started.label,
      surface: null,
      suppressesLocalPlayback: false,
      excludesOwnAudio: true,
      endMessage: null,
      close: release,
      setOriginalLevel:
        target === EVERYTHING ? undefined : (level) => bridge.setAppCaptureVolume(started.id, level),
    };
    deliver = (event) => {
      if (event.id !== started.id) return;
      if (event.type === 'muted') {
        options.onMuted(event.muted, started.label);
        return;
      }
      source.endMessage = event.message;
      // A stream made here never ends by itself: say it the way a device that was unplugged does.
      for (const track of destination.stream.getAudioTracks()) {
        track.stop();
        track.dispatchEvent(new Event('ended'));
      }
    };
    for (const event of early.splice(0)) deliver(event);
    return source;
  } catch (error) {
    release();
    throw new SourceError(
      `Listening to ${started.label} could not start: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
