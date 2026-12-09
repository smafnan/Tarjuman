import { LANG_CODES, type LangCode } from '../../../../shared/languages';
import type { SessionSettings } from '../../../../shared/settings';
import type { DeepPartial, LocalSettings } from '../../state/types';

/**
 * A person's languages. There are four choices, two on each side:
 *
 *   I speak ................. outgoing.sourceLang
 *   the call hears me in .... outgoing.targetLang (or my own voice)
 *   they speak .............. incoming.sourceLang
 *   I hear them in .......... incoming.targetLang (or their own voice, with captions)
 *
 * In a call between two people the two sides mirror each other (they hear me in what they
 * speak, I hear them in what I speak), and two choices are enough: that is the "pair". In a
 * meeting of a whole office everyone chooses for themselves: someone speaks English, lets the
 * call hear German, and reads Urdu. The sides then no longer mirror each other, and each
 * choice changes only itself.
 */

/** The two languages of a call: the one I speak and the one they speak. */
export interface LanguagePair {
  mine: LangCode;
  theirs: LangCode;
}

export type PairSide = keyof LanguagePair;

/** What I speak and what they speak. */
export function pairOf(session: SessionSettings): LanguagePair {
  return { mine: session.channels.outgoing.sourceLang, theirs: session.channels.incoming.sourceLang };
}

/** True while the two sides mirror each other: the simple call between two languages. */
export function isMirrored(session: SessionSettings): boolean {
  const { outgoing, incoming } = session.channels;
  return outgoing.targetLang === incoming.sourceLang && incoming.targetLang === outgoing.sourceLang;
}

/** A language other than `lang`, `preferred` if it can be. */
function another(lang: LangCode, preferred: LangCode): LangCode {
  if (preferred !== lang) return preferred;
  return LANG_CODES.find((code) => code !== lang) ?? lang;
}

/**
 * The pair after `side` is set to `lang`. Both sides can never speak the same language, so
 * choosing the language the other side already has gives that side the one this side had:
 * it is a swap. That makes every one of the six directions two clicks away, whatever the
 * current pair is, and never leaves an impossible pair behind.
 */
export function choosePair(pair: LanguagePair, side: PairSide, lang: LangCode): LanguagePair {
  if (pair[side] === lang) return pair;
  const other: PairSide = side === 'mine' ? 'theirs' : 'mine';
  if (pair[other] === lang) return { mine: pair.theirs, theirs: pair.mine };
  return { ...pair, [side]: lang };
}

/**
 * What changing the call to `next` means for the settings, or null when nothing changes.
 * The two channels always mirror each other: what I speak is what they hear translated into,
 * and the other way round. Voices belong to a language, so a new pair starts on the default
 * voices, and a caption language that is now spoken or heard would only repeat itself.
 */
export function pairPatch(session: SessionSettings, next: LanguagePair): DeepPartial<LocalSettings> | null {
  const current = pairOf(session);
  if (next.mine === next.theirs) return null;
  if (current.mine === next.mine && current.theirs === next.theirs) return null;
  return {
    session: {
      channels: {
        outgoing: { sourceLang: next.mine, targetLang: next.theirs, voice: 'auto' },
        incoming: { sourceLang: next.theirs, targetLang: next.mine, voice: 'auto' },
      },
      captionLangs: session.captionLangs.filter((lang) => lang !== next.mine && lang !== next.theirs),
    },
  };
}

/**
 * What setting one side's spoken language to `lang` means for the settings, or null when
 * nothing changes. While the sides mirror each other they stay in step, as a pair. Once
 * someone has made their own choices, a side changes alone, and what the other end gets
 * stays what it was: if the call heard me in the language I now speak myself, it hears my
 * own voice, and if I heard them in the language they now speak, I hear them as they are.
 *
 * `swaps`: whether choosing the language of the other side exchanges the two sides (the
 * menus in the top bar, where it says so). Without it that side changes alone, which is how
 * someone comes to speak the same language as the people they talk to.
 */
