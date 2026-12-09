import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { parse } from 'dotenv';
import { describe, expect, it } from 'vitest';

import { ConfigError, findProjectRoot, loadConfig, PROJECT_ROOT } from './config';
import { checkRequestOrigin } from './http/security';

describe('loadConfig', () => {
  it('has safe defaults: local only, no token, keys writable', () => {
    const config = loadConfig({}, '/app');
    expect(config).toMatchObject({
      port: 8787,
      host: '127.0.0.1',
      accessToken: undefined,
      keysWritable: true,
      mock: false,
      logTranscripts: false,
      publicOrigin: undefined,
      dataDir: path.resolve('/app', 'data'),
      webDir: path.resolve('/app', 'dist/web'),
    });
  });

  it('starts with an unmodified copy of .env.example', () => {
    const example = parse(readFileSync(path.resolve(import.meta.dirname, '../../.env.example')));
    // Every `NAME=` line of the template is an empty string, which must mean "not set".
    expect(Object.values(example).some((value) => value === '')).toBe(true);
    const config = loadConfig(example, '/app');
    expect(config.host).toBe('127.0.0.1');
    expect(config.accessToken).toBeUndefined();
  });

  it('refuses to listen beyond this machine without an access token', () => {
    expect(() => loadConfig({ HOST: '0.0.0.0' })).toThrow(ConfigError);
    expect(() => loadConfig({ PUBLIC_ORIGIN: 'https://tarjuman.example.com' })).toThrow(/ACCESS_TOKEN/);
    const config = loadConfig({ HOST: '0.0.0.0', ACCESS_TOKEN: 'long-enough-token' });
    expect(config.keysWritable).toBe(false);
  });

  it('normalises the public origin and rejects nonsense', () => {
    const config = loadConfig({
      PUBLIC_ORIGIN: 'https://Tarjuman.Example.com/app/',
      ACCESS_TOKEN: 'long-enough-token',
    });
    expect(config.publicOrigin).toBe('https://tarjuman.example.com');
    expect(() =>
      loadConfig({ PUBLIC_ORIGIN: 'tarjuman.example.com', ACCESS_TOKEN: 'long-enough-token' }),
    ).toThrow(ConfigError);
  });

  it('reads flags and provider lists', () => {
    const config = loadConfig({
      TARJUMAN_MOCK: 'true',
      LOG_TRANSCRIPTS: '1',
      KEYS_WRITABLE: '0',
      MT_PROVIDERS: ' custom , mymemory ,',
    });
    expect(config).toMatchObject({ mock: true, logTranscripts: true, keysWritable: false });
    expect(config.providerOrder.mt).toEqual(['custom', 'mymemory']);
    expect(config.providerOrder.stt).toBeUndefined();
  });

  it('has the live engine on unless it is switched off, and takes another model for it', () => {
    expect(loadConfig({}, '/app').live).toEqual({ enabled: true, model: undefined });
    expect(loadConfig({ LIVE_ENGINE: 'off' }, '/app').live.enabled).toBe(false);
    expect(loadConfig({ LIVE_ENGINE: 'OFF ' }, '/app').live.enabled).toBe(false);
    expect(loadConfig({ LIVE_ENGINE: '0' }, '/app').live.enabled).toBe(false);
    expect(loadConfig({ LIVE_ENGINE: 'on' }, '/app').live.enabled).toBe(true);
    expect(loadConfig({ LIVE_ENGINE: '' }, '/app').live.enabled).toBe(true);
    expect(loadConfig({ LIVE_MODEL: ' some-live-model ' }, '/app').live.model).toBe('some-live-model');
    // A typo must not silently leave the engine on for somebody who wanted it off.
    expect(() => loadConfig({ LIVE_ENGINE: 'of' }, '/app')).toThrow(/LIVE_ENGINE: must be "on" or "off"/);
  });

  it('explains what is wrong with a bad value', () => {
    expect(() => loadConfig({ PORT: 'eighty' })).toThrow(/PORT/);
    expect(() => loadConfig({ ACCESS_TOKEN: 'short' })).toThrow(/ACCESS_TOKEN/);
  });
});

