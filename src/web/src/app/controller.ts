import {
  API,
  SPEECH_CHECK_MAX_SECONDS,
  SPEECH_CHECK_SENTENCES,
  type DiagnosticsReport,
  type KeysResponse,
  type SpeechCheckReport,
  type SpeechCheckRequest,
} from '../../../shared/api';
import { speakerAdvice, type AudioAppList } from '../../../shared/desktop';
import { LANGUAGES, type LangCode } from '../../../shared/languages';
import {
  floatToPcm16,
  LIMITS,
  UTTERANCE_SAMPLE_RATE,
  type AudioUtteranceHeader,
  type LiveSpeechHeader,
  type LiveState,
  type ServerMessage,
  type SpeechChunkHeader,
} from '../../../shared/protocol';
import type { RoomSaying } from '../../../shared/room';
import { engineOf, followsOriginal, type ChannelId } from '../../../shared/settings';
import { openAppAudio } from '../audio/appSource';
import { cancelBrowserSpeech, primeBrowserVoices, speakWithBrowser } from '../audio/browserTts';
import { CaptureChannel } from '../audio/capture';
import { decodeToMono } from '../audio/decode';
import { findDevice, isVirtualDevice, listDevices, playsOnName } from '../audio/devices';
import { LiveFeeder } from '../audio/liveFeeder';
import { OutputBus } from '../audio/output';
import { segmenterOptions, type Segment } from '../audio/segmenter';
import {
  describeSourceError,
  openDisplayAudio,
  openInputDevice,
  openMicrophone,
  stopStream,
  type OpenedSource,
  type SourceKind,
} from '../audio/sources';
import { desktop } from '../desktop';
import { ApiError, apiBytes, apiGet, apiSend, getAccessToken, pcmToBase64 } from '../net/api';
import { ServerConnection } from '../net/connection';
import {
  addEntry,
  appendLiveCaption,
  clearTranscript,
  cableWasAdopted,
  dismissNotice,
  mergeDeep,
  patchChannel,
  patchEntry,
  pushNotice,
  removeEntry,
  sanitizeLocalSettings,
  rememberCableAdopted,
  saveSettings,
  transcriptForExport,
  useAppStore,
} from '../state/store';
import type {
  AppController,
  ConnectionState,
  DeepPartial,
  DeviceState,
  LocalSettings,
  TranscriptEntry,
  TranscriptExportFormat,
} from '../state/types';
import { downloadTranscript } from './transcript';

/**
 * The engine behind the UI: owns the audio devices, the server connection and every
 * write to the store. The React components only read the store and call these methods.
 */

type BusId = 'outgoing' | 'incoming' | 'monitor';

const CHANNELS = ['outgoing', 'incoming'] as const;

/**
 * After translated speech stops, wait this long before listening again. A bus counts as
 * playing until the last sample has left its device, so this has to cover what follows: the
 * room dying down and the way back in through the capture device and the speech detector
 * (50 to 150 ms on Bluetooth). It is the whole margin: the speech is played without the
 * second of silence it is delivered with, and 160 ms of echo would pass for an utterance.
 */
const ECHO_TAIL_MS = 600;

/**
 * How long the call's sound stays unheard after a colleague in the room has stopped being
 * heard in it. Their app says when they stop; the call delivers their voice later than that,
 * by the delay of the call itself.
 */
const ROOM_TAIL_MS = 1_200;

const NOT_INTERPRETING = 'Not connected to the server, so speech is not being interpreted right now.';

/**
 * What of a channel's audio the live engine gets besides the speech itself: the lead-in holds
 * the onset of the first word, and the model says the end of a sentence only once it has
 * heard silence after it (measured: one to two seconds).
 */
const LIVE_LEAD_MS = 320;
const LIVE_TAIL_MS = 2_500;
/** Length of the pieces the audio is streamed in. */
const LIVE_BATCH_MS = 100;
/** Running words older than this belong to what was said before, not to what is said now. */
const LIVE_LINE_STALE_MS = 4_000;
/** Speech after this much quiet is a new stretch of speech, with a lag of its own. */
const LIVE_STRETCH_QUIET_MS = 1_000;

const LIVE_NEEDS_OWN_AUDIO_LEFT_OUT =
  "Live needs a capture that leaves out Tarjuman's own voice. Share the browser tab of the call, " +
  'or use a second virtual cable; until then each sentence is interpreted after it ends.';
const LIVE_NOT_ON_SERVER = 'This server has no live engine, so each sentence is interpreted after it ends.';
const LIVE_NOT_NOW =
  'Live interpretation is not available right now, so each sentence is interpreted after it ends.';

const TEST_PHRASES: Record<LangCode, string> = {
  de: 'Dies ist ein Test. Wenn Sie das hören, funktioniert die Übersetzung.',
  ur: 'یہ ایک ٹیسٹ ہے۔ اگر آپ یہ سن رہے ہیں تو ترجمہ کام کر رہا ہے۔',
  en: 'This is a test. If you can hear this, the translation works.',
};

const STAGE_LABEL = { stt: 'Speech recognition', mt: 'Translation', tts: 'Voice' } as const;

