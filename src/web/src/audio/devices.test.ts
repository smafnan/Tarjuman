import { describe, expect, it } from 'vitest';

import { defaultOutputName, isVirtualDevice, playsOnName } from './devices';

describe('isVirtualDevice', () => {
  it.each([
    'CABLE Input (VB-Audio Virtual Cable)',
    'CABLE Output (VB-Audio Virtual Cable)',
    'CABLE-A Input (VB-Audio Cable A)',
    'VoiceMeeter Input (VB-Audio VoiceMeeter VAIO)',
    'BlackHole 2ch (Virtual)',
    'BlackHole 16ch',
    'Loopback Audio',
    'Tarjuman-Mic-Source',
    'Soundflower (2ch)',
    'Null Output',
    'Monitor of Null Output',
    'tarjuman-mic',
  ])('recognises "%s" as a virtual cable', (label) => {
    expect(isVirtualDevice(label)).toBe(true);
  });

  it.each([
    'Speakers (Realtek(R) Audio)',
    'Headphones (Jabra Evolve2 65)',
    'MacBook Pro Microphone',
    'Microphone Array (Intel® Smart Sound Technology)',
    'USB-C to 3.5mm Cable Adapter',
    'Microsoft Teams Audio (Virtual)',
    'ZoomAudioDevice (Virtual)',
    'Speakers (HyperX Virtual Surround Sound)',
    'Monitor of Built-in Audio Analog Stereo',
    '',
  ])('treats "%s" as a real device', (label) => {
    expect(isVirtualDevice(label)).toBe(false);
  });
});

describe('the output a channel plays on', () => {
  const entry = (deviceId: string, label: string, kind: MediaDeviceKind = 'audiooutput') => ({
    deviceId,
    kind,
    label,
  });

  it('reads the name of the default output from the entry that stands for it', () => {
    expect(
      defaultOutputName([
        entry('default', 'Default - Microphone (USB Headset)', 'audioinput'),
        entry('default', 'Default - Speakers (USB Headset)'),
        entry('abc', 'Speakers (USB Headset)'),
      ]),
    ).toBe('Speakers (USB Headset)');
    expect(defaultOutputName([entry('abc', 'Speakers (USB Headset)')])).toBeUndefined();
    expect(defaultOutputName([entry('default', '')])).toBeUndefined();
  });

  it('is the chosen output, or the default one for "System default"', () => {
    const state = {
      outputs: [{ deviceId: 'b', label: 'Speakers (Realtek Audio)', virtual: false }],
      defaultOutput: 'Speakers (USB Headset)',
    };
    expect(playsOnName(state, 'b')).toBe('Speakers (Realtek Audio)');
    expect(playsOnName(state, '')).toBe('Speakers (USB Headset)');
    expect(playsOnName(state, 'gone')).toBeUndefined();
  });
});
