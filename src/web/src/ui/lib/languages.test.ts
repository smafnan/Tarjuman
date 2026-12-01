import { describe, expect, it } from 'vitest';

import { LANG_CODES, type LangCode } from '../../../../shared/languages';
import { DEFAULT_SESSION_SETTINGS, type SessionSettings } from '../../../../shared/settings';
import { choosePair, menuTarget, pairOf, pairPatch, swappedPair, type LanguagePair } from './languages';

const DEFAULT = DEFAULT_SESSION_SETTINGS;

function session(pair: LanguagePair, captionLangs: LangCode[] = []): SessionSettings {
  return {
    ...DEFAULT,
    captionLangs,
    channels: {
      outgoing: { ...DEFAULT.channels.outgoing, sourceLang: pair.mine, targetLang: pair.theirs },
      incoming: { ...DEFAULT.channels.incoming, sourceLang: pair.theirs, targetLang: pair.mine },
    },
  };
}

describe('pairOf', () => {
  it('reads the pair from the outgoing channel', () => {
    expect(pairOf(DEFAULT)).toEqual({ mine: 'ur', theirs: 'de' });
  });
});

describe('choosePair', () => {
  it('changes one side', () => {
    expect(choosePair({ mine: 'ur', theirs: 'de' }, 'theirs', 'en')).toEqual({ mine: 'ur', theirs: 'en' });
    expect(choosePair({ mine: 'ur', theirs: 'de' }, 'mine', 'en')).toEqual({ mine: 'en', theirs: 'de' });
  });

  it('swaps when the other side already has the language', () => {
    expect(choosePair({ mine: 'ur', theirs: 'de' }, 'mine', 'de')).toEqual({ mine: 'de', theirs: 'ur' });
    expect(choosePair({ mine: 'ur', theirs: 'de' }, 'theirs', 'ur')).toEqual({ mine: 'de', theirs: 'ur' });
  });

  it('keeps the pair when the language is already chosen', () => {
    const pair = { mine: 'ur', theirs: 'de' } as const;
    expect(choosePair(pair, 'mine', 'ur')).toBe(pair);
  });

  it('reaches all six directions from any pair in at most two choices', () => {
    const all: LanguagePair[] = [];
    for (const mine of LANG_CODES) {
      for (const theirs of LANG_CODES) if (mine !== theirs) all.push({ mine, theirs });
    }
    expect(all).toHaveLength(6);
    for (const from of all) {
      for (const to of all) {
        const reached = new Set<string>();
        for (const side of ['mine', 'theirs'] as const) {
          for (const lang of LANG_CODES) {
            const one = choosePair(from, side, lang);
            reached.add(`${one.mine}>${one.theirs}`);
            for (const other of ['mine', 'theirs'] as const) {
              for (const again of LANG_CODES) {
                const two = choosePair(one, other, again);
                reached.add(`${two.mine}>${two.theirs}`);
              }
            }
          }
        }
        expect(reached.has(`${to.mine}>${to.theirs}`)).toBe(true);
      }
    }
  });

  it('never produces the same language on both sides', () => {
    for (const mine of LANG_CODES) {
      for (const theirs of LANG_CODES) {
        if (mine === theirs) continue;
        for (const side of ['mine', 'theirs'] as const) {
          for (const lang of LANG_CODES) {
            const next = choosePair({ mine, theirs }, side, lang);
            expect(next.mine).not.toBe(next.theirs);
          }
        }
      }
    }
  });
});

describe('swappedPair', () => {
  it('exchanges the two sides', () => {
    expect(swappedPair({ mine: 'ur', theirs: 'en' })).toEqual({ mine: 'en', theirs: 'ur' });
  });
});

describe('pairPatch', () => {
  it('mirrors the two channels and returns both voices to the default', () => {
    const patch = pairPatch(session({ mine: 'ur', theirs: 'de' }), { mine: 'ur', theirs: 'en' });
    expect(patch?.session?.channels).toEqual({
      outgoing: { sourceLang: 'ur', targetLang: 'en', voice: 'auto' },
      incoming: { sourceLang: 'en', targetLang: 'ur', voice: 'auto' },
    });
  });

  it('drops a caption language that is now spoken or heard', () => {
    const patch = pairPatch(session({ mine: 'ur', theirs: 'de' }, ['en']), { mine: 'ur', theirs: 'en' });
    expect(patch?.session?.captionLangs).toEqual([]);
  });

  it('keeps a caption language that is still free', () => {
    const patch = pairPatch(session({ mine: 'ur', theirs: 'de' }, ['en']), { mine: 'de', theirs: 'ur' });
    expect(patch?.session?.captionLangs).toEqual(['en']);
  });

  it('is null when nothing would change, or the pair is impossible', () => {
    expect(pairPatch(session({ mine: 'ur', theirs: 'de' }), { mine: 'ur', theirs: 'de' })).toBeNull();
    expect(pairPatch(session({ mine: 'ur', theirs: 'de' }), { mine: 'de', theirs: 'de' })).toBeNull();
  });
});

describe('menuTarget', () => {
  it('moves down and up and wraps around', () => {
    expect(menuTarget(3, 0, 'ArrowDown')).toBe(1);
    expect(menuTarget(3, 2, 'ArrowDown')).toBe(0);
    expect(menuTarget(3, 2, 'ArrowUp')).toBe(1);
    expect(menuTarget(3, 0, 'ArrowUp')).toBe(2);
  });

  it('jumps to the ends', () => {
    expect(menuTarget(3, 1, 'Home')).toBe(0);
    expect(menuTarget(3, 1, 'End')).toBe(2);
  });

  it('ignores other keys and an empty menu', () => {
    expect(menuTarget(3, 1, 'Enter')).toBeNull();
    expect(menuTarget(0, 0, 'ArrowDown')).toBeNull();
  });
});