/** A capture gate: while closed, the channel's input is treated as silence. */
interface Gate {
  closed: boolean;
  /** Our own translated speech was audible at some point while the gate was closed. */
  echo: boolean;
  /** How long the input stays ignored after reopening, where that is more than the echo's tail. */
  tailMs: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class Controller implements AppController {
  private initialized = false;
  private readonly connection: ServerConnection;
  private readonly buses: Record<BusId, OutputBus>;
  private readonly captures: Record<ChannelId, CaptureChannel>;
  private readonly sources: Record<ChannelId, OpenedSource | null> = { outgoing: null, incoming: null };
  private readonly busPlaying: Record<BusId, boolean> = { outgoing: false, incoming: false, monitor: false };
  private readonly busBlocked: Record<BusId, boolean> = { outgoing: false, incoming: false, monitor: false };
  /** Device changes per channel run one after the other (see applySink). */
  private readonly sinkQueue: Record<ChannelId, Promise<void>> = {
    outgoing: Promise.resolve(),
    incoming: Promise.resolve(),
  };
  private readonly gates: Record<ChannelId, Gate> = {
    outgoing: { closed: false, echo: false, tailMs: 0 },
    incoming: { closed: false, echo: false, tailMs: 0 },
  };
  /** The person asked to be in a room: it is joined again when the connection comes back. */
  private wantsRoom = false;
  /** What the room was last told about this person, so that it is told once. */
  private roomPresence = { active: false, audible: false };
  /** Utterances sent to the server that have not finished yet. */
  private readonly open = new Map<string, ChannelId>();
  /** Speech chunks received per utterance (decides whether the browser-voice fallback applies). */
  private readonly chunkCounts = new Map<string, number>();
  /** Utterances whose final speech chunk has arrived. */
  private readonly voiceComplete = new Set<string>();
  /** Utterances the user skipped: any speech that still arrives for them is not played. */
  private readonly skipped = new Set<string>();
  /** Notices that describe the missing connection; they stop being true when it is back. */
  private readonly connectionNotices = new Set<string>();
  /** The settings each running capture was opened with, to notice when they no longer match. */
  private readonly openedWith: Record<ChannelId, string | null> = { outgoing: null, incoming: null };
  /** Decides, per channel, which of its audio is streamed to the live engine. */
  private readonly feeders: Record<ChannelId, LiveFeeder>;
  /**
   * Channels the server has been asked to interpret live on this connection: their audio is
   * streamed. Whether it does is the server's to say (see liveStates).
   */
  private readonly liveOpen: Record<ChannelId, boolean> = { outgoing: false, incoming: false };
  /**
   * The utterance of each channel that was sent ahead of its end and is neither confirmed nor
   * withdrawn yet, by id.
   */
  private readonly ahead: Record<ChannelId, string | null> = { outgoing: null, incoming: null };
  /** What the server last said its live engine is doing for each channel. */
  private readonly liveStates: Record<ChannelId, { state: LiveState; detail: string | null }> = {
    outgoing: { state: 'off', detail: null },
    incoming: { state: 'off', detail: null },
  };
  /** Epoch ms of the live engine's latest words per channel. */
  private readonly lastCaptionAt: Record<ChannelId, number> = { outgoing: 0, incoming: 0 };
  /** Epoch ms since which nobody has spoken on a channel. */
  private readonly quietSince: Record<ChannelId, number> = { outgoing: 0, incoming: 0 };
  /**
   * Epoch ms at which a stretch of speech began whose live voice has not been heard yet; the
   * lag is measured from here. Null when there is nothing to measure.
   */
  private readonly lagFrom: Record<ChannelId, number | null> = { outgoing: null, incoming: null };
  /** The virtual cable the user was last warned about as a microphone, so it is said once. */
  private warnedMicrophone: string | null = null;
  /** The volume the calling program was last told to keep, so that it is told once. */
  private programLevel: number | null = null;
  /** The notice that a calling app plays only where the translation plays, while it is true. */
  private outputNotice: string | null = null;
  /** The browser's own voice (the fallback) is talking on the default speakers. */
  private browserSpeaking = false;
  private pttHeld = false;
  private idCounter = 0;
  private hintedAboutKeys = false;

  constructor() {
    this.connection = new ServerConnection({
      onState: (state) => this.onConnectionState(state),
      onMessage: (message) => this.onMessage(message),
      onSpeech: (header, audio) => this.onSpeech(header, audio),
      onLiveSpeech: (header, pcm) => this.onLiveSpeech(header, pcm),
      getSettings: () => this.settings.session,
    });

    const bus = (id: BusId) =>
      new OutputBus({
        onState: ({ playing, queueMs }) => {
          if (id !== 'monitor') patchChannel(id, { playing, queueMs });
          if (this.busPlaying[id] !== playing) {
            this.busPlaying[id] = playing;
            this.updateGates();
          }
        },
        onBlocked: (blocked) => this.onBusBlocked(id, blocked),
        onUtteranceStart: (utteranceId, atEpochMs) => {
          if (id === 'monitor') return;
          patchEntry(utteranceId, (entry) => ({
            spokenBy: 'sentence',
            ...(entry.latencyMs === null
              ? { latencyMs: Math.max(0, Math.round(atEpochMs - entry.createdAt)) }
              : {}),
          }));
        },
        onStreamStart: (atEpochMs) => {
          if (id === 'monitor') return;
          const from = this.lagFrom[id];
          if (from === null) return;
          // The first voice of this stretch of speech: one number per stretch.
          this.lagFrom[id] = null;
          patchChannel(id, { liveLagMs: Math.max(0, Math.round(atEpochMs - from)) });
        },
      });
    this.buses = { outgoing: bus('outgoing'), incoming: bus('incoming'), monitor: bus('monitor') };

    const capture = (channel: ChannelId) =>
      new CaptureChannel(
        {
          onSegment: (segment, reportedAt) => {
            // The speaker stopped before the pause that ended the utterance, not after it.
            // (After a forced split nobody stopped.)
            if (!segment.forcedSplit) this.quietSince[channel] = reportedAt - segment.trailingSilenceMs;
            this.sendUtterance(channel, segment, reportedAt);
          },
          onAhead: (segment, reportedAt) => this.sendAhead(channel, segment, reportedAt),
          onAheadWithdrawn: () => this.withdrawAhead(channel),
          onSpeaking: (speaking) => {
            patchChannel(channel, { speaking });
            // My own voice in the call: the colleagues' apps must know while it is heard.
            if (channel === 'outgoing') this.tellRoom();
            if (!speaking) {
              this.quietSince[channel] = Date.now();
              return;
            }
            // The utterance follows in about a second; the server prepares for it meanwhile.
            // Without a connection the hint is simply not sent.
            this.connection.sendJson({ type: 'speech.start', channel });
            this.onSpeechStart(channel);
          },
          onLevel: (level) => patchChannel(channel, { level }),
          onFrame: (samples, speaking, ignored) => {
            if (this.liveOpen[channel]) this.feeders[channel].push(samples, speaking, ignored);
          },
        },
        segmenterOptions(this.settings.vadSensitivity, this.settings.pauseMs),
      );
    this.captures = { outgoing: capture('outgoing'), incoming: capture('incoming') };

    const feeder = (channel: ChannelId) =>
      new LiveFeeder({
        sampleRate: UTTERANCE_SAMPLE_RATE,
        leadMs: LIVE_LEAD_MS,
        tailMs: LIVE_TAIL_MS,
        batchMs: LIVE_BATCH_MS,
        // Sent whatever the server's live engine is doing: what to do with it is its decision.
        send: (pcm, speech) => void this.connection.sendLiveAudio(channel, pcm, speech),
      });
    this.feeders = { outgoing: feeder('outgoing'), incoming: feeder('incoming') };
  }

  private get settings(): LocalSettings {
    return useAppStore.getState().settings;
  }

  // -------------------------------------------------------------------------------------
  // Start-up
  // -------------------------------------------------------------------------------------

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    getAccessToken();

    const s = this.settings;
    this.buses.outgoing.setVolume(s.outgoing.volume);
    this.buses.incoming.setVolume(s.incoming.volume);
    this.buses.monitor.setVolume(s.outgoing.monitorGain);
    this.buses.incoming.setDucking(s.incoming.duckOriginal);
    void this.applySink('outgoing');
    void this.applySink('incoming');

    primeBrowserVoices();
    this.connection.connect();
    navigator.mediaDevices?.addEventListener?.('devicechange', () => void this.onDevicesChanged());
    this.tellDesktop();
    await this.refreshDevices();
  }

  /** The desktop app's window follows the page: its frame, and whether closing it asks first. */
  private tellDesktop(): void {
    const app = desktop();
    if (!app) return;
    const { channels } = useAppStore.getState();
    app.setBusy(
      CHANNELS.some(
        (channel) => channels[channel].capture !== 'idle' && channels[channel].capture !== 'error',
      ),
    );
    app.setTheme(this.settings.ui.theme === 'light' ? 'light' : 'dark');
  }

  /**
   * The desktop app does not take over the settings of the browser version, and the one that
   * silently decides whether the other side hears anything is where the translated voice
   * goes. The first time a virtual cable is seen while nothing was chosen (at the first
   * start, or after the cable was installed and the computer restarted), that is where. Once
   * only: someone who then chooses the system default keeps it.
   */
  private adoptVirtualCable(): void {
    if (!desktop() || cableWasAdopted() || this.settings.outgoing.sinkId !== '') return;
    const cables = useAppStore.getState().devices.outputs.filter((device) => device.virtual);
    // VB-CABLE shows its one cable twice ("CABLE Input" and "CABLE In 16ch"): the plain one.
    const cable = cables.find((device) => /cable input/i.test(device.label)) ?? cables[0];
    if (!cable) return;
    rememberCableAdopted();
    this.updateSettings({ outgoing: { sinkId: cable.deviceId } });
    pushNotice(
      'info',
      `Your translated voice goes to ${cable.label}. In your calling app, choose the cable's other end ` +
        '("CABLE Output") as the microphone.',
    );
  }

  // -------------------------------------------------------------------------------------
  // Server events
  // -------------------------------------------------------------------------------------

