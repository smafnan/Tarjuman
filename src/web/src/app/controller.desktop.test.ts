import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CAPTURE_PORT_MESSAGE,
  type AppCaptureEvent,
  type AppCaptureRequest,
  type AppCaptureStarted,
  type AudioApp,
  type AudioAppList,
  type DesktopBridge,
} from '../../../shared/desktop';
import {
  FakeAudioContext,
  FakeWebSocket,
  fakeStream,
  installBrowser,
  loadApp,
  uninstallBrowser,
} from '../testing/harness';

/**
 * The controller in the desktop app: listening to one program through the bridge that the
 * app's preload script puts on the page. The bridge, the window that carries the sound's port
 * and the worklet nodes are stand-ins; the rest is the real controller, store and capture.
 */

afterEach(() => {
  uninstallBrowser();
});

const TEAMS: AudioApp = { exe: 'ms-teams.exe', name: 'Microsoft Teams', playing: false };
const CAPTURE_ID = 7;
const ORIGIN = 'http://localhost:8787';

class FakeWorkletNode {
  readonly port = { postMessage: vi.fn() };
  connect(): void {}
  disconnect(): void {}
}

/** A context that also has the parts the program's sound needs. */
class DesktopAudioContext extends FakeAudioContext {
  readonly audioWorklet = { addModule: vi.fn(async () => undefined) };
  createMediaStreamDestination() {
    return { stream: fakeStream('Program'), connect: () => undefined };
  }
}

interface FakeBridge extends DesktopBridge {
  started: AppCaptureRequest[];
  stopped: number[];
  volumes: [number, number][];
  busy: boolean[];
  /** What listAudioApps answers. */
  list: AudioAppList;
  /** The program is muted in the Windows mixer when the capture starts: the app says so at once. */
  mutedFromTheStart: boolean;
  /** What the app reports while a capture runs. */
  emit(event: AppCaptureEvent): void;
}

function fakeBridge(deliverPort: (id: number, port: unknown) => void): FakeBridge {
  const listeners = new Set<(event: AppCaptureEvent) => void>();
  const bridge: FakeBridge = {
    version: 'test',
    started: [],
    stopped: [],
    volumes: [],
    busy: [],
    list: { supported: true, apps: [TEAMS] },
    mutedFromTheStart: false,
    async listAudioApps() {
      return bridge.list;
    },
    async startAppCapture(request): Promise<AppCaptureStarted> {
      bridge.started.push(request);
      // The app posts the sound's port to the page before it answers, and its first news too.
      deliverPort(CAPTURE_ID, { sound: true });
      if (bridge.mutedFromTheStart) bridge.emit({ id: CAPTURE_ID, type: 'muted', muted: true });
      return { id: CAPTURE_ID, label: 'Microsoft Teams', sampleRate: 48_000 };
    },
    stopAppCapture(id) {
      bridge.stopped.push(id);
    },
    setAppCaptureVolume(id, volume) {
      bridge.volumes.push([id, volume]);
    },
    onAppCaptureEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setBusy(busy) {
      bridge.busy.push(busy);
    },
    setTheme() {},
    emit(event) {
      for (const listener of [...listeners]) listener(event);
    },
  };
  return bridge;
}

async function tick(ms = 20): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

/**
 * The page has loaded in the desktop app (or in a browser, with `desktop: false`).
 * `saved`: what an earlier visit saved; undefined is the very first start.
 */
async function openPage(saved?: unknown, options: { desktop?: boolean; cableAdopted?: boolean } = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  installBrowser(saved);
  if (options.cableAdopted) globalThis.localStorage.setItem('tarjuman.cable-adopted', '1');
  let onMessage: ((event: unknown) => void) | null = null;
  const page = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (type === 'message') onMessage = listener;
    },
  };
  vi.stubGlobal('window', page);
  vi.stubGlobal('AudioContext', DesktopAudioContext);
  vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
  const bridge = fakeBridge((id, port) =>
    onMessage?.({ source: page, origin: ORIGIN, data: { type: CAPTURE_PORT_MESSAGE, id }, ports: [port] }),
  );
  if (options.desktop !== false) vi.stubGlobal('tarjumanDesktop', bridge);

  const app = await loadApp();
  const controller = app.createController();
  await controller.init();
  FakeWebSocket.instances[0]!.accept();
  const state = () => app.useAppStore.getState();
  return { app, controller, bridge, incoming: () => state().channels.incoming, state };
}

const PROGRAM = { incoming: { sourceKind: 'app', appTarget: 'ms-teams.exe' } };

