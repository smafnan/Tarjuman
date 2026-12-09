/**
 * Wire protocol between the browser and the Tarjuman server (one WebSocket per call).
 *
 * Text frames carry JSON messages (`ClientMessage` / `ServerMessage`).
 * Binary frames carry audio, framed as:
 *
 *   [ uint32 big-endian: header length N ][ N bytes: UTF-8 JSON header ][ payload bytes ]
 *
 * - browser -> server: header `AudioUtteranceHeader`, payload = PCM signed 16-bit LE mono
 *   (one whole utterance), or header `LiveAudioHeader`, payload = the same format, about a
 *   tenth of a second of a channel's audio for the live engine
 * - server -> browser: header `SpeechChunkHeader`, payload = one complete, independently
 *   decodable audio file (MP3 unless `mime` says otherwise), or header `LiveSpeechHeader`,
 *   payload = PCM signed 16-bit LE mono, the next piece of the live engine's voice
 *
 * This module is dependency-free and runs unchanged in Node and in the browser.
 */

import type { LangCode } from './languages';
import type { RoomMember, RoomSaying } from './room';
import type { ChannelId, SessionSettings } from './settings';

export const PROTOCOL_VERSION = 4;

export const WS_PATH = '/ws';

/** Sample rate of utterance audio sent to the server. */
export const UTTERANCE_SAMPLE_RATE = 16_000;

export const LIMITS = {
  /**
   * Utterances shorter than this are dropped as noise. Well below the shortest thing the
   * browser sends on purpose: the last word of a sentence that was cut at the length cap
   * arrives as speech plus a short tail, without the lead-in other utterances have.
   */
  minUtteranceMs: 150,
  /** Hard server-side cap. The browser segmenter splits long speech well before this. */
  maxUtteranceMs: 30_000,
  /** Cap for typed text and for a single transcript. */
  maxTextChars: 1_200,
  /** Cap for the JSON header of a binary frame. */
  maxHeaderBytes: 16 * 1024,
  /** More queued speech than this makes no difference to anything done with the number. */
  maxPlaybackLagMs: 600_000,
  /** A live audio frame holds about 100 ms; one longer than this is refused. */
  maxLiveFrameMs: 1_000,
} as const;

// ---------------------------------------------------------------------------------------
// Provider and server metadata
// ---------------------------------------------------------------------------------------

export type ProviderKind = 'stt' | 'mt' | 'tts';

/**
 * - `ready`: configured and healthy
 * - `cooldown`: temporarily skipped after rate limiting or failures (see `cooldownUntil`)
 * - `unconfigured`: needs an API key that has not been provided
 * - `disabled`: configured but rejected the credentials, or switched off
 */
export type ProviderState = 'ready' | 'cooldown' | 'unconfigured' | 'disabled';

export interface ProviderStatus {
  id: string;
  kind: ProviderKind;
  /** Human-readable name, e.g. "Groq · Whisper large-v3". */
  label: string;
  state: ProviderState;
  /** Position in the fallback chain, 0 = tried first. */
  order: number;
  /** Whether the provider needs an API key at all. */
  requiresKey: boolean;
  /** Short explanation for non-ready states, or the last error. */
  detail?: string;
  /** Epoch ms at which a cooldown ends. */
  cooldownUntil?: number;
}

export interface VoiceInfo {
  /** Provider-specific voice id (e.g. Edge "ShortName": `ur-PK-UzmaNeural`). */
  id: string;
  /** TTS provider id the voice belongs to. */
  provider: string;
  lang: LangCode;
  locale: string;
  label: string;
  gender: 'female' | 'male';
}

/**
 * What the live engine is doing for one channel.
 * - `off`: not asked for (the call is interpreted sentence by sentence, or capture is stopped)
 * - `connecting`: a session with the live model is being opened
 * - `ready`: audio is being interpreted as it is spoken
 * - `unavailable`: asked for, but not possible right now (`detail` says why); the sentence
 *   pipeline speaks instead until the server reports `ready` again
 */
export type LiveState = 'off' | 'connecting' | 'ready' | 'unavailable';

