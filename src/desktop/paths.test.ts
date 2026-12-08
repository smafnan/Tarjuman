import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { DEFAULT_DESKTOP_PORT, desktopPaths, serverEnvironment, type DesktopPaths } from './paths';

const base = {
  appData: path.join('C:', 'Users', 'me', 'AppData', 'Roaming'),
  localAppData: path.join('C:', 'Users', 'me', 'AppData', 'Local'),
  appRoot: path.join('C:', 'Program Files', 'Tarjuman', 'resources', 'app'),
  resources: path.join('C:', 'Program Files', 'Tarjuman', 'resources'),
};

describe('desktopPaths', () => {
  it('keeps the installed app in %APPDATA%\\Tarjuman and its log in %LOCALAPPDATA%', () => {
    const roaming = path.join(base.appData, 'Tarjuman');
    expect(desktopPaths({ ...base, packaged: true })).toEqual({
      data: roaming,
      envFile: path.join(roaming, '.env'),
      profile: path.join(roaming, 'profile'),
      logs: path.join(base.localAppData, 'Tarjuman'),
      windowState: path.join(roaming, 'windows.json'),
      volumeState: path.join(roaming, 'volumes.txt'),
      helper: path.join(base.resources, 'TarjumanAudio.exe'),
      icon: path.join(base.resources, 'tarjuman.ico'),
    });
  });

  it('uses the project and a profile of its own when started from the project', () => {
    const development = path.join(base.appData, 'Tarjuman (development)');
    expect(desktopPaths({ ...base, packaged: false })).toEqual({
      data: undefined,
      envFile: path.join(base.appRoot, '.env'),
      profile: path.join(development, 'profile'),
      logs: development,
      windowState: path.join(development, 'windows.json'),
      volumeState: path.join(development, 'volumes.txt'),
      helper: path.join(base.appRoot, 'dist', 'desktop', 'TarjumanAudio.exe'),
      icon: path.join(base.resources, 'tarjuman.ico'),
    });
  });

  it('keeps everything in one folder when a home is given', () => {
    const home = path.join('D:', 'second-copy');
    const found = desktopPaths({ ...base, packaged: false, home });
    expect(found).toEqual({
      data: path.join(home, 'data'),
      envFile: path.join(home, '.env'),
      profile: path.join(home, 'profile'),
      logs: path.join(home, 'logs'),
      windowState: path.join(home, 'windows.json'),
      volumeState: path.join(home, 'volumes.txt'),
      helper: path.join(base.appRoot, 'dist', 'desktop', 'TarjumanAudio.exe'),
      icon: path.join(base.resources, 'tarjuman.ico'),
    });
  });

  it('finds the helper in the resources of the installed app even with a home', () => {
    const found = desktopPaths({ ...base, packaged: true, home: path.join('D:', 'home') });
    expect(found.helper).toBe(path.join(base.resources, 'TarjumanAudio.exe'));
  });
});

describe('serverEnvironment', () => {
  const paths: DesktopPaths = desktopPaths({ ...base, packaged: true });

  it('listens on the fixed port by default', () => {
    const { env, port } = serverEnvironment({}, paths);
    expect(DEFAULT_DESKTOP_PORT).toBe(18797);
    expect(port).toBe(18797);
    expect(env.PORT).toBe('18797');
  });

  it('honours DESKTOP_PORT only when it is a usable port', () => {
    expect(serverEnvironment({ DESKTOP_PORT: '18800' }, paths).port).toBe(18800);
    expect(serverEnvironment({ DESKTOP_PORT: '18800' }, paths).env.PORT).toBe('18800');
    expect(serverEnvironment({ DESKTOP_PORT: '1024' }, paths).port).toBe(1024);
    expect(serverEnvironment({ DESKTOP_PORT: '65535' }, paths).port).toBe(65535);
    for (const bad of ['1023', '80', '65536', '0', '-5', '1.5e3x', 'abc', '', '18800.5', ' ']) {
      expect(serverEnvironment({ DESKTOP_PORT: bad }, paths).port, bad).toBe(DEFAULT_DESKTOP_PORT);
    }
  });

  it('listens on this computer only, whatever the settings say', () => {
    expect(serverEnvironment({ HOST: '0.0.0.0' }, paths).env.HOST).toBe('127.0.0.1');
    expect(serverEnvironment({}, paths).env.HOST).toBe('127.0.0.1');
  });

  it('removes the settings that only make sense for a server', () => {
    const { env } = serverEnvironment(
      {
        ACCESS_TOKEN: 'secret',
        PUBLIC_ORIGIN: 'https://x.example',
        KEYS_WRITABLE: '1',
        LOG_TRANSCRIPTS: '1',
      },
      paths,
    );
    expect(env).not.toHaveProperty('ACCESS_TOKEN');
    expect(env).not.toHaveProperty('PUBLIC_ORIGIN');
    expect(env).not.toHaveProperty('KEYS_WRITABLE');
    expect(env.LOG_TRANSCRIPTS).toBe('1');
  });

  it('points DATA_DIR at the data folder unless one was given', () => {
    expect(serverEnvironment({}, paths).env.DATA_DIR).toBe(paths.data);
    expect(serverEnvironment({ DATA_DIR: 'E:\\mine' }, paths).env.DATA_DIR).toBe('E:\\mine');
  });

  it('leaves DATA_DIR alone when there is no data folder', () => {
    const development = desktopPaths({ ...base, packaged: false });
    expect(serverEnvironment({}, development).env).not.toHaveProperty('DATA_DIR');
    expect(serverEnvironment({ DATA_DIR: 'E:\\mine' }, development).env.DATA_DIR).toBe('E:\\mine');
  });

  it('drops undefined values and does not change what it was given', () => {
    const given: NodeJS.ProcessEnv = { KEEP: 'yes', GONE: undefined, ACCESS_TOKEN: 'secret' };
    const { env } = serverEnvironment(given, paths);
    expect(env.KEEP).toBe('yes');
    expect(env).not.toHaveProperty('GONE');
    expect(given.ACCESS_TOKEN).toBe('secret');
    expect(Object.values(env).every((value) => typeof value === 'string')).toBe(true);
  });
});
