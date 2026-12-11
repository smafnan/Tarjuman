import { createWriteStream, existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  MessageChannelMain,
  nativeTheme,
  screen,
  session,
  shell,
  utilityProcess,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type UtilityProcess,
} from 'electron';

import {
  CAPTIONS_WINDOW_NAME,
  EVERYTHING,
  outputOfTarget,
  type AppCaptureRequest,
  type AppCaptureStarted,
  type AudioAppList,
} from '../shared/desktop';
import { loadEnvFile } from '../server/env';
import { AppAudio } from './appAudio';
import { CHANNELS, VERSION_ARGUMENT, type Result } from './channels';
import { startFailure, type EngineMessage } from './engine';
import { desktopPaths, serverEnvironment } from './paths';
import { externalUrl, isAppUrl, permissionAllowed } from './policy';
import {
  captionsCorner,
  readWindowState,
  restoreBounds,
  writeWindowState,
  type Bounds,
  type WindowState,
} from './windowState';

/**
 * Tarjuman as a desktop app: one window that shows Tarjuman's page, the server behind it in a
 * process of its own, and the bridge through which the page listens to a calling app.
 *
 * The page is the same one a browser shows (`npm start`). It is loaded from the app's own
 * server on this computer, at a fixed address, because its settings and its choice of audio
 * devices belong to that address.
 */

const MAIN_SIZE = { width: 1180, height: 800 };
const MAIN_MIN = { width: 400, height: 520 };
const CAPTIONS_SIZE = { width: 460, height: 250 };
const CAPTIONS_MIN = { width: 260, height: 110 };
/** The page's ground colour, so that a window is never white while it loads. */
const GROUND = { dark: '#08090a', light: '#f0efeb' };
const ENGINE_START_TIMEOUT_MS = 30_000;
const VOLUME_RESTORE_INTERVAL_MS = 20_000;
/** The page's process may fail twice within this time and be loaded again; a third time ends the app. */
const CRASH_WINDOW_MS = 60_000;

const paths = desktopPaths({
  packaged: app.isPackaged,
  appData: app.getPath('appData'),
  localAppData: process.env.LOCALAPPDATA ?? app.getPath('appData'),
  appRoot: app.getAppPath(),
  resources: process.resourcesPath,
  home: process.env.TARJUMAN_DESKTOP_HOME || undefined,
});
const logFile = path.join(paths.logs, 'tarjuman.log');

// Before anything else touches the profile: the lock below lives in it.
app.setPath('userData', paths.profile);
app.setAppUserModelId('Tarjuman.Desktop');

const audio = new AppAudio({ helper: paths.helper, stateFile: paths.volumeState, selfPid: process.pid });

let origin = '';
let engine: UtilityProcess | null = null;
let mainWindow: BrowserWindow | null = null;
let captionsWindow: BrowserWindow | null = null;
let windowState: WindowState = {};
/** A call is being interpreted: closing the window asks first. */
let busy = false;
let quitting = false;
let theme: 'dark' | 'light' = 'dark';

// ---------------------------------------------------------------------------------------
// The engine: Tarjuman's server
// ---------------------------------------------------------------------------------------

class StartError extends Error {}

function startEngine(): Promise<void> {
  return new Promise((resolve, reject) => {
    const base = { ...process.env };
    const envFile = loadEnvFile(paths.envFile, base);
    const { env, port } = serverEnvironment(base, paths);

    mkdirSync(paths.logs, { recursive: true });
    // The log of the start before this one stays: it says why that one ended.
    if (existsSync(logFile)) {
      try {
        renameSync(logFile, path.join(paths.logs, 'tarjuman.previous.log'));
      } catch {
        // Held open by something else: it is overwritten instead.
      }
    }
    const log = createWriteStream(logFile, { flags: 'w' });
    log.on('error', () => undefined);
    if (envFile.problem) log.write(`${envFile.problem}\n`);

    const child = utilityProcess.fork(path.join(import.meta.dirname, 'server.js'), [], {
      env,
      stdio: 'pipe',
      serviceName: 'Tarjuman engine',
    });
    child.stdout?.pipe(log, { end: false });
    child.stderr?.pipe(log, { end: false });

    let started = false;
    let failed = false;
    const fail = (message: string) => {
      if (started || failed) return;
      failed = true;
      clearTimeout(timer);
      child.kill();
      reject(new StartError(message));
    };
    const timer = setTimeout(
      () =>
        fail(
          `Tarjuman did not start within ${ENGINE_START_TIMEOUT_MS / 1_000} seconds.\n\nDetails: ${logFile}`,
        ),
      ENGINE_START_TIMEOUT_MS,
    );

    child.on('message', (message: EngineMessage) => {
      if (message.type === 'failed') {
        fail(startFailure(message, { port, envFile: paths.envFile, logFile }));
      } else if (message.type === 'ready' && !failed) {
        started = true;
        clearTimeout(timer);
        engine = child;
        origin = `http://127.0.0.1:${message.port}`;
        resolve();
      }
    });
    child.on('exit', () => {
      log.end();
      if (engine === child) engine = null;
      if (!started) fail(`Tarjuman's engine stopped while it was starting.\n\nDetails: ${logFile}`);
      else if (!quitting) engineStopped();
    });
  });
}