/** Whether this server can interpret live at all. */
export interface LiveInfo {
  available: boolean;
  /** Human-readable name of the live model, or null when there is none. */
  label: string | null;
  /** Why it is not available, in words for the user. */
  detail?: string;
}

export interface ServerInfo {
  name: 'tarjuman';
  version: string;
  protocol: number;
  providers: Record<ProviderKind, ProviderStatus[]>;
  live: LiveInfo;
  voices: VoiceInfo[];
  /** True when API keys can be saved from the Settings dialog. */
  keysWritable: boolean;
  /** True when the server requires an access token (hosted deployments). */
  authRequired: boolean;
  /**
   * True when the address of a room hub was set for this installation (`ROOM_SERVER`): people
   * then only type the name of their room.
   */
  roomPreset: boolean;
}

/**
 * Where this session stands with its room (see `shared/room.ts`): `off` when it is in none,
 * `failed` when the hub cannot be reached or refused (it is tried again; `detail` says why).
 */
export type RoomState = 'off' | 'connecting' | 'joined' | 'failed';

// ---------------------------------------------------------------------------------------
// Browser -> server
// ---------------------------------------------------------------------------------------

export type ClientMessage =
  | { type: 'session.start'; protocol: number; settings: SessionSettings }
  | { type: 'session.update'; settings: SessionSettings }
  /** Forget the conversation memory used as translation context. */
  | { type: 'session.reset' }
  /**
   * Text, interpreted like a spoken utterance on `channel`: typed by the person, or said by
   * a member of the room and passed on as text. For the latter it comes with what is known
   * about it: its language (`lang`, otherwise the channel's own), the translations its
   * speaker's app already made, and whether it is spoken to the listener (`voice`). Left out,
   * a translation is spoken and a text that already is in the listener's language is not.
   */
  | {
      type: 'utterance.text';
      id: string;
      channel: ChannelId;
      text: string;
      lang?: LangCode;
      translations?: Partial<Record<LangCode, string>>;
      voice?: boolean;
    }
  /**
   * Join the room `code` under `name`, leaving the one joined before. `server` and `token`
   * say where the hub is; without them the installation's own setting is used.
   */
  | { type: 'room.join'; code: string; name: string; server?: string; token?: string }
  | { type: 'room.leave' }
  /**
   * `active`: this person is in the call (their app listens, or their microphone is on).
   * `audible`: the call hears them at this moment.
   */
  | { type: 'room.presence'; active: boolean; audible: boolean }
  /**
   * Abandon an utterance that is still being processed, or withdraw one that was sent ahead
   * (`AudioUtteranceHeader.early`) because the speaker went on talking.
   */
  | { type: 'utterance.cancel'; id: string }
  /**
   * The utterance that was sent ahead under `id` is over as it was sent: the pause that ends
   * an utterance has passed and nothing more was said. From here on it is an ordinary utterance.
   */
  | { type: 'utterance.commit'; id: string; channel: ChannelId }
  /**
   * Someone has started to speak on `channel`: an utterance will follow in about a second.
   * A hint only. The server uses the time to open its connections to the providers, so the
   * utterance itself does not wait for a TLS handshake.
   */
  | { type: 'speech.start'; channel: ChannelId }
  /**
   * Capture of `channel` is running and its audio may be interpreted live: open a session
   * with the live model for it. Answered with `live.state`. Has no effect while the session
   * settings ask for the sentence engine.
   */
  | { type: 'live.open'; channel: ChannelId }
  /** Capture of `channel` stopped, or live is no longer wanted for it. */
  | { type: 'live.close'; channel: ChannelId }
  | { type: 'ping'; t: number };

export interface AudioUtteranceHeader {
  type: 'utterance.audio';
  /** Client-generated unique id; echoed on every event about this utterance. */
  id: string;
  channel: ChannelId;
  sampleRate: number;
  durationMs: number;
  /** Epoch ms (browser clock) at which the speech segment ended. */
  endedAt: number;
  /** True when the segmenter cut a long stretch of speech without waiting for a pause. */
  forcedSplit: boolean;
  /** How much translated speech for this channel is still queued in the browser. */
  playbackLagMs: number;
  /**
   * True when this is sent ahead, at the first short pause, before the utterance is known to
   * be over. The server may use the wait to start recognizing, but shows and says nothing
   * until `utterance.commit` names the same id; `utterance.cancel` withdraws it (the speaker
   * went on, and the whole utterance follows later under a new id).
   */
  early?: boolean;
}

