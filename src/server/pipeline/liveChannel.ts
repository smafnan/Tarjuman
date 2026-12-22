import { LANGUAGES, languageName, type LangCode } from '../../shared/languages';
import type { LiveState } from '../../shared/protocol';
import type { ChannelId } from '../../shared/settings';
import { arabicScriptRatio, lettersByScript } from '../providers/mt/prompt';
import {
  ProviderError,
  type LiveEvents,
  type LiveProvider,
  type LiveSession,
  type ProviderErrorKind,
} from '../providers/types';
import type { SessionLogger } from './session';
import { pcmRms } from './text';

/**
 * The live engine for one channel of one call: owns the session with the live model and
 * everything that is stateful about it. The provider only opens sessions; when to open one,
 * when to replace it, when to give up on it and for how long, belong here.
 *
 * The sentence pipeline runs next to it in any case. What this class tells it is one thing:
 * whether the live voice covered a given stretch of speech (`covered`), so that the pipeline
 * does not say the same sentence a second time.
 *
 * Time comes from an injected clock, and there is exactly one timer at any moment (`plan`),
 * set to the earliest thing that falls due; `tick` then does whatever is due. Every audio
 * frame and every event of the model runs the same `tick`, so the timer only matters while
 * nothing arrives.
 */

/** Audio that arrives while a session is being opened is kept, up to this much; the oldest goes first. */
const PENDING_MAX_MS = 5_000;
/** The service ends a connection after about ten minutes. Leave on our own terms, at a pause, well before. */
const REPLACE_AFTER_MS = 8 * 60_000;
/** No speech for this long counts as a pause in which a session can be replaced. */
const REPLACE_PAUSE_MS = 1_000;
/** With less than this left of an announced end, the pause is not waited for. */
const REPLACE_AT_ONCE_MS = 15_000;
/** Two sessions opened closer together than this, and the service takes seconds to start the second. */
const MIN_OPEN_GAP_MS = 12_000;
/** A replaced session is closed once its voice has been quiet for this long ... */
const RETIRE_QUIET_MS = 2_000;
/** ... or this long after it was replaced, whatever it is doing. */
const RETIRE_MAX_MS = 6_000;
/** The successor's voice takes over as soon as the old one has paused for this long. */
const HANDOVER_QUIET_MS = 500;
/** Voice of the successor that waits for the old session to finish its sentence; the oldest goes first. */
const HELD_MAX_MS = 8_000;
/**
 * The model says the end of a sentence only after it has heard a second or two of silence.
 * Every stretch of speech is therefore followed by this much non-speech audio: the browser's
 * own, and where that stops short, silence made here.
 */
const TAIL_MS = 3_000;
/** No frame for this long after speech: the browser is not going to send the tail. */
const TAIL_IDLE_MS = 250;
const TAIL_PIECE_MS = 100;
/** This much speech sent without anything coming back: the session has stalled. */
const STALL_SPEECH_MS = 6_000;
/** A stretch of speech ends when nobody has spoken for this long ... */
const STRETCH_GAP_MS = 1_500;
/** ... and a monologue is cut into stretches of this length, so that it is judged while it lasts. */
const STRETCH_MAX_MS = 20_000;
/** Fewer letters than this say nothing reliable about the script of what was heard. */
const MIN_LETTERS_TO_JUDGE = 12;
const REST_MIN_MS = 30_000;
const REST_MAX_MS = 5 * 60_000;
/** A session that has produced output for this long without failing clears the doubled rest. */
const HEALTHY_AFTER_MS = 2 * 60_000;
/** RMS (full scale = 1) above which a piece of the voice counts as audible. */
const AUDIBLE_RMS = 0.01;
/** Audibility is judged per window of this length, so that a word starting late in a piece counts. */
const AUDIBLE_WINDOW_MS = 30;
/** Silence in a row that is passed on; what goes beyond is left out, so the voice does not fall behind. */
const MAX_FORWARDED_SILENCE_MS = 500;
/** Output this soon after speech began belongs to what was said before it. */
const COVER_AFTER_MS = 300;
const MAX_HEARD_CHARS = 4_000;

export interface LiveTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const REAL_TIMERS: LiveTimers = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    // Never the reason the process stays alive.
    handle.unref();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface LiveLanguages {
  sourceLang: LangCode;
  targetLang: LangCode;
}

