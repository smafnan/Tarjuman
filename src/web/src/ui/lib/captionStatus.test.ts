import { describe, expect, it } from 'vitest';

import { initialChannelRuntime } from '../../state/store';
import type { AppState, ChannelRuntime, ConnectionState } from '../../state/types';
import { captionStatus } from './captionStatus';

function state(
  connection: ConnectionState,
  incoming: Partial<ChannelRuntime> = {},
  outgoing: Partial<ChannelRuntime> = {},
): Pick<AppState, 'connection' | 'channels'> {
  return {
    connection,
    channels: {
      incoming: { ...initialChannelRuntime(), ...incoming },
      outgoing: { ...initialChannelRuntime(), ...outgoing },
    },
  };
}

describe('captionStatus', () => {
  it('rests on "Listening"', () => {
    expect(captionStatus(state('connected'))).toBe('Listening');
  });

  it('says who is speaking, the other side first', () => {
    expect(captionStatus(state('connected', { speaking: true }, { speaking: true }))).toBe(
      'They are speaking',
    );
    expect(captionStatus(state('connected', {}, { speaking: true }))).toBe('You are speaking');
  });

  it('follows a sentence from translating to its voice', () => {
    expect(captionStatus(state('connected', { pending: 1 }))).toBe('Translating');
    expect(captionStatus(state('connected', {}, { playing: true }))).toBe('Speaking the translation');
    expect(captionStatus(state('connected', { pending: 1, playing: true }))).toBe('Translating');
  });

  it('puts a lost connection before everything else', () => {
    expect(captionStatus(state('reconnecting', { speaking: true }))).toBe('Connecting');
    expect(captionStatus(state('disconnected'))).toBe('Not connected');
  });
});
