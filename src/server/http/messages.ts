import { z } from 'zod';

import {
  LIMITS,
  UTTERANCE_SAMPLE_RATE,
  type AudioUtteranceHeader,
  type ClientMessage,
  type LiveAudioHeader,
} from '../../shared/protocol';
import { LANG_CODES } from '../../shared/languages';
import { CHANNEL_IDS, sanitizeSessionSettings } from '../../shared/settings';

/**
 * Validation of everything a browser can send over the WebSocket. Nothing reaches the
 * pipeline without passing through here.
 */

const utteranceId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const channel = z.enum(CHANNEL_IDS);

/** Settings are sanitized rather than rejected: a slightly-off client still gets a working call. */
const settings = z.unknown().transform((value) => sanitizeSessionSettings(value));

const clientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('session.start'), protocol: z.number().int(), settings }),
  z.object({ type: z.literal('session.update'), settings }),
  z.object({ type: z.literal('session.reset') }),
  z.object({
    type: z.literal('utterance.text'),
    id: utteranceId,
    channel,
    text: z
      .string()
      .min(1)
      .max(LIMITS.maxTextChars * 2),
    lang: z.enum(LANG_CODES).optional(),
    translations: z.partialRecord(z.enum(LANG_CODES), z.string().max(LIMITS.maxTextChars * 2)).optional(),
    voice: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('room.join'),
    code: z.string().min(1).max(200),
    name: z.string().min(1).max(200),
    server: z.string().max(500).optional(),
    token: z.string().max(500).optional(),
  }),
  z.object({ type: z.literal('room.leave') }),
  z.object({ type: z.literal('room.presence'), active: z.boolean(), audible: z.boolean() }),
  z.object({ type: z.literal('utterance.cancel'), id: utteranceId }),
  z.object({ type: z.literal('utterance.commit'), id: utteranceId, channel }),
  z.object({ type: z.literal('speech.start'), channel }),
  z.object({ type: z.literal('live.open'), channel }),
  z.object({ type: z.literal('live.close'), channel }),
  z.object({ type: z.literal('ping'), t: z.number() }),
]);

const audioHeaderSchema = z.object({
  type: z.literal('utterance.audio'),
  id: utteranceId,
  channel,
  sampleRate: z.literal(UTTERANCE_SAMPLE_RATE),
  durationMs: z.number().nonnegative(),
  endedAt: z.number().nonnegative(),
  forcedSplit: z.boolean(),
  // Clamped rather than refused: a browser whose audio device has stalled reports an
  // ever-growing queue, and that must not cost it the interpretation as well.
  playbackLagMs: z
    .number()
    .nonnegative()
    .transform((ms) => Math.min(ms, LIMITS.maxPlaybackLagMs)),
  early: z.boolean().optional(),
});

const liveAudioHeaderSchema = z.object({
  type: z.literal('live.audio'),
  channel,
  sampleRate: z.literal(UTTERANCE_SAMPLE_RATE),
  speech: z.boolean(),
});

/** 16-bit mono: two bytes per sample. */
const MAX_LIVE_FRAME_BYTES = (UTTERANCE_SAMPLE_RATE * 2 * LIMITS.maxLiveFrameMs) / 1000;

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

function describe(error: z.ZodError): string {
  const issue = error.issues[0];
  return issue ? `${issue.path.join('.') || 'message'}: ${issue.message}` : 'invalid message';
}

export function parseClientMessage(raw: string): ParseResult<ClientMessage> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'message is not valid JSON' };
  }
  const parsed = clientMessageSchema.safeParse(json);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: describe(parsed.error) };
}

export function parseAudioHeader(header: unknown): ParseResult<AudioUtteranceHeader> {
  const parsed = audioHeaderSchema.safeParse(header);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: describe(parsed.error) };
}

/** Whether a binary frame is a piece of audio for the live engine, going by its header. */
export function isLiveAudioFrame(header: unknown): boolean {
  return (
    typeof header === 'object' && header !== null && (header as { type?: unknown }).type === 'live.audio'
  );
}

/**
 * The header of a piece of audio for the live engine, checked together with the size of its
 * payload: whole 16-bit samples, and no more than a frame may hold. (The browser sends about
 * a tenth of a second at a time; a client that sends minutes in one frame is not ours.)
 */
export function parseLiveAudioHeader(header: unknown, payloadBytes: number): ParseResult<LiveAudioHeader> {
  const parsed = liveAudioHeaderSchema.safeParse(header);
  if (!parsed.success) return { ok: false, error: describe(parsed.error) };
  if (payloadBytes % 2 !== 0) {
    return { ok: false, error: 'live audio must be 16-bit PCM: an even number of bytes' };
  }
  if (payloadBytes > MAX_LIVE_FRAME_BYTES) {
    return { ok: false, error: `a live audio frame holds at most ${LIMITS.maxLiveFrameMs} ms` };
  }
  return { ok: true, value: parsed.data };
}