  private onConnectionState(connection: ConnectionState): void {
    useAppStore.setState({ connection });
    // What was sent ahead went to a session that is gone, or was never sent: the utterance
    // it belongs to is sent whole when it ends.
    this.ahead.outgoing = this.ahead.incoming = null;
    if (connection !== 'connected') {
      // The room is held by the server's side of this connection, and went with it.
      this.roomPresence = { active: false, audible: false };
      useAppStore.setState({
        room: {
          state: this.wantsRoom ? 'connecting' : 'off',
          code: null,
          you: null,
          members: [],
          detail: null,
        },
      });
      this.failOpenUtterances();
      // The live sessions went with the connection; `session.ready` asks for them again.
      for (const channel of CHANNELS) {
        if (this.liveOpen[channel]) this.endLive(channel);
        this.syncLive(channel);
      }
      return;
    }
    // Notices stay until dismissed, and these would now claim the opposite of what is true.
    for (const id of this.connectionNotices) dismissNotice(id);
    this.connectionNotices.clear();
  }

  private onMessage(message: ServerMessage): void {
    switch (message.type) {
      case 'session.ready':
        useAppStore.setState({ server: message.info, providers: message.info.providers });
        for (const channel of CHANNELS) this.syncLive(channel);
        // The room went with the connection; the person still wants to be in it.
        if (this.wantsRoom) this.joinRoom();
        return;

      case 'live.state':
        this.liveStates[message.channel] = { state: message.state, detail: message.detail ?? null };
        this.syncLive(message.channel);
        return;

      case 'live.caption':
        // Words that arrive after the channel was closed belong to nothing on screen.
        if (!this.liveOpen[message.channel]) return;
        this.lastCaptionAt[message.channel] = Date.now();
        appendLiveCaption(message.channel, message.kind, message.text);
        return;

      case 'providers.status':
        useAppStore.setState({ providers: message.providers });
        return;

      case 'room.state':
        useAppStore.setState({
          room: {
            state: message.state,
            code: message.code,
            you: message.you,
            members: message.members,
            detail: message.detail ?? null,
          },
        });
        // A room that was just joined (again) does not know yet whether I am in the call.
        if (message.state !== 'joined') this.roomPresence = { active: false, audible: false };
        this.tellRoom();
        this.updateGates();
        return;

      case 'room.said':
        this.hearFromRoom(message.name, message.saying);
        return;

      case 'utterance.transcript':
        patchEntry(message.id, (entry) => ({
          // The language it turned out to be in, which for a colleague's sentence is theirs.
          sourceLang: message.lang,
          sourceText: message.text,
          status: entry.status === 'transcribing' ? 'translating' : entry.status,
          providers: { ...entry.providers, stt: message.provider },
        }));
        return;

      case 'utterance.translation': {
        const speaks = this.settings.session.channels[message.channel].speak;
        patchEntry(message.id, (entry) => ({
          translations: message.translations,
          status: speaks ? 'speaking' : entry.status,
          providers: { ...entry.providers, mt: message.provider },
          // Once: a later message must not move the clock.
          ...(entry.textMs === null ? { textMs: Math.max(0, Math.round(Date.now() - entry.createdAt)) } : {}),
        }));
        return;
      }

      case 'utterance.done':
        patchEntry(message.id, {
          status: 'done',
          timings: message.timings,
          ...(message.spokenBy === 'live' ? { spokenBy: 'live' as const } : {}),
          // Said plainly: on my own channel I would otherwise assume the other side heard it.
          ...(message.notSpoken === 'late'
            ? { error: 'Shown but not spoken: the voice had fallen too far behind.' }
            : message.notSpoken === 'incomplete'
              ? { error: 'Only partly spoken: some of the voice could not be delivered to this browser.' }
              : {}),
        });
        this.settle(message.id);
        return;

      case 'utterance.dropped': {
        const entry = useAppStore.getState().transcript.find((e) => e.id === message.id);
        if (message.reason === 'cancelled') {
          // Skipped by the user: what was already understood stays on screen, the rest goes.
          if (entry?.sourceText) patchEntry(message.id, { status: 'done' });
          else removeEntry(message.id);
        } else if (message.reason === 'duplicate') {
          // The call's copy of a sentence that is already there, from its speaker's own app.
          removeEntry(message.id);
        } else if (entry?.sourceText && !entry.typed) {
          // A rejected transcript stays visible, muted; noise that never produced a word disappears.
          patchEntry(message.id, { status: 'dropped', dropReason: message.reason });
        } else {
          removeEntry(message.id);
        }
        this.settle(message.id);
        return;
      }

      case 'utterance.error':
        this.onUtteranceError(message);
        this.settle(message.id);
        return;

      case 'error':
        pushNotice(
          'error',
          message.code === 'unauthorized'
            ? `The server refused this browser: ${message.message}. Open the link that includes the access token.`
            : message.message,
        );
        return;

      case 'pong':
        return;
    }
  }

  private onUtteranceError(message: Extract<ServerMessage, { type: 'utterance.error' }>): void {
    if (message.stage === 'tts') {
      // The translation is on screen; only the voice is missing.
      patchEntry(message.id, { status: 'done', error: `Voice unavailable: ${message.message}` });
      this.fallbackVoice(message.id);
      return;
    }
    const hint =
      message.code === 'unconfigured'
        ? ' Add a free API key in Settings.'
        : message.code === 'rate_limited'
          ? ' The free-tier limit was reached; try again in a moment.'
          : '';
    patchEntry(message.id, {
      status: 'error',
      error: `${STAGE_LABEL[message.stage]} failed: ${message.message}${hint}`,
    });
    if (message.code === 'unconfigured' && !this.hintedAboutKeys) {
      this.hintedAboutKeys = true;
      pushNotice(
        'warning',
        `${STAGE_LABEL[message.stage]} has no provider yet. Open Settings and add a free API key.`,
      );
    }
  }

  /** Speak a translation with the browser's own voice when the server produced no audio at all. */
  private fallbackVoice(id: string): void {
    if (!this.settings.browserTtsFallback || (this.chunkCounts.get(id) ?? 0) > 0) return;
    const entry = useAppStore.getState().transcript.find((e) => e.id === id);
    const text = entry?.translations[entry.targetLang];
    if (!entry || !text) return;
    // The browser voice always plays on the default speakers. That is right for what I hear,
    // but it would not reach the other side, so do not pretend it does.
    if (entry.channel === 'outgoing' && this.sinkIsVirtual('outgoing')) return;
    const rate = this.settings.session.channels[entry.channel].speechRate;
    speakWithBrowser(text, LANGUAGES[entry.targetLang].locale, rate, (speaking) => {
      // The browser's voice comes out of the loudspeakers like any other translated speech,
      // so it takes part in the echo guard.
      this.browserSpeaking = speaking;
      this.updateGates();
    });
  }

  private onSpeech(header: SpeechChunkHeader, audio: Uint8Array): void {
    if (this.skipped.has(header.id)) return;
    this.chunkCounts.set(header.id, (this.chunkCounts.get(header.id) ?? 0) + 1);
    if (header.last && this.open.has(header.id)) this.voiceComplete.add(header.id);
    patchEntry(header.id, (entry) => ({
      status: entry.status === 'done' ? 'done' : 'speaking',
      providers: { ...entry.providers, tts: header.provider },
    }));
    const item = { utteranceId: header.id, index: header.index, bytes: audio };
    this.buses[header.channel].enqueue(item);
    if (header.channel === 'outgoing' && this.settings.outgoing.monitorGain > 0) {
      this.buses.monitor.enqueue(item);
    }
  }

