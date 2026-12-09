import { describe, expect, it } from 'vitest';

import { APP_VOLUME_MIN } from '../shared/desktop';
import {
  clampAppVolume,
  parseApps,
  followCaptureArgs,
  outputCaptureArgs,
  parseEvent,
  programName,
  SampleAligner,
  toAudioApps,
  type HelperApp,
} from './appAudio';

describe('parseApps', () => {
  it('reads what the helper reports', () => {
    const stdout = JSON.stringify({
      supported: true,
      apps: [{ pid: 42, exe: 'ms-teams.exe', name: 'Teams', playing: true }],
    });
    expect(parseApps(stdout)).toEqual({
      supported: true,
      apps: [{ pid: 42, exe: 'ms-teams.exe', name: 'Teams', playing: true }],
    });
  });

  it('keeps the good entries and skips the broken ones', () => {
    const stdout = JSON.stringify({
      supported: true,
      apps: [
        { pid: 1, exe: 'a.exe', name: 'A', playing: true },
        { pid: 0, exe: 'zero.exe' },
        { pid: -3, exe: 'negative.exe' },
        { pid: 1.5, exe: 'fraction.exe' },
        { pid: '7', exe: 'text.exe' },
        { pid: 8, exe: '' },
        { pid: 9 },
        null,
        'x',
        { pid: 10, exe: 'b.exe', name: 5, playing: 'yes' },
      ],
    });
    expect(parseApps(stdout)).toEqual({
      supported: true,
      apps: [
        { pid: 1, exe: 'a.exe', name: 'A', playing: true },
        { pid: 10, exe: 'b.exe', name: '', playing: false },
      ],
    });
  });

  it('counts support only when it is exactly true', () => {
    expect(parseApps('{"supported":"true","apps":[]}').supported).toBe(false);
    expect(parseApps('{"apps":[]}').supported).toBe(false);
  });

  it('answers "nothing found" for garbage', () => {
    const nothing = { supported: false, apps: [] };
    expect(parseApps('')).toEqual(nothing);
    expect(parseApps('not json')).toEqual(nothing);
    expect(parseApps('null')).toEqual(nothing);
    expect(parseApps('42')).toEqual(nothing);
    expect(parseApps('{"supported":true,"apps":"many"}')).toEqual({ supported: true, apps: [] });
  });
});

describe('programName', () => {
  it('uses our name for a known calling app, whatever case and whatever the helper says', () => {
    expect(programName('ms-teams.exe', 'Something else')).toBe('Microsoft Teams');
    expect(programName('MS-Teams.EXE')).toBe('Microsoft Teams');
  });

  it('uses the name the program reports otherwise', () => {
    expect(programName('spotify.exe', '  Spotify  ')).toBe('Spotify');
  });

  it('falls back to the file name', () => {
    expect(programName('spotify.exe')).toBe('spotify.exe');
    expect(programName('spotify.exe', '   ')).toBe('spotify.exe');
  });
});

describe('toAudioApps', () => {
  const helperApp = (pid: number, exe: string, playing = false, name = ''): HelperApp => ({
    pid,
    exe,
    name,
    playing,
  });

  it('lower-cases the file names', () => {
    const { list, pids } = toAudioApps([helperApp(5, 'Zoom.EXE')]);
    expect(list).toEqual([{ exe: 'zoom.exe', name: 'Zoom', playing: false }]);
    expect(pids.get('zoom.exe')).toBe(5);
  });

  it('offers a program once and captures the instance that plays', () => {
    const { list, pids } = toAudioApps([
      helperApp(1, 'ms-teams.exe', false),
      helperApp(2, 'MS-TEAMS.exe', true),
      helperApp(3, 'ms-teams.exe', false),
    ]);
    expect(list).toEqual([{ exe: 'ms-teams.exe', name: 'Microsoft Teams', playing: true }]);
    expect(pids.get('ms-teams.exe')).toBe(2);
    expect(pids.size).toBe(1);
  });

  it('keeps the first instance when none or all of them play', () => {
    expect(toAudioApps([helperApp(1, 'a.exe'), helperApp(2, 'a.exe')]).pids.get('a.exe')).toBe(1);
    expect(toAudioApps([helperApp(1, 'a.exe', true), helperApp(2, 'a.exe', true)]).pids.get('a.exe')).toBe(1);
  });

  it('puts calling apps first in their known order, then playing programs, then the rest by name', () => {
    const { list } = toAudioApps([
      helperApp(1, 'zeta.exe', false, 'Zeta'),
      helperApp(2, 'alpha.exe', false, 'Alpha'),
      helperApp(3, 'music.exe', true, 'Music'),
      helperApp(4, 'zoom.exe', false),
      helperApp(5, 'ms-teams.exe', false),
      helperApp(6, 'video.exe', true, 'Video'),
    ]);
    expect(list.map((entry) => entry.exe)).toEqual([
      'ms-teams.exe',
      'zoom.exe',
      'music.exe',
      'video.exe',
      'alpha.exe',
      'zeta.exe',
    ]);
  });

  it('returns nothing for nothing', () => {
    const { list, pids } = toAudioApps([]);
    expect(list).toEqual([]);
    expect(pids.size).toBe(0);
  });
});