function engineStopped(): void {
  const choice = dialog.showMessageBoxSync({
    type: 'error',
    title: 'Tarjuman',
    message: "Tarjuman's engine stopped unexpectedly.",
    detail: `Details: ${logFile}`,
    buttons: ['Start it again', 'Quit'],
    defaultId: 0,
    cancelId: 1,
  });
  if (choice !== 0) {
    app.quit();
    return;
  }
  startEngine().then(() => mainWindow?.reload(), fatal);
}

function stopEngine(): Promise<void> {
  const child = engine;
  if (!child) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve();
    }, 3_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.postMessage({ type: 'shutdown' });
  });
}

function fatal(error: unknown): void {
  const message =
    error instanceof StartError
      ? error.message
      : `Tarjuman could not start: ${error instanceof Error ? error.message : String(error)}`;
  dialog.showErrorBox('Tarjuman', message);
  quitting = true;
  app.quit();
}

// ---------------------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------------------

function screens(): Bounds[] {
  return screen.getAllDisplays().map((display) => display.workArea);
}

function saveWindowState(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    windowState.main = { ...mainWindow.getNormalBounds(), maximized: mainWindow.isMaximized() };
  }
  if (captionsWindow && !captionsWindow.isDestroyed()) windowState.captions = captionsWindow.getBounds();
  writeWindowState(paths.windowState, windowState);
}

function createMainWindow(): BrowserWindow {
  const bounds = restoreBounds(windowState.main, screens(), MAIN_SIZE, MAIN_MIN);
  const window = new BrowserWindow({
    ...bounds,
    minWidth: MAIN_MIN.width,
    minHeight: MAIN_MIN.height,
    show: false,
    title: 'Tarjuman',
    backgroundColor: GROUND[theme],
    ...(existsSync(paths.icon) ? { icon: paths.icon } : {}),
    webPreferences: {
      preload: path.join(import.meta.dirname, 'preload.cjs'),
      additionalArguments: [`${VERSION_ARGUMENT}${app.getVersion()}`],
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // Behind the call's window the page must keep its pace: it is interpreting.
      backgroundThrottling: false,
      // The translated voice starts by itself, without a click on the page.
      autoplayPolicy: 'no-user-gesture-required',
      // Chromium's spell checker fetches its dictionaries from the internet.
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  if (windowState.main?.maximized) window.maximize();
  window.once('ready-to-show', () => window.show());
  // The window is called Tarjuman, whatever the page's title says.
  window.on('page-title-updated', (event) => event.preventDefault());

  window.on('close', (event) => {
    saveWindowState();
    if (!busy || quitting) return;
    event.preventDefault();
    // Not the blocking kind of dialog: the call's sound passes through this process, and it
    // is still being interpreted while the question is open.
    void dialog
      .showMessageBox(window, {
        type: 'question',
        title: 'Tarjuman',
        message: 'A call is being interpreted.',
        detail: 'Quitting ends the interpretation for both sides.',
        buttons: ['Keep interpreting', 'Quit Tarjuman'],
        defaultId: 0,
        cancelId: 0,
      })
      .then(({ response }) => {
        if (response !== 1 || window.isDestroyed()) return;
        busy = false;
        window.close();
      });
  });
  window.on('closed', () => {
    mainWindow = null;
    captionsWindow?.close();
  });
  // Windows is shutting down or the person is logging off: `before-quit` does not come then,
  // and the calling program must still get its volume back.
  const sessionEnds = () => void audio.stopAll();
  window.on('query-session-end', sessionEnds);
  window.on('session-end', sessionEnds);

  const contents = window.webContents;
  contents.setWindowOpenHandler(({ url, frameName }) => {
    if (frameName === CAPTIONS_WINDOW_NAME && isAppUrl(url || 'about:blank', origin)) {
      return { action: 'allow', overrideBrowserWindowOptions: captionsWindowOptions(window) };
    }
    const link = externalUrl(url);
    if (link) void shell.openExternal(link);
    return { action: 'deny' };
  });
  contents.on('did-create-window', (child, details) => {
    if (details.frameName === CAPTIONS_WINDOW_NAME) adoptCaptionsWindow(child);
    else child.close();
  });
  // A page that starts over has forgotten its captures: nothing may keep running for it.
  contents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) void audio.stopAll();
  });
  let crashes: number[] = [];
  contents.on('render-process-gone', (_event, details) => {
    void audio.stopAll();
    busy = false;
    // The captions were drawn by the page that is gone: an empty frameless window on top of
    // everything, with nothing to close it by, must not stay behind.
    captionsWindow?.destroy();
    if (details.reason === 'clean-exit' || quitting) return;
    // Once is a hiccup of the graphics driver; again and again within a minute is not cured
    // by reloading.
    const now = Date.now();
    crashes = [...crashes.filter((at) => now - at < CRASH_WINDOW_MS), now];
    if (crashes.length <= 2) window.reload();
    else
      fatal(new StartError(`Tarjuman's window stopped working (${details.reason}).\n\nDetails: ${logFile}`));
  });
  if (!app.isPackaged) {
    contents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown' && input.key === 'F12') contents.toggleDevTools();
    });
  }
  return window;
}