  /** The next piece of the live engine's voice. */
  private onLiveSpeech(header: LiveSpeechHeader, pcm: Int16Array): void {
    const { channel } = header;
    // The voice of this channel is switched off; its running words are still shown.
    if (!this.settings.session.channels[channel].speak) return;
    this.buses[channel].streamPcm(pcm, header.sampleRate);
    if (channel === 'outgoing' && this.settings.outgoing.monitorGain > 0) {
      this.buses.monitor.streamPcm(pcm, header.sampleRate);
    }
  }

  // -------------------------------------------------------------------------------------
  // The live engine
  // -------------------------------------------------------------------------------------

  /**
   * Bring a channel's live interpretation in line with what is true now: ask the server for
   * it when the channel has come to qualify, give it back when it no longer does, and say in
   * the store what is going on. Called whenever something it depends on has changed.
   *
   * A channel qualifies when live was chosen for it, the server has a live engine, its capture
   * runs, and that capture cannot contain what this page plays: the model would otherwise
   * hear its own voice and translate it back, without end.
   */
  private syncLive(channel: ChannelId): void {
    const server = useAppStore.getState().server;
    const wanted = engineOf(this.settings.session.channels[channel]) === 'live';
    const source = this.sources[channel];
    const onServer = server?.live.available === true;
    const qualifies = wanted && onServer && source !== null && source.excludesOwnAudio;

    if (qualifies && !this.liveOpen[channel]) {
      // Without a connection there is nobody to ask; `session.ready` leads back here.
      if (this.connection.sendJson({ type: 'live.open', channel })) {
        this.liveOpen[channel] = true;
        this.liveStates[channel] = { state: 'connecting', detail: null };
      }
    } else if (!qualifies && this.liveOpen[channel]) {
      this.connection.sendJson({ type: 'live.close', channel });
      this.endLive(channel);
    }

    const open = this.liveOpen[channel];
    const { state, detail } = this.liveStates[channel];
    let note: string | null = null;
    if (wanted && server && !onServer) note = server.live.detail ?? LIVE_NOT_ON_SERVER;
    else if (wanted && source && !source.excludesOwnAudio) note = LIVE_NEEDS_OWN_AUDIO_LEFT_OUT;
    else if (open && state === 'unavailable') note = detail ?? LIVE_NOT_NOW;
    patchChannel(channel, { live: open ? state : 'off', liveNote: note });
  }

  /** A channel is no longer interpreted live: forget what belonged to its session. */
  private endLive(channel: ChannelId): void {
    this.liveOpen[channel] = false;
    this.liveStates[channel] = { state: 'off', detail: null };
    this.feeders[channel].reset();
    this.lagFrom[channel] = null;
    patchChannel(channel, { liveSource: '', liveTarget: '', liveLagMs: null });
  }

  /** Somebody has started to speak on a channel. */
  private onSpeechStart(channel: ChannelId): void {
    if (!this.liveOpen[channel]) return;
    const now = Date.now();
    if (now - this.lastCaptionAt[channel] > LIVE_LINE_STALE_MS) {
      patchChannel(channel, { liveSource: '', liveTarget: '' });
    }
    if (now - this.quietSince[channel] >= LIVE_STRETCH_QUIET_MS) {
      // While a voice is still talking on this channel (the end of what was said before), the
      // next voice to start would not be the answer to this speech: nothing to measure.
      this.lagFrom[channel] = this.busPlaying[channel] ? null : now;
    }
  }

  /**
   * Chrome's "default" microphone can turn out to be the virtual cable the translation is
   * played into: then Tarjuman interprets its own voice and never hears the user. Nothing
   * fails, so it has to be said.
   */
  private checkMicrophone(source: OpenedSource): void {
    const label = source.stream.getAudioTracks()[0]?.label ?? '';
    if (!isVirtualDevice(label)) {
      this.warnedMicrophone = null;
      patchChannel('outgoing', { captureWarning: null });
      return;
    }
    const warning =
      `The microphone is a virtual cable (${label}), so Tarjuman hears its own translation instead ` +
      'of you. Choose your real microphone under You speak, Devices and voice.';
    patchChannel('outgoing', { captureWarning: warning });
    if (this.warnedMicrophone === label) return;
    this.warnedMicrophone = label;
    pushNotice('warning', warning);
  }

  private settle(id: string): void {
    const channel = this.open.get(id);
    this.chunkCounts.delete(id);
    this.voiceComplete.delete(id);
    this.skipped.delete(id);
    if (!channel) return;
    this.open.delete(id);
    this.syncPending(channel);
  }

  private syncPending(channel: ChannelId): void {
    let pending = 0;
    for (const openChannel of this.open.values()) if (openChannel === channel) pending += 1;
    patchChannel(channel, { pending });
  }

  /**
   * The connection is gone, and with it every utterance the server was still working on.
   * Each entry says how far it got: a translation that is on screen was delivered, whatever
   * became of its voice; only what was never translated has failed.
   */
  private failOpenUtterances(): void {
    if (this.open.size === 0) return;
    for (const id of this.open.keys()) {
      const voiceComplete = this.voiceComplete.has(id);
      patchEntry(id, (entry) => {
        if (entry.status === 'done' || entry.status === 'dropped') return {};
        if (!Object.values(entry.translations).some(Boolean)) {
          return {
            status: 'error',
            error: 'The connection to the server was lost before this was interpreted.',
          };
        }
        const speaks = this.settings.session.channels[entry.channel].speak;
        return {
          status: 'done',
          error:
            speaks && !voiceComplete
              ? 'The connection to the server was lost before all of this was spoken.'
              : entry.error,
        };
      });
    }
    this.open.clear();
    this.chunkCounts.clear();
    this.voiceComplete.clear();
    this.skipped.clear();
    this.syncPending('outgoing');
    this.syncPending('incoming');
  }

  // -------------------------------------------------------------------------------------
  // Sending utterances
  // -------------------------------------------------------------------------------------

  private newId(): string {
    this.idCounter += 1;
    return `u${Date.now().toString(36)}_${this.idCounter.toString(36)}`;
  }

  private newEntry(id: string, channel: ChannelId, fields: Partial<TranscriptEntry>): TranscriptEntry {
    const ch = this.settings.session.channels[channel];
    return {
      id,
      channel,
      createdAt: Date.now(),
      typed: false,
      status: 'transcribing',
      speaker: null,
      sourceLang: ch.sourceLang,
      targetLang: ch.targetLang,
      sourceText: null,
      translations: {},
      audioMs: 0,
      latencyMs: null,
      textMs: null,
      timings: null,
      providers: {},
      dropReason: null,
      error: null,
      spokenBy: null,
      ...fields,
    };
  }

  /** The header of `segment`, whose speech ended `trailingSilenceMs` before it was reported. */
  private audioHeader(
    id: string,
    channel: ChannelId,
    segment: Segment,
    reportedAt: number,
  ): AudioUtteranceHeader {
    return {
      type: 'utterance.audio',
      id,
      channel,
      sampleRate: UTTERANCE_SAMPLE_RATE,
      durationMs: segment.durationMs,
      // The utterance is reported once a pause has passed; the speaker stopped that much
      // earlier, and that is the moment the listener's wait is measured from.
      endedAt: reportedAt - segment.trailingSilenceMs,
      forcedSplit: segment.forcedSplit,
      playbackLagMs: Math.min(LIMITS.maxPlaybackLagMs, this.buses[channel].queueMs),
    };
  }

  /**
   * The utterance so far, at its first short pause: the server starts recognizing it while
   * the pause that ends an utterance is still running. Nothing is shown for it yet; it may
   * turn out to be half a sentence.
   */
  private sendAhead(channel: ChannelId, segment: Segment, reportedAt: number): void {
    this.withdrawAhead(channel);
    if (!this.connection.connected) return;
    const id = this.newId();
    const header = { ...this.audioHeader(id, channel, segment, reportedAt), early: true };
    if (this.connection.sendAudio(header, floatToPcm16(segment.samples))) this.ahead[channel] = id;
  }

