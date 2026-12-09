import { describe, expect, it } from 'vitest';

import {
  HEARD_ONLY_ON_AN_OUTPUT,
  outputOfTarget,
  outputTarget,
  pickCallProgram,
  windowsOutputName,
  type AudioApp,
} from './desktop';

const app = (exe: string, playing = false): AudioApp => ({ exe, name: exe, playing });

describe('pickCallProgram', () => {
  it('finds nothing when no calling app runs', () => {
    expect(pickCallProgram([])).toBeUndefined();
  });

  it('ignores programs that are not calling apps, even when they play', () => {
    expect(pickCallProgram([app('spotify.exe', true), app('chrome.exe', true)])).toBeUndefined();
  });

  it('takes a calling app that is silent', () => {
    expect(pickCallProgram([app('spotify.exe', true), app('zoom.exe')])).toEqual(app('zoom.exe'));
  });

  it('prefers a playing app over an earlier silent one', () => {
    const picked = pickCallProgram([app('ms-teams.exe'), app('zoom.exe', true)]);
    expect(picked).toEqual(app('zoom.exe', true));
  });

  it('prefers the more likely app when several are silent or several play', () => {
    expect(pickCallProgram([app('slack.exe'), app('zoom.exe')])).toEqual(app('zoom.exe'));
    expect(pickCallProgram([app('slack.exe', true), app('zoom.exe', true)])).toEqual(app('zoom.exe', true));
  });
});

describe('outputs as capture targets', () => {
  it('names an output so that it can be told apart from a program and from everything', () => {
    expect(outputTarget('Speakers (Realtek Audio)')).toBe('output:Speakers (Realtek Audio)');
    expect(outputOfTarget('output:Speakers (Realtek Audio)')).toBe('Speakers (Realtek Audio)');
    for (const target of ['ms-teams.exe', '*', '', 'output:']) expect(outputOfTarget(target)).toBeNull();
  });

  it('knows the Teams app as one that is heard only on an output', () => {
    expect(HEARD_ONLY_ON_AN_OUTPUT.has('ms-teams.exe')).toBe(true);
    expect(HEARD_ONLY_ON_AN_OUTPUT.has('zoom.exe')).toBe(false);
  });
});

describe('automatic, with the Teams app running all day', () => {
  const teams: AudioApp = { exe: 'ms-teams.exe', name: 'Microsoft Teams', playing: false };
  const zoom: AudioApp = { exe: 'zoom.exe', name: 'Zoom', playing: false };

  it('takes Teams first, and another calling app once that one plays the call', () => {
    expect(pickCallProgram([zoom, teams])).toEqual(teams);
    expect(pickCallProgram([teams, { ...zoom, playing: true }])).toEqual({ ...zoom, playing: true });
  });

  it('listens to Teams on the output it plays on', () => {
    expect(HEARD_ONLY_ON_AN_OUTPUT.has(teams.exe)).toBe(true);
    expect(HEARD_ONLY_ON_AN_OUTPUT.has(zoom.exe)).toBe(false);
  });
});

describe('windowsOutputName', () => {
  it('drops the USB ids a page adds to a device name', () => {
    expect(windowsOutputName('Speakers (Logitech USB Headset H540) (046d:0a37)')).toBe(
      'Speakers (Logitech USB Headset H540)',
    );
    expect(windowsOutputName('Monitor (2- HD Audio Driver for Display Audio)')).toBe(
      'Monitor (2- HD Audio Driver for Display Audio)',
    );
  });
});