function captionsWindowOptions(owner: BrowserWindow): Electron.BrowserWindowConstructorOptions {
  const display = screen.getDisplayMatching(owner.getBounds()).workArea;
  const fallback = captionsCorner(display, CAPTIONS_SIZE);
  const saved = restoreBounds(windowState.captions, screens(), CAPTIONS_SIZE, CAPTIONS_MIN);
  return {
    ...fallback,
    ...saved,
    minWidth: CAPTIONS_MIN.width,
    minHeight: CAPTIONS_MIN.height,
    title: 'Tarjuman captions',
    // Its own bar is the handle it is moved by (see captions.css).
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    show: false,
    backgroundColor: GROUND[theme],
  };
}

function adoptCaptionsWindow(window: BrowserWindow): void {
  // One at a time: an earlier one that is still there has lost its page.
  if (captionsWindow && captionsWindow !== window && !captionsWindow.isDestroyed()) captionsWindow.destroy();
  captionsWindow = window;
  // At the highest level Windows has: the call may be shared full screen.
  window.setAlwaysOnTop(true, 'screen-saver');
  // Without taking the keyboard from the window the person is working in.
  window.once('ready-to-show', () => window.showInactive());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.on('close', saveWindowState);
  window.on('closed', () => {
    if (captionsWindow === window) captionsWindow = null;
  });
}

// ---------------------------------------------------------------------------------------
// What the page may do
// ---------------------------------------------------------------------------------------

function guardSession(): void {
  const defaults = session.defaultSession;
  defaults.setPermissionRequestHandler((contents, permission, callback, details) => {
    const mediaTypes = 'mediaTypes' in details ? details.mediaTypes : undefined;
    callback(
      permissionAllowed({ permission, url: details.requestingUrl || contents.getURL(), mediaTypes }, origin),
    );
  });
  defaults.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    const mediaTypes = details.mediaType ? [details.mediaType] : undefined;
    return permissionAllowed({ permission, url: requestingOrigin, mediaTypes }, origin);
  });

  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (event) => event.preventDefault());
    contents.on('will-navigate', (event, url) => {
      if (isAppUrl(url, origin)) return;
      // The window never leaves Tarjuman: a link to somewhere else opens in the browser.
      event.preventDefault();
      const link = externalUrl(url);
      if (link) void shell.openExternal(link);
    });
  });
}

/** True for a message from Tarjuman's own page in the main window. */
function fromPage(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame;
  return (
    mainWindow !== null &&
    event.sender === mainWindow.webContents &&
    frame !== null &&
    frame === mainWindow.webContents.mainFrame &&
    isAppUrl(frame.url, origin) &&
    frame.url !== 'about:blank'
  );
}

