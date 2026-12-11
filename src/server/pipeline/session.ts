import type { LangCode } from '../../shared/languages';
import {
  encodeBinaryFrame,
  LIMITS,
  pcm16ToBytes,
  UTTERANCE_SAMPLE_RATE,
  type AudioUtteranceHeader,
  type DropReason,
  type ErrorCode,
  type LiveState,
  type PipelineStage,
  type ServerMessage,
  type UtteranceTimings,
} from '../../shared/protocol';
import {
  CHANNEL_IDS,
  DEFAULT_SESSION_SETTINGS,
  engineOf,
  translationTargets,
  type ChannelId,
  type ChannelSettings,
  type SessionSettings,
} from '../../shared/settings';
import {
  AbortedError,
  ChainExhaustedError,
  NoProviderError,
  type FallbackChain,
  type RunResult,
} from '../providers/chain';
import type {
  LiveProvider,
  MtProvider,
  SttProvider,
  SttResult,
  TranslationJob,
  TtsProvider,
} from '../providers/types';
import { foreignScript, translationDefect } from '../providers/mt/prompt';
import { RoomLink, type RoomConnector, type RoomJoin } from '../room/link';
import { judgeTranscript } from './hallucination';
import { LiveChannel, type LiveTimers } from './liveChannel';
import { ConversationMemory } from './memory';
import { effectiveSpeechRate, normalizeTranscript, pcmRms, splitForSpeech } from './text';

/**
 * One interpreted call: turns utterances (audio or typed text) into transcript,
 * translation and speech events for one WebSocket connection.
 *
 * Concurrency model, per channel:
 *
 *   utterance N    [ STT ]──▶[ translate ]──▶[ synthesize + send ]
 *   utterance N+1     [ STT ]─────▶[ translate ]────▶[ synthesize + send ]
 *
 * - Speech recognition starts the moment audio arrives, for every utterance in parallel;
 *   when the browser sends an utterance ahead, at the first short pause, it starts then, and
 *   nothing is shown or said until the browser confirms that the utterance ended there.
 * - Translation runs strictly in arrival order (the "text lane"), because each
 *   utterance is context for the next one.
 * - Speech is synthesized and sent strictly in order on a second lane, so translating
 *   utterance N+1 never waits for the audio of utterance N.
 *
 * Next to it, a channel whose engine is `live` streams its audio to a live model that speaks
 * while the speaker is still talking (`LiveChannel`). The pipeline above runs all the same:
 * it writes the captions, and when its turn to speak comes it asks whether the live voice
 * already said the sentence. If so it stays quiet; if not, it speaks as it always did.
 */