export interface LiveChannelOptions {
  channel: ChannelId;
  provider: LiveProvider;
  logger: SessionLogger;
  /** What the user is told when the provider lacks its key (it names the key). */
  unconfiguredDetail?: string;
  now?: () => number;
  timers?: LiveTimers;
  onState(state: LiveState, detail?: string): void;
  /** The next piece of the voice. `seq` counts the pieces passed on, from 0 for each session. */
  onAudio(pcm: Int16Array, sampleRate: number, seq: number): void;
  onCaption(kind: 'source' | 'target', text: string): void;
}

/** One session with the live model, from the request to open it until it is closed. */
interface Slot {
  languages: LiveLanguages;
  status: 'connecting' | 'open' | 'closed';
  session: LiveSession | undefined;
  abort: AbortController;
  /** Opened in place of a session that is still finishing its sentence. */
  successor: boolean;
  openedAt: number;
  readyAt: number;
  /** When the service will end it, once announced. */
  endsAt: number | undefined;
  /** Set when a successor took its place. */
  retiredAt: number | undefined;
  heardSpeech: boolean;
  /** Non-speech audio sent since the last speech frame. */
  tailMs: number;
  lastFrameAt: number;
  lastFillAt: number;
  speechSinceOutputMs: number;
  seq: number;
  /** Silence in a row that has been passed on. */
  silenceRunMs: number;
  lastAudibleAt: number;
}

/** A run of speech without a longer pause, and what the model reported hearing in it. */
interface Stretch {
  startedAt: number;
  lastSpeechAt: number;
  sourceLang: LangCode;
  heard: string;
  /** When the model last said something (voice or words) while this was the newest stretch. */
  spokenAt: number;
  closed: boolean;
  /** The verdict, taken when the stretch closed: the model heard another language. */
  struck: boolean;
}

interface Waiter {
  sinceMs: number;
  deadlineMs: number;
  done(covered: boolean): void;
}

type FailureKind = ProviderErrorKind | 'stall' | 'language';

function sameLanguages(a: LiveLanguages, b: LiveLanguages): boolean {
  return a.sourceLang === b.sourceLang && a.targetLang === b.targetLang;
}

/**
 * Whether what the model heard is in the script of the language being spoken. `wrong`: Latin
 * letters for Urdu, Arabic letters for German or English. A model that guessed the wrong
 * language writes its transcript in that language, and translates nonsense from it.
 * Devanagari is right for Urdu: spoken Urdu and Hindi are close to one language, and the model
 * that writes the Hindi spelling has understood the words and translates them correctly.
 * `unknown`: too few letters to tell.
 */
export function judgeHeardLanguage(heard: string, sourceLang: LangCode): 'right' | 'wrong' | 'unknown' {
  if ((heard.match(/\p{L}/gu) ?? []).length < MIN_LETTERS_TO_JUDGE) return 'unknown';
  if (LANGUAGES[sourceLang].script !== 'Arab') return arabicScriptRatio(heard) > 0.5 ? 'wrong' : 'right';
  const { Arabic = 0, Devanagari = 0, ...others } = lettersByScript(heard);
  const foreign = Object.values(others).reduce((sum, count) => sum + count, 0);
  return Arabic + Devanagari < foreign ? 'wrong' : 'right';
}

/** Whether a piece of the voice can be heard: some window of it is louder than the threshold. */
export function isAudible(pcm: Int16Array, sampleRate: number): boolean {
  const window = Math.max(1, Math.round((sampleRate * AUDIBLE_WINDOW_MS) / 1000));
  for (let start = 0; start < pcm.length; start += window) {
    if (pcmRms(pcm.subarray(start, Math.min(pcm.length, start + window))) > AUDIBLE_RMS) return true;
  }
  return false;
}

