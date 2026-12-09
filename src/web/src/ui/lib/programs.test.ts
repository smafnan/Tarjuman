import { describe, expect, it } from 'vitest';

import type { AudioApp } from '../../../../shared/desktop';
import type { AudioDevice } from '../../state/types';
import { followedProgram, programNote, programOptions, programWarns } from './programs';

const teams: AudioApp = { exe: 'ms-teams.exe', name: 'Microsoft Teams', playing: false };
const zoom: AudioApp = { exe: 'zoom.exe', name: 'Zoom', playing: true };
const player: AudioApp = { exe: 'vlc.exe', name: 'VLC', playing: true };

describe('the choices for the program that plays the call', () => {
  it('offers automatic first, with the name of the program it would pick', () => {
    const options = programOptions([player, teams], '');
    expect(options[0]).toEqual({ value: '', label: 'Automatic · Microsoft Teams' });
  });

  it('prefers a calling app that plays sound over one that is silent', () => {
    expect(programOptions([teams, zoom], '')[0]!.label).toBe('Automatic · Zoom');
  });

  it('names no program when no calling app runs', () => {
    expect(programOptions([player], '')[0]!.label).toBe('Automatic · the calling app');
  });

  it('lists running programs and marks the ones that play sound', () => {
    const options = programOptions([teams, player], '');
    expect(options.slice(1, 3)).toEqual([
      { value: 'ms-teams.exe', label: 'Microsoft Teams' },
      { value: 'vlc.exe', label: 'VLC · playing now' },
    ]);
  });

  it('ends with everything the computer plays', () => {
    const options = programOptions([teams], 'ms-teams.exe');
    expect(options.at(-1)).toEqual({ value: '*', label: 'Everything this computer plays' });
  });

  it('keeps a saved program that is not running in the list', () => {
    const options = programOptions([teams], 'webex.exe');
    expect(options).toContainEqual({ value: 'webex.exe', label: 'webex.exe · not running' });
    expect(options.at(-1)!.value).toBe('*');
  });

  it('does not add the saved program a second time when it runs', () => {
    const options = programOptions([teams], 'ms-teams.exe');
    expect(options.filter((option) => option.value === 'ms-teams.exe')).toHaveLength(1);
    expect(options.some((option) => option.label.endsWith('not running'))).toBe(false);
  });

  it('does not list the same program twice when it has several entries', () => {
    const options = programOptions([teams, { ...teams, playing: true }], '');
    expect(options.filter((option) => option.value === 'ms-teams.exe')).toHaveLength(1);
  });

  it('does not duplicate "everything" when it is the saved choice', () => {
    const options = programOptions([], '*');
    expect(options.map((option) => option.value)).toEqual(['', '*']);
  });
});

describe('the note under the program field', () => {
  it('explains that an old Windows cannot listen to one program', () => {
    expect(programNote([teams], '', false)).toContain('Windows 10 version 2004');
  });

  it('says what listening to everything means', () => {
    expect(programNote([], '*', true)).toContain('Everything except');
  });

  it('says nothing when automatic finds a calling app', () => {
    expect(programNote([zoom], '', true)).toBeNull();
  });

  it('asks to start a calling app when automatic finds none', () => {
    expect(programNote([player], '', true)).toContain('No calling app is running');
  });

  it('says nothing when the chosen program runs', () => {
    expect(programNote([player], 'vlc.exe', true)).toBeNull();
  });

  it('asks to start the chosen program when it does not run', () => {
    expect(programNote([player], 'zoom.exe', true)).toBe(
      'Start the program before you press "Capture their audio".',
    );
  });
});

describe('the Teams app and the outputs a call can be heard on', () => {
  const headset: AudioDevice = { deviceId: 'h', label: 'Speakers (USB Headset)', virtual: false };
  const builtIn: AudioDevice = { deviceId: 'b', label: 'Speakers (Realtek Audio)', virtual: false };
  const cable: AudioDevice = { deviceId: 'c', label: 'CABLE Input (VB-Audio Virtual Cable)', virtual: true };

  it('offers every output except a virtual cable and the one the translated voice plays on', () => {
    const options = programOptions([zoom], '', [headset, builtIn, cable], 'Speakers (USB Headset)');
    expect(options.map((option) => option.label)).toEqual([
      'Automatic · Zoom',
      'Zoom · playing now',
      'What plays on Speakers (Realtek Audio)',
      'Everything this computer plays',
    ]);
    expect(options[2]?.value).toBe('output:Speakers (Realtek Audio)');
  });

  it('keeps a saved output that is not plugged in', () => {
    const options = programOptions([], 'output:Speakers (Dock)', [builtIn]);
    expect(options).toContainEqual({
      value: 'output:Speakers (Dock)',
      label: 'What plays on Speakers (Dock) · not available',
    });
  });

  it('listens to the Teams app on the output it plays on, chosen or automatic', () => {
    for (const chosen of ['', 'ms-teams.exe']) {
      const note = programNote([teams], chosen, true);
      expect(note).toContain('listens to the output Microsoft Teams plays the call on');
      expect(note).toContain('set Speaker (Settings → Devices) to an output nobody hears');
      expect(programWarns(chosen)).toBe(false);
      expect(followedProgram([teams], chosen)).toBe('Microsoft Teams');
    }
    expect(followedProgram([zoom], '')).toBeNull();
    expect(followedProgram([teams], 'zoom.exe')).toBeNull();
  });

  it('says what listening to an output means, and that Teams has to play the call there', () => {
    const note = programNote(
      [teams],
      'output:Speakers (Realtek Audio)',
      true,
      undefined,
      'Speakers (USB Headset)',
    );
    expect(note).toContain('must not be muted or turned all the way down');
    expect(note).toContain('set Speaker (Settings → Devices) to Speakers (Realtek Audio)');
    expect(programWarns('output:Speakers (Realtek Audio)', 'Speakers (USB Headset)')).toBe(false);
  });

  it('warns when the translated voice plays on the output that is listened to', () => {
    const chosen = 'output:Speakers (USB Headset)';
    expect(programNote([], chosen, true, undefined, 'Speakers (USB Headset)')).toContain(
      'Tarjuman would hear it',
    );
    expect(programWarns(chosen, 'Speakers (USB Headset)')).toBe(true);
  });
});
