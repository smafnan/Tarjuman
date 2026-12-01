import type { LangCode } from '../../../src/shared/languages';

/** Output louder than this (RMS, 1 is full scale) counts as a voice, not as the model's noise floor. */
export const VOICE_RMS = 0.01;

/** Root mean square of 16-bit PCM, on a scale where 1 is full scale. */
export function rmsOf(pcm: Int16Array): number {
  if (pcm.length === 0) return 0;
  let sum = 0;
  for (const sample of pcm) sum += (sample / 32768) ** 2;
  return Math.sqrt(sum / pcm.length);
}

/** `pcm` in pieces of `size` samples (the last may be shorter), as a microphone delivers it. */
export function chunksOf(pcm: Int16Array, size: number): Int16Array[] {
  const out: Int16Array[] = [];
  for (let i = 0; i < pcm.length; i += size) out.push(pcm.subarray(i, i + size));
  return out;
}

/** Share of the letters of `text` that are in Arabic script; 0 when there are no letters. */
export function arabicShare(text: string): number {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length === 0) return 0;
  return letters.filter((letter) => /\p{Script=Arabic}/u.test(letter)).length / letters.length;
}

/**
 * Whether what the model reports hearing is written in the language that was spoken. The live
 * model guesses the language of its input and gets Urdu wrong now and then (it hears Hindi or
 * Arabic), which shows as the wrong script. German and English share a script, so for those
 * this only catches a model that heard Urdu; telling them apart is left to the error rate.
 */
export function heardInSourceScript(source: LangCode, heard: string): boolean {
  const share = arabicShare(heard);
  return source === 'ur' ? share > 0.5 : share < 0.2;
}

/**
 * Where, relative to one sentence's start, the model's voice was first and last audible.
 * Pieces arrive faster than they play, so the end of a piece is its arrival plus its length.
 */
export class VoiceTimeline {
  firstVoiceAt: number | null = null;
  lastVoiceEndsAt: number | null = null;
  lastTextAt: number | null = null;

  /** A piece of the model's voice that arrived at `now` (ms on any steady clock). */
  audio(pcm: Int16Array, sampleRate: number, now: number): void {
    if (rmsOf(pcm) <= VOICE_RMS) return;
    this.firstVoiceAt ??= now;
    this.lastVoiceEndsAt = now + (pcm.length / sampleRate) * 1000;
  }

  /** More of what the model says, reported at `now`. */
  text(now: number): void {
    this.lastTextAt = now;
  }

  /** Milliseconds from `start` to the first voice, or null when it never spoke. */
  firstVoiceAfter(start: number): number | null {
    return this.firstVoiceAt === null ? null : Math.round(this.firstVoiceAt - start);
  }

  /** Milliseconds from `end` to the last audible voice; negative when it finished early. */
  lastVoiceAfter(end: number): number | null {
    return this.lastVoiceEndsAt === null ? null : Math.round(this.lastVoiceEndsAt - end);
  }

  /** Milliseconds from `end` to the last word reported as said. */
  lastTextAfter(end: number): number | null {
    return this.lastTextAt === null ? null : Math.round(this.lastTextAt - end);
  }
}

/**
 * A clock the harness paces the audio with. The real one waits; the virtual one (for the mock
 * provider) only moves its hands, so an offline run does not take as long as the speech.
 */
export interface PaceClock {
  now(): number;
  /** Resolves once `now()` has reached `time`. */
  until(time: number): Promise<void>;
}

export function realClock(): PaceClock {
  return {
    now: () => performance.now(),
    until: (time) => {
      const wait = time - performance.now();
      return wait > 0 ? new Promise((resolve) => setTimeout(resolve, wait)) : Promise.resolve();
    },
  };
}

export function virtualClock(): PaceClock {
  let time = 0;
  return {
    now: () => time,
    until: (target) => {
      time = Math.max(time, target);
      return Promise.resolve();
    },
  };
}