/**
 * Header of a piece of a channel's audio for the live engine. The browser sends these while
 * somebody speaks, a short lead-in before, and a few seconds after (the live model says the
 * end of a sentence only once it has heard silence). The same audio still arrives as an
 * `utterance.audio` when the utterance is over.
 */
export interface LiveAudioHeader {
  type: 'live.audio';
  channel: ChannelId;
  sampleRate: number;
  /** False for the lead-in and for the audio after the speech: nobody is speaking in it. */
  speech: boolean;
}

// ---------------------------------------------------------------------------------------
// Server -> browser
// ---------------------------------------------------------------------------------------

export type PipelineStage = 'stt' | 'mt' | 'tts';

export type DropReason =
  /** STT returned nothing, or reported that the audio contains no speech. */
  | 'no_speech'
  /** STT produced a known hallucination (subtitle credits, repetition loops, ...). */
  | 'hallucination'
  | 'too_short'
  | 'too_long'
  /**
   * The call's sound repeated a sentence that a member of the room had already sent as
   * text (see `sameSaying` in shared/room.ts).
   */
  | 'duplicate'
  | 'cancelled';

export type ErrorCode =
  | 'unauthorized'
  | 'protocol'
  | 'bad_request'
  | 'unconfigured'
  | 'rate_limited'
  | 'timeout'
  | 'provider_failed'
  | 'internal';

export interface UtteranceTimings {
  /** Speech-to-text duration. Absent for typed text. */
  sttMs?: number;
  mtMs?: number;
  /** From the start of synthesis until the first audio chunk was sent. */
  ttsFirstChunkMs?: number;
  ttsMs?: number;
  /** From receipt of the utterance until the last event was sent. */
  totalMs: number;
}

export type ServerMessage =
  | { type: 'session.ready'; sessionId: string; info: ServerInfo }
  | {
      type: 'utterance.transcript';
      id: string;
      channel: ChannelId;
      lang: LangCode;
      text: string;
      provider: string;
      ms: number;
    }
  | {
      type: 'utterance.translation';
      id: string;
      channel: ChannelId;
      /**
       * Keyed by language. Contains the channel's target language, unless the sentence
       * already was in it: then it holds the caption languages only, and may be empty.
       */
      translations: Partial<Record<LangCode, string>>;
      provider: string;
      ms: number;
    }
  | {
      type: 'utterance.done';
      id: string;
      channel: ChannelId;
      timings: UtteranceTimings;
      /**
       * Set when the translation was shown but not (fully) spoken. `late`: deliberately not
       * spoken, because its turn came so long after it was translated that speaking it would
       * only have delayed the sentences after it. `incomplete`: some of its speech could not
       * be delivered to the browser (it had stopped reading), so only part of it was heard.
       */
      notSpoken?: 'late' | 'incomplete';
      /**
       * Set when the live engine spoke this utterance while it was being said, so the
       * sentence pipeline sent no voice of its own for it.
       */
      spokenBy?: 'live';
    }
  | { type: 'utterance.dropped'; id: string; channel: ChannelId; reason: DropReason; detail?: string }
  | {
      type: 'utterance.error';
      id: string;
      channel: ChannelId;
      stage: PipelineStage;
      code: ErrorCode;
      message: string;
    }
  | { type: 'providers.status'; providers: Record<ProviderKind, ProviderStatus[]> }
  /** The room this session is in, and who else is. `you` is this session's own member id. */
  | {
      type: 'room.state';
      state: RoomState;
      code: string | null;
      you: string | null;
      members: RoomMember[];
      detail?: string;
    }
  /** A member of the room said something; `from` is their member id. */
  | { type: 'room.said'; from: string; name: string; saying: RoomSaying }
  | { type: 'live.state'; channel: ChannelId; state: LiveState; detail?: string }
  /**
   * The live engine's running words on `channel`: what it hears (`source`) or what it is
   * saying (`target`). `text` continues the text sent before it for that channel and kind.
   */
  | { type: 'live.caption'; channel: ChannelId; kind: 'source' | 'target'; text: string }
  /** Session-level error. `fatal` errors are followed by the server closing the socket. */
  | { type: 'error'; code: ErrorCode; message: string; fatal: boolean }
  | { type: 'pong'; t: number };

