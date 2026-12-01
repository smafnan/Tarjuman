import { floatToPcm16 } from '../../../shared/protocol';

/**
 * Decides which of a channel's audio is streamed to the live engine.
 *
 * The live model translates while it listens, so it has to hear speech as it is spoken, and
 * it says the end of a sentence only once it has heard silence after it. It does not have to
 * hear the minutes in which nobody speaks. So:
 *
 * - while nobody speaks, the last `leadMs` of audio are remembered and nothing is sent;
 * - when speech starts, that lead-in goes out first (the onset of the first word is in it),
 *   then every frame while the utterance runs;
 * - after the utterance, frames keep going out for `tailMs`, and then it is quiet again.
 *
 * Frames the capture ignores (echo guard closed, push-to-talk not held) go out as silence of
 * the same length: the model must not hear what the gate hides, and it must not lose the time.
 *
 * Pure logic driven by audio frames: no timers (a window hidden behind the call slows them to
 * once a second) and no browser APIs.
 */

export interface LiveFeederOptions {
  sampleRate: number;
  /** Audio from before the speech that is sent with it. */
  leadMs: number;
  /** How long audio keeps being sent after an utterance has ended. */
  tailMs: number;
  /** Length of the pieces the audio is sent in. */
  batchMs: number;
  /**
   * One piece of audio to stream. `speech` is false for the lead-in, for what follows an
   * utterance, and for audio that was replaced by silence: nobody is speaking in it.
   */
  send(pcm: Int16Array, speech: boolean): void;
}

export class LiveFeeder {
  private readonly options: LiveFeederOptions;
  /** Samples per piece. */
  private readonly batchSamples: number;
  /** The audio of the last `leadMs` while nothing is being sent, oldest first. */
  private lead: Int16Array[] = [];
  private leadSamples = 0;
  /** The piece being filled, how much of it is filled, and the flag it will be sent with. */
  private batch: Int16Array;
  private batchFill = 0;
  private batchSpeech = false;
  /** An utterance was running at the last frame. */
  private speaking = false;
  /** Samples still to be sent after the utterance that ended last; 0 when nothing is owed. */
  private tailLeft = 0;

  constructor(options: LiveFeederOptions) {
    this.options = options;
    this.batchSamples = Math.max(1, Math.round((options.batchMs / 1000) * options.sampleRate));
    this.batch = new Int16Array(this.batchSamples);
  }

  private samplesIn(ms: number): number {
    return Math.round((ms / 1000) * this.options.sampleRate);
  }

  /**
   * Feed one frame, after the segmenter has seen it.
   * @param samples Copied, so the caller may reuse its buffer.
   * @param speaking An utterance is running (true through the pause that ends it).
   * @param ignored The capture treats this frame as silence.
   */
  push(samples: Float32Array, speaking: boolean, ignored: boolean): void {
    const pcm = ignored ? new Int16Array(samples.length) : floatToPcm16(samples);

    if (speaking) {
      if (!this.speaking) {
        this.speaking = true;
        this.tailLeft = 0;
        for (const earlier of this.lead) this.append(earlier, false);
        this.lead = [];
        this.leadSamples = 0;
      }
      this.append(pcm, !ignored);
      return;
    }

    if (this.speaking) {
      // The frame that ended the utterance is the first of what follows it.
      this.speaking = false;
      this.tailLeft = this.samplesIn(this.options.tailMs);
    }
    if (this.tailLeft > 0) {
      this.append(pcm, false);
      this.tailLeft -= pcm.length;
      // Nothing more is owed: what is waiting must not wait for the next utterance.
      if (this.tailLeft <= 0) this.flush();
      return;
    }

    this.lead.push(pcm);
    this.leadSamples += pcm.length;
    const keep = this.samplesIn(this.options.leadMs);
    while (this.leadSamples > keep && this.lead.length > 0) {
      const dropped = this.lead.shift();
      if (dropped) this.leadSamples -= dropped.length;
    }
  }

  /** Forget everything: capture stopped, or the channel is no longer streamed. Sends nothing. */
  reset(): void {
    this.lead = [];
    this.leadSamples = 0;
    this.batchFill = 0;
    this.batchSpeech = false;
    this.speaking = false;
    this.tailLeft = 0;
  }

  /** Add audio to the piece being filled; full pieces are sent as they fill up. */
  private append(pcm: Int16Array, speech: boolean): void {
    // A piece carries one flag, so a change of it ends the piece.
    if (speech !== this.batchSpeech) this.flush();
    this.batchSpeech = speech;
    let offset = 0;
    while (offset < pcm.length) {
      const count = Math.min(pcm.length - offset, this.batchSamples - this.batchFill);
      this.batch.set(pcm.subarray(offset, offset + count), this.batchFill);
      this.batchFill += count;
      offset += count;
      if (this.batchFill === this.batchSamples) this.flush();
    }
  }

  /** Send what has been joined so far. */
  private flush(): void {
    if (this.batchFill === 0) return;
    const piece = this.batch.slice(0, this.batchFill);
    this.batchFill = 0;
    this.options.send(piece, this.batchSpeech);
  }
}
