import { ChevronDown } from 'lucide-react';
import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';

import { LANG_CODES, LANGUAGES, type LangCode } from '../../../../shared/languages';
import { useAppStore } from '../../state/store';
import { controller } from '../controller';
import { useDismissable } from '../hooks/useDismissable';
import { cx } from '../lib/cx';
import { shiftIntoViewport } from '../lib/geometry';
import { isMirrored, menuTarget, pairOf, spokenPatch, type PairSide } from '../lib/languages';
import { LangText } from './LangText';

const WHO: Record<PairSide, { label: string; channel: 'outgoing' | 'incoming' }> = {
  mine: { label: 'I speak', channel: 'outgoing' },
  theirs: { label: 'They speak', channel: 'incoming' },
};

/**
 * One of the two spoken languages of the call as a menu button: the name of the side in
 * small capitals over the language it has. The menu lists all three languages. In a call
 * between two languages, choosing the one the other side has swaps the two, so every direction
 * is two clicks away; once someone has made their own choices (see lib/languages), a menu
 * changes its own side only. It follows the menu-button pattern: arrows move, Home and End
 * jump, Escape closes and the focus goes back to the button.
 */
export function LanguageMenu({ side }: { side: PairSide }) {
  const session = useAppStore((state) => state.settings.session);
  const pair = pairOf(session);
  const current = pair[side];
  const other = pair[side === 'mine' ? 'theirs' : 'mine'];
  const mirrored = isMirrored(session);
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const close = useCallback(() => setOpen(false), []);
  useDismissable(open, wrap, close);

  const items = () => Array.from(list.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? []);

  // The menu opens onto the chosen language, so that Enter again changes nothing.
  useLayoutEffect(() => {
    if (!open) return;
    const all = items();
    all[Math.max(0, LANG_CODES.indexOf(current))]?.focus();
  }, [open, current]);

  // Anchored to its button, which can sit anywhere in a wrapped top bar: slide the list back
  // into the window instead of letting it run off an edge.
  useLayoutEffect(() => {
    const element = list.current;
    if (!open || !element) return;
    const fit = () => {
      element.style.translate = '0';
      const box = element.getBoundingClientRect();
      element.style.translate = `${shiftIntoViewport(box.left, box.right, document.documentElement.clientWidth, 8)}px`;
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [open]);

  const choose = (lang: LangCode) => {
    const patch = spokenPatch(session, side, lang);
    if (patch) controller().updateSettings(patch);
    setOpen(false);
    button.current?.focus();
  };

  const onButtonKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setOpen(true);
    }
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
      return;
    }
    if (event.key === 'Tab') {
      setOpen(false);
      return;
    }
    const all = items();
    const index = all.indexOf(document.activeElement as HTMLElement);
    const next = menuTarget(all.length, index, event.key);
    if (next === null) return;
    event.preventDefault();
    all[next]?.focus();
  };

  const who = WHO[side];

  return (
    <div className={cx('langmenu', `langmenu--${who.channel}`, open && 'is-open')} ref={wrap}>
      <button
        ref={button}
        type="button"
        className="langmenu__button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`${who.label}: ${LANGUAGES[current].name}`}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={onButtonKeyDown}
      >
        <span className="langmenu__who label">{who.label}</span>
        <span className="langmenu__name">
          {LANGUAGES[current].name}
          <ChevronDown size={13} aria-hidden="true" />
        </span>
      </button>
      {open ? (
        <div
          id={menuId}
          ref={list}
          className="langmenu__list"
          role="menu"
          aria-label={who.label}
          onKeyDown={onMenuKeyDown}
        >
          {LANG_CODES.map((lang) => (
            <button
              key={lang}
              type="button"
              role="menuitemradio"
              aria-checked={lang === current}
              tabIndex={-1}
              className={cx('langmenu__item', lang === current && 'is-current')}
              onClick={() => choose(lang)}
            >
              <span className="nuqta" aria-hidden="true" />
              <span className="langmenu__english">{LANGUAGES[lang].name}</span>
              <LangText lang={lang} className="langmenu__native">
                {LANGUAGES[lang].nativeName}
              </LangText>
              {mirrored && lang === other ? <span className="langmenu__hint label">Swaps sides</span> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