export interface SpeechChunkHeader {
  type: 'utterance.speech';
  id: string;
  channel: ChannelId;
  lang: LangCode;
  /** 0-based position of this chunk within the utterance. Chunks arrive in order. */
  index: number;
  /** True on the final chunk of the utterance. */
  last: boolean;
  /** MIME type of the payload, e.g. `audio/mpeg`. */
  mime: string;
  /** The text spoken in this chunk. */
  text: string;
  provider: string;
  voice: string;
}

/**
 * Header of the next piece of the live engine's voice for `channel`. The pieces follow each
 * other without a gap; long silences are left out by the server.
 */
export interface LiveSpeechHeader {
  type: 'live.speech';
  channel: ChannelId;
  sampleRate: number;
  /** Counts up by one per piece and channel, from 0 for each live session. */
  seq: number;
}

export type BinaryFrameHeader = AudioUtteranceHeader | LiveAudioHeader | SpeechChunkHeader | LiveSpeechHeader;

// ---------------------------------------------------------------------------------------
// Binary framing
// ---------------------------------------------------------------------------------------

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

export function encodeBinaryFrame(header: BinaryFrameHeader, payload: Uint8Array): Uint8Array {
  const headerBytes = textEncoder.encode(JSON.stringify(header));
  if (headerBytes.byteLength > LIMITS.maxHeaderBytes) {
    throw new ProtocolError(`binary frame header too large (${headerBytes.byteLength} bytes)`);
  }
  const frame = new Uint8Array(4 + headerBytes.byteLength + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, headerBytes.byteLength, false);
  frame.set(headerBytes, 4);
  frame.set(payload, 4 + headerBytes.byteLength);
  return frame;
}

export interface DecodedBinaryFrame {
  /** Parsed JSON header. Untrusted: validate before use. */
  header: unknown;
  /** View into the original buffer (no copy). */
  payload: Uint8Array;
}

export function decodeBinaryFrame(data: Uint8Array): DecodedBinaryFrame {
  if (data.byteLength < 4) throw new ProtocolError('binary frame shorter than its length prefix');
  const headerLength = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, false);
  if (headerLength === 0 || headerLength > LIMITS.maxHeaderBytes) {
    throw new ProtocolError(`invalid binary frame header length ${headerLength}`);
  }
  if (4 + headerLength > data.byteLength) throw new ProtocolError('binary frame header is truncated');
  let header: unknown;
  try {
    header = JSON.parse(textDecoder.decode(data.subarray(4, 4 + headerLength)));
  } catch {
    throw new ProtocolError('binary frame header is not valid UTF-8 JSON');
  }
  return { header, payload: data.subarray(4 + headerLength) };
}

// ---------------------------------------------------------------------------------------
// PCM helpers
// ---------------------------------------------------------------------------------------

/** Convert float samples in [-1, 1] to signed 16-bit PCM. */
export function floatToPcm16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

/** Wrap mono 16-bit PCM in a minimal RIFF/WAVE container. */
export function pcm16ToWav(pcm: Int16Array, sampleRate: number): Uint8Array {
  const dataBytes = pcm.length * 2;
  const wav = new Uint8Array(44 + dataBytes);
  const view = new DataView(wav.buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < pcm.length; i++) view.setInt16(44 + i * 2, pcm[i] ?? 0, true);
  return wav;
}

/** Interpret a byte payload as little-endian 16-bit PCM, copying so the result is aligned. */
export function bytesToPcm16(bytes: Uint8Array): Int16Array {
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const out = new Int16Array(sampleCount);
  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}

export function pcm16ToBytes(pcm: Int16Array): Uint8Array {
  const out = new Uint8Array(pcm.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < pcm.length; i++) view.setInt16(i * 2, pcm[i] ?? 0, true);
  return out;
}