  /** The speaker went on: what was sent ahead is not the utterance. */
  private withdrawAhead(channel: ChannelId): void {
    const id = this.ahead[channel];
    if (id === null) return;
    this.ahead[channel] = null;
    this.connection.sendJson({ type: 'utterance.cancel', id });
  }

  private sendUtterance(channel: ChannelId, segment: Segment, reportedAt: number): void {
    if (!this.connection.connected) {
      this.ahead[channel] = null;
      this.connectionNotices.add(pushNotice('warning', NOT_INTERPRETING));
      return;
    }
    const endedAt = reportedAt - segment.trailingSilenceMs;
    const ahead = this.ahead[channel];
    this.ahead[channel] = null;
    let id: string;
    if (
      ahead !== null &&
      segment.sentAhead &&
      this.connection.sendJson({ type: 'utterance.commit', id: ahead, channel })
    ) {
      // The server has this very audio already, and has been working on it since.
      id = ahead;
    } else {
      if (ahead !== null) this.connection.sendJson({ type: 'utterance.cancel', id: ahead });
      id = this.newId();
      const header = this.audioHeader(id, channel, segment, reportedAt);
      if (!this.connection.sendAudio(header, floatToPcm16(segment.samples))) return;
    }
    this.open.set(id, channel);
    addEntry(this.newEntry(id, channel, { createdAt: endedAt, audioMs: segment.durationMs }));
    this.syncPending(channel);
  }

  sendText(channel: ChannelId, rawText: string): boolean {
    const text = rawText.trim();
    if (!text) return false;
    if (text.length > LIMITS.maxTextChars) {
      pushNotice(
        'warning',
        `That is too long to interpret at once (limit ${LIMITS.maxTextChars} characters).`,
      );
      return false;
    }
    // Typing is a user action, which is what browsers require before audio may play.
    void this.unlockAudio();
    const id = this.newId();
    if (!this.connection.sendJson({ type: 'utterance.text', id, channel, text })) {
      // Worded to stay true after the connection is back: the user still has to send it again.
      pushNotice(
        'warning',
        'The text was not sent because the server was not connected. It is still in the typing box: send it again once the connection is back.',
      );
      return false;
    }
    this.open.set(id, channel);
    addEntry(this.newEntry(id, channel, { typed: true, status: 'translating', sourceText: text }));
    this.syncPending(channel);
    return true;
  }

  // -------------------------------------------------------------------------------------
  // The room: colleagues' apps in the same meeting
  // -------------------------------------------------------------------------------------

  joinRoom(): void {
    const { name, code, server, token } = this.settings.room;
    this.wantsRoom = true;
    const sent = this.connection.sendJson({
      type: 'room.join',
      code,
      name,
      ...(server.trim() ? { server, token } : {}),
    });
    // Without a connection it is joined when the connection is there (see `session.ready`).
    if (!sent) pushNotice('info', 'The room is joined as soon as the connection is back.');
  }

  leaveRoom(): void {
    this.wantsRoom = false;
    this.connection.sendJson({ type: 'room.leave' });
  }

  /** Whether the call hears me at this moment: my own voice, or my app speaking for me. */
  private audibleInCall(): boolean {
    const s = this.settings;
    const { outgoing } = useAppStore.getState().channels;
    const ownVoice = s.outgoing.passthroughGain > 0 && this.sources.outgoing !== null && outgoing.speaking;
    return this.busPlaying.outgoing || ownVoice;
  }

  /**
   * Whether the call's own sound is kept low under a translated voice. Not when nothing is
   * spoken over it, and not for someone who follows the others in their own language: the
   * call is then what the person listens to.
   */
  private keepsOriginalLow(): boolean {
    const incoming = this.settings.session.channels.incoming;
    return incoming.speak && !followsOriginal(incoming);
  }

  /** The room hears of what changed: whether I am in the call, and whether I am heard in it. */
  private tellRoom(): void {
    if (useAppStore.getState().room.state !== 'joined') return;
    const { channels } = useAppStore.getState();
    const active = CHANNELS.some((channel) => channels[channel].capture === 'capturing');
    const audible = active && this.audibleInCall();
    if (this.roomPresence.active === active && this.roomPresence.audible === audible) return;
    this.roomPresence = { active, audible };
    this.connection.sendJson({ type: 'room.presence', active, audible });
  }

  /**
   * A colleague said something, and their app passed it on as it understood it. It is
   * interpreted from that text into my language, which is one translation from the original;
   * the call's own sound of the same sentence is not listened to meanwhile (see updateGates).
   */
  private hearFromRoom(name: string, saying: RoomSaying): void {
    const id = this.newId();
    const incoming = this.settings.session.channels.incoming;
    // The call carries the sentence in my language already: the speaker's own voice, or the
    // translated voice their app puts into the call.
    const carried = saying.callLang === incoming.targetLang;
    // My app says it to me when the call does not. When the call does, it still says a
    // translation while the call is kept low under my translated voice; a sentence said in my
    // language by the speaker's own voice is left to that voice.
    const voice = !carried || (saying.lang !== incoming.targetLang && this.keepsOriginalLow());
    const sent = this.connection.sendJson({
      type: 'utterance.text',
      id,
      channel: 'incoming',
      text: saying.text,
      lang: saying.lang,
      translations: saying.translations,
      voice,
    });
    if (!sent) return;
    this.open.set(id, 'incoming');
    addEntry(
      this.newEntry(id, 'incoming', {
        speaker: name,
        status: 'translating',
        sourceLang: saying.lang,
        sourceText: saying.text,
      }),
    );
    this.syncPending('incoming');
  }

  // -------------------------------------------------------------------------------------
  // Capture
  // -------------------------------------------------------------------------------------

  /**
   * Make audio playable (needs the user action that got us here), then route each bus to its
   * configured device. Only now can the browser say whether a saved device is still usable.
   */
  private async unlockAudio(): Promise<void> {
    const buses = [this.buses.outgoing.unlock(), this.buses.incoming.unlock()];
    if (this.settings.outgoing.monitorGain > 0 || this.busBlocked.monitor) {
      buses.push(this.buses.monitor.unlock());
    }
    await Promise.all(buses);
    await Promise.all([this.applySink('outgoing'), this.applySink('incoming')]);
  }

  /** A bus stopped playing for good, or plays again. */
  private onBusBlocked(id: BusId, blocked: boolean): void {
    this.busBlocked[id] = blocked;
    patchChannel('outgoing', { outputBlocked: this.busBlocked.outgoing });
    // The monitor plays where the incoming translation plays: on what I listen to.
    patchChannel('incoming', { outputBlocked: this.busBlocked.incoming || this.busBlocked.monitor });
    if (!blocked) return;
    // Its device may be gone. Look again and route again: if it is, the bus moves to the
    // default device and starts playing there without waiting for a click.
    const channel = id === 'monitor' ? 'incoming' : id;
    void this.refreshDevices().then(() => this.applySink(channel));
  }

