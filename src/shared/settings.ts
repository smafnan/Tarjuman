import { isLangCode, LANG_CODES, type LangCode } from './languages';

/**
 * A call has two independent, simultaneous interpretation channels.
 *
 * - `outgoing`: what *I* say. Captured from my microphone, translated, and spoken to
 *   the other side (normally through a virtual microphone that Teams listens to).
 * - `incoming`: what *they* say. Captured from the Teams audio, translated, and
 *   spoken to me (normally through my headphones).
 */
export const CHANNEL_IDS = ['outgoing', 'incoming'] as const;
export type ChannelId = (typeof CHANNEL_IDS)[number];

export function isChannelId(value: unknown): value is ChannelId {
  return typeof value === 'string' && (CHANNEL_IDS as readonly string[]).includes(value);
}

export type Formality = 'formal' | 'informal';

/**
 * How a channel is interpreted.
 *
 * - `live`: a streaming speech-to-speech model translates while the speaker is still talking,
 *   so its voice follows about three seconds behind instead of waiting for the sentence to
 *   end. The sentence pipeline keeps running next to it: it writes the captions, and its voice
 *   takes over for every sentence the live model does not cover.
 * - `sentence`: each sentence is recognized, translated and spoken after it has ended. Slower,
 *   but more exact (measured on the same recordings, the live model's translations scored 10
 *   to 30 % lower), and every step can be steered (glossary, form of address, choice of voice).
 *
 * The choice is per channel because the two directions weigh this differently: what the other
 * side hears from me should be exact, and I cannot check it; what I hear from them I can check
 * against the captions, and following a long turn while it is spoken is worth more.
 */
export const ENGINES = ['live', 'sentence'] as const;
export type Engine = (typeof ENGINES)[number];

export function isEngine(value: unknown): value is Engine {
  return typeof value === 'string' && (ENGINES as readonly string[]).includes(value);
}

export interface ChannelSettings {
  /** Language spoken on this channel. */
  sourceLang: LangCode;
  /**
   * Language this channel is translated into (text and speech). On the incoming side it may
   * be the language spoken there: the person follows the others in their own language, and
   * nothing of the call's sound is translated (see `followsOriginal`).
   */
  targetLang: LangCode;
  /** TTS voice id for `targetLang`, or `'auto'` for the server default. */
  voice: string;
  /** Whether translated speech is synthesized for this channel (captions are always produced). */
  speak: boolean;
  /** Base speaking-rate multiplier, 1 = normal. The server may speed up further to catch up. */
  speechRate: number;
  /** Which engine speaks on this channel. Where live is not possible the sentence pipeline speaks. */
  engine: Engine;
}

/**
 * True when a side is heard in the very language it is spoken in, so that there is nothing to
 * translate in its own sound. Only the incoming side can be set so. What colleagues in a
 * room say in other languages is still turned into that language.
 */
export function followsOriginal(channel: ChannelSettings): boolean {
  return channel.targetLang === channel.sourceLang;
}

/** The engine a side runs on. The live engine interprets, so it has no work where nothing is translated. */
export function engineOf(channel: ChannelSettings): Engine {
  return followsOriginal(channel) ? 'sentence' : channel.engine;
}

export interface GlossaryEntry {
  /** Term as it is spoken / written in any of the languages (names, product names, jargon). */
  term: string;
  /** Required rendering in translations. Empty = keep the term unchanged. */
  translation: string;
}

/** Everything the server needs to know to interpret one call. Sent on `session.start`. */
export interface SessionSettings {
  channels: Record<ChannelId, ChannelSettings>;
  /** Additional text-only caption languages produced for every utterance (e.g. English). */
  captionLangs: LangCode[];
  /** Register used for German ("Sie" vs "du") and Urdu ("آپ" vs "تم"). */
  formality: Formality;
  /** Names and terms that must be rendered consistently. */
  glossary: GlossaryEntry[];
  /** Free-text description of the meeting, used to disambiguate jargon. */
  meetingContext: string;
}

export const SPEECH_RATE_MIN = 0.7;
export const SPEECH_RATE_MAX = 1.5;
export const MAX_GLOSSARY_ENTRIES = 60;
export const MAX_GLOSSARY_TERM_CHARS = 80;
export const MAX_MEETING_CONTEXT_CHARS = 600;

