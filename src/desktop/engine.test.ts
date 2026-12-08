import { describe, expect, it } from 'vitest';

import { startFailure } from './engine';

const context = {
  port: 18797,
  envFile: 'C:\\Users\\me\\AppData\\Roaming\\Tarjuman\\.env',
  logFile: 'C:\\logs\\last.log',
};

describe('startFailure', () => {
  it('names the port and how to change it when the port is in use', () => {
    const text = startFailure({ type: 'failed', reason: 'port-in-use', message: '' }, context);
    expect(text).toContain('port 18797');
    expect(text).toContain('used by another program');
    expect(text).toContain('DESKTOP_PORT=<number>');
    expect(text).toContain(context.envFile);
  });

  it('names the port when Windows refuses it', () => {
    const text = startFailure({ type: 'failed', reason: 'port-refused', message: '' }, context);
    expect(text).toContain('port 18797');
    expect(text).toContain('does not let it use');
    expect(text).toContain(context.envFile);
  });

  it('names the settings file and the problem when a setting is not valid', () => {
    const text = startFailure(
      { type: 'failed', reason: 'settings', message: 'PORT must be a number' },
      context,
    );
    expect(text).toContain(context.envFile);
    expect(text).toContain('is not valid');
    expect(text).toContain('PORT must be a number');
    expect(text).not.toContain(context.logFile);
  });

  it('names the log file for any other error', () => {
    const text = startFailure({ type: 'failed', reason: 'error', message: 'boom' }, context);
    expect(text).toContain('boom');
    expect(text).toContain(context.logFile);
    expect(text).not.toContain('DESKTOP_PORT');
  });

  it('uses the port it was given, not the default', () => {
    const text = startFailure(
      { type: 'failed', reason: 'port-in-use', message: '' },
      { ...context, port: 19000 },
    );
    expect(text).toContain('port 19000');
    expect(text).not.toContain('18797');
  });
});
