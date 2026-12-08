import { useCallback, useEffect, useRef, useState } from 'react';

import { CAPTIONS_WINDOW_NAME } from '../../../../shared/desktop';
import { desktop } from '../../desktop';

/** The part of Chrome's Document Picture-in-Picture API that is used here. */
interface DocumentPictureInPicture {
  requestWindow(options?: { width?: number; height?: number }): Promise<Window>;
}

function pictureInPicture(): DocumentPictureInPicture | null {
  const api = (window as unknown as { documentPictureInPicture?: DocumentPictureInPicture })
    .documentPictureInPicture;
  return api ?? null;
}

const WINDOW_SIZE = { width: 440, height: 260 } as const;

export interface CaptionWindow {
  /** False in browsers without Document Picture-in-Picture (anything but Chrome and Edge). */
  supported: boolean;
  open: boolean;
  /**
   * True when the window has no frame to move and close it by (the desktop app's window): the
   * captions then draw both themselves.
   */
  frameless: boolean;
  /** Opens or closes the window. Call it from a click: the browser allows it only then. */
  toggle: () => void;
  /** Where the captions are drawn: the body of the floating window; null while it is closed. */
  target: HTMLElement | null;
}

/**
 * Gives the new document the page's stylesheets, as links where they have an address.
 * Resolves once the linked ones have arrived (or failed to).
 */
function copyStyles(from: Document, to: Document): Promise<unknown> {
  const arrived: Promise<void>[] = [];
  for (const sheet of Array.from(from.styleSheets)) {
    if (sheet.href) {
      const link = to.createElement('link');
      link.rel = 'stylesheet';
      link.href = sheet.href;
      arrived.push(
        new Promise((resolve) => {
          link.addEventListener('load', () => resolve(), { once: true });
          link.addEventListener('error', () => resolve(), { once: true });
        }),
      );
      to.head.append(link);
      continue;
    }
    // The source text is copied where there is one: the browser's own serialisation of a
    // shorthand that uses var() (font: ... var(--font)) comes out as empty longhands.
    const owner = sheet.ownerNode;
    let css: string;
    if (owner instanceof HTMLStyleElement && owner.textContent) {
      css = owner.textContent;
    } else {
      try {
        css = Array.from(sheet.cssRules, (rule) => rule.cssText).join('\n');
      } catch {
        continue;
      }
    }
    const style = to.createElement('style');
    style.textContent = css;
    to.head.append(style);
  }
  return Promise.all(arrived);
}

/** Keeps the attributes of <html> (theme, language, typeface, caption size) the same in both. */
function mirrorRoot(from: HTMLElement, to: HTMLElement): () => void {
  const copy = () => {
    for (const { name } of Array.from(to.attributes)) {
      if (!from.hasAttribute(name)) to.removeAttribute(name);
    }
    for (const { name, value } of Array.from(from.attributes)) {
      if (to.getAttribute(name) !== value) to.setAttribute(name, value);
    }
  };
  copy();
  const observer = new MutationObserver(copy);
  observer.observe(from, { attributes: true });
  return () => observer.disconnect();
}

/**
 * A small window that stays above other apps and shows the captions: Document
 * Picture-in-Picture in a browser, a window of its own in the desktop app (where the browser's
 * floating window answers but never appears). Whether it is open is React state only; nothing
 * in it depends on timers or animation frames of this page, which a browser slows down while
 * the call has the screen.
 */
export function useCaptionWindow(): CaptionWindow {
  const inDesktopApp = desktop() !== null;
  const supported = inDesktopApp || pictureInPicture() !== null;
  const [floating, setFloating] = useState<Window | null>(null);
  const undo = useRef<(() => void) | null>(null);
  const asked = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      undo.current?.();
    };
  }, []);

  const toggle = useCallback(() => {
    if (undo.current) {
      undo.current();
      return;
    }
    if (asked.current) return;

    const adopt = (win: Window, frameless: boolean) => {
      win.document.title = 'Tarjuman captions';
      const body = win.document.body;
      body.classList.add('caption-window');
      if (frameless) body.classList.add('caption-window--frameless');
      // Until the linked stylesheet has arrived the window would flash white, with its
      // words unstyled: it opens in the page's own ground and shows them once dressed.
      body.style.background = getComputedStyle(document.body).backgroundColor;
      body.style.visibility = 'hidden';
      void copyStyles(document, win.document).then(() => {
        body.style.background = '';
        body.style.visibility = '';
      });
      const stopMirror = mirrorRoot(document.documentElement, win.document.documentElement);

      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        stopMirror();
        win.removeEventListener('pagehide', end);
        window.removeEventListener('pagehide', end);
        undo.current = null;
        win.close();
        if (mounted.current) setFloating(null);
      };
      win.addEventListener('pagehide', end);
      window.addEventListener('pagehide', end);
      undo.current = end;
      setFloating(win);
    };

    if (desktop()) {
      // The app recognizes the window by its name and keeps it above all others.
      const win = window.open(
        '',
        CAPTIONS_WINDOW_NAME,
        `width=${WINDOW_SIZE.width},height=${WINDOW_SIZE.height}`,
      );
      if (win) adopt(win, true);
      return;
    }
    const api = pictureInPicture();
    if (!api) return;
    asked.current = true;
    // Called here, inside the click, and not after anything has been awaited.
    api.requestWindow(WINDOW_SIZE).then(
      (win) => {
        asked.current = false;
        if (mounted.current) adopt(win, false);
        else win.close();
      },
      () => {
        // Refused (no click, or the browser's own limit): the button simply stays as it was.
        asked.current = false;
      },
    );
  }, []);

  return {
    supported,
    open: floating !== null,
    frameless: inDesktopApp,
    toggle,
    target: floating ? floating.document.body : null,
  };
}
