import { describe, expect, it } from 'vitest';

import { CALL_APPS } from '../../state/types';
import { CALL_APP_INFO, CALL_APP_LIST, callAppInfo, hearingRoutes } from './callApps';

describe('call apps', () => {
  it('has a complete entry for every id', () => {
    expect(Object.keys(CALL_APP_INFO).sort()).toEqual([...CALL_APPS].sort());
    for (const id of CALL_APPS) {
      const info = callAppInfo(id);
      expect(info.id).toBe(id);
      expect(info.name.length).toBeGreaterThan(2);
      expect(info.devicePath.length).toBeGreaterThan(10);
      expect(info.quirk.length).toBeGreaterThan(10);
      expect(info.processing.length).toBeGreaterThan(0);
      for (const item of info.processing) {
        expect(item.name).not.toBe('');
        expect(item.setTo).not.toBe('');
      }
    }
    expect(CALL_APP_LIST).toHaveLength(CALL_APPS.length);
  });

  it('offers the tab only for apps that run in one', () => {
    expect(hearingRoutes(callAppInfo('meet'))).toEqual(['tab']);
    expect(hearingRoutes(callAppInfo('teams-desktop'))).toEqual(['screen-or-cable']);
    expect(hearingRoutes(callAppInfo('discord'))).toEqual(['tab', 'screen-or-cable']);
  });
});
