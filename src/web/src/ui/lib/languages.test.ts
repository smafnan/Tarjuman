import { describe, expect, it } from 'vitest';

import { LANG_CODES, type LangCode } from '../../../../shared/languages';
import { DEFAULT_SESSION_SETTINGS, type SessionSettings } from '../../../../shared/settings';
import { DEFAULT_LOCAL_SETTINGS } from '../../state/store';
import type { LocalSettings } from '../../state/types';
import {
  callChoice,
  callPatch,
  captionChoices,
  choosePair,
  conversationLanguages,
  hearPatch,
  isMirrored,
  menuTarget,
  OWN_VOICE,
  pairOf,
  pairPatch,
  spokenPatch,
  swappedPair,
  type LanguagePair,
} from './languages';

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

/** Everyone's own choices: what I speak, what the call hears, what they speak, what I hear. */
function own(
  speak: LangCode,
  callHears: LangCode,
  theySpeak: LangCode,
  iHear: LangCode,
  captionLangs: LangCode[] = [],
): SessionSettings {
  return {
    ...DEFAULT,
    captionLangs,
    channels: {
      outgoing: { ...DEFAULT.channels.outgoing, sourceLang: speak, targetLang: callHears },
      incoming: { ...DEFAULT.channels.incoming, sourceLang: theySpeak, targetLang: iHear },
    },
  };
}

function local(sessionSettings: SessionSettings, passthroughGain = 0): LocalSettings {
  return {
    ...DEFAULT_LOCAL_SETTINGS,
    session: sessionSettings,
    outgoing: { ...DEFAULT_LOCAL_SETTINGS.outgoing, passthroughGain },
  };
}

describe('pairOf', () => {
  it('reads what I speak from the outgoing side and what they speak from the incoming side', () => {
    expect(pairOf(DEFAULT)).toEqual({ mine: 'ur', theirs: 'de' });
  });

  it('takes what they speak from the incoming side even when the call hears me in another language', () => {
    expect(pairOf(own('ur', 'en', 'de', 'ur'))).toEqual({ mine: 'ur', theirs: 'de' });
  });

  it('does not take what they speak from what I hear them in', () => {
    expect(pairOf(own('ur', 'de', 'en', 'ur'))).toEqual({ mine: 'ur', theirs: 'en' });
  });
});

