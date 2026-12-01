import type { LangCode } from '../../../../shared/languages';
import type { SessionSettings } from '../../../../shared/settings';
import type { DeepPartial, LocalSettings } from '../../state/types';

/** The two languages of a call: the one I speak and the one they speak. */
export interface LanguagePair {
  mine: LangCode;
  theirs: LangCode;
}

export type PairSide = keyof LanguagePair;

/** The pair as the session has it; the outgoing channel is the one that says what I speak. */
export function pairOf(session: SessionSettings): LanguagePair {
  const { sourceLang, targetLang } = session.channels.outgoing;
  return { mine: sourceLang, theirs: targetLang };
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