  private openSource(channel: ChannelId): { kind: SourceKind; opening: Promise<OpenedSource> } {
    const s = this.settings;
    if (channel === 'outgoing') {
      // With loudspeakers the translated voice reaches the microphone; let the browser cancel it.
      return {
        kind: 'microphone',
        opening: openMicrophone(s.outgoing.micDeviceId, { echoCancellation: !s.headphones }),
      };
    }
    if (s.incoming.sourceKind === 'display') {
      return {
        kind: 'display',
        opening: openDisplayAudio({ suppressLocalAudioPlayback: s.incoming.suppressLocalTabAudio }),
      };
    }
    if (s.incoming.sourceKind === 'app') {
      // Turned down to make room for the translated voice. Without one (their own voice,
      // captions only) the program is what the person listens to, and keeps its volume.
      const turnDown = this.keepsOriginalLow();
      this.programLevel = turnDown ? s.incoming.originalGain : null;
      return {
        kind: 'app',
        opening: openAppAudio({
          target: s.incoming.appTarget,
          level: turnDown ? s.incoming.originalGain : null,
          onMuted: (muted, label, output) => this.onProgramMuted(muted, label, output),
          onOutput: (output, own, label) => this.onProgramOutput(output, own, label),
          ownOutput: playsOnName(useAppStore.getState().devices, s.incoming.sinkId),
        }),
      };
    }
    return { kind: 'device', opening: openInputDevice(s.incoming.deviceId) };
  }

  /**
   * A muted program plays nothing that could be listened to, and Teams plays its call as
   * silence on a muted output. Nothing fails, so it has to be said.
   */
  private onProgramMuted(muted: boolean, label: string, output?: string): void {
    // Also while the capture is still starting: a program that is muted from the beginning
    // says so before anything else.
    const { capture } = useAppStore.getState().channels.incoming;
    if (capture === 'idle' || capture === 'error') return;
    const warning = !muted
      ? null
      : output !== undefined
        ? `${output} is muted or turned all the way down in Windows, and Teams then plays the call there ` +
          `as silence. Unmute it and turn it up: Settings → System → Sound → ${output}.`
        : `${label} is muted in the Windows volume mixer, so Tarjuman cannot hear it. Unmute it there ` +
          '(right-click the loudspeaker in the taskbar, then "Open volume mixer").';
    patchChannel('incoming', { captureWarning: warning });
    if (warning) pushNotice('warning', warning);
  }

  /**
   * Where a calling app heard on its output plays the call. Played only where the translated
   * voice plays, it is not listened to, and nothing fails: so it has to be said.
   */
  private onProgramOutput(output: string, own: boolean, label: string): void {
    const { capture } = useAppStore.getState().channels.incoming;
    if (capture === 'idle' || capture === 'error') return;
    const warning = own
      ? `${label} plays the call on ${output}, where you hear the translation, so Tarjuman cannot listen there. ` +
        speakerAdvice(label)
      : null;
    patchChannel('incoming', { captureWarning: warning });
    // Once it plays where it is heard, the notice would only mislead.
    if (this.outputNotice !== null) dismissNotice(this.outputNotice);
    this.outputNotice = warning ? pushNotice('warning', warning) : null;
  }

  async startChannel(channel: ChannelId): Promise<void> {
    const current = useAppStore.getState().channels[channel].capture;
    if (current === 'starting' || current === 'capturing') return;
    patchChannel(channel, { capture: 'starting', captureError: null });

    // Both of these need the user's click that got us here, so start them before awaiting anything.
    // The capture does not wait for the outputs: one of them may be dead and take seconds to
    // say so, and whatever the user says meanwhile would be lost.
    void this.unlockAudio().catch((error: unknown) => {
      pushNotice('warning', `The audio output could not be prepared: ${errorMessage(error)}`);
    });
    const signature = this.captureSignature(channel);
    const { kind, opening } = this.openSource(channel);

    let source: OpenedSource;
    try {
      source = await opening;
    } catch (error) {
      this.captureFailed(channel, describeSourceError(error, kind));
      return;
    }

    // Fired when the user stops sharing or unplugs the device (not when we stop the track).
    // Listen from the first moment: the source can end while speech detection is still loading.
    const track = source.stream.getAudioTracks()[0];
    const onEnded = () => {
      if (this.sources[channel] !== source) return;
      const why = source.endMessage;
      this.stopChannel(channel);
      pushNotice(
        'warning',
        channel === 'incoming'
          ? `${why ?? 'Audio sharing ended.'} The other side is no longer being interpreted.`
          : 'The microphone was disconnected.',
      );
    };
    track?.addEventListener('ended', onEnded);

    try {
      await this.captures[channel].start(source.stream);
    } catch (error) {
      stopStream(source.stream);
      source.close?.();
      this.captureFailed(channel, `Voice detection could not start: ${errorMessage(error)}`);
      return;
    }

    this.sources[channel] = source;
    this.openedWith[channel] = signature;
    if (track?.readyState === 'ended') {
      onEnded();
      return;
    }

    patchChannel(channel, { capture: 'capturing', captureError: null, sourceLabel: source.label });
    this.tellDesktop();
    this.tellRoom();
    if (channel === 'outgoing') this.checkMicrophone(source);
    this.applyPassthrough();
    this.updateGates();
    this.syncLive(channel);
    // Device names become visible once any audio permission has been granted, and only then
    // does the browser accept a saved output device: the buses were built while its
    // permission prompt was still open and had to start on the default device.
    void this.syncDevices(true);
    // The device or processing settings may have been changed while this start was under way.
    if (this.captureSignature(channel) !== signature) void this.restartChannel(channel);
  }

  /**
   * The settings a capture depends on, as one comparable value. A screen or tab share has
   * none: it cannot be reopened without a click, so it is never restarted automatically.
   */
  private captureSignature(channel: ChannelId): string {
    const s = this.settings;
    if (channel === 'outgoing') return `mic:${s.outgoing.micDeviceId}:${s.headphones ? 'raw' : 'aec'}`;
    if (s.incoming.sourceKind === 'app') {
      // Whether the program is turned down is decided when the capture starts.
      return `app:${s.incoming.appTarget}:${this.keepsOriginalLow() ? 'voice' : 'captions'}`;
    }
    return s.incoming.sourceKind === 'device' ? `device:${s.incoming.deviceId}` : 'display';
  }

  private captureFailed(channel: ChannelId, message: string): void {
    patchChannel(channel, {
      capture: 'error',
      captureError: message,
      sourceLabel: null,
      speaking: false,
      level: 0,
      captureWarning: null,
    });
    this.tellDesktop();
    this.tellRoom();
    pushNotice('error', message);
  }

  stopChannel(channel: ChannelId): void {
    const source = this.sources[channel];
    this.sources[channel] = null;
    this.openedWith[channel] = null;
    void this.captures[channel].stop();
    if (source) {
      stopStream(source.stream);
      source.close?.();
    }
    if (channel === 'outgoing') this.pttHeld = false;
    patchChannel(channel, {
      capture: 'idle',
      captureError: null,
      sourceLabel: null,
      speaking: false,
      level: 0,
      pttHeld: false,
      replaysOriginal: false,
      turnsDownOriginal: false,
      captureWarning: null,
    });
    this.tellDesktop();
    this.applyPassthrough();
    this.updateGates();
    this.syncLive(channel);
  }

  /** Reopen a running capture after its device or processing settings changed. */
  private async restartChannel(channel: ChannelId): Promise<void> {
    if (!this.sources[channel]) return;
    this.stopChannel(channel);
    await this.startChannel(channel);
  }

  setPushToTalk(held: boolean): void {
    if (this.settings.outgoing.micMode !== 'push-to-talk' || this.pttHeld === held) return;
    this.pttHeld = held;
    patchChannel('outgoing', { pttHeld: held });
    this.updateGates();
    // Releasing the key means "I am done": send it now instead of waiting for the pause timeout.
    if (!held) this.captures.outgoing.flush();
  }

  // -------------------------------------------------------------------------------------
  // Mixing and echo control
  // -------------------------------------------------------------------------------------