describe('listening to a program', () => {
  it('asks the bridge for the program with the volume it stays at', async () => {
    const { controller, bridge, incoming } = await openPage({
      incoming: { ...PROGRAM.incoming, originalGain: 0.25 },
    });
    const starting = controller.startChannel('incoming');
    await tick();
    await starting;

    expect(bridge.started).toEqual([{ target: 'ms-teams.exe', volume: 0.25 }]);
    expect(incoming().capture).toBe('capturing');
    expect(incoming().sourceLabel).toBe('Microsoft Teams');
  });

  it('turns the program down instead of replaying it', async () => {
    const { controller, incoming } = await openPage(PROGRAM);
    const starting = controller.startChannel('incoming');
    await tick();
    await starting;

    expect(incoming().turnsDownOriginal).toBe(true);
    expect(incoming().replaysOriginal).toBe(false);
  });

  it('listens to the calling app that runs when the program is left on automatic', async () => {
    const { controller, bridge, incoming } = await openPage({
      incoming: { sourceKind: 'app', appTarget: '' },
    });
    const starting = controller.startChannel('incoming');
    await tick();
    await starting;

    expect(bridge.started[0]!.target).toBe('ms-teams.exe');
    expect(incoming().capture).toBe('capturing');
  });

  it('tells the person to start the calling app when automatic finds none', async () => {
    const { controller, bridge, incoming } = await openPage({
      incoming: { sourceKind: 'app', appTarget: '' },
    });
    bridge.list = { supported: true, apps: [{ exe: 'vlc.exe', name: 'VLC', playing: true }] };
    const starting = controller.startChannel('incoming');
    await tick();
    await starting;

    expect(bridge.started).toEqual([]);
    expect(incoming().capture).toBe('error');
    expect(incoming().captureError).toContain('No calling app is running');
    expect(incoming().captureError).toContain('Start Teams');
  });

  it('changes how loud the program stays once per change', async () => {
    const { controller, bridge } = await openPage(PROGRAM);
    const starting = controller.startChannel('incoming');
    await tick();
    await starting;

    controller.updateSettings({ incoming: { originalGain: 0.4 } });
    expect(bridge.volumes).toEqual([[CAPTURE_ID, 0.4]]);
    controller.updateSettings({ incoming: { originalGain: 0.4 } });
    controller.updateSettings({ incoming: { duckOriginal: false } });
    expect(bridge.volumes).toHaveLength(1);
    controller.updateSettings({ incoming: { originalGain: 0.6 } });
    expect(bridge.volumes).toEqual([
      [CAPTURE_ID, 0.4],
      [CAPTURE_ID, 0.6],
    ]);
  });

  it('listens to everything without turning anything down', async () => {
    const { controller, bridge, incoming } = await openPage({
      incoming: { sourceKind: 'app', appTarget: '*' },
    });
    const starting = controller.startChannel('incoming');
    await tick();
    await starting;

    expect(bridge.started).toEqual([{ target: '*', volume: null }]);
    expect(incoming().turnsDownOriginal).toBe(false);
    controller.updateSettings({ incoming: { originalGain: 0.5 } });
    expect(bridge.volumes).toEqual([]);
  });

  it('hands the sound to the worklet through the port the app posted', async () => {
    const { controller } = await openPage(PROGRAM);
    const starting = controller.startChannel('incoming');
    await tick();
    await starting;

    const context = FakeAudioContext.instances.find((found) => found.options.sampleRate !== undefined) as
      DesktopAudioContext | undefined;
    expect(context?.options.sampleRate).toBe(48_000);
    expect(context?.audioWorklet.addModule).toHaveBeenCalledWith('/worklets/pcm-source.js');
  });

  it('stops the capture of the program when the channel stops', async () => {
    const { controller, bridge, incoming } = await openPage(PROGRAM);
    const starting = controller.startChannel('incoming');
    await tick();
    await starting;

    controller.stopChannel('incoming');
    expect(bridge.stopped).toEqual([CAPTURE_ID]);
    expect(incoming().capture).toBe('idle');
    expect(incoming().turnsDownOriginal).toBe(false);
  });

  it('warns while the program is muted and takes the warning back when it is not', async () => {
    const { controller, bridge, incoming, state } = await openPage(PROGRAM);
    const starting = controller.startChannel('incoming');
    await tick();
    await starting;

    bridge.emit({ id: CAPTURE_ID, type: 'muted', muted: true });
    expect(incoming().captureWarning).toContain('Microsoft Teams is muted in the Windows volume mixer');
    expect(state().notices.some((notice) => notice.level === 'warning')).toBe(true);

    bridge.emit({ id: CAPTURE_ID, type: 'muted', muted: false });
    expect(incoming().captureWarning).toBeNull();
  });

  it('ignores what the app reports about another capture', async () => {
    const { controller, bridge, incoming } = await openPage(PROGRAM);
    const starting = controller.startChannel('incoming');
    await tick();
    await starting;

    bridge.emit({ id: CAPTURE_ID + 1, type: 'muted', muted: true });
    bridge.emit({ id: CAPTURE_ID + 1, type: 'ended', reason: 'exited', message: 'gone' });
    expect(incoming().captureWarning).toBeNull();
    expect(incoming().capture).toBe('capturing');
  });

  it('stops the channel and says why when the program ends', async () => {
    const { controller, bridge, incoming, state } = await openPage(PROGRAM);
    const starting = controller.startChannel('incoming');
    await tick();
    await starting;

    bridge.emit({ id: CAPTURE_ID, type: 'ended', reason: 'exited', message: 'Microsoft Teams was closed.' });
    await tick();

    expect(incoming().capture).toBe('idle');
    expect(bridge.stopped).toEqual([CAPTURE_ID]);
    expect(state().notices.some((notice) => notice.message.includes('Microsoft Teams was closed.'))).toBe(
      true,
    );
  });
});