describe('isMirrored', () => {
  it('is true for a call between two languages', () => {
    expect(isMirrored(DEFAULT)).toBe(true);
    expect(isMirrored(session({ mine: 'en', theirs: 'ur' }))).toBe(true);
  });

  it('is false when the call hears me in a language they do not speak', () => {
    expect(isMirrored(own('ur', 'en', 'de', 'ur'))).toBe(false);
  });

  it('is false when I hear them in a language I do not speak', () => {
    expect(isMirrored(own('ur', 'de', 'de', 'en'))).toBe(false);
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

describe('spokenPatch while the sides mirror each other', () => {
  it("behaves as a pair: choosing the other side's language swaps", () => {
    const patch = spokenPatch(session({ mine: 'ur', theirs: 'de' }), 'mine', 'de');
    expect(patch?.session?.channels).toEqual({
      outgoing: { sourceLang: 'de', targetLang: 'ur', voice: 'auto' },
      incoming: { sourceLang: 'ur', targetLang: 'de', voice: 'auto' },
    });
  });

  it('changes both channels when one side gets a free language', () => {
    const patch = spokenPatch(session({ mine: 'ur', theirs: 'de' }), 'theirs', 'en');
    expect(patch?.session?.channels).toEqual({
      outgoing: { sourceLang: 'ur', targetLang: 'en', voice: 'auto' },
      incoming: { sourceLang: 'en', targetLang: 'ur', voice: 'auto' },
    });
  });

  it('is null when the language is already spoken there', () => {
    expect(spokenPatch(session({ mine: 'ur', theirs: 'de' }), 'mine', 'ur')).toBeNull();
  });
});

describe('spokenPatch from Settings, where nothing swaps', () => {
  const mirrored = session({ mine: 'ur', theirs: 'de' });

  it('still changes the pair for a third language', () => {
    expect(spokenPatch(mirrored, 'theirs', 'en', false)).toEqual(spokenPatch(mirrored, 'theirs', 'en'));
  });

  it('lets me speak what they speak: my own voice goes into the call', () => {
    const patch = spokenPatch(mirrored, 'mine', 'de', false);
    expect(patch?.session?.channels?.outgoing).toMatchObject({ sourceLang: 'de', speak: false });
    expect(patch?.session?.channels?.outgoing?.targetLang).not.toBe('de');
    expect(patch?.outgoing).toEqual({ passthroughGain: 1 });
    expect(patch?.session?.channels?.incoming).toBeUndefined();
  });

  it('lets them speak what I speak: I hear them as they are', () => {
    const patch = spokenPatch(mirrored, 'theirs', 'ur', false);
    expect(patch?.session?.channels?.incoming).toEqual({ sourceLang: 'ur', voice: 'auto' });
    expect(patch?.session?.channels?.outgoing).toBeUndefined();
  });
});

describe('spokenPatch once the sides are chosen separately', () => {
  // I speak Urdu, the call hears English; they speak German, I hear Urdu.
  const separate = own('ur', 'en', 'de', 'ur');

  it('changes only the side that was chosen', () => {
    const patch = spokenPatch(separate, 'mine', 'de');
    expect(patch).toEqual({
      session: { channels: { outgoing: { sourceLang: 'de', voice: 'auto' } } },
    });
  });

  it('lets the call hear my own voice when I come to speak the language it heard me in', () => {
    // The call hears English, and now I speak English: it goes on hearing English, from me.
    const patch = spokenPatch(separate, 'mine', 'en');
    expect(patch?.session?.channels?.outgoing).toEqual({
      sourceLang: 'en',
      targetLang: 'de',
      voice: 'auto',
      speak: false,
    });
    expect(patch?.outgoing).toEqual({ passthroughGain: 1 });
    expect(patch?.session?.channels?.incoming).toBeUndefined();
  });

  it('keeps what I hear them in, also when they come to speak that language', () => {
    // I hear Urdu, and now they speak Urdu: I hear them as they are.
    const same = spokenPatch(separate, 'theirs', 'ur');
    expect(same?.session?.channels?.incoming).toEqual({ sourceLang: 'ur', voice: 'auto' });
    expect(same?.session?.channels?.outgoing).toBeUndefined();
    const other = spokenPatch(separate, 'theirs', 'en');
    expect(other?.session?.channels?.incoming).toEqual({ sourceLang: 'en', voice: 'auto' });
  });

  it('leaves the captions alone', () => {
    expect(
      spokenPatch(own('ur', 'en', 'de', 'ur', ['en']), 'mine', 'de')?.session?.captionLangs,
    ).toBeUndefined();
  });

  it('is null when nothing changes', () => {
    expect(spokenPatch(separate, 'mine', 'ur')).toBeNull();
    expect(spokenPatch(separate, 'theirs', 'de')).toBeNull();
  });
});

describe('callChoice', () => {
  it('is the language the call hears me in', () => {
    expect(callChoice(DEFAULT)).toBe('de');
    expect(callChoice(own('ur', 'en', 'de', 'ur'))).toBe('en');
  });

  it('is my own voice when nothing is spoken for me', () => {
    const quiet = {
      ...DEFAULT,
      channels: { ...DEFAULT.channels, outgoing: { ...DEFAULT.channels.outgoing, speak: false } },
    };
    expect(callChoice(quiet)).toBe(OWN_VOICE);
  });
});

describe('callPatch', () => {
  it('lets the call hear my own voice: nothing is spoken and my voice passes through in full', () => {
    expect(callPatch(local(DEFAULT), OWN_VOICE)).toEqual({
      session: { channels: { outgoing: { speak: false } } },
      outgoing: { passthroughGain: 1 },
    });
  });

  it('is null when the call already hears my own voice', () => {
    const quiet = local({
      ...DEFAULT,
      channels: { ...DEFAULT.channels, outgoing: { ...DEFAULT.channels.outgoing, speak: false } },
    });
    expect(callPatch(quiet, OWN_VOICE)).toBeNull();
  });

  it('brings a language back with a spoken voice on the default voice', () => {
    expect(callPatch(local(DEFAULT), 'en')).toEqual({
      session: { channels: { outgoing: { targetLang: 'en', speak: true, voice: 'auto' } } },
    });
  });

  it('takes my own voice out again when it was passing through in full', () => {
    const quiet = {
      ...DEFAULT,
      channels: { ...DEFAULT.channels, outgoing: { ...DEFAULT.channels.outgoing, speak: false } },
    };
    expect(callPatch(local(quiet, 1), 'de')).toEqual({
      session: { channels: { outgoing: { targetLang: 'de', speak: true, voice: 'auto' } } },
      outgoing: { passthroughGain: 0 },
    });
  });

  it('keeps a quiet copy of my voice under the translation', () => {
    expect(callPatch(local(DEFAULT, 0.3), 'en')?.outgoing).toBeUndefined();
  });

  it('is null when the call already hears that language', () => {
    expect(callPatch(local(DEFAULT), 'de')).toBeNull();
  });

  it('refuses the language I speak', () => {
    expect(callPatch(local(DEFAULT), 'ur')).toBeNull();
  });
});

describe('hearPatch', () => {
  it('sets the language I hear them in, on the default voice', () => {
    expect(hearPatch(DEFAULT, 'en')).toEqual({
      session: { channels: { incoming: { targetLang: 'en', voice: 'auto' } } },
    });
  });

  it('takes the language they speak: they are then heard as they are', () => {
    expect(hearPatch(DEFAULT, 'de')).toEqual({
      session: { channels: { incoming: { targetLang: 'de', voice: 'auto' } } },
    });
  });

  it('is null when it is already that language', () => {
    expect(hearPatch(DEFAULT, 'ur')).toBeNull();
  });
});

describe('captionChoices', () => {
  it('is the third language while the sides mirror each other', () => {
    expect(captionChoices(DEFAULT)).toEqual(['en']);
  });

  it('is every language that is not on both sides once the choices are separate', () => {
    // Urdu is on both sides (spoken by me, heard by me); German and English are on one only.
    expect(captionChoices(own('ur', 'en', 'de', 'ur'))).toEqual(['de', 'en']);
  });
});

describe('conversationLanguages', () => {
  it('puts what they speak first and what I speak last, without repeats', () => {
    expect(conversationLanguages(session({ mine: 'ur', theirs: 'de' }, ['en']))).toEqual(['de', 'en', 'ur']);
    expect(conversationLanguages(session({ mine: 'ur', theirs: 'de' }))).toEqual(['de', 'ur']);
  });

  it('puts the languages of my own choices between the two', () => {
    expect(conversationLanguages(own('en', 'ur', 'de', 'ur'))).toEqual(['de', 'ur', 'en']);
  });

  it('has every language with all, in the same frame', () => {
    expect(conversationLanguages(session({ mine: 'ur', theirs: 'de' }), true)).toEqual(['de', 'en', 'ur']);
    expect(conversationLanguages(own('en', 'ur', 'de', 'ur'), true)).toEqual(['de', 'ur', 'en']);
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
