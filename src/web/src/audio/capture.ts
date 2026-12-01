import type { MicVAD } from '@ricky0123/vad-web';

import { UTTERANCE_SAMPLE_RATE } from '../../../shared/protocol';
import { Segmenter, type Segment, type SegmenterOptions } from './segmenter';

/**
 * Listens to one audio stream and turns it into utterances.
 *
 * Voice activity comes from the Silero VAD neural model (run in the browser through
 * ONNX Runtime Web); the `Segmenter` turns its per-frame speech probabilities into
 * utterances. Only audio that contains speech ever leaves the browser, which is what
 * keeps the free speech-recognition quotas sufficient for real meetings.
 */

/** Where Vite copies the model, the audio worklet and the ONNX runtime (see vite.config.ts). */
const VAD_ASSET_PATH = '/vad/';

/** Level meter updates per second. */
const LEVEL_INTERVAL_MS = 100;

export interface CaptureCallbacks {
  /**
   * A complete utterance. `reportedAt` is the wall-clock time (epoch ms) at which it was
   * declared over; the speech itself stopped `segment.trailingSilenceMs` before that.
   */
  onSegment(segment: Segment, reportedAt: number): void;
  /**
   * The utterance so far at its first short pause, offered ahead of its end so that
   * recognition can start. Followed either by `onAheadWithdrawn` (the speaker went on) or by
   * `onSegment` with `sentAhead` set (it ended as offered).
   */
  onAhead?(segment: Segment, reportedAt: number): void;
  onAheadWithdrawn?(): void;
  /** True the moment speech starts, false when the utterance is over. */
  onSpeaking(speaking: boolean): void;
  /** Input level 0..1 (perceptual scale), at most every 100 ms. */
  onLevel(level: number): void;
  /**
   * Every frame, after the segmenter has seen it. `speaking`: an utterance is running (true
   * through the pause that ends it). `ignored`: the frame was treated as silence (see setGate).
   * `samples` is only valid during the call.
   */
  onFrame?(samples: Float32Array, speaking: boolean, ignored: boolean): void;
}

/** Map RMS amplitude to a 0..1 meter value over a 60 dB range. */
export function meterLevel(rms: number): number {
  if (rms <= 0) return 0;
  const db = 20 * Math.log10(rms);
  return Math.min(1, Math.max(0, (db + 60) / 60));
}

/**
 * An audio context that runs at the rate the detector and the server want, for `stream`.
 *
 * The browser then converts the device's rate itself, with a proper low-pass filter. Left
 * to its default context (the device rate), the detection library converts with a resampler
 * that barely filters: everything above 8 kHz folds back into the speech band, and devices
 * at 44.1 kHz or 8 kHz come out distorted.
 *
 * @returns null when the browser cannot do this (no context at that rate, or it refuses to
 * attach a stream of another rate); the library's default context is the fallback.
 */
function detectionContext(stream: MediaStream): AudioContext | null {
  let context: AudioContext;
  try {
    context = new AudioContext({ sampleRate: UTTERANCE_SAMPLE_RATE });
  } catch {
    return null;
  }
  try {
    if (context.sampleRate !== UTTERANCE_SAMPLE_RATE) throw new Error('rate not honoured');
    // The library attaches the stream the same way; better to learn here that it cannot.
    context.createMediaStreamSource(stream).disconnect();
    return context;
  } catch {
    void context.close().catch(() => undefined);
    return null;
  }
}

export class CaptureChannel {
  private vad: MicVAD | null = null;
  /** The 16 kHz context detection runs in; ours to close. Null when the library uses its own. */
  private context: AudioContext | null = null;
  private readonly segmenter: Segmenter;
  private gateClosed = false;
  /** performance.now() until which input is still ignored after the gate reopened. */
  private mutedUntil = 0;
  private peak = 0;
  private lastLevelAt = 0;

  constructor(
    private readonly callbacks: CaptureCallbacks,
    options: SegmenterOptions,
  ) {
    this.segmenter = new Segmenter(options, {
      onSpeechStart: () => callbacks.onSpeaking(true),
      onSpeechEnd: () => callbacks.onSpeaking(false),
      onSegment: (segment) => callbacks.onSegment(segment, Date.now()),
      onAhead: (segment) => callbacks.onAhead?.(segment, Date.now()),
      onAheadWithdrawn: () => callbacks.onAheadWithdrawn?.(),
    });
  }