  private sinkIsVirtual(channel: ChannelId): boolean {
    const sinkId = this.settings[channel].sinkId;
    if (!sinkId) return false;
    return findDevice(useAppStore.getState().devices.outputs, sinkId)?.virtual ?? false;
  }

  /** Decide which original voices are mixed under the translations. */
  private applyPassthrough(): void {
    const s = this.settings;

    // My own voice, quietly, under the translation the other side hears. Only into a virtual
    // cable: on real loudspeakers it would feed straight back into the microphone.
    const mic = this.sources.outgoing;
    const micUnder = mic !== null && s.outgoing.passthroughGain > 0 && this.sinkIsVirtual('outgoing');
    this.buses.outgoing.setPassthrough(micUnder ? mic.stream : null);
    this.buses.outgoing.setPassthroughLevel(s.outgoing.passthroughGain);

    // Their original voice under the translation I hear. Only when I would not hear it otherwise:
    // the captured tab is muted, or the call plays into a virtual cable.
    const theirs = this.sources.incoming;
    let replay = false;
    if (theirs) {
      const fromVirtualCable =
        theirs.kind === 'device' &&
        (findDevice(useAppStore.getState().devices.inputs, s.incoming.deviceId)?.virtual ?? false);
      replay = theirs.suppressesLocalPlayback || fromVirtualCable;
    }
    this.buses.incoming.setPassthrough(replay && theirs ? theirs.stream : null);
    // Kept low only under a translated voice; without one the original is what is listened to.
    this.buses.incoming.setPassthroughLevel(this.keepsOriginalLow() ? s.incoming.originalGain : 1);
    this.buses.incoming.setDucking(s.incoming.duckOriginal);
    // A program that is listened to directly keeps playing by itself: it is turned down to
    // the same volume instead of being replayed at it.
    const turnDown = this.keepsOriginalLow() ? theirs?.setOriginalLevel : undefined;
    if (turnDown && this.programLevel !== s.incoming.originalGain) {
      this.programLevel = s.incoming.originalGain;
      turnDown(s.incoming.originalGain);
    }
    patchChannel('incoming', { replaysOriginal: replay, turnsDownOriginal: turnDown !== undefined });
  }

  /**
   * Close a channel's gate whenever listening would capture our own translated speech,
   * and (for the microphone) while push-to-talk is not held.
   */
  private updateGates(): void {
    const s = this.settings;
    // Translated speech that is audible in the room right now.
    const outgoingAudible = this.busPlaying.outgoing && !this.sinkIsVirtual('outgoing');
    const audible =
      this.busPlaying.incoming || this.busPlaying.monitor || outgoingAudible || this.browserSpeaking;

    const pushToTalk = s.outgoing.micMode === 'push-to-talk';
    const micEcho = !s.headphones && audible;
    this.setGate('outgoing', (pushToTalk && !this.pttHeld) || micEcho, micEcho);

    // Capturing the whole system's audio also captures what this page plays, and so does an
    // output that is listened to whole once the translated voice is moved onto it.
    const source = this.sources.incoming;
    const selfCapture =
      source !== null &&
      (!source.excludesOwnAudio ||
        (source.outputName !== undefined &&
          source.outputName === playsOnName(useAppStore.getState().devices, s.incoming.sinkId)));
    const loop = selfCapture && audible;
    // A colleague in the room is heard in the call: their app sends the sentence as text,
    // and the call's sound of it would be the same sentence a second time.
    const { you, members, state } = useAppStore.getState().room;
    const colleague = state === 'joined' && members.some((member) => member.id !== you && member.audible);
    this.setGate('incoming', loop || colleague, loop, colleague ? ROOM_TAIL_MS : 0);
    this.tellRoom();
  }

  /**
   * Closing takes effect at once. Reopening after an echo closure keeps the input ignored
   * a moment longer, so the tail of the translated speech still ringing in the room is not
   * picked up.
   */
  private setGate(channel: ChannelId, closed: boolean, becauseOfEcho: boolean, tailMs = 0): void {
    const gate = this.gates[channel];
    if (closed) {
      gate.echo = gate.echo || becauseOfEcho;
      gate.tailMs = Math.max(gate.tailMs, tailMs);
    } else if (!gate.closed) {
      return;
    }
    const delay = closed ? 0 : Math.max(gate.echo ? ECHO_TAIL_MS : 0, gate.tailMs);
    if (!closed) {
      gate.echo = false;
      gate.tailMs = 0;
    }
    gate.closed = closed;
    this.captures[channel].setGate(closed, delay);
    patchChannel(channel, { gated: closed });
  }

  async resumeAudio(): Promise<void> {
    await this.unlockAudio();
  }

  flushPlayback(channel: ChannelId): void {
    // "Skip to live": drop what is queued here, and tell the server to stop working on
    // everything of this channel that is still on its way.
    for (const [id, openChannel] of this.open) {
      if (openChannel !== channel) continue;
      this.skipped.add(id);
      this.connection.sendJson({ type: 'utterance.cancel', id });
    }
    // The bus drops the live voice it has scheduled along with the sentences.
    this.buses[channel].flush();
    if (channel === 'outgoing') this.buses.monitor.flush();
    cancelBrowserSpeech();
  }

  // -------------------------------------------------------------------------------------
  // Settings and devices
  // -------------------------------------------------------------------------------------

  updateSettings(patch: DeepPartial<LocalSettings>): void {
    const previous = this.settings;
    const next = sanitizeLocalSettings(mergeDeep(previous, patch));
    useAppStore.setState({ settings: next });
    saveSettings(next);
    this.applySettings(previous, next);
  }

  private applySettings(previous: LocalSettings, next: LocalSettings): void {
    if (JSON.stringify(previous.session) !== JSON.stringify(next.session)) {
      this.connection.sendJson({ type: 'session.update', settings: next.session });
    }

    if (previous.outgoing.sinkId !== next.outgoing.sinkId) void this.applySink('outgoing');
    if (previous.incoming.sinkId !== next.incoming.sinkId) void this.applySink('incoming');

    this.buses.outgoing.setVolume(next.outgoing.volume);
    this.buses.incoming.setVolume(next.incoming.volume);
    this.buses.monitor.setVolume(next.outgoing.monitorGain);
    if (next.outgoing.monitorGain > 0 && previous.outgoing.monitorGain === 0)
      void this.buses.monitor.unlock();

    if (previous.vadSensitivity !== next.vadSensitivity || previous.pauseMs !== next.pauseMs) {
      const options = segmenterOptions(next.vadSensitivity, next.pauseMs);
      this.captures.outgoing.setSegmenterOptions(options);
      this.captures.incoming.setSegmenterOptions(options);
    }

    if (previous.outgoing.micMode !== next.outgoing.micMode) {
      this.pttHeld = false;
      patchChannel('outgoing', { pttHeld: false });
    }

    // A different microphone or line-in device, or a change in echo cancellation, needs the
    // stream reopened. A capture that is still starting notices the change itself when it is up.
    for (const channel of CHANNELS) {
      const openedWith = this.openedWith[channel];
      if (openedWith !== null && openedWith !== 'display' && openedWith !== this.captureSignature(channel)) {
        void this.restartChannel(channel);
      }
    }

    this.applyPassthrough();
    this.updateGates();
    if (previous.ui.theme !== next.ui.theme) this.tellDesktop();
    // After the session update above: the server takes `live.open` only for a channel whose
    // settings ask for the live engine.
    for (const channel of CHANNELS) this.syncLive(channel);
  }

  /**
   * Route a channel's translated speech (and, for incoming, the monitor) to its configured device.
   * Requests for one channel run one after the other: interleaved, the fallback to the default
   * device of an earlier request could land after a later request had selected the device.
   */
  private applySink(channel: ChannelId): Promise<void> {
    const routed = this.sinkQueue[channel].then(() => this.routeSink(channel));
    this.sinkQueue[channel] = routed.catch(() => undefined);
    return routed;
  }

