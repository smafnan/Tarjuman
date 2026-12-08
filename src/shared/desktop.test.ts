import { describe, expect, it } from 'vitest';

import { pickCallProgram, type AudioApp } from './desktop';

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
    expect(pickCallProgram([app('zoom.exe'), app('ms-teams.exe')])).toEqual(app('ms-teams.exe'));
    expect(pickCallProgram([app('zoom.exe', true), app('ms-teams.exe', true)])).toEqual(
      app('ms-teams.exe', true),
    );
  });
});