export interface SessionLogger {
  debug(obj: object, msg: string): void;
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface SessionTransport {
  send(message: ServerMessage): void;
  /**
   * Returns false when the frame could not be handed to the browser (it has stopped reading,
   * or the connection is gone). The sentence is then reported as not fully spoken.
   */
  sendBinary(frame: Uint8Array): boolean;
}

export interface PipelineChains {
  stt: FallbackChain<SttProvider>;
  mt: FallbackChain<MtProvider>;
  tts: FallbackChain<TtsProvider>;
  /** Per-language preference among STT providers; lower is tried first. */
  sttRank: (provider: SttProvider, lang: LangCode) => number;
  /**
   * Whether a recognizer that can also translate may do so. False when the configured list
   * of translators excludes it: translation must then go through the translation chain only.
   */
  recognizerMayTranslate: boolean;
  /**
   * How long a recognizer may take with `audioMs` of speech before the next one is started
   * alongside it. A recognizer that translates in the same call replaces two requests and
   * writes more the longer the utterance is, so it is given correspondingly longer.
   */
  sttHedgeMs?: (provider: SttProvider, audioMs: number) => number;
  /** Which recognizers do what besides being tried in order. Absent: none of it happens. */
  recognizers?: RecognizerRoles;
  /** The live engine's model. Absent when this server never interprets live. */
  live?: LiveProvider;
  /**
   * What the user is told when a channel asks for live and cannot have it: why there is no
   * live model, or which key the one there is needs.
   */
  liveNote?: string;
}

/**
 * The parts recognizers play apart from their place in the chain.
 *
 * Starting ahead: the browser sends an utterance at the first short pause, about 400 ms before
 * the pause that ends it has passed. A recognizer that starts then has its answer about as soon
 * as the utterance is known to be over. When the speaker goes on instead, the request is
 * lost, so only recognizers with a quota that can afford that may run ahead.
 *
 * Second opinion: see `SttRequest.secondOpinion`.
 */
export interface RecognizerRoles {
  /** May this recognizer run before an utterance is known to be over? */
  ahead(provider: SttProvider): boolean;
  /** Among those, which to ask for a second opinion first; lower is tried first (the quickest). */
  opinionRank(provider: SttProvider): number;
  /** Is the recognizer tried first for `lang` given what a recognizer from `ahead` wrote? */
  wantsSecondOpinion(lang: LangCode): boolean;
  /** Can this recognizer use a second opinion? */
  takesSecondOpinion(provider: SttProvider): boolean;
}

/** How a session reaches a room hub: the connections, and the installation's own hub. */
export interface RoomAccess {
  connect: RoomConnector;
  defaults: { server: string | undefined; token: string | undefined };
}

export interface SessionOptions {
  chains: PipelineChains;
  /** Absent where there are no rooms (tests of the pipeline alone). */
  room?: RoomAccess;
  transport: SessionTransport;
  logger: SessionLogger;
  /** Include transcripts and translations in debug logs. Off unless explicitly enabled. */
  logTranscripts?: boolean;
  now?: () => number;
  /** Timers of the live channels (tests replace them). */
  liveTimers?: LiveTimers;
}

/**
 * Upper bound of utterances that are still being recognized or translated; protects quotas
 * if the client misbehaves. Utterances that only wait to be spoken do not count: a voice
 * service that hangs must not cost the captions of both directions.
 */
const MAX_IN_FLIGHT = 12;

/**
 * A translation whose turn to be spoken comes this long after it was shown is not spoken any
 * more. By then the conversation has moved on, and every late sentence delays the next one.
 */
const MAX_SPEECH_DELAY_MS = 15_000;

/** A report of the playback queue in the browser is trusted for this long. */
const LAG_REPORT_MAX_AGE_MS = 20_000;

/** Audio quieter than this (RMS, full scale = 1) cannot contain usable speech. */
const SILENCE_RMS = 0.0015;

/**
 * Start a second provider in parallel when the first has not answered after this long. The
 * translators answer in 0.4 to 0.8 s, and in 1.0 s for one request in ten, so a translator
 * still silent after this is having a bad moment, and the listener should not wait it out.
 */
const STT_HEDGE_MS = 1_500;
const MT_HEDGE_MS = 1_500;
/**
 * The keyless voice sends a short piece within 0.9 to 1.5 s when it is well. When it is not,
 * it drops the connection after about three seconds, tries again, and the sentence is six
 * seconds late or never spoken. A voice still silent after this long gets company.
 */
const TTS_HEDGE_MS = 2_500;

/**
 * How long after an utterance began the live voice may take to be heard before the pipeline
 * speaks the sentence itself. The live model starts 1.2 to 3.9 s after the speaker does; a
 * sentence it has not started by now, it is not going to say in time.
 */
const LIVE_COVER_WAIT_MS = 4_500;

const NO_LIVE_MODEL = 'This server has no live model. Each sentence is interpreted once it has ended.';

/**
 * How long the first recognizer waits for the second opinion, counted from the moment that
 * was asked for. The quick recognizer answers in 0.4 s (0.7 s for one in ten); asked ahead, at
 * the first short pause, that is over before the utterance is. Halving the word errors is
 * worth this much of a wait and no more.
 */
const OPINION_WAIT_MS = 700;

/**
 * An utterance sent ahead is confirmed or withdrawn within the pause that ends an utterance
 * (1.5 s at most). One that is still waiting after this long belongs to a browser that is gone.
 */
const EARLY_MAX_AGE_MS = 10_000;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

type Recognized = { run: RunResult<SttResult, SttProvider>; ms: number };

/** An utterance that was sent ahead of its end, and what has been started for it. */
interface EarlyWork {
  header: AudioUtteranceHeader;
  pcm: Int16Array;
  /** Language of the channel when the audio arrived; work for another language is not used. */
  language: LangCode;
  controller: AbortController;
  /** When the second opinion was asked for; it is waited for from then. */
  askedAt: number;
  /** What a quick recognizer wrote, for the first recognizer to use ('' when it failed). */
  opinion?: Promise<string>;
  /** The recognition itself, where no second opinion is wanted. */
  recognition?: Promise<Recognized>;
  expiry: ReturnType<typeof setTimeout>;
}

interface Utterance {
  id: string;
  channel: ChannelId;
  /** Channel settings as they were when the utterance arrived. */
  settings: ChannelSettings;
  job: Omit<TranslationJob, 'history'>;
  controller: AbortController;
  receivedAt: number;
  /** Length of the audio; undefined for typed text. */
  audioMs: number | undefined;
  /** Set once the translation has been sent: from then on only speech is outstanding. */
  translatedAt: number | undefined;
  timings: Omit<UtteranceTimings, 'totalMs'>;
  /** Translations that came with a text (a room member's app made them), by language. */
  given?: Partial<Record<LangCode, string>>;
  /** Whether it is spoken, where that is not the usual (see `utterance.text` in the protocol). */
  voice?: boolean;
}

/** What comes with a text that someone else said (see `utterance.text` in the protocol). */
export interface TextOrigin {
  lang?: LangCode;
  translations?: Partial<Record<LangCode, string>>;
  voice?: boolean;
}

class StageFailure extends Error {
  constructor(
    readonly stage: PipelineStage,
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

function errorCodeOf(error: unknown): ErrorCode {
  if (error instanceof NoProviderError || error instanceof ChainExhaustedError) return error.code;
  return 'internal';
}

function errorMessageOf(error: unknown): string {
  if (error instanceof NoProviderError) return error.message;
  if (error instanceof ChainExhaustedError) {
    const last = error.attempts[error.attempts.length - 1];
    return last ? `${last.providerId}: ${last.message ?? last.outcome}` : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export class InterpreterSession {
  private settings: SessionSettings = DEFAULT_SESSION_SETTINGS;
  private readonly memory = new ConversationMemory();
  private readonly inFlight = new Map<string, Utterance>();
  private readonly textLane: Record<ChannelId, Promise<void>> = {
    outgoing: Promise.resolve(),
    incoming: Promise.resolve(),
  };
  private readonly speechLane: Record<ChannelId, Promise<void>> = {
    outgoing: Promise.resolve(),
    incoming: Promise.resolve(),
  };
  /** The newest report of how much translated speech is still queued in the browser, per channel. */
  private readonly playbackLag: Record<ChannelId, { ms: number; at: number }> = {
    outgoing: { ms: 0, at: 0 },
    incoming: { ms: 0, at: 0 },
  };
  private closed = false;
  private readonly chains: PipelineChains;
  private readonly transport: SessionTransport;
  private readonly logger: SessionLogger;
  private readonly logTranscripts: boolean;
  private readonly now: () => number;
  /** The live engine, per channel. Absent when the server has no live model. */
  private readonly live: Record<ChannelId, LiveChannel> | undefined;
  /**
   * Channels the browser asked to have interpreted live. It asks when their capture starts;
   * whether they then are depends on the engine in the settings, which can change later.
   */
  private readonly liveAsked: Record<ChannelId, boolean> = { outgoing: false, incoming: false };
  /** Utterances sent ahead that are neither confirmed nor withdrawn yet, by id. */
  private readonly early = new Map<string, EarlyWork>();
  /** This person's place in a room of colleagues' apps; absent where there are no rooms. */
  private readonly room: RoomLink | undefined;

  constructor(options: SessionOptions) {
    this.chains = options.chains;
    this.transport = options.transport;
    this.room = options.room
      ? new RoomLink(
          {
            ...options.room,
            now: options.now,
            onStatus: (status) => {
              if (!this.closed) this.transport.send({ type: 'room.state', ...status });
            },
            onSaid: (from, name, saying) => {
              if (!this.closed) this.transport.send({ type: 'room.said', from, name, saying });
            },
          },
          this.settings.channels.outgoing.sourceLang,
        )
      : undefined;
    this.logger = options.logger;
    this.logTranscripts = options.logTranscripts ?? false;
    this.now = options.now ?? Date.now;
    const provider = options.chains.live;
    const liveChannel = (channel: ChannelId, model: LiveProvider) =>
      new LiveChannel({
        channel,
        provider: model,
        logger: options.logger,
        unconfiguredDetail: options.chains.liveNote,
        now: this.now,
        timers: options.liveTimers,
        onState: (state, detail) => this.sendLiveState(channel, state, detail),
        onCaption: (kind, text) => {
          if (!this.closed) this.transport.send({ type: 'live.caption', channel, kind, text });
        },
        onAudio: (pcm, sampleRate, seq) => {
          // A channel that is not spoken shows the running words only.
          if (this.closed || !this.settings.channels[channel].speak) return;
          // Never queued: a piece the browser cannot take now would only be late afterwards.
          this.transport.sendBinary(
            encodeBinaryFrame({ type: 'live.speech', channel, sampleRate, seq }, pcm16ToBytes(pcm)),
          );
        },
      });
    this.live = provider
      ? { outgoing: liveChannel('outgoing', provider), incoming: liveChannel('incoming', provider) }
      : undefined;
    // The live channels know their languages from the first moment, like the pipeline does.
    this.updateSettings(this.settings);
  }

  updateSettings(settings: SessionSettings): void {
    this.settings = settings;
    this.room?.setSpeaks(settings.channels.outgoing.sourceLang);
    if (this.closed || !this.live) return;
    for (const channel of CHANNEL_IDS) {
      const live = this.live[channel];
      const { sourceLang, targetLang } = settings.channels[channel];
      live.configure({ sourceLang, targetLang });
      if (engineOf(settings.channels[channel]) !== 'live') live.close();
      else if (this.liveAsked[channel] && !live.active) live.open();
    }
  }

  // -------------------------------------------------------------------------------------
  // The live engine
  // -------------------------------------------------------------------------------------

  // -------------------------------------------------------------------------------------
  // The room
  // -------------------------------------------------------------------------------------

  /** Always answered with a `room.state`. */
  joinRoom(request: RoomJoin): void {
    if (this.closed) return;
    if (!this.room) {
      this.transport.send({
        type: 'room.state',
        state: 'failed',
        code: null,
        you: null,
        members: [],
        detail: 'This Tarjuman has no rooms.',
      });
      return;
    }
    this.room.join(request);
  }

  leaveRoom(): void {
    if (!this.closed) this.room?.leave();
  }

  roomPresence(active: boolean, audible: boolean): void {
    if (!this.closed) this.room?.setPresence(active, audible);
  }

  /** Capture of `channel` started and the browser wants it interpreted live. Always answered. */
  openLive(channel: ChannelId): void {
    if (this.closed) return;
    this.liveAsked[channel] = true;
    if (engineOf(this.settings.channels[channel]) !== 'live') return this.sendLiveState(channel, 'off');
    const live = this.live?.[channel];
    if (!live) return this.sendLiveState(channel, 'unavailable', this.chains.liveNote ?? NO_LIVE_MODEL);
    live.open();
  }

  closeLive(channel: ChannelId): void {
    if (this.closed) return;
    this.liveAsked[channel] = false;
    const live = this.live?.[channel];
    if (live?.active) live.close();
    else this.sendLiveState(channel, 'off');
  }

  /** The next piece of a channel's audio, for the live model. */
  pushLiveAudio(channel: ChannelId, pcm: Int16Array, speech: boolean): void {
    if (this.closed) return;
    this.live?.[channel].pushAudio(pcm, speech);
  }

  /** The keys changed: a live channel that rests because of a rejected key may try again. */
  resetLiveHealth(): void {
    if (this.closed || !this.live) return;
    for (const channel of CHANNEL_IDS) this.live[channel].resetHealth();
  }

  private sendLiveState(channel: ChannelId, state: LiveState, detail?: string): void {
    if (this.closed) return;
    this.transport.send({ type: 'live.state', channel, state, ...(detail ? { detail } : {}) });
  }

  /**
   * Whether the live voice has said this utterance, so that the pipeline must not say it
   * again. Waits for the live voice when the utterance began only a moment ago.
   */
  private async spokenByLive(utterance: Utterance): Promise<boolean> {
    const live = this.live?.[utterance.channel];
    // Typed text has no audio: the live model never heard it.
    if (!live || engineOf(utterance.settings) !== 'live' || utterance.audioMs === undefined) return false;
    const startedAt = utterance.receivedAt - utterance.audioMs;
    const covered = await live.covered(
      startedAt,
      startedAt + LIVE_COVER_WAIT_MS,
      utterance.controller.signal,
    );
    if (utterance.controller.signal.aborted) throw new AbortedError();
    return covered;
  }

  /** Forget the conversation context (new topic or new meeting). */
  resetContext(): void {
    this.memory.clear();
  }

  /**
   * Somebody started to speak on `channel`: an utterance will arrive shortly. Let the
   * providers it will need open their connections in the meantime.
   */
  prepare(channel: ChannelId): void {
    if (this.closed) return;
    const settings = this.settings.channels[channel];
    const language = settings.sourceLang;
    this.chains.stt.prepare(
      {
        filter: (provider) => provider.supportsLanguage(language),
        rank: (provider) => this.chains.sttRank(provider, language),
      },
      2,
    );
    this.chains.mt.prepare();
    this.prepareVoice(settings);
  }

  private prepareVoice(settings: ChannelSettings): void {
    if (!settings.speak) return;
    this.chains.tts.prepare({ filter: (provider) => provider.supportsLanguage(settings.targetLang) });
  }

  /** Number of utterances currently being processed. */
  get pending(): number {
    return this.inFlight.size;
  }

  /** Resolves when everything submitted so far has been fully processed (used by tests). */
  async idle(): Promise<void> {
    for (;;) {
      const lanes = [...Object.values(this.textLane), ...Object.values(this.speechLane)];
      await Promise.all(lanes);
      if (this.inFlight.size === 0) return;
      // A lane was extended while we were waiting: go round again.
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  cancel(id: string): void {
    this.inFlight.get(id)?.controller.abort();
    this.dropEarly(id);
  }

  /** Abort everything; no further events are sent. */
  close(): void {
    this.closed = true;
    for (const utterance of this.inFlight.values()) utterance.controller.abort();
    this.inFlight.clear();
    for (const id of [...this.early.keys()]) this.dropEarly(id);
    if (this.live) for (const channel of CHANNEL_IDS) this.live[channel].dispose();
    this.room?.close();
  }

  // -------------------------------------------------------------------------------------
  // Entry points
  // -------------------------------------------------------------------------------------

  submitAudio(header: AudioUtteranceHeader, pcm: Int16Array): void {
    if (this.closed) return;
    if (header.early) this.startAhead(header, pcm);
    else this.accept(header, pcm, undefined);
  }

  /**
   * The utterance sent ahead under `id` ended as it was sent. It becomes an ordinary
   * utterance, with whatever was started for it in the meantime.
   */
  commit(id: string, channel: ChannelId): void {
    if (this.closed) return;
    const work = this.early.get(id);
    if (!work || work.header.channel !== channel) {
      // The browser has let go of the audio by now, so this utterance cannot be interpreted.
      // It has to know: on its screen the utterance is waiting for its words.
      if (ID_PATTERN.test(id) && !this.inFlight.has(id)) {
        this.emitError(id, channel, 'stt', 'bad_request', 'the audio of this utterance did not arrive');
      }
      return;
    }
    this.early.delete(id);
    clearTimeout(work.expiry);
    this.accept({ ...work.header, early: false }, work.pcm, work);
  }

  /**
   * An utterance at its first short pause, before it is known to be over: start what can be
   * started. Nothing is checked aloud and nothing is sent: if the audio is unusable, the
   * utterance says so when it is confirmed.
   */
  private startAhead(header: AudioUtteranceHeader, pcm: Int16Array): void {
    const { id, channel } = header;
    if (!ID_PATTERN.test(id) || this.inFlight.has(id) || this.early.has(id)) return;
    // One utterance per channel can be ahead of its end; a newer one means the older was given up.
    for (const [other, work] of this.early) if (work.header.channel === channel) this.dropEarly(other);

    const language = this.settings.channels[channel].sourceLang;
    const controller = new AbortController();
    const expiry = setTimeout(() => this.dropEarly(id), EARLY_MAX_AGE_MS);
    expiry.unref?.();
    const work: EarlyWork = { header, pcm, language, controller, askedAt: this.now(), expiry };
    this.early.set(id, work);

    const roles = this.chains.recognizers;
    const audioMs = Math.round((pcm.length / UTTERANCE_SAMPLE_RATE) * 1000);
    const usable =
      header.sampleRate === UTTERANCE_SAMPLE_RATE &&
      audioMs >= LIMITS.minUtteranceMs &&
      audioMs <= LIMITS.maxUtteranceMs &&
      pcmRms(pcm) >= SILENCE_RMS;
    if (!roles || !usable) return;

    if (this.wantsOpinion(language)) {
      work.opinion = this.askOpinion(pcm, language, controller.signal);
    } else {
      // Only recognizers that may run ahead: this request is lost when the speaker goes on.
      const startedAt = this.now();
      work.recognition = this.chains.stt
        .run(
          (provider, signal) =>
            provider.transcribe({
              pcm,
              sampleRate: header.sampleRate,
              language,
              hints: this.hints(),
              signal,
            }),
          {
            signal: controller.signal,
            filter: (provider) => provider.supportsLanguage(language) && roles.ahead(provider),
            rank: (provider) => this.chains.sttRank(provider, language),
            hedgeAfterMs: (provider) => this.chains.sttHedgeMs?.(provider, audioMs) ?? STT_HEDGE_MS,
          },
        )
        .then((run) => ({ run, ms: this.now() - startedAt }));
      work.recognition.catch(() => undefined);
    }
  }

  private dropEarly(id: string): void {
    const work = this.early.get(id);
    if (!work) return;
    this.early.delete(id);
    clearTimeout(work.expiry);
    work.controller.abort();
  }

  private hints(): string[] {
    return this.settings.glossary.map((entry) => entry.term);
  }

  /** Is there, for `language`, a recognizer that takes a second opinion and one that can write it? */
  private wantsOpinion(language: LangCode): boolean {
    const roles = this.chains.recognizers;
    if (!roles?.wantsSecondOpinion(language)) return false;
    const usable = this.chains.stt.providers.filter(
      (provider) => provider.isConfigured() && provider.supportsLanguage(language),
    );
    return (
      usable.some((provider) => roles.takesSecondOpinion(provider)) &&
      usable.some((provider) => roles.ahead(provider))
    );
  }

  /**
   * What a quick recognizer writes for `pcm`. Never rejects: no opinion is ''. An opinion in
   * the letters of another script is none: shown to the model, it would draw the model's own
   * transcript into those letters.
   */
  private askOpinion(pcm: Int16Array, language: LangCode, signal: AbortSignal): Promise<string> {
    const roles = this.chains.recognizers;
    if (!roles) return Promise.resolve('');
    return this.chains.stt
      .run(
        (provider, attempt) =>
          provider.transcribe({
            pcm,
            sampleRate: UTTERANCE_SAMPLE_RATE,
            language,
            hints: this.hints(),
            signal: attempt,
          }),
        {
          signal,
          filter: (provider) => provider.supportsLanguage(language) && roles.ahead(provider),
          rank: (provider) => roles.opinionRank(provider),
        },
      )
      .then(
        (run) => {
          const text = normalizeTranscript(run.value.text).slice(0, LIMITS.maxTextChars);
          return foreignScript(text, language) ? '' : text;
        },
        () => '',
      );
  }

  /** The second opinion, if it is there within `OPINION_WAIT_MS` of having been asked for. */
  private async opinionInTime(
    opinion: Promise<string>,
    askedAt: number,
    signal: AbortSignal,
  ): Promise<string> {
    const left = askedAt + OPINION_WAIT_MS - this.now();
    if (left <= 0) return Promise.race([opinion, Promise.resolve('')]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(''), left);
      signal.addEventListener('abort', () => resolve(''), { once: true });
    });
    try {
      return await Promise.race([opinion, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** An utterance that is over: recognize, translate, speak. `ahead` is what was started for it early. */
  private accept(header: AudioUtteranceHeader, pcm: Int16Array, ahead: EarlyWork | undefined): void {
    const { id, channel } = header;
    if (!this.admit(id, channel, 'stt')) {
      ahead?.controller.abort();
      return;
    }
    const giveUp = <T>(result: T): T => {
      ahead?.controller.abort();
      return result;
    };

    if (header.sampleRate !== UTTERANCE_SAMPLE_RATE) {
      this.emitError(id, channel, 'stt', 'bad_request', `audio must be ${UTTERANCE_SAMPLE_RATE} Hz mono PCM`);
      return giveUp(undefined);
    }
    // Trust the payload, not the header, for the duration.
    const audioMs = Math.round((pcm.length / UTTERANCE_SAMPLE_RATE) * 1000);
    if (audioMs < LIMITS.minUtteranceMs) return giveUp(this.emitDropped(id, channel, 'too_short'));
    if (audioMs > LIMITS.maxUtteranceMs) return giveUp(this.emitDropped(id, channel, 'too_long'));
    if (pcmRms(pcm) < SILENCE_RMS) {
      return giveUp(this.emitDropped(id, channel, 'no_speech', 'silent audio'));
    }

    const lag = header.playbackLagMs;
    this.playbackLag[channel] = { ms: Number.isFinite(lag) ? Math.max(0, lag) : 0, at: this.now() };

    const utterance = this.begin(id, channel, header.forcedSplit, audioMs);
    const language = utterance.job.sourceLang;
    const hints = this.hints();
    // What was started ahead belongs to this utterance now, and goes when it goes.
    const early = ahead && ahead.language === language ? ahead : undefined;
    if (ahead) {
      if (!early) ahead.controller.abort();
      else
        utterance.controller.signal.addEventListener('abort', () => ahead.controller.abort(), { once: true });
    }

    // Recognition starts immediately, in parallel with whatever is still in the lanes.
    const recognize = async (): Promise<Recognized> => {
      // Started at the first short pause: with luck the answer is already there.
      if (early?.recognition) {
        const done = await early.recognition.catch(() => undefined);
        if (done) return done;
        if (utterance.controller.signal.aborted) throw new AbortedError();
      }
      const startedAt = this.now();
      const roles = this.chains.recognizers;
      let secondOpinion = '';
      if (roles && this.wantsOpinion(language)) {
        const askedAt = early?.opinion ? early.askedAt : startedAt;
        const opinion = early?.opinion ?? this.askOpinion(pcm, language, utterance.controller.signal);
        secondOpinion = await this.opinionInTime(opinion, askedAt, utterance.controller.signal);
        if (utterance.controller.signal.aborted) throw new AbortedError();
      }
      const run = await this.chains.stt.run(
        (provider, signal) =>
          provider.transcribe({
            pcm,
            sampleRate: header.sampleRate,
            language,
            hints,
            // Nothing to translate into for someone who follows the others in their own
            // language and wants no further captions.
            translate:
              this.chains.recognizerMayTranslate && utterance.job.targetLangs.length > 0
                ? { ...utterance.job, history: this.memory.recent() }
                : undefined,
            ...(secondOpinion && roles?.takesSecondOpinion(provider) ? { secondOpinion } : {}),
            signal,
          }),
        {
          signal: utterance.controller.signal,
          filter: (provider) => provider.supportsLanguage(language),
          rank: (provider) => this.chains.sttRank(provider, language),
          hedgeAfterMs: (provider) => this.chains.sttHedgeMs?.(provider, audioMs) ?? STT_HEDGE_MS,
        },
      );
      return { run, ms: this.now() - startedAt };
    };
    const recognition = recognize();
    // The lane awaits this later; make sure an early rejection is not reported as unhandled.
    recognition.catch(() => undefined);

    this.onTextLane(utterance, async () => {
      let recognized: Awaited<typeof recognition>;
      try {
        recognized = await recognition;
      } catch (error) {
        throw this.stageFailure('stt', error);
      }
      const { run, ms } = recognized;
      utterance.timings.sttMs = ms;

      const heard = normalizeTranscript(run.value.text).slice(0, LIMITS.maxTextChars);
      const verdict = judgeTranscript(heard, { lang: language, audioMs, signals: run.value, hints });
      if (!verdict.keep) {
        this.finish(utterance);
        this.emitDropped(id, channel, verdict.reason, verdict.detail);
        return;
      }
      // The filter may have removed a recognizer artefact from an otherwise real sentence.
      const text = verdict.text ?? heard;
      // A colleague in the room: their app has sent this sentence as text already, and it was
      // interpreted from that. This is the same sentence again, as the call's sound, when it
      // was spoken while the colleague was heard in the call.
      if (
        channel === 'incoming' &&
        this.room?.repeats(text, utterance.receivedAt - (audioMs ?? 0), utterance.receivedAt)
      ) {
        this.finish(utterance);
        this.emitDropped(id, channel, 'duplicate');
        return;
      }
      // What the recognizer translated belongs to what it heard, not to the cleaned text.
      const untouched = text === heard;
      this.transport.send({
        type: 'utterance.transcript',
        id,
        channel,
        lang: language,
        text,
        provider: run.provider.id,
        ms,
      });
      await this.translate(utterance, text, {
        translations: this.chains.recognizerMayTranslate && untouched ? run.value.translations : undefined,
        provider: run.provider.id,
      });
    });
  }

  submitText(id: string, channel: ChannelId, rawText: string, origin: TextOrigin = {}): void {
    if (this.closed) return;
    if (!this.admit(id, channel, 'mt')) return;

    // Typed text is taken as written. (The transcript clean-up removes bracketed annotations,
    // which is right for recognizer output and wrong for what a person typed.)
    const text = rawText.replace(/\s+/g, ' ').trim();
    if (!text) return this.emitDropped(id, channel, 'no_speech', 'empty text');
    if (text.length > LIMITS.maxTextChars) {
      this.emitError(
        id,
        channel,
        'mt',
        'bad_request',
        `text is longer than ${LIMITS.maxTextChars} characters`,
      );
      return;
    }

    const utterance = this.begin(id, channel, false, undefined, origin.lang);
    utterance.given = origin.translations;
    utterance.voice = origin.voice;
    this.transport.send({
      type: 'utterance.transcript',
      id,
      channel,
      lang: utterance.job.sourceLang,
      text,
      provider: origin.lang ? 'room' : 'keyboard',
      ms: 0,
    });
    this.onTextLane(utterance, () => this.translate(utterance, text, undefined));
  }

  // -------------------------------------------------------------------------------------
  // Stages
  // -------------------------------------------------------------------------------------

  private async translate(
    utterance: Utterance,
    text: string,
    fromRecognizer:
      { translations: Partial<Record<LangCode, string>> | undefined; provider: string } | undefined,
  ): Promise<void> {
    const { id, channel, job } = utterance;
    const speaker = channel === 'outgoing' ? 'me' : 'them';

    let translations: Partial<Record<LangCode, string>>;
    let provider: string;
    let ms = 0;

    const target = utterance.settings.targetLang;
    // A text can arrive in the very language it would be translated into: a colleague in the
    // room speaks the listener's language. Then only the caption languages are left to do.
    const inTarget = job.sourceLang === target;
    const first = job.targetLangs[0];
    const precomputed = fromRecognizer?.translations;
    // Made by the speaker's own app from the original: the same words for everyone in the
    // room, and no second request. They come from another computer, so they pass the check
    // every translator's answer passes; one that fails is translated here instead.
    const given: Partial<Record<LangCode, string>> = {};
    for (const lang of job.targetLangs) {
      const offered = utterance.given?.[lang];
      if (offered && !translationDefect(offered, lang, { text, lang: job.sourceLang })) given[lang] = offered;
    }
    if (first === undefined) {
      translations = {};
      provider = 'none';
    } else if (given[first]) {
      translations = given;
      provider = 'room';
    } else if (fromRecognizer && precomputed?.[inTarget ? first : target]) {
      // The recognizer was a multimodal model that already translated in the same call. A
      // caption language it left out is not worth a second request and a second of delay.
      translations = precomputed;
      provider = fromRecognizer.provider;
    } else {
      const startedAt = this.now();
      let run;
      try {
        run = await this.chains.mt.run(
          (mt, signal) => mt.translate({ ...job, history: this.memory.recent(), text, signal }),
          { signal: utterance.controller.signal, hedgeAfterMs: MT_HEDGE_MS },
        );
      } catch (error) {
        // Keep the source in memory even when translation failed: it is still context.
        this.memory.add({ speaker, lang: job.sourceLang, text });
        throw this.stageFailure('mt', error);
      }
      ms = this.now() - startedAt;
      if (run.value.skipped) {
        this.finish(utterance);
        this.emitDropped(id, channel, 'hallucination', 'nothing to translate');
        return;
      }
      translations = run.value.translations;
      provider = run.provider.id;
    }

    const translated = inTarget ? text : translations[target];
    if (!translated)
      throw new StageFailure('mt', 'provider_failed', 'translation is missing the target language');
    // A translation is spoken. What already is in the listener's language is not: they hear
    // it as it was said. A colleague's app knows better in both cases (see `utterance.text`).
    const spoken = (utterance.voice ?? !inTarget) ? translated : undefined;

    utterance.timings.mtMs = ms;
    utterance.translatedAt = this.now();
    this.memory.add({ speaker, lang: job.sourceLang, text });
    this.transport.send({ type: 'utterance.translation', id, channel, translations, provider, ms });
    // What I said goes to the colleagues in my room as it was understood here, with the
    // translations made anyway: their apps turn it into their owners' languages.
    if (channel === 'outgoing') {
      this.room?.say({
        id,
        lang: job.sourceLang,
        text,
        translations,
        callLang: utterance.settings.speak ? utterance.settings.targetLang : job.sourceLang,
      });
    }
    // Switched on deliberately for debugging, so it must be visible at the default log level.
    if (this.logTranscripts) this.logger.info({ id, channel, text, translations }, 'utterance translated');

    // Hand over to the speech lane and return, so the next utterance can be translated now.
    this.onSpeechLane(utterance, async () => {
      const waited = this.now() - (utterance.translatedAt ?? this.now());
      let notSpoken: 'late' | 'incomplete' | undefined;
      let spokenBy: 'live' | undefined;
      if (!utterance.settings.speak || spoken === undefined) {
        // Captions only.
      } else if (await this.spokenByLive(utterance)) {
        spokenBy = 'live';
      } else if (waited > MAX_SPEECH_DELAY_MS) {
        notSpoken = 'late';
        this.logger.warn({ id, channel, waitedMs: waited }, 'speech skipped: the voice fell too far behind');
      } else if (!(await this.speak(utterance, spoken))) {
        notSpoken = 'incomplete';
      }
      this.finish(utterance);
      const timings: UtteranceTimings = { ...utterance.timings, totalMs: this.now() - utterance.receivedAt };
      // The browser has to know: on the outgoing channel the user would otherwise believe
      // that the other side heard the sentence.
      this.transport.send({
        type: 'utterance.done',
        id,
        channel,
        timings,
        ...(notSpoken ? { notSpoken } : {}),
        ...(spokenBy ? { spokenBy } : {}),
      });
      this.logger.debug({ id, channel, ...timings }, 'utterance done');
    });
  }

  /**
   * Synthesize and send the speech of one translation. Returns false when some of it could
   * not be handed to the browser: the caption is complete, but what was heard is not. The
   * remaining chunks are still sent (the browser plays whatever arrives, in order), so that a
   * short stall costs a gap in the sentence, not its whole end.
   */
  private async speak(utterance: Utterance, text: string): Promise<boolean> {
    const { id, channel, settings } = utterance;
    const lang = settings.targetLang;
    // A chunk without a letter or a digit ("…", "—") gives a voice nothing to say; the
    // services answer it with an error, which would rest the provider for no reason.
    const chunks = splitForSpeech(text, lang).filter((chunk) => /[\p{L}\p{N}]/u.test(chunk));
    if (chunks.length === 0) return true;
    let delivered = true;

    const rate = effectiveSpeechRate(settings.speechRate, this.currentLag(channel));
    const voice = settings.voice === 'auto' ? undefined : settings.voice;
    const startedAt = this.now();

    // Its own switch, so that the request made ahead for the next chunk can be stopped when
    // this utterance fails, without touching anything else.
    const speaking = new AbortController();
    const signal = AbortSignal.any([utterance.controller.signal, speaking.signal]);

    const synthesize = (chunk: string) => {
      const pending = this.chains.tts.run(
        (tts, attempt) => tts.synthesize({ text: chunk, lang, voice, rate, signal: attempt }),
        {
          signal,
          filter: (tts) => tts.supportsLanguage(lang),
          hedgeAfterMs: TTS_HEDGE_MS,
          // The caption is already on screen: better no voice now than a voice much later.
          impatient: true,
        },
      );
      pending.catch(() => undefined);
      return pending;
    };

    // Look-ahead of one: chunk i+1 is synthesized while chunk i is delivered and played.
    let next: ReturnType<typeof synthesize> | undefined = synthesize(chunks[0] as string);
    for (let index = 0; index < chunks.length; index++) {
      const current = next;
      if (!current) break;
      const upcoming = chunks[index + 1];
      next = upcoming === undefined ? undefined : synthesize(upcoming);

      let run;
      try {
        run = await current;
      } catch (error) {
        speaking.abort();
        throw this.stageFailure('tts', error);
      }
      if (this.closed) return delivered;
      if (index === 0) utterance.timings.ttsFirstChunkMs = this.now() - startedAt;
      const sent = this.transport.sendBinary(
        encodeBinaryFrame(
          {
            type: 'utterance.speech',
            id,
            channel,
            lang,
            index,
            last: index === chunks.length - 1,
            mime: run.value.mime,
            text: chunks[index] as string,
            provider: run.provider.id,
            voice: run.value.voice,
          },
          run.value.audio,
        ),
      );
      if (!sent) {
        delivered = false;
        this.logger.warn({ id, channel, index, of: chunks.length }, 'a chunk of speech was not delivered');
      }
    }
    utterance.timings.ttsMs = this.now() - startedAt;
    return delivered;
  }

  // -------------------------------------------------------------------------------------
  // Plumbing
  // -------------------------------------------------------------------------------------

  /** Common admission checks. Returns false (after reporting) when the utterance is rejected. */
  private admit(id: string, channel: ChannelId, stage: PipelineStage): boolean {
    if (!ID_PATTERN.test(id)) {
      this.transport.send({ type: 'error', code: 'protocol', message: 'invalid utterance id', fatal: false });
      return false;
    }
    if (this.inFlight.has(id)) {
      this.emitError(id, channel, stage, 'bad_request', 'duplicate utterance id');
      return false;
    }
    let working = 0;
    for (const utterance of this.inFlight.values()) if (utterance.translatedAt === undefined) working += 1;
    if (working >= MAX_IN_FLIGHT) {
      this.emitError(id, channel, stage, 'rate_limited', 'too many utterances are still being processed');
      return false;
    }
    return true;
  }

  /** How much translated speech the browser still has queued for `channel`, as far as we know. */
  private currentLag(channel: ChannelId): number {
    const report = this.playbackLag[channel];
    return this.now() - report.at <= LAG_REPORT_MAX_AGE_MS ? report.ms : 0;
  }

  /** `sourceLang`: the language of a text that is not in the channel's own (see `TextOrigin`). */
  private begin(
    id: string,
    channel: ChannelId,
    fragment: boolean,
    audioMs: number | undefined,
    sourceLang?: LangCode,
  ): Utterance {
    const settings = this.settings.channels[channel];
    const utterance: Utterance = {
      id,
      channel,
      settings,
      job: {
        sourceLang: sourceLang ?? settings.sourceLang,
        targetLangs: translationTargets(this.settings, channel, sourceLang),
        formality: this.settings.formality,
        glossary: this.settings.glossary,
        meetingContext: this.settings.meetingContext,
        fragment,
      },
      controller: new AbortController(),
      receivedAt: this.now(),
      audioMs,
      translatedAt: undefined,
      timings: {},
    };
    this.inFlight.set(id, utterance);
    // The voice is needed in about a second: time enough to open its connection now.
    this.prepareVoice(settings);
    return utterance;
  }

  private finish(utterance: Utterance): void {
    this.inFlight.delete(utterance.id);
  }

  private onTextLane(utterance: Utterance, task: () => Promise<void>): void {
    const lane = this.textLane[utterance.channel].then(() => this.guard(utterance, task));
    this.textLane[utterance.channel] = lane;
  }

  private onSpeechLane(utterance: Utterance, task: () => Promise<void>): void {
    const lane = this.speechLane[utterance.channel].then(() => this.guard(utterance, task));
    this.speechLane[utterance.channel] = lane;
  }

  /** Run a lane task; convert every failure into exactly one event. Never rejects. */
  private async guard(utterance: Utterance, task: () => Promise<void>): Promise<void> {
    if (this.closed) return;
    try {
      if (utterance.controller.signal.aborted) throw new AbortedError();
      await task();
    } catch (error) {
      this.finish(utterance);
      if (this.closed) return;
      const { id, channel } = utterance;
      if (error instanceof AbortedError || utterance.controller.signal.aborted) {
        this.emitDropped(id, channel, 'cancelled');
      } else if (error instanceof StageFailure) {
        this.emitError(id, channel, error.stage, error.code, error.message);
      } else {
        this.logger.error({ id, channel, err: error }, 'unexpected pipeline failure');
        this.emitError(id, channel, 'mt', 'internal', 'internal error');
      }
    }
  }

  private stageFailure(stage: PipelineStage, error: unknown): Error {
    if (error instanceof AbortedError) return error;
    if (error instanceof StageFailure) return error;
    return new StageFailure(stage, errorCodeOf(error), errorMessageOf(error));
  }

  private emitDropped(id: string, channel: ChannelId, reason: DropReason, detail?: string): void {
    this.transport.send({ type: 'utterance.dropped', id, channel, reason, detail });
  }

  private emitError(
    id: string,
    channel: ChannelId,
    stage: PipelineStage,
    code: ErrorCode,
    message: string,
  ): void {
    this.logger.warn({ id, channel, stage, code, message }, 'utterance failed');
    this.transport.send({ type: 'utterance.error', id, channel, stage, code, message });
  }
}
