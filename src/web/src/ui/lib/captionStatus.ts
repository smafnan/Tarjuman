import type { AppState } from '../../state/types';

/** What the floating caption window says about the call, in one short line. */
export function captionStatus(state: Pick<AppState, 'connection' | 'channels'>): string {
  const { incoming, outgoing } = state.channels;
  if (state.connection === 'connecting' || state.connection === 'reconnecting') return 'Connecting';
  if (state.connection === 'disconnected') return 'Not connected';
  if (incoming.speaking) return 'They are speaking';
  if (outgoing.speaking) return 'You are speaking';
  if (incoming.pending > 0 || outgoing.pending > 0) return 'Translating';
  if (incoming.playing || outgoing.playing) return 'Speaking the translation';
  return 'Listening';
}