describe('the list of programs', () => {
  it('comes from the bridge in the desktop app', async () => {
    const { controller } = await openPage({});
    expect(await controller.listAudioApps()).toEqual({ supported: true, apps: [TEAMS] });
  });

  it('is empty and unsupported without the bridge', async () => {
    const { controller } = await openPage({}, { desktop: false });
    expect(await controller.listAudioApps()).toEqual({ supported: false, apps: [] });
  });

  it('says that the lookup failed, not that this Windows cannot do it, when the bridge fails', async () => {
    const { controller, bridge } = await openPage({});
    bridge.listAudioApps = () => Promise.reject(new Error('gone'));
    const list = await controller.listAudioApps();
    expect(list.supported).toBe(true);
    expect(list.apps).toEqual([]);
    expect(list.problem).toContain('gone');
  });
});

describe('what goes wrong before a program is heard', () => {
  it('warns about a program that was muted before the capture began', async () => {
    const { controller, bridge, incoming } = await openPage(PROGRAM);
    bridge.mutedFromTheStart = true;
    const starting = controller.startChannel('incoming');
    await tick();
    await starting;

    expect(incoming().capture).toBe('capturing');
    expect(incoming().captureWarning).toContain('muted in the Windows volume mixer');
  });

  it('says why when the programs cannot even be looked up', async () => {
    const { controller, bridge, incoming } = await openPage({
      incoming: { sourceKind: 'app', appTarget: '' },
    });
    bridge.list = { supported: true, apps: [], problem: 'The audio helper could not be run.' };
    const starting = controller.startChannel('incoming');
    await tick();
    await starting;

    expect(incoming().capture).toBe('error');
    expect(incoming().captureError).toBe('The audio helper could not be run.');
    expect(bridge.started).toEqual([]);
  });
});

describe('the virtual cable, the first time one is seen', () => {
  it('becomes the place my translated voice goes to, and a notice says so', async () => {
    const { state } = await openPage(undefined);
    expect(state().settings.outgoing.sinkId).toBe('cable-id');
    expect(state().notices.some((notice) => notice.message.includes('CABLE Input'))).toBe(true);
  });

  it('also when other settings were saved before, as long as no output was chosen', async () => {
    const { state } = await openPage({ pauseMs: 800 });
    expect(state().settings.outgoing.sinkId).toBe('cable-id');
  });

  it('happens once: the system default, chosen afterwards, stays', async () => {
    const { controller, state } = await openPage(undefined);
    controller.updateSettings({ outgoing: { sinkId: '' } });
    await controller.refreshDevices();
    expect(state().settings.outgoing.sinkId).toBe('');
  });

  it('is left alone when it was adopted on an earlier start', async () => {
    const { state } = await openPage({}, { cableAdopted: true });
    expect(state().settings.outgoing.sinkId).toBe('');
    expect(state().notices).toEqual([]);
  });

  it('is left alone in a browser', async () => {
    const { state } = await openPage(undefined, { desktop: false });
    expect(state().settings.outgoing.sinkId).toBe('');
  });
});

describe('the window of the desktop app', () => {
  it('is told that a call is being interpreted while a channel captures', async () => {
    const { controller, bridge } = await openPage(PROGRAM);
    const starting = controller.startChannel('incoming');
    await tick();
    await starting;
    controller.stopChannel('incoming');

    expect(bridge.busy.at(-1)).toBe(false);
    expect(bridge.busy).toContain(true);
  });
});
