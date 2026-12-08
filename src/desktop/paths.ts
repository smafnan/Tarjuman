import path from 'node:path';

/** Where the desktop app keeps and finds things. */
export interface DesktopPaths {
  /** Keys (keys.json) and the optional settings file. Undefined: the project's own data folder. */
  data: string | undefined;
  /** Optional NAME=value settings, as in .env.example. */
  envFile: string;
  /** What Chromium keeps for the page: its settings, and caches. */
  profile: string;
  /** The log of the last start. */
  logs: string;
  /** Position and size of the windows. */
  windowState: string;
  /** Volumes of other programs that are still to be given back (see TarjumanAudio.cs). */
  volumeState: string;
  /** TarjumanAudio.exe. */
  helper: string;
  /** The window icon; it exists in the installed app only. */
  icon: string;
}

export interface PathInput {
  /** True for the installed app, false when started from the project (`npm run desktop`). */
  packaged: boolean;
  /** %APPDATA% and %LOCALAPPDATA%. */
  appData: string;
  localAppData: string;
  /** The folder with package.json: the project, or the app inside the installation. */
  appRoot: string;
  /** The `resources` folder of the installed app. */
  resources: string;
  /** TARJUMAN_DESKTOP_HOME: keep everything in this one folder (tests, a second copy). */
  home?: string;
}

/**
 * The installed app keeps keys in %APPDATA%\Tarjuman, where the installer of the browser
 * version put them, so they survive updates and the move to the desktop app. Started from
 * the project it uses the project's .env and data, like `npm start`, and a profile of its
 * own, so that it can run next to the installed app.
 */
export function desktopPaths(input: PathInput): DesktopPaths {
  const helperName = 'TarjumanAudio.exe';
  if (input.home) {
    return {
      data: path.join(input.home, 'data'),
      envFile: path.join(input.home, '.env'),
      profile: path.join(input.home, 'profile'),
      logs: path.join(input.home, 'logs'),
      windowState: path.join(input.home, 'windows.json'),
      volumeState: path.join(input.home, 'volumes.txt'),
      helper: input.packaged
        ? path.join(input.resources, helperName)
        : path.join(input.appRoot, 'dist', 'desktop', helperName),
      icon: path.join(input.resources, 'tarjuman.ico'),
    };
  }
  if (input.packaged) {
    const roaming = path.join(input.appData, 'Tarjuman');
    return {
      data: roaming,
      envFile: path.join(roaming, '.env'),
      profile: path.join(roaming, 'profile'),
      logs: path.join(input.localAppData, 'Tarjuman'),
      windowState: path.join(roaming, 'windows.json'),
      volumeState: path.join(roaming, 'volumes.txt'),
      helper: path.join(input.resources, helperName),
      icon: path.join(input.resources, 'tarjuman.ico'),
    };
  }
  const development = path.join(input.appData, 'Tarjuman (development)');
  return {
    data: undefined,
    envFile: path.join(input.appRoot, '.env'),
    profile: path.join(development, 'profile'),
    logs: development,
    windowState: path.join(development, 'windows.json'),
    volumeState: path.join(development, 'volumes.txt'),
    helper: path.join(input.appRoot, 'dist', 'desktop', helperName),
    icon: path.join(input.resources, 'tarjuman.ico'),
  };
}

/** The port the app's own server listens on, on this computer only. */
export const DEFAULT_DESKTOP_PORT = 18797;

/**
 * The environment of the app's server. The port is fixed, because the page's settings and
 * device choices belong to its address: another port would start with none of them.
 */
export function serverEnvironment(
  base: NodeJS.ProcessEnv,
  paths: DesktopPaths,
): { env: Record<string, string>; port: number } {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined) env[name] = value;
  }
  const wanted = Number(env.DESKTOP_PORT);
  const port = Number.isInteger(wanted) && wanted >= 1024 && wanted <= 65535 ? wanted : DEFAULT_DESKTOP_PORT;
  env.PORT = String(port);
  // Never reachable from other computers, whatever a settings file written for a server says.
  env.HOST = '127.0.0.1';
  delete env.ACCESS_TOKEN;
  delete env.PUBLIC_ORIGIN;
  delete env.KEYS_WRITABLE;
  if (paths.data && !env.DATA_DIR) env.DATA_DIR = paths.data;
  return { env, port };
}