describe('parseEvent', () => {
  it('reads a line with an event name', () => {
    expect(parseEvent('{"event":"started","rate":48000}')).toEqual({ event: 'started', rate: 48000 });
  });

  it('returns null for anything else', () => {
    expect(parseEvent('')).toBeNull();
    expect(parseEvent('plain text from the helper')).toBeNull();
    expect(parseEvent('{"rate":48000}')).toBeNull();
    expect(parseEvent('{"event":5}')).toBeNull();
    expect(parseEvent('null')).toBeNull();
    expect(parseEvent('[1,2]')).toBeNull();
  });
});

describe('SampleAligner', () => {
  const bytes = (...values: number[]) => new Uint8Array(values);
  const view = (buffer: ArrayBuffer | null) => (buffer ? [...new Uint8Array(buffer)] : null);

  it('passes even chunks through unchanged', () => {
    const aligner = new SampleAligner();
    expect(view(aligner.push(bytes(1, 2, 3, 4)))).toEqual([1, 2, 3, 4]);
    expect(view(aligner.push(bytes(5, 6)))).toEqual([5, 6]);
  });

  it('holds back the odd byte of an odd chunk until the next one arrives', () => {
    const aligner = new SampleAligner();
    expect(view(aligner.push(bytes(1, 2, 3)))).toEqual([1, 2]);
    expect(view(aligner.push(bytes(4, 5, 6)))).toEqual([3, 4, 5, 6]);
  });

  it('keeps single bytes until they make a sample', () => {
    const aligner = new SampleAligner();
    expect(aligner.push(bytes(1))).toBeNull();
    expect(view(aligner.push(bytes(2)))).toEqual([1, 2]);
    expect(aligner.push(bytes(3))).toBeNull();
    expect(aligner.push(bytes())).toBeNull();
    expect(view(aligner.push(bytes(4, 5)))).toEqual([3, 4]);
    expect(view(aligner.push(bytes(6)))).toEqual([5, 6]);
  });

  it('returns a buffer of its own, not a view into the input', () => {
    const aligner = new SampleAligner();
    const input = bytes(1, 2, 3, 4);
    const out = aligner.push(input);
    expect(out).not.toBe(input.buffer);
    input[0] = 99;
    expect(view(out)).toEqual([1, 2, 3, 4]);
  });

  it('loses nothing but a trailing odd byte, however the stream is cut', () => {
    // A small generator with a fixed seed keeps the splits the same on every run.
    let seed = 12345;
    const random = (limit: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % limit;
    };
    for (let round = 0; round < 50; round++) {
      const input = Uint8Array.from({ length: random(500) }, () => random(256));
      const aligner = new SampleAligner();
      const received: number[] = [];
      for (let at = 0; at < input.length;) {
        const size = random(9);
        const out = aligner.push(input.subarray(at, at + size));
        at += size;
        if (!out) continue;
        expect(out.byteLength % 2).toBe(0);
        received.push(...new Uint8Array(out));
      }
      const whole = input.length - (input.length % 2);
      expect(received).toEqual([...input.subarray(0, whole)]);
    }
  });
});

describe('clampAppVolume', () => {
  it('keeps a volume between the lowest and full', () => {
    expect(clampAppVolume(0.5)).toBe(0.5);
    expect(clampAppVolume(1)).toBe(1);
    expect(clampAppVolume(0)).toBe(APP_VOLUME_MIN);
    expect(clampAppVolume(-3)).toBe(APP_VOLUME_MIN);
    expect(clampAppVolume(7)).toBe(1);
  });

  it('leaves a program alone for a volume that is not a number', () => {
    expect(clampAppVolume(Number.NaN)).toBe(1);
    expect(clampAppVolume(Number.POSITIVE_INFINITY)).toBe(1);
  });
});

describe('outputCaptureArgs', () => {
  it('captures the output by its name, and never mutes it: Teams would play silence there', () => {
    expect(outputCaptureArgs('Speakers (Realtek Audio)')).toEqual(['--device', 'Speakers (Realtek Audio)']);
  });

  it('names a USB output the way Windows does, without the USB ids the page shows', () => {
    expect(outputCaptureArgs('Speakers (Logitech USB Headset H540) (046d:0a37)')).toEqual([
      '--device',
      'Speakers (Logitech USB Headset H540)',
    ]);
  });
});

describe('followCaptureArgs', () => {
  it('follows the app, never onto where Tarjuman plays', () => {
    expect(
      followCaptureArgs('ms-teams.exe', 4242, 'Speakers (Logitech USB Headset H540) (046d:0a37)'),
    ).toEqual([
      '--follow',
      'ms-teams.exe',
      '--self',
      '4242',
      '--avoid',
      'Speakers (Logitech USB Headset H540)',
    ]);
  });

  it('avoids only where Tarjuman itself plays when the page does not know its output', () => {
    expect(followCaptureArgs('ms-teams.exe', 4242)).toEqual(['--follow', 'ms-teams.exe', '--self', '4242']);
  });
});
