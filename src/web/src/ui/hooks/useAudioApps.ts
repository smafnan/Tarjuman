import { useCallback, useEffect, useState } from 'react';

import type { AudioAppList } from '../../../../shared/desktop';
import { controller } from '../controller';

const NOTHING: AudioAppList = { supported: true, apps: [] };

/**
 * The programs that can be listened to (desktop app), read when the controls appear and again
 * on `refresh`: programs come and go, and a call opens its sound only when it starts.
 */
export function useAudioApps(enabled: boolean): { list: AudioAppList; refresh: () => void } {
  const [list, setList] = useState<AudioAppList>(NOTHING);
  const [round, setRound] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    let current = true;
    void controller()
      .listAudioApps()
      .then((found) => {
        if (!current) return;
        // A lookup that failed keeps the programs of the last one that worked, with its reason.
        setList((before) => (found.problem ? { ...before, problem: found.problem } : found));
      });
    return () => {
      current = false;
    };
  }, [enabled, round]);

  const refresh = useCallback(() => setRound((value) => value + 1), []);
  return { list, refresh };
}