export function spokenPatch(
  session: SessionSettings,
  side: PairSide,
  lang: LangCode,
  swaps = true,
): DeepPartial<LocalSettings> | null {
  const pair = pairOf(session);
  const other = side === 'mine' ? pair.theirs : pair.mine;
  if (isMirrored(session) && (swaps || lang !== other))
    return pairPatch(session, choosePair(pair, side, lang));
  const { outgoing, incoming } = session.channels;
  if (side === 'mine') {
    if (outgoing.sourceLang === lang) return null;
    if (outgoing.targetLang !== lang) {
      return { session: { channels: { outgoing: { sourceLang: lang, voice: 'auto' } } } };
    }
    // The translated voice would say what I now say myself. Its language still has to be
    // another one: it is what my words are written in.
    const written = another(lang, incoming.sourceLang);
    return {
      session: {
        channels: { outgoing: { sourceLang: lang, targetLang: written, voice: 'auto', speak: false } },
      },
      outgoing: { passthroughGain: 1 },
    };
  }
  if (incoming.sourceLang === lang) return null;
  return { session: { channels: { incoming: { sourceLang: lang, voice: 'auto' } } } };
}

/** For "the call hears me in": my own voice goes into the call, untranslated. */
export const OWN_VOICE = 'own';
export type CallChoice = LangCode | typeof OWN_VOICE;

/** What the call hears from me: a translated voice in a language, or my own voice. */
export function callChoice(session: SessionSettings): CallChoice {
  const { speak, targetLang } = session.channels.outgoing;
  return speak ? targetLang : OWN_VOICE;
}

/**
 * My own voice goes through the virtual cable as it is (the calling app keeps listening to
 * the cable), and nothing is spoken for me; my words are still written down. A language
 * brings the translated voice back, and takes my own voice out from under it again.
 */
export function callPatch(settings: LocalSettings, choice: CallChoice): DeepPartial<LocalSettings> | null {
  const { outgoing } = settings.session.channels;
  if (choice === callChoice(settings.session)) return null;
  if (choice === OWN_VOICE) {
    return { session: { channels: { outgoing: { speak: false } } }, outgoing: { passthroughGain: 1 } };
  }
  if (choice === outgoing.sourceLang) return null;
  return {
    session: { channels: { outgoing: { targetLang: choice, speak: true, voice: 'auto' } } },
    ...(settings.outgoing.passthroughGain >= 1 ? { outgoing: { passthroughGain: 0 } } : {}),
  };
}

/**
 * The language I hear (or read) them in. Whether it is spoken is the channel's `speak`. It may
 * be the language they speak: I then hear them as they are, and only what colleagues in a
 * room say in other languages is turned into it.
 */
export function hearPatch(session: SessionSettings, lang: LangCode): DeepPartial<LocalSettings> | null {
  const { incoming } = session.channels;
  if (lang === incoming.targetLang) return null;
  return { session: { channels: { incoming: { targetLang: lang, voice: 'auto' } } } };
}

/**
 * Languages a caption can usefully be added in: every one that is not already on both sides
 * (such a caption would only repeat what stands there).
 */
export function captionChoices(session: SessionSettings): LangCode[] {
  const { outgoing, incoming } = session.channels;
  const onMySide = [outgoing.sourceLang, outgoing.targetLang];
  const onTheirs = [incoming.sourceLang, incoming.targetLang];
  return LANG_CODES.filter((code) => !(onMySide.includes(code) && onTheirs.includes(code)));
}

/**
 * The languages of the conversation in the order of their columns: what they speak first,
 * what I speak last, everything else between them. `all`: every language there is, for a
 * room, where a colleague may speak any of them.
 */
export function conversationLanguages(session: SessionSettings, all = false): LangCode[] {
  const { outgoing, incoming } = session.channels;
  const mine = outgoing.sourceLang;
  const others = [
    incoming.sourceLang,
    outgoing.targetLang,
    ...session.captionLangs,
    incoming.targetLang,
    ...(all ? LANG_CODES : []),
  ];
  const langs: LangCode[] = [];
  for (const lang of others) {
    if (lang !== mine && !langs.includes(lang)) langs.push(lang);
  }
  return [...langs, mine];
}

/** The pair with its two sides exchanged, as the swap button makes it. */
export function swappedPair(pair: LanguagePair): LanguagePair {
  return { mine: pair.theirs, theirs: pair.mine };
}

/**
 * The item a key moves to inside an open menu: the arrows wrap around, Home and End jump to
 * the ends. Null when the key is not a menu key.
 */
export function menuTarget(count: number, current: number, key: string): number | null {
  if (count <= 0) return null;
  switch (key) {
    case 'ArrowDown':
      return (current + 1) % count;
    case 'ArrowUp':
      return (current <= 0 ? count : current) - 1;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}
