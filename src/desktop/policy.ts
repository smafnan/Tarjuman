/**
 * What the page of the desktop app may do, and where it may go. The window shows Tarjuman's
 * own page and nothing else: it is not a browser.
 */

/** True for the app's own page and for the empty window it opens for the captions. */
export function isAppUrl(url: string, origin: string): boolean {
  if (url === 'about:blank') return true;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/**
 * What the page needs: the microphone and the list of audio devices (`media`), a chosen
 * loudspeaker (`speaker-selection`), a place for the captions window (`window-management`)
 * and copying text.
 */
const ALLOWED = new Set(['media', 'speaker-selection', 'window-management', 'clipboard-sanitized-write']);

export interface PermissionQuestion {
  permission: string;
  /** The address of the page that asks. */
  url: string;
  /** For `media`: what is asked for. Tarjuman never uses a camera. */
  mediaTypes?: readonly string[];
}

export function permissionAllowed(question: PermissionQuestion, origin: string): boolean {
  if (!ALLOWED.has(question.permission)) return false;
  if (!isAppUrl(question.url, origin)) return false;
  if (question.permission === 'media' && question.mediaTypes?.includes('video')) return false;
  return true;
}

/** A link that leaves the app, to be shown in the person's browser; null for anything else. */
export function externalUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}