  private async routeSink(channel: ChannelId): Promise<void> {
    const sinkId = this.settings[channel].sinkId;
    const devices = useAppStore.getState().devices;
    // A saved device that is not plugged in today cannot be used; say so instead of playing
    // silently somewhere else. (Before device names are visible we cannot tell, and let the browser decide.)
    const missing = sinkId !== '' && devices.labelsAvailable && !findDevice(devices.outputs, sinkId);
    let ok = !missing && (await this.buses[channel].setSink(sinkId));
    if (!ok) await this.buses[channel].setSink('');
    if (channel === 'incoming') await this.buses.monitor.setSink(ok ? sinkId : '');
    // Settings may have changed again while the browser was switching devices.
    if (this.settings[channel].sinkId !== sinkId) return;
    if (sinkId === '') ok = true;
    patchChannel(channel, { sinkOk: ok, sinkLabel: this.sinkLabel(sinkId) });
    this.applyPassthrough();
    this.updateGates();
  }

  /** A device was plugged in or removed: refresh the lists and re-route, falling back or returning as needed. */
  private onDevicesChanged(): Promise<void> {
    return this.syncDevices(true);
  }

  private sinkLabel(sinkId: string): string {
    if (!sinkId) return 'System default';
    return findDevice(useAppStore.getState().devices.outputs, sinkId)?.label ?? 'Unknown device';
  }

  swapLanguages(): void {
    const { outgoing, incoming } = this.settings.session.channels;
    this.updateSettings({
      session: {
        channels: {
          outgoing: { sourceLang: incoming.sourceLang, targetLang: outgoing.sourceLang, voice: 'auto' },
          incoming: { sourceLang: outgoing.sourceLang, targetLang: incoming.sourceLang, voice: 'auto' },
        },
      },
    });
  }

  async unlockDeviceLabels(): Promise<void> {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stopStream(stream);
    } catch (error) {
      pushNotice('error', describeSourceError(error, 'microphone'));
    }
    await this.refreshDevices();
  }

  refreshDevices(): Promise<void> {
    return this.syncDevices(false);
  }

  async listAudioApps(): Promise<AudioAppList> {
    const app = desktop();
    if (!app) return { supported: false, apps: [] };
    try {
      return await app.listAudioApps();
    } catch (error) {
      // Not "this Windows cannot do it": the lookup itself failed, and may work the next time.
      return {
        supported: true,
        apps: [],
        problem: `The programs could not be looked up: ${errorMessage(error)}`,
      };
    }
  }

  /**
   * Read the device list and route the translated speech again where that can have changed.
   * `reroute` forces it for both channels; otherwise it happens when a refused device can now
   * be had: the names just became visible (the microphone permission was granted, which is
   * also what makes the browser accept a saved output device), or a device that could not be
   * selected is in the list.
   */
  private async syncDevices(reroute: boolean): Promise<void> {
    const before = useAppStore.getState().devices;
    let devices: DeviceState;
    try {
      devices = await listDevices();
    } catch {
      // Device enumeration is best effort; the selectors simply stay as they were.
      return;
    }
    useAppStore.setState({ devices });
    this.adoptVirtualCable();
    patchChannel('outgoing', { sinkLabel: this.sinkLabel(this.settings.outgoing.sinkId) });
    patchChannel('incoming', { sinkLabel: this.sinkLabel(this.settings.incoming.sinkId) });
    // Whether a device is a virtual cable feeds into mixing and echo decisions.
    this.applyPassthrough();
    this.updateGates();

    const revealed = !before.labelsAvailable && devices.labelsAvailable;
    const routing: Promise<void>[] = [];
    for (const channel of CHANNELS) {
      const sinkId = this.settings[channel].sinkId;
      const returned =
        sinkId !== '' &&
        !useAppStore.getState().channels[channel].sinkOk &&
        findDevice(devices.outputs, sinkId) !== undefined;
      if (reroute || revealed || returned) routing.push(this.applySink(channel));
    }
    await Promise.all(routing);
  }

  async playTestPhrase(channel: ChannelId): Promise<void> {
    const unlocking = this.unlockAudio();
    const ch = this.settings.session.channels[channel];
    try {
      await unlocking;
      const bytes = await apiBytes(API.tts, {
        text: TEST_PHRASES[ch.targetLang],
        lang: ch.targetLang,
        voice: ch.voice,
        rate: ch.speechRate,
      });
      this.buses[channel].enqueue({ utteranceId: this.newId(), index: 0, bytes });
      pushNotice('info', `Playing a test phrase on: ${this.sinkLabel(this.settings[channel].sinkId)}`);
    } catch (error) {
      pushNotice('error', `Could not play the test phrase: ${errorMessage(error)}`);
    }
  }

  // -------------------------------------------------------------------------------------
  // Transcript, keys, diagnostics
  // -------------------------------------------------------------------------------------

  clearTranscript(): void {
    clearTranscript();
  }

  exportTranscript(format: TranscriptExportFormat): void {
    // The whole meeting, not only the part the screen still shows.
    const transcript = transcriptForExport();
    if (!transcript.some((entry) => entry.sourceText)) {
      pushNotice('info', 'There is nothing to export yet.');
      return;
    }
    downloadTranscript(transcript, format);
  }

  resetContext(): void {
    if (this.connection.sendJson({ type: 'session.reset' })) {
      pushNotice('success', 'Started a new topic: earlier sentences are no longer used as context.');
    }
  }

  getKeys(): Promise<KeysResponse> {
    return apiGet<KeysResponse>(API.keys);
  }

  async saveKeys(keys: Record<string, string | null>): Promise<KeysResponse> {
    const response = await apiSend<KeysResponse>('PUT', API.keys, { keys });
    useAppStore.setState({ server: response.info, providers: response.info.providers });
    this.hintedAboutKeys = false;
    // A key can be what the live engine was missing.
    for (const channel of CHANNELS) this.syncLive(channel);
    return response;
  }

  async runDiagnostics(): Promise<DiagnosticsReport> {
    try {
      return await apiSend<DiagnosticsReport>('POST', API.diagnostics);
    } catch (error) {
      if (error instanceof ApiError) pushNotice('error', `The provider test could not run: ${error.message}`);
      throw error;
    }
  }

  async runSpeechCheck(): Promise<SpeechCheckReport[]> {
    const { outgoing, incoming } = this.settings.session.channels;
    try {
      const reports: SpeechCheckReport[] = [];
      // The two languages of the call, one after the other: the recognizers share rate limits.
      for (const lang of new Set([outgoing.sourceLang, incoming.sourceLang])) {
        const spoken = await apiBytes(API.tts, {
          text: SPEECH_CHECK_SENTENCES[lang],
          lang,
          voice: 'auto',
          rate: 1,
        });
        // The server cannot decode the voice's compressed audio; the browser can.
        const samples = await decodeToMono(spoken, UTTERANCE_SAMPLE_RATE);
        const pcm = floatToPcm16(samples.subarray(0, SPEECH_CHECK_MAX_SECONDS * UTTERANCE_SAMPLE_RATE));
        const request: SpeechCheckRequest = { lang, pcm: pcmToBase64(pcm) };
        reports.push(await apiSend<SpeechCheckReport>('POST', API.speechCheck, request));
      }
      return reports;
    } catch (error) {
      pushNotice('error', `The speech recognition test could not run: ${errorMessage(error)}`);
      throw error;
    }
  }

  dismissNotice(id: string): void {
    dismissNotice(id);
  }
}

export function createController(): AppController {
  return new Controller();
}