export const DEFAULT_SESSION_SETTINGS: SessionSettings = {
  channels: {
    outgoing: {
      sourceLang: 'ur',
      targetLang: 'de',
      voice: 'auto',
      speak: true,
      speechRate: 1,
      engine: 'sentence',
    },
    incoming: {
      sourceLang: 'de',
      targetLang: 'ur',
      voice: 'auto',
      speak: true,
      speechRate: 1,
      engine: 'live',
    },
  },
  captionLangs: ['en'],
  formality: 'formal',
  glossary: [],
  meetingContext: '',
};

/**
 * All languages an utterance on `channel` must be translated into, target language first.
 * `sourceLang` is the language of the utterance where that is not the channel's own (a
 * sentence passed on as text by a room member comes in its speaker's language); what is
 * already in a language is not translated into it, so the list can be empty.
 */
export function translationTargets(
  settings: SessionSettings,
  channel: ChannelId,
  sourceLang: LangCode = settings.channels[channel].sourceLang,
): LangCode[] {
  const targets: LangCode[] = [];
  for (const lang of [settings.channels[channel].targetLang, ...settings.captionLangs]) {
    if (lang !== sourceLang && !targets.includes(lang)) targets.push(lang);
  }
  return targets;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** `sameAllowed`: the side may be heard in the language it is spoken in (see `followsOriginal`). */
function sanitizeChannel(input: unknown, fallback: ChannelSettings, sameAllowed = false): ChannelSettings {
  const raw = (input ?? {}) as Partial<Record<keyof ChannelSettings, unknown>>;
  const sourceLang = isLangCode(raw.sourceLang) ? raw.sourceLang : fallback.sourceLang;
  const chosen = isLangCode(raw.targetLang);
  let targetLang = isLangCode(raw.targetLang) ? raw.targetLang : fallback.targetLang;
  // The same language on both ends only by choice, never by a default that happens to clash.
  if (targetLang === sourceLang && !(sameAllowed && chosen)) {
    targetLang = LANG_CODES.find((code) => code !== sourceLang) ?? fallback.targetLang;
  }
  const rate = typeof raw.speechRate === 'number' && Number.isFinite(raw.speechRate) ? raw.speechRate : 1;
  return {
    sourceLang,
    targetLang,
    voice:
      typeof raw.voice === 'string' && raw.voice.length > 0 && raw.voice.length <= 80 ? raw.voice : 'auto',
    speak: typeof raw.speak === 'boolean' ? raw.speak : fallback.speak,
    speechRate: clamp(rate, SPEECH_RATE_MIN, SPEECH_RATE_MAX),
    engine: isEngine(raw.engine) ? raw.engine : fallback.engine,
  };
}

/**
 * Turn untrusted input (client message, localStorage) into valid settings.
 * Never throws: anything invalid falls back to the default for that field.
 */
export function sanitizeSessionSettings(input: unknown): SessionSettings {
  const raw = (input ?? {}) as Partial<Record<keyof SessionSettings, unknown>>;
  const rawChannels = (raw.channels ?? {}) as Partial<Record<ChannelId, unknown>>;
  const defaults = DEFAULT_SESSION_SETTINGS;

  const captionLangs: LangCode[] = [];
  if (Array.isArray(raw.captionLangs)) {
    for (const lang of raw.captionLangs) {
      if (isLangCode(lang) && !captionLangs.includes(lang)) captionLangs.push(lang);
    }
  } else {
    captionLangs.push(...defaults.captionLangs);
  }

  const glossary: GlossaryEntry[] = [];
  if (Array.isArray(raw.glossary)) {
    for (const entry of raw.glossary.slice(0, MAX_GLOSSARY_ENTRIES)) {
      const e = (entry ?? {}) as Partial<Record<keyof GlossaryEntry, unknown>>;
      const term = typeof e.term === 'string' ? e.term.trim().slice(0, MAX_GLOSSARY_TERM_CHARS) : '';
      const translation =
        typeof e.translation === 'string' ? e.translation.trim().slice(0, MAX_GLOSSARY_TERM_CHARS) : '';
      if (term) glossary.push({ term, translation });
    }
  }

  return {
    channels: {
      outgoing: sanitizeChannel(rawChannels.outgoing, defaults.channels.outgoing),
      incoming: sanitizeChannel(rawChannels.incoming, defaults.channels.incoming, true),
    },
    captionLangs,
    formality: raw.formality === 'informal' ? 'informal' : 'formal',
    glossary,
    meetingContext:
      typeof raw.meetingContext === 'string'
        ? raw.meetingContext.trim().slice(0, MAX_MEETING_CONTEXT_CHARS)
        : '',
  };
}