  get running(): boolean {
    return this.vad !== null;
  }

  /**
   * Start listening to `stream`. The stream stays owned by the caller (it is not stopped here).
   * @throws when the voice-detection model or audio worklet cannot be loaded.
   */
  async start(stream: MediaStream): Promise<void> {
    await this.stop();
    // Loaded on first use: the detector and its ONNX runtime are most of the page's JavaScript.
    const { MicVAD } = await import('@ricky0123/vad-web');
    const context = detectionContext(stream);
    try {
      const vad = await this.createDetector(MicVAD, stream, context);
      await vad.start();
      // A context created outside a user action may start suspended; frames only flow once it runs.
      if (context?.state === 'suspended') void context.resume().catch(() => undefined);
      this.vad = vad;
      this.context = context;
    } catch (error) {
      void context?.close().catch(() => undefined);
      throw error;
    }
  }

  private createDetector(
    factory: typeof MicVAD,
    stream: MediaStream,
    context: AudioContext | null,
  ): Promise<MicVAD> {
    return factory.new({
      model: 'v5',
      // With a context of our own the library neither creates nor closes one.
      ...(context ? { audioContext: context } : {}),
      baseAssetPath: VAD_ASSET_PATH,
      onnxWASMBasePath: VAD_ASSET_PATH,
      startOnLoad: false,
      getStream: async () => stream,
      // The library must never stop or replace a stream it does not own.
      pauseStream: async () => undefined,
      resumeStream: async () => stream,
      // We only want the per-frame probabilities. These values make the library's own
      // utterance detection inert, so it does not buffer audio alongside our segmenter.
      positiveSpeechThreshold: 1,
      negativeSpeechThreshold: 1,
      redemptionMs: 0,
      preSpeechPadMs: 0,
      minSpeechMs: 0,
      onFrameProcessed: (probabilities, frame) => this.onFrame(frame, probabilities.isSpeech),
    });
  }

  async stop(): Promise<void> {
    const vad = this.vad;
    const context = this.context;
    this.vad = null;
    this.context = null;
    // Send what was being said when capture stopped rather than losing it.
    this.segmenter.flush();
    this.segmenter.reset();
    this.callbacks.onLevel(0);
    if (vad) await vad.destroy().catch(() => undefined);
    if (context) await context.close().catch(() => undefined);
  }

  /**
   * While the gate is closed the input is treated as silence: a running utterance ends
   * normally and no new one starts. Used for the echo guard and for push-to-talk.
   *
   * `reopenDelayMs` keeps the input ignored for a little longer after reopening (room echo).
   * It is measured against the audio frames themselves rather than with a timer, because
   * browsers slow timers to once a second or less while the window is hidden behind Teams.
   */
  setGate(closed: boolean, reopenDelayMs = 0): void {
    if (this.gateClosed && !closed) this.mutedUntil = performance.now() + reopenDelayMs;
    this.gateClosed = closed;
  }

  /** End the current utterance immediately (push-to-talk released). */
  flush(): void {
    this.segmenter.flush();
  }

  setSegmenterOptions(options: SegmenterOptions): void {
    this.segmenter.setOptions(options);
  }

  private onFrame(frame: Float32Array, speechProbability: number): void {
    if (!this.vad) return;
    const ignored = this.gateClosed || performance.now() < this.mutedUntil;
    this.segmenter.push(frame, ignored ? 0 : speechProbability);
    this.callbacks.onFrame?.(frame, this.segmenter.speaking, ignored);

    let sum = 0;
    for (let i = 0; i < frame.length; i++) {
      const sample = frame[i] ?? 0;
      sum += sample * sample;
    }
    this.peak = Math.max(this.peak, Math.sqrt(sum / Math.max(1, frame.length)));
    const now = performance.now();
    if (now - this.lastLevelAt >= LEVEL_INTERVAL_MS) {
      this.lastLevelAt = now;
      this.callbacks.onLevel(meterLevel(this.peak));
      this.peak = 0;
    }
  }
}
