import type { LiveInfo, LiveState } from '../../../../shared/protocol';
import type { ChannelId, Engine } from '../../../../shared/settings';

/** The names of the two ways a side can be interpreted. */
export const ENGINE_LABEL: Record<Engine, string> = {
  live: 'Live',
  sentence: 'Sentence',
};

/** The same names where there is room to say what the second one means. */
export const ENGINE_LABEL_LONG: Record<Engine, string> = {
  live: 'Live',
  sentence: 'Sentence by sentence',
};

/** What a side's live engine is doing, as far as the words about it are concerned. */
export interface EngineSituation {
  channel: ChannelId;
  engine: Engine;
  /** What the server says about live; null before it has answered. */
  server: LiveInfo | null;
  live: LiveState;
  liveNote: string | null;
  /** Whether the side's capture is running: before that, nothing can have gone wrong yet. */
  capturing: boolean;
  /** The side is heard in the language it is spoken in: neither engine has anything to interpret. */
  untranslated?: boolean;
}

export interface EngineLine {
  text: string;
  /** `warn` when what was chosen will not happen. */
  tone: 'plain' | 'warn';
}

const SENTENCE_FOLLOWS = 'Each sentence is spoken after it ends.';

export interface LiveObstacle {
  /** `server`: there is no live model at all; `session`: this side's session cannot run it now. */
  kind: 'server' | 'session';
  reason: string;
}

/**
 * Why live cannot run for this side right now, or null when nothing is in its way. The
 * server's own reason wins over a session's: with no live model there is nothing to retry.
 */
export function liveObstacle(situation: EngineSituation): LiveObstacle | null {
  if (situation.engine !== 'live' || situation.untranslated) return null;
  const { server, live, liveNote, capturing } = situation;
  if (server && !server.available) {
    return { kind: 'server', reason: server.detail?.trim() || 'no live model is set up' };
  }
  if (capturing && (liveNote || live === 'unavailable')) {
    return { kind: 'session', reason: liveNote?.trim() || 'The live model is not answering.' };
  }
  return null;
}

/** The user's own words end in a full stop, or in the mark they already have. */
function asSentence(text: string): string {
  return /[.!?۔]$/.test(text) ? text : `${text}.`;
}

/** The one line beside the engine switch: what the chosen way does for this side. */
export function engineLine(situation: EngineSituation): EngineLine {
  const who = situation.channel === 'outgoing' ? 'you talk' : 'they talk';
  if (situation.untranslated) {
    return { text: 'Not used while you hear them in their own language.', tone: 'plain' };
  }
  if (situation.engine === 'sentence') {
    return { text: 'Speaks after each sentence; most exact.', tone: 'plain' };
  }
  const obstacle = liveObstacle(situation);
  if (obstacle?.kind === 'server') {
    return { text: `Live will not run: ${asSentence(obstacle.reason)} ${SENTENCE_FOLLOWS}`, tone: 'warn' };
  }
  if (obstacle) return { text: `${asSentence(obstacle.reason)} ${SENTENCE_FOLLOWS}`, tone: 'warn' };
  // The no-break space keeps "3 s" together on a narrow side.
  return { text: `Speaks while ${who}, about 3\u00a0s behind; less exact.`, tone: 'plain' };
}

/**
 * What a capturing side's status line says about the engine, or null when it has nothing to
 * add (sentence by choice, or live that has not answered yet).
 */
export function engineStatus(situation: EngineSituation): string | null {
  if (!situation.capturing || situation.engine !== 'live' || situation.untranslated) return null;
  if (liveObstacle(situation)) return 'Sentence by sentence';
  if (situation.live === 'connecting') return 'Connecting live';
  if (situation.live === 'ready') return 'Live';
  return null;
}
