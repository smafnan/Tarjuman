import { contextBridge, ipcRenderer } from 'electron';

import {
  CAPTURE_PORT_MESSAGE,
  DESKTOP_BRIDGE,
  type AppCaptureEvent,
  type AppCaptureRequest,
  type AppCaptureStarted,
  type AudioAppList,
  type CapturePortMessage,
  type DesktopBridge,
} from '../shared/desktop';
import { CHANNELS, VERSION_ARGUMENT, type Result } from './channels';

/**
 * Runs in the page's process before the page, isolated from it: the only place where the
 * page and the app meet. It hands the page `window.tarjumanDesktop` and nothing of Electron.
 */

/** The little of the page's window that is used here (this file is checked without the browser's types). */
declare const window: {
  location: { protocol: string; origin: string };
  postMessage(message: unknown, targetOrigin: string, transfer: readonly unknown[]): void;
};

async function ask<T>(channel: string, ...args: unknown[]): Promise<T> {
  const result = (await ipcRenderer.invoke(channel, ...args)) as Result<T>;
  if (!result.ok) throw new Error(result.message);
  return result.value;
}

const listeners = new Set<(event: AppCaptureEvent) => void>();

const bridge: DesktopBridge = {
  version:
    process.argv.find((argument) => argument.startsWith(VERSION_ARGUMENT))?.slice(VERSION_ARGUMENT.length) ??
    '',
  listAudioApps: () => ask<AudioAppList>(CHANNELS.audioApps),
  startAppCapture: (request: AppCaptureRequest) => ask<AppCaptureStarted>(CHANNELS.captureStart, request),
  stopAppCapture: (id) => ipcRenderer.send(CHANNELS.captureStop, id),
  setAppCaptureVolume: (id, volume) => ipcRenderer.send(CHANNELS.captureVolume, id, volume),
  onAppCaptureEvent: (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  setBusy: (busy) => ipcRenderer.send(CHANNELS.busy, busy),
  setTheme: (theme) => ipcRenderer.send(CHANNELS.theme, theme),
};

// Only Tarjuman's own page gets the bridge, not the empty window it opens for the captions.
if (window.location.protocol === 'http:') {
  ipcRenderer.on(CHANNELS.captureEvent, (_event, captureEvent: AppCaptureEvent) => {
    for (const listener of listeners) listener(captureEvent);
  });
  // A message port cannot cross the bridge as a value: it is posted to the page instead.
  ipcRenderer.on(CHANNELS.capturePort, (event, id: number) => {
    const message: CapturePortMessage = { type: CAPTURE_PORT_MESSAGE, id };
    window.postMessage(message, window.location.origin, event.ports);
  });
  contextBridge.exposeInMainWorld(DESKTOP_BRIDGE, bridge);
}