function duration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)} seconds`;
  const minutes = Math.round(ms / 60_000);
  return minutes === 1 ? 'a minute' : `${minutes} minutes`;
}

export class LiveChannel {
  private readonly channel: ChannelId;
  private readonly provider: LiveProvider;
  private readonly logger: SessionLogger;
  private readonly now: () => number;
  private readonly timers: LiveTimers;
  private readonly options: LiveChannelOptions;

  private languages: LiveLanguages | undefined;
  private wanted = false;
  private disposed = false;
  private state: LiveState = 'off';
  private detail: string | undefined;
  /** Counts the state reports, so `open()` can tell whether its answer was already given. */
  private reports = 0;

  /** The session that receives the audio, or the one being opened for it. */
  private current: Slot | undefined;
  /** Replaced sessions that are still saying the end of their last sentence. */
  private retiring: Slot[] = [];
  /** Audio waiting for the session that is being opened. */
  private pending: { pcm: Int16Array; speech: boolean; ms: number }[] = [];
  private pendingMs = 0;
  /** Voice of the current session, waiting for a replaced one to finish. */
  private held: { pcm: Int16Array; sampleRate: number; ms: number }[] = [];
  private heldMs = 0;

  private lastOpenAt = -Infinity;
  /** Set while a session is wanted but may not be opened yet (too soon after the last one). */
  private openDueAt: number | undefined;
  private restUntil = 0;
  private restMs = REST_MIN_MS;
  private restDetail: string | undefined;
  private healthySince: number | undefined;

  private lastSpeechAt = -Infinity;
  private stretch: Stretch | undefined;
  private previous: Stretch | undefined;
  /** Stretches in a row in which the model heard another language. */
  private strikes = 0;

  private readonly waiters = new Set<Waiter>();
  private timer: unknown;

  constructor(options: LiveChannelOptions) {
    this.options = options;
    this.channel = options.channel;
    this.provider = options.provider;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.timers = options.timers ?? REAL_TIMERS;
  }

  // -------------------------------------------------------------------------------------
  // What the session asks for
  // -------------------------------------------------------------------------------------

  /** Whether the browser has asked for this channel to be interpreted live. */
  get active(): boolean {
    return this.wanted;
  }

  /** The languages are part of a session's set-up: a change replaces the session at the next pause. */
  configure(languages: LiveLanguages): void {
    if (this.disposed) return;
    if (this.languages && sameLanguages(this.languages, languages)) return;
    this.languages = { sourceLang: languages.sourceLang, targetLang: languages.targetLang };
    const slot = this.current;
    if (slot?.status === 'connecting' && !sameLanguages(slot.languages, this.languages)) {
      // Nothing has been said to it yet: start over instead of opening the wrong one.
      this.closeSlot(slot);
      this.current = undefined;
    }
    if (this.wanted && !this.current) this.ensureSession();
    this.settle();
  }

  /** The browser wants this channel interpreted live. Always answered with a state report. */
  open(): void {
    if (this.disposed) return;
    const reportsBefore = this.reports;
    this.wanted = true;
    if (!this.current) this.ensureSession();
    if (this.reports === reportsBefore) this.report();
    this.settle();
  }

  /** It no longer does (capture stopped, or the engine was switched). */
  close(): void {
    if (this.disposed || !this.wanted) return;
    this.wanted = false;
    this.dropSessions();
    this.setState('off');
    this.settle();
  }

  /** The keys changed: whatever was wrong may be right now. */
  resetHealth(): void {
    if (this.disposed) return;
    this.restUntil = 0;
    this.restMs = REST_MIN_MS;
    this.restDetail = undefined;
    this.strikes = 0;
    if (this.wanted && !this.current) this.ensureSession();
    this.settle();
  }

  pushAudio(pcm: Int16Array, speech: boolean): void {
    if (this.disposed || !this.wanted || pcm.length === 0) return;
    const t = this.now();
    const ms = (pcm.length / this.provider.inputSampleRate) * 1000;
    if (speech) this.noteSpeech(t);
    if (!this.current) this.ensureSession();

    const slot = this.current;
    if (slot?.status === 'open') {
      this.feed(slot, pcm, speech, ms, t);
    } else if (slot || this.openDueAt !== undefined) {
      this.pending.push({ pcm, speech, ms });
      this.pendingMs += ms;
      while (this.pendingMs > PENDING_MAX_MS && this.pending.length > 1) {
        this.pendingMs -= this.pending.shift()?.ms ?? 0;
      }
    }
    // Otherwise the channel is resting, or cannot be live at all: the sentence pipeline has it.
    this.settle();
  }

  /**
   * Did the live voice cover speech that began at `sinceMs`? True as soon as the model said
   * something later than a moment after that, in a stretch in which it heard the right
   * language. While that has not happened the answer waits, until `deadlineMs` at most; it
   * does not wait when the channel is not live at all.
   */
  covered(sinceMs: number, deadlineMs: number, signal: AbortSignal): Promise<boolean> {
    const known = this.coverage(sinceMs, deadlineMs);
    if (known !== undefined) return Promise.resolve(known);
    if (signal.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const onAbort = () => waiter.done(false);
      const waiter: Waiter = {
        sinceMs,
        deadlineMs,
        done: (covered) => {
          if (!this.waiters.delete(waiter)) return;
          this.timers.clearTimeout(deadline);
          signal.removeEventListener('abort', onAbort);
          resolve(covered);
        },
      };
      const deadline = this.timers.setTimeout(
        () => waiter.done(this.coverage(sinceMs, deadlineMs) ?? false),
        Math.max(0, deadlineMs - this.now()),
      );
      this.waiters.add(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.wanted = false;
    this.dropSessions();
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer);
    this.timer = undefined;
    for (const waiter of [...this.waiters]) waiter.done(false);
  }

  // -------------------------------------------------------------------------------------
  // Opening, replacing, giving up
  // -------------------------------------------------------------------------------------

  /** Open a session if one is wanted and nothing speaks against it; say why otherwise. */
  private ensureSession(): void {
    if (this.disposed || !this.wanted || this.current) return;
    this.openDueAt = undefined;
    const languages = this.languages;
    if (!languages) return;
    const t = this.now();
    if (!this.provider.isConfigured()) {
      this.setState(
        'unavailable',
        this.options.unconfiguredDetail ??
          'Live interpreting needs an API key that is not set. Each sentence is interpreted once it has ended.',
      );
      return;
    }
    if (!this.provider.supports(languages.sourceLang, languages.targetLang)) {
      this.setState(
        'unavailable',
        `The live model does not interpret from ${languageName(languages.sourceLang)} into ` +
          `${languageName(languages.targetLang)}. Each sentence is interpreted once it has ended.`,
      );
      return;
    }
    if (t < this.restUntil) {
      this.setState('unavailable', this.restDetail);
      return;
    }
    if (t < this.lastOpenAt + MIN_OPEN_GAP_MS) {
      this.openDueAt = this.lastOpenAt + MIN_OPEN_GAP_MS;
      this.setState('connecting');
      return;
    }
    this.startOpen(languages, t, false);
  }

  private startOpen(languages: LiveLanguages, t: number, successor: boolean): void {
    const slot: Slot = {
      languages,
      status: 'connecting',
      session: undefined,
      abort: new AbortController(),
      successor,
      openedAt: t,
      readyAt: t,
      endsAt: undefined,
      retiredAt: undefined,
      heardSpeech: false,
      tailMs: 0,
      lastFrameAt: t,
      lastFillAt: -Infinity,
      speechSinceOutputMs: 0,
      seq: 0,
      // Silence before the first word of a session is of no use to anybody.
      silenceRunMs: MAX_FORWARDED_SILENCE_MS,
      lastAudibleAt: -Infinity,
    };
    this.current = slot;
    this.openDueAt = undefined;
    this.lastOpenAt = t;
    // While a replaced session is still finishing, the channel has not stopped being live.
    if (!successor) this.setState('connecting');

    const events: LiveEvents = {
      onAudio: (pcm, sampleRate) => this.onVoice(slot, pcm, sampleRate),
      onSourceText: (text) => this.onWords(slot, 'source', text),
      onTargetText: (text) => this.onWords(slot, 'target', text),
      onClosing: (msLeft) => this.onClosing(slot, msLeft),
      onClose: (error) => this.onSessionClosed(slot, error),
    };
    let opening: Promise<LiveSession>;
    try {
      opening = this.provider.open({ ...languages, signal: slot.abort.signal }, events);
    } catch (error) {
      opening = Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    opening.then(
      (session) => this.onOpened(slot, session),
      (error: unknown) => this.onOpenFailed(slot, error),
    );
  }

  private onOpened(slot: Slot, session: LiveSession): void {
    if (slot.status !== 'connecting' || this.disposed) {
      // Given up while it was being opened.
      session.close();
      return;
    }
    const t = this.now();
    slot.session = session;
    slot.status = 'open';
    slot.readyAt = t;
    slot.lastFrameAt = t;
    this.logger.info(
      { channel: this.channel, ms: t - slot.openedAt, successor: slot.successor },
      'live session ready',
    );
    const kept = this.pending;
    this.pending = [];
    this.pendingMs = 0;
    for (const frame of kept) {
      if (this.current !== slot) break;
      this.feed(slot, frame.pcm, frame.speech, frame.ms, t);
    }
    // It received all of that at once: the wait for its answer starts now.
    slot.speechSinceOutputMs = 0;
    if (this.current === slot) this.setState('ready');
    this.settle();
  }

  private onOpenFailed(slot: Slot, error: unknown): void {
    // A slot we closed ourselves fails with "aborted": nothing to report.
    if (slot.status !== 'connecting') return;
    slot.status = 'closed';
    if (this.current === slot) this.current = undefined;
    const kind = error instanceof ProviderError ? error.kind : 'unavailable';
    const message = error instanceof Error ? error.message : String(error);
    this.fail(kind, message, false);
    this.settle();
  }

  private onSessionClosed(slot: Slot, error: ProviderError | undefined): void {
    if (slot.status === 'closed') return;
    slot.status = 'closed';
    if (this.current === slot && !error) {
      // The service ends a session that has been sent nothing for a while. Nothing is wrong:
      // the next speech opens another one, without a rest.
      this.current = undefined;
      this.releaseHeld();
      this.logger.info({ channel: this.channel }, 'live session ended while nobody spoke');
    } else if (this.current === slot) {
      this.current = undefined;
      this.fail(error?.kind ?? 'unavailable', error?.message ?? 'the session ended', true);
    } else {
      // A replaced session that ended by itself: its voice is complete.
      this.retiring = this.retiring.filter((other) => other !== slot);
    }
    this.settle();
  }

  private onClosing(slot: Slot, msLeft: number): void {
    if (slot.status === 'closed') return;
    slot.endsAt = this.now() + msLeft;
    this.logger.debug({ channel: this.channel, msLeft }, 'live session: the service announced its end');
    this.settle();
  }

  /**
   * Give up the current session and rest. The sentence pipeline speaks meanwhile; the next
   * audio after the rest opens a session again.
   */
  private fail(kind: FailureKind, message: string, wasOpen: boolean): void {
    const slot = this.current;
    if (slot) {
      this.closeSlot(slot);
      this.current = undefined;
    }
    this.pending = [];
    this.pendingMs = 0;
    this.held = [];
    this.heldMs = 0;
    this.healthySince = undefined;
    this.strikes = 0;
    if (this.disposed || !this.wanted) return;

    const t = this.now();
    // A rejected key does not get better by waiting: rest until the keys change.
    const restMs = kind === 'auth' ? Infinity : this.restMs;
    this.restUntil = t + restMs;
    if (kind !== 'auth') this.restMs = Math.min(this.restMs * 2, REST_MAX_MS);
    this.restDetail = this.explain(kind, message, wasOpen, restMs);
    this.logger.warn(
      // The service's own words (a close code and reason), never anything that was said. The
      // key travels in the address: should an address ever be quoted, it is left out.
      {
        channel: this.channel,
        kind,
        detail: message.replace(/key=[^&\s]*/gi, 'key=…').slice(0, 200),
        restMs: Number.isFinite(restMs) ? restMs : null,
      },
      'live interpreting paused; the sentence pipeline speaks meanwhile',
    );
    this.setState('unavailable', this.restDetail);
  }

  /** What happened, for the user, and what happens instead. */
  private explain(kind: FailureKind, message: string, wasOpen: boolean, restMs: number): string {
    const source = this.languages ? languageName(this.languages.sourceLang) : 'the language';
    let what: string;
    switch (kind) {
      case 'stall':
        what = 'The live model stopped answering.';
        break;
      case 'language':
        what = `The live model did not recognise the language being spoken (${source}).`;
        break;
      case 'rate_limit':
        what =
          'The live model is not taking more for the moment (its free quota is used up, or too many sessions are open).';
        break;
      case 'auth':
        what = 'The live model did not accept the API key.';
        break;
      case 'timeout':
        what = 'The live model did not answer.';
        break;
      case 'bad_request':
        // The service names what it did not accept (a model id, a field): worth passing on.
        what = `The live model refused the session: ${message.slice(0, 200)}.`;
        break;
      default:
        what = wasOpen
          ? 'The connection to the live model was lost.'
          : 'The live model could not be reached.';
    }
    const meanwhile = 'Each sentence is interpreted once it has ended';
    return Number.isFinite(restMs)
      ? `${what} ${meanwhile}; live is tried again in ${duration(restMs)}.`
      : `${what} ${meanwhile}, until the key is changed.`;
  }

  private closeSlot(slot: Slot): void {
    if (slot.status === 'closed') return;
    const wasOpen = slot.status === 'open';
    slot.status = 'closed';
    if (wasOpen) slot.session?.close();
    else slot.abort.abort();
  }

  private dropSessions(): void {
    if (this.current) this.closeSlot(this.current);
    this.current = undefined;
    for (const slot of this.retiring) this.closeSlot(slot);
    this.retiring = [];
    this.pending = [];
    this.pendingMs = 0;
    this.held = [];
    this.heldMs = 0;
    this.openDueAt = undefined;
    this.healthySince = undefined;
  }

  // -------------------------------------------------------------------------------------
  // Audio in
  // -------------------------------------------------------------------------------------

  private feed(slot: Slot, pcm: Int16Array, speech: boolean, ms: number, t: number): void {
    slot.session?.send(pcm);
    slot.lastFrameAt = t;
    if (!speech) {
      if (slot.heardSpeech) slot.tailMs += ms;
      return;
    }
    slot.heardSpeech = true;
    slot.tailMs = 0;
    slot.speechSinceOutputMs += ms;
    if (slot === this.current && slot.speechSinceOutputMs > STALL_SPEECH_MS) {
      this.fail('stall', 'no output', true);
    }
  }

  /** Complete the silence after speech when the browser does not send it. */
  private fillTail(slot: Slot, t: number): void {
    if (slot.status !== 'open' || !slot.heardSpeech || slot.tailMs >= TAIL_MS) return;
    if (t < Math.max(slot.lastFrameAt + TAIL_IDLE_MS, slot.lastFillAt + TAIL_PIECE_MS)) return;
    const ms = Math.min(TAIL_PIECE_MS, TAIL_MS - slot.tailMs);
    slot.session?.send(new Int16Array(Math.round((this.provider.inputSampleRate * ms) / 1000)));
    slot.tailMs += ms;
    slot.lastFillAt = t;
  }

  private noteSpeech(t: number): void {
    this.lastSpeechAt = t;
    const stretch = this.stretch;
    if (stretch && !stretch.closed && t - stretch.startedAt < STRETCH_MAX_MS) {
      stretch.lastSpeechAt = t;
      return;
    }
    if (stretch && !stretch.closed) this.closeStretch(stretch);
    this.previous = stretch;
    this.stretch = {
      startedAt: t,
      lastSpeechAt: t,
      sourceLang: this.languages?.sourceLang ?? 'en',
      heard: '',
      spokenAt: -Infinity,
      closed: false,
      struck: false,
    };
  }

  /** Take the verdict on a stretch that is over: did the model hear the language being spoken? */
  private closeStretch(stretch: Stretch): void {
    stretch.closed = true;
    const verdict = judgeHeardLanguage(stretch.heard, stretch.sourceLang);
    if (verdict === 'wrong') {
      stretch.struck = true;
      this.strikes += 1;
      // Which letters it wrote tells a slip into another language (Latin for Urdu) from the
      // right language in the wrong letters (Bengali), without logging a word of the meeting.
      this.logger.info(
        { channel: this.channel, strikes: this.strikes, letters: lettersByScript(stretch.heard) },
        'live model heard another language',
      );
      // Once is a slip. Twice in a row, and everything it says is wrong.
      if (this.strikes >= 2 && this.current) this.fail('language', 'wrong language', true);
    } else if (verdict === 'right') {
      this.strikes = 0;
    }
    // Meeting content: not kept longer than it is needed.
    stretch.heard = '';
  }

  private struck(stretch: Stretch): boolean {
    return stretch.closed
      ? stretch.struck
      : judgeHeardLanguage(stretch.heard, stretch.sourceLang) === 'wrong';
  }

  // -------------------------------------------------------------------------------------
  // What the model sends
  // -------------------------------------------------------------------------------------

  private onWords(slot: Slot, kind: 'source' | 'target', text: string): void {
    if (slot.status === 'closed' || this.disposed) return;
    const t = this.now();
    if (kind === 'source') {
      const stretch = this.stretch;
      if (stretch && !stretch.closed) stretch.heard = (stretch.heard + text).slice(-MAX_HEARD_CHARS);
    }
    this.noteOutput(slot, t, kind === 'target');
    this.options.onCaption(kind, text);
    this.settle();
  }

  private onVoice(slot: Slot, pcm: Int16Array, sampleRate: number): void {
    if (slot.status === 'closed' || this.disposed || pcm.length === 0) return;
    const t = this.now();
    const ms = (pcm.length / sampleRate) * 1000;
    const audible = isAudible(pcm, sampleRate);
    if (audible) {
      slot.lastAudibleAt = t;
      slot.silenceRunMs = 0;
      this.noteOutput(slot, t, true);
    } else if (slot.silenceRunMs >= MAX_FORWARDED_SILENCE_MS) {
      // A long pause: leave the rest of it out.
      return this.settle();
    } else {
      slot.silenceRunMs += ms;
    }

    if (slot !== this.current || this.retiring.length === 0) {
      this.forward(slot, pcm, sampleRate);
    } else if (this.held.length > 0 || audible) {
      // One voice at a time: a replaced session finishes its sentence first.
      if (this.retiringQuietSince(t) >= HANDOVER_QUIET_MS) {
        this.handOver();
        this.forward(slot, pcm, sampleRate);
      } else {
        this.held.push({ pcm, sampleRate, ms });
        this.heldMs += ms;
        while (this.heldMs > HELD_MAX_MS && this.held.length > 1) this.heldMs -= this.held.shift()?.ms ?? 0;
      }
    }
    this.settle();
  }

  private forward(slot: Slot, pcm: Int16Array, sampleRate: number): void {
    this.options.onAudio(pcm, sampleRate, slot.seq++);
  }

  /** How long every replaced session has been quiet. */
  private retiringQuietSince(t: number): number {
    let last = -Infinity;
    for (const slot of this.retiring) last = Math.max(last, slot.lastAudibleAt);
    return t - last;
  }

  /** The replaced sessions have had their say: close them and let the current one speak. */
  private handOver(): void {
    for (const slot of this.retiring) this.closeSlot(slot);
    this.retiring = [];
    this.releaseHeld();
  }

  private releaseHeld(): void {
    const slot = this.current;
    const held = this.held;
    this.held = [];
    this.heldMs = 0;
    if (!slot) return;
    for (const piece of held) this.forward(slot, piece.pcm, piece.sampleRate);
  }

  /** `said`: the model spoke (voice or words), as opposed to only reporting what it heard. */
  private noteOutput(slot: Slot, t: number, said: boolean): void {
    slot.speechSinceOutputMs = 0;
    if (slot === this.current) {
      this.healthySince ??= t;
      if (t - this.healthySince >= HEALTHY_AFTER_MS) this.restMs = REST_MIN_MS;
    }
    if (said && this.stretch) {
      this.stretch.spokenAt = t;
      this.answerWaiters();
    }
  }

  // -------------------------------------------------------------------------------------
  // Coverage
  // -------------------------------------------------------------------------------------

  /** True or false when the answer is known now, undefined while it is worth waiting. */
  private coverage(sinceMs: number, deadlineMs: number): boolean | undefined {
    if (this.disposed) return false;
    if (this.state === 'ready') {
      const after = sinceMs + COVER_AFTER_MS;
      for (const stretch of [this.stretch, this.previous]) {
        if (stretch && stretch.spokenAt > after && !this.struck(stretch)) return true;
      }
    } else if (this.state !== 'connecting') {
      return false;
    }
    return this.now() >= deadlineMs ? false : undefined;
  }

  private answerWaiters(): void {
    for (const waiter of [...this.waiters]) {
      const known = this.coverage(waiter.sinceMs, waiter.deadlineMs);
      if (known !== undefined) waiter.done(known);
    }
  }

  // -------------------------------------------------------------------------------------
  // State and time
  // -------------------------------------------------------------------------------------

  private setState(state: LiveState, detail?: string): void {
    if (state === this.state && detail === this.detail) return;
    if (state !== this.state) this.logger.info({ channel: this.channel, state }, 'live state');
    this.state = state;
    this.detail = detail;
    this.report();
    this.answerWaiters();
  }

  private report(): void {
    this.reports += 1;
    this.options.onState(this.state, this.detail);
  }

  /** After anything happened: do what is due now, then set the timer for what is due next. */
  private settle(): void {
    if (this.disposed) return;
    this.tick(this.now());
    this.plan();
  }

  private tick(t: number): void {
    const stretch = this.stretch;
    if (stretch && !stretch.closed && t - stretch.lastSpeechAt >= STRETCH_GAP_MS) {
      this.closeStretch(stretch);
      this.answerWaiters();
    }

    if (!this.current && this.openDueAt !== undefined && t >= this.openDueAt) this.ensureSession();

    const slot = this.current;
    const languages = this.languages;
    if (slot?.status === 'open' && languages && t >= this.lastOpenAt + MIN_OPEN_GAP_MS) {
      const pause = t - this.lastSpeechAt >= REPLACE_PAUSE_MS;
      const changed = !sameLanguages(slot.languages, languages);
      const old = t - slot.readyAt >= REPLACE_AFTER_MS;
      const ending = slot.endsAt !== undefined && slot.endsAt - t <= REPLACE_AT_ONCE_MS;
      if (changed && pause) {
        // What the old session still has to say is in a language nobody asked for any more.
        this.logger.info({ channel: this.channel, reason: 'languages' }, 'live session replaced');
        this.closeSlot(slot);
        this.current = undefined;
        this.ensureSession();
      } else if (!changed && (ending || (old && pause))) {
        this.logger.info(
          { channel: this.channel, reason: ending ? 'announced end' : 'age', ageMs: t - slot.readyAt },
          'live session replaced',
        );
        slot.retiredAt = t;
        this.retiring.push(slot);
        this.current = undefined;
        this.startOpen(languages, t, true);
      }
    }

    if (this.current) this.fillTail(this.current, t);
    for (const retired of this.retiring) this.fillTail(retired, t);

    if (this.retiring.length > 0) {
      for (const retired of this.retiring) {
        const since = retired.retiredAt ?? t;
        if (t - Math.max(retired.lastAudibleAt, since) >= RETIRE_QUIET_MS || t - since >= RETIRE_MAX_MS) {
          this.closeSlot(retired);
        }
      }
      this.retiring = this.retiring.filter((retired) => retired.status !== 'closed');
      if (this.retiring.length === 0) this.releaseHeld();
      else if (this.held.length > 0 && this.retiringQuietSince(t) >= HANDOVER_QUIET_MS) this.handOver();
    }
  }

  /** Set the one timer to the earliest moment at which `tick` has something to do. */
  private plan(): void {
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed) return;

    let due = Infinity;
    const consider = (at: number) => {
      if (at < due) due = at;
    };
    if (this.stretch && !this.stretch.closed) consider(this.stretch.lastSpeechAt + STRETCH_GAP_MS);
    if (!this.current && this.openDueAt !== undefined) consider(this.openDueAt);

    const slot = this.current;
    const languages = this.languages;
    if (slot?.status === 'open' && languages) {
      const mayOpenAt = this.lastOpenAt + MIN_OPEN_GAP_MS;
      const pauseAt = this.lastSpeechAt + REPLACE_PAUSE_MS;
      if (!sameLanguages(slot.languages, languages)) {
        consider(Math.max(pauseAt, mayOpenAt));
      } else {
        consider(Math.max(slot.readyAt + REPLACE_AFTER_MS, pauseAt, mayOpenAt));
        if (slot.endsAt !== undefined) consider(Math.max(slot.endsAt - REPLACE_AT_ONCE_MS, mayOpenAt));
      }
    }
    for (const open of [slot, ...this.retiring]) {
      if (open?.status === 'open' && open.heardSpeech && open.tailMs < TAIL_MS) {
        consider(Math.max(open.lastFrameAt + TAIL_IDLE_MS, open.lastFillAt + TAIL_PIECE_MS));
      }
    }
    for (const retired of this.retiring) {
      const since = retired.retiredAt ?? 0;
      consider(Math.min(Math.max(retired.lastAudibleAt, since) + RETIRE_QUIET_MS, since + RETIRE_MAX_MS));
    }
    if (this.held.length > 0 && this.retiring.length > 0) {
      consider(this.now() - this.retiringQuietSince(this.now()) + HANDOVER_QUIET_MS);
    }

    if (due === Infinity) return;
    // Never zero: something that is due but could not be done must not spin.
    const delay = Math.max(1, due - this.now());
    this.timer = this.timers.setTimeout(() => {
      this.timer = undefined;
      this.settle();
    }, delay);
  }
}
