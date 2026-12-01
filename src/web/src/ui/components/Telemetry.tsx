import { isInterpreted, useAppStore } from '../../state/store';
import { formatSeconds } from '../lib/format';

/**
 * How far behind the live voice began, for the sentence most recently interpreted, when that
 * sentence was spoken live; null when it was not, so the figure rests. Read from the newest
 * interpreted sentence only: an older live sentence says nothing about the one just spoken.
 */
function useLiveLag(): { shown: boolean; lagMs: number | null } {
  const wanted = useAppStore(
    (state) =>
      state.settings.session.channels.outgoing.engine === 'live' ||
      state.settings.session.channels.incoming.engine === 'live',
  );
  const lagMs = useAppStore((state) => {
    for (let i = state.transcript.length - 1; i >= 0; i--) {
      const entry = state.transcript[i];
      if (!entry || !isInterpreted(entry.status)) continue;
      return entry.spokenBy === 'live' ? state.channels[entry.channel].liveLagMs : null;
    }
    return null;
  });
  return { shown: wanted, lagMs };
}

/**
 * Measurements of the conversation so far, between the two sides of the console: how long
 * the last sentence took to come out interpreted, how many sentences have been, and, where
 * live is chosen, how far behind the speaker the live voice began. Each figure rolls in again
 * when it changes (its value is its key). The first two are running totals kept by the store:
 * the on-screen transcript keeps only its newest rows, and recounting it would run on every
 * update of the store, the audio levels included.
 */
export function Telemetry() {
  const delay = useAppStore((state) => state.lastDelayMs);
  const count = useAppStore((state) => state.interpreted);
  const live = useLiveLag();

  return (
    <dl className="telemetry">
      <div className="telemetry__item">
        <dt>Last delay</dt>
        <dd key={delay ?? 'none'}>{delay === null ? '–.–' : formatSeconds(delay)}</dd>
      </div>
      {live.shown ? (
        <div
          className="telemetry__item"
          // Not the delay above: that one is counted from the end of a sentence, this one
          // from the moment the speaker began.
          title="How long after the speaker began the live voice began"
        >
          <dt>Live behind</dt>
          <dd key={live.lagMs ?? 'none'}>{live.lagMs === null ? '–.–' : formatSeconds(live.lagMs)}</dd>
        </div>
      ) : null}
      <div className="telemetry__item">
        <dt>Sentences</dt>
        <dd key={count}>{String(count).padStart(2, '0')}</dd>
      </div>
    </dl>
  );
}