describe('checkRequestOrigin', () => {
  const local = { listenHost: '127.0.0.1' };

  it('accepts same-origin and non-browser requests on a local server', () => {
    expect(
      checkRequestOrigin({ ...local, hostHeader: 'localhost:8787', originHeader: 'http://localhost:8787' }),
    ).toBeNull();
    expect(
      checkRequestOrigin({ ...local, hostHeader: '127.0.0.1:8787', originHeader: undefined }),
    ).toBeNull();
    expect(
      checkRequestOrigin({ ...local, hostHeader: '[::1]:8787', originHeader: 'http://[::1]:8787' }),
    ).toBeNull();
  });

  it('rejects other sites and rebound host names', () => {
    expect(
      checkRequestOrigin({ ...local, hostHeader: 'localhost:8787', originHeader: 'https://evil.example' }),
    ).toMatch(/cross-origin/);
    expect(
      checkRequestOrigin({ ...local, hostHeader: 'localhost:8787', originHeader: 'null' }),
    ).not.toBeNull();
    expect(
      checkRequestOrigin({ ...local, hostHeader: 'evil.example:8787', originHeader: undefined }),
    ).toMatch(/unexpected Host/);
    expect(
      checkRequestOrigin({ ...local, hostHeader: 'localhost.evil.example', originHeader: undefined }),
    ).toMatch(/unexpected Host/);
    expect(checkRequestOrigin({ ...local, hostHeader: undefined, originHeader: undefined })).toMatch(
      /missing Host/,
    );
  });

  it('behind a reverse proxy, trusts exactly the configured public origin whatever Host the proxy sends', () => {
    const proxied = { listenHost: '0.0.0.0', publicOrigin: 'https://tarjuman.example.com' };
    expect(
      checkRequestOrigin({
        ...proxied,
        hostHeader: 'tarjuman:8787',
        originHeader: 'https://tarjuman.example.com',
      }),
    ).toBeNull();
    expect(
      checkRequestOrigin({
        ...proxied,
        hostHeader: '127.0.0.1:8787',
        originHeader: 'https://TARJUMAN.example.com',
      }),
    ).toBeNull();
    expect(
      checkRequestOrigin({ ...proxied, hostHeader: 'tarjuman:8787', originHeader: 'https://evil.example' }),
    ).toMatch(/cross-origin/);
    expect(
      checkRequestOrigin({ ...proxied, hostHeader: 'tarjuman:8787', originHeader: undefined }),
    ).toBeNull();
  });
});

describe('project root', () => {
  it('is the folder that contains package.json, found from src/server and from dist/server', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tarjuman-root-'));
    try {
      writeFileSync(path.join(root, 'package.json'), '{}');
      for (const sub of ['src/server', 'dist/server']) {
        mkdirSync(path.join(root, sub), { recursive: true });
        expect(findProjectRoot(path.join(root, sub))).toBe(root);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves DATA_DIR and WEB_DIR against the project root, not the working directory', () => {
    expect(PROJECT_ROOT).toBe(path.resolve(import.meta.dirname, '../..'));
    const config = loadConfig({});
    expect(config.dataDir).toBe(path.join(PROJECT_ROOT, 'data'));
    expect(config.webDir).toBe(path.join(PROJECT_ROOT, 'dist', 'web'));
  });

  it('keeps absolute DATA_DIR and WEB_DIR values and honours a given base directory', () => {
    const abs = path.resolve(tmpdir(), 'somewhere');
    const config = loadConfig({ DATA_DIR: abs, WEB_DIR: path.join(abs, 'web') }, '/base');
    expect(config.dataDir).toBe(abs);
    expect(config.webDir).toBe(path.join(abs, 'web'));
    expect(loadConfig({ DATA_DIR: 'state' }, '/base').dataDir).toBe(path.resolve('/base', 'state'));
  });
});

describe('room settings', () => {
  it('reads ROOM_SERVER and ROOM_TOKEN trimmed, and treats empty as not set', () => {
    expect(
      loadConfig({ ROOM_SERVER: '  hub.example.com ', ROOM_TOKEN: ' secret-token ' }, '/app').room,
    ).toEqual({
      server: 'hub.example.com',
      token: 'secret-token',
    });
    expect(loadConfig({ ROOM_SERVER: '   ', ROOM_TOKEN: '' }, '/app').room).toEqual({
      server: undefined,
      token: undefined,
    });
    expect(loadConfig({}, '/app').room).toEqual({ server: undefined, token: undefined });
  });
});
