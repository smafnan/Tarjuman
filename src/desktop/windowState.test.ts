import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  captionsCorner,
  isOnScreen,
  readWindowState,
  restoreBounds,
  writeWindowState,
  type Bounds,
} from './windowState';

let folder: string;

beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), 'tarjuman-windows-'));
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

describe('readWindowState and writeWindowState', () => {
  it('brings back what was written', () => {
    const file = path.join(folder, 'windows.json');
    writeWindowState(file, {
      main: { x: 10, y: 20, width: 1200, height: 800, maximized: true },
      captions: { x: 5, y: 6, width: 400, height: 120 },
    });
    expect(readWindowState(file)).toEqual({
      main: { x: 10, y: 20, width: 1200, height: 800, maximized: true },
      captions: { x: 5, y: 6, width: 400, height: 120 },
    });
  });

  it('creates the folder it writes into', () => {
    const file = path.join(folder, 'a', 'b', 'windows.json');
    writeWindowState(file, { captions: { x: 1, y: 2, width: 3, height: 4 } });
    expect(readWindowState(file).captions).toEqual({ x: 1, y: 2, width: 3, height: 4 });
  });

  it('starts with the defaults when there is no file', () => {
    expect(readWindowState(path.join(folder, 'missing.json'))).toEqual({});
  });

  it('starts with the defaults when the file is cut off or not JSON', () => {
    const file = path.join(folder, 'windows.json');
    writeFileSync(file, '{"main":{"x":1,"y":', 'utf8');
    expect(readWindowState(file)).toEqual({});
    writeFileSync(file, 'null', 'utf8');
    expect(readWindowState(file)).toEqual({});
  });

  it('keeps one window when the other one is damaged', () => {
    const file = path.join(folder, 'windows.json');
    writeFileSync(
      file,
      JSON.stringify({
        main: { x: 'left', y: 0, width: 800, height: 600 },
        captions: { x: 1, y: 2, width: 3, height: 4 },
      }),
      'utf8',
    );
    expect(readWindowState(file)).toEqual({ captions: { x: 1, y: 2, width: 3, height: 4 } });
  });

  it('rounds positions and treats anything but true as not maximized', () => {
    const file = path.join(folder, 'windows.json');
    writeFileSync(
      file,
      JSON.stringify({ main: { x: 1.4, y: 2.6, width: 800.5, height: 600.2, maximized: 'yes' } }),
      'utf8',
    );
    expect(readWindowState(file).main).toEqual({ x: 1, y: 3, width: 801, height: 600, maximized: false });
  });

  it('does not throw when the file cannot be written', () => {
    const blocker = path.join(folder, 'file');
    writeFileSync(blocker, 'x', 'utf8');
    expect(() => writeWindowState(path.join(blocker, 'inside', 'windows.json'), {})).not.toThrow();
    expect(readFileSync(blocker, 'utf8')).toBe('x');
  });
});

describe('isOnScreen', () => {
  const screens: Bounds[] = [
    { x: 0, y: 0, width: 1920, height: 1080 },
    { x: 1920, y: 0, width: 1280, height: 1024 },
  ];

  it('accepts a window inside a screen and one that spans two', () => {
    expect(isOnScreen({ x: 100, y: 100, width: 800, height: 600 }, screens)).toBe(true);
    expect(isOnScreen({ x: 1500, y: 100, width: 800, height: 600 }, screens)).toBe(true);
  });

  it('accepts a window that is mostly off the screen but can still be grabbed', () => {
    expect(isOnScreen({ x: -700, y: 100, width: 820, height: 600 }, screens)).toBe(true);
  });

  it('rejects a window with too little of it on any screen', () => {
    expect(isOnScreen({ x: -750, y: 100, width: 800, height: 600 }, screens)).toBe(false);
    expect(isOnScreen({ x: 100, y: 1050, width: 800, height: 600 }, screens)).toBe(false);
    expect(isOnScreen({ x: 4000, y: 0, width: 800, height: 600 }, screens)).toBe(false);
  });

  it('rejects everything when there are no screens', () => {
    expect(isOnScreen({ x: 0, y: 0, width: 800, height: 600 }, [])).toBe(false);
  });
});

describe('restoreBounds', () => {
  const screens: Bounds[] = [{ x: 0, y: 0, width: 1920, height: 1080 }];
  const fallback = { width: 1100, height: 760 };
  const min = { width: 640, height: 480 };

  it('uses the fallback size when nothing was saved', () => {
    expect(restoreBounds(undefined, screens, fallback, min)).toEqual(fallback);
  });

  it('puts the window back where it was', () => {
    const saved = { x: 200, y: 150, width: 900, height: 700 };
    expect(restoreBounds(saved, screens, fallback, min)).toEqual(saved);
  });

  it('lets Windows place the window when its monitor is gone', () => {
    const saved = { x: 2500, y: 100, width: 900, height: 700 };
    expect(restoreBounds(saved, screens, fallback, min)).toEqual(fallback);
  });

  it('grows a saved size that is below the minimum', () => {
    const saved = { x: 100, y: 100, width: 200, height: 100 };
    expect(restoreBounds(saved, screens, fallback, min)).toEqual({ x: 100, y: 100, width: 640, height: 480 });
  });

  it('judges the position after growing the window', () => {
    const saved = { x: 1900, y: 100, width: 100, height: 100 };
    expect(restoreBounds(saved, screens, fallback, min)).toEqual(fallback);
  });
});

describe('captionsCorner', () => {
  it('puts the captions at the bottom right with a margin', () => {
    expect(captionsCorner({ x: 0, y: 0, width: 1920, height: 1080 }, { width: 600, height: 160 })).toEqual({
      x: 1296,
      y: 896,
      width: 600,
      height: 160,
    });
  });

  it('follows a screen that does not start at the origin, and a chosen margin', () => {
    expect(
      captionsCorner({ x: 1920, y: -200, width: 1280, height: 1024 }, { width: 500, height: 100 }, 10),
    ).toEqual({
      x: 2690,
      y: 714,
      width: 500,
      height: 100,
    });
  });
});
