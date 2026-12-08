import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Where the windows were, so that they come back there. Pure logic plus one small file; the
 * main process supplies the screens.
 */

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowState {
  main?: Bounds & { maximized?: boolean };
  captions?: Bounds;
}

function isBounds(value: unknown): value is Bounds {
  if (typeof value !== 'object' || value === null) return false;
  const bounds = value as Record<string, unknown>;
  return ['x', 'y', 'width', 'height'].every((key) => Number.isFinite(bounds[key]));
}

export function readWindowState(file: string): WindowState {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const state: WindowState = {};
    if (isBounds(raw.main)) {
      state.main = { ...pick(raw.main), maximized: (raw.main as { maximized?: unknown }).maximized === true };
    }
    if (isBounds(raw.captions)) state.captions = pick(raw.captions);
    return state;
  } catch {
    // No file yet, or one that was cut off while it was written: start with the defaults.
    return {};
  }
}

function pick(bounds: Bounds): Bounds {
  return {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height),
  };
}

export function writeWindowState(file: string, state: WindowState): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(state), 'utf8');
  } catch {
    // The position of a window is not worth an error message.
  }
}

/** How much of a window must be on a screen for it to be found and moved again. */
const MIN_VISIBLE = { width: 120, height: 60 };

function overlap(a: Bounds, b: Bounds): { width: number; height: number } {
  return {
    width: Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x),
    height: Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y),
  };
}

/** True when enough of `bounds` lies on one of the screens (their usable areas). */
export function isOnScreen(bounds: Bounds, screens: readonly Bounds[]): boolean {
  return screens.some((screen) => {
    const shared = overlap(bounds, screen);
    return shared.width >= MIN_VISIBLE.width && shared.height >= MIN_VISIBLE.height;
  });
}

export interface Size {
  width: number;
  height: number;
}

/**
 * The saved position if it is still on a screen (a monitor may have been unplugged), at
 * least `min` in size; otherwise only `fallback`'s size, which lets Windows place the window.
 */
export function restoreBounds(
  saved: Bounds | undefined,
  screens: readonly Bounds[],
  fallback: Size,
  min: Size,
): Size & Partial<Bounds> {
  if (!saved) return fallback;
  const bounds = {
    ...saved,
    width: Math.max(min.width, saved.width),
    height: Math.max(min.height, saved.height),
  };
  return isOnScreen(bounds, screens) ? bounds : fallback;
}

/** The corner the captions first appear in: bottom right of the screen the app is on. */
export function captionsCorner(screen: Bounds, size: Size, margin = 24): Bounds {
  return {
    x: screen.x + screen.width - size.width - margin,
    y: screen.y + screen.height - size.height - margin,
    ...size,
  };
}