function parseCaptureRequest(value: unknown): AppCaptureRequest | null {
  if (typeof value !== 'object' || value === null) return null;
  const { target, volume, avoidOutput } = value as Record<string, unknown>;
  if (typeof target !== 'string' || target === '' || target.length > 260) return null;
  const output = outputOfTarget(target);
  if (output !== null) {
    if (!helperValue(output)) return null;
  } else if (target !== EVERYTHING && (!/^[^\\/:*?"<>|]+$/.test(target) || !helperValue(target))) {
    return null;
  }
  if (volume !== null && (typeof volume !== 'number' || !Number.isFinite(volume))) return null;
  if (avoidOutput === undefined) return { target, volume };
  if (typeof avoidOutput !== 'string' || avoidOutput.length > 260 || !helperValue(avoidOutput)) return null;
  return { target, volume, avoidOutput };
}

/**
 * A name reaches the helper as one argument of its own: printable text only, and never one
 * that starts with a dash, which the helper would read as one of its options.
 */
function helperValue(text: string): boolean {
  return (
    !text.startsWith('-') &&
    ![...text].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  );
}

function connectPage(): void {
  ipcMain.handle(CHANNELS.audioApps, async (event): Promise<Result<AudioAppList>> => {
    if (!fromPage(event)) return { ok: false, message: 'Not allowed.' };
    return { ok: true, value: await audio.list() };
  });

  ipcMain.handle(CHANNELS.captureStart, async (event, value: unknown): Promise<Result<AppCaptureStarted>> => {
    const request = parseCaptureRequest(value);
    if (!fromPage(event) || !request) return { ok: false, message: 'Not allowed.' };
    const contents = event.sender;
    const { port1: ours, port2: theirs } = new MessageChannelMain();
    let id: number | null = null;
    try {
      const started = await audio.start(request, {
        sound: (pcm) => ours.postMessage(pcm),
        event: (captureEvent) => {
          if (!contents.isDestroyed()) contents.send(CHANNELS.captureEvent, captureEvent);
          if (captureEvent.type === 'ended') ours.close();
        },
      });
      id = started.id;
      contents.postMessage(CHANNELS.capturePort, started.id, [theirs]);
      return { ok: true, value: started };
    } catch (error) {
      // Also when the page went away while the capture was starting: nobody would stop it.
      if (id !== null) audio.stop(id);
      ours.close();
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.on(CHANNELS.captureStop, (event, id: unknown) => {
    if (fromPage(event) && typeof id === 'number') audio.stop(id);
  });
  ipcMain.on(CHANNELS.captureVolume, (event, id: unknown, volume: unknown) => {
    if (fromPage(event) && typeof id === 'number' && typeof volume === 'number') audio.setVolume(id, volume);
  });
  ipcMain.on(CHANNELS.busy, (event, value: unknown) => {
    if (fromPage(event)) busy = value === true;
  });
  ipcMain.on(CHANNELS.theme, (event, value: unknown) => {
    if (!fromPage(event)) return;
    theme = value === 'light' ? 'light' : 'dark';
    // The frame of the window follows the page, not the Windows setting.
    nativeTheme.themeSource = theme;
    mainWindow?.setBackgroundColor(GROUND[theme]);
  });
}

// ---------------------------------------------------------------------------------------
// Start and end
// ---------------------------------------------------------------------------------------

async function start(): Promise<void> {
  nativeTheme.themeSource = theme;
  // No menu bar: the page has its own controls, and the standard menu would offer "Reload".
  Menu.setApplicationMenu(null);
  windowState = readWindowState(paths.windowState);
  // A capture that was killed with the app last time left a program turned down. It gets its
  // volume back once it plays again, which may be later than now: looked at now and then.
  void audio.restore();
  setInterval(() => void audio.restore(), VOLUME_RESTORE_INTERVAL_MS).unref();
  await startEngine();
  guardSession();
  connectPage();
  mainWindow = createMainWindow();
  await mainWindow.loadURL(`${origin}/`);
}

if (!app.requestSingleInstanceLock()) {
  // Tarjuman is already open: that one comes to the front (see below) and this one ends.
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  app.on('window-all-closed', () => app.quit());

  let cleaned = false;
  app.on('before-quit', (event) => {
    quitting = true;
    if (cleaned) return;
    event.preventDefault();
    // Other programs get their volume back, and the engine closes its connections, first.
    void Promise.all([audio.stopAll(), stopEngine()]).finally(() => {
      cleaned = true;
      app.quit();
    });
  });

  app.whenReady().then(start).catch(fatal);
}
