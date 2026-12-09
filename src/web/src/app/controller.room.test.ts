import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CAPTURE_PORT_MESSAGE,
  type AppCaptureEvent,
  type AppCaptureRequest,
  type AppCaptureStarted,
  type DesktopBridge,
} from '../../../shared/desktop';
import type { RoomMember, RoomSaying } from '../../../shared/room';
import type { ChannelId } from '../../../shared/settings';
import {
  FakeAudioContext,
  FakeWebSocket,
  fakeStream,
  installBrowser,
  loadApp,
  uninstallBrowser,
} from '../testing/harness';

/**
 * The room of a meeting: the real controller, store, connection and capture channels against a
 * fake browser and a fake server that says what the hub's side of the socket would say.
 */

afterEach(() => {
  uninstallBrowser();
});

async function tick(ms = 20): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

const ROOM = { name: 'Bilal', code: 'standup', server: '', token: '' };
const DEVICES = { outgoing: { sinkId: 'cable-id' }, incoming: { sinkId: 'phones-id', sourceKind: 'device' } };

function member(id: string, fields: Partial<RoomMember> = {}): RoomMember {
  return { id, name: `Member ${id}`, speaks: 'en', active: true, audible: false, ...fields };
}

function saying(fields: Partial<RoomSaying> = {}): RoomSaying {
  return {
    id: 'say-1',
    lang: 'en',
    text: 'Good morning everyone',
    translations: {},
    // The speaker lets the call hear a translated German voice.
    callLang: 'de',
    ...fields,
  };
}

async function openPage(saved: unknown = { room: ROOM, ...DEVICES }) {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const browser = installBrowser(saved);
  const app = await loadApp();
  const controller = app.createController();
  await controller.init();
  const socket = FakeWebSocket.instances[0]!;
  socket.accept();
  const state = () => app.useAppStore.getState();
  const channel = (id: ChannelId) => state().channels[id];
  /** The hub says who is in the room. */
  const roomIs = (members: RoomMember[], you = 'me') =>
    socket.say({ type: 'room.state', state: 'joined', code: 'standup', you, members });
  const sent = (type: string) => socket.json.filter((message) => message.type === type);
  return { browser, app, controller, socket, state, channel, roomIs, sent };
}

describe('joining and leaving', () => {
  it('sends the saved name and room, and no hub when none is saved', async () => {
    const { controller, sent } = await openPage();
    controller.joinRoom();
    expect(sent('room.join')).toEqual([{ type: 'room.join', code: 'standup', name: 'Bilal' }]);
  });

  it('sends the hub and the token when a hub is saved', async () => {
    const { controller, sent } = await openPage({
      room: { ...ROOM, server: 'wss://hub.example/room', token: 'secret' },
    });
    controller.joinRoom();
    expect(sent('room.join')).toEqual([
      {
        type: 'room.join',
        code: 'standup',
        name: 'Bilal',
        server: 'wss://hub.example/room',
        token: 'secret',
      },
    ]);
  });

  it('leaves the room', async () => {
    const { controller, sent } = await openPage();
    controller.joinRoom();
    controller.leaveRoom();
    expect(sent('room.leave')).toEqual([{ type: 'room.leave' }]);
  });
});

describe('what the hub says about the room', () => {
  it('fills the store', async () => {
    const { socket, state } = await openPage();
    const members = [member('me'), member('o1')];
    socket.say({ type: 'room.state', state: 'joined', code: 'standup', you: 'me', members });
    expect(state().room).toEqual({ state: 'joined', code: 'standup', you: 'me', members, detail: null });
  });

  it('keeps the reason of a failure', async () => {
    const { socket, state } = await openPage();
    socket.say({
      type: 'room.state',
      state: 'failed',
      code: null,
      you: null,
      members: [],
      detail: 'The hub did not answer.',
    });
    expect(state().room).toMatchObject({ state: 'failed', detail: 'The hub did not answer.', members: [] });
  });
});

describe('a colleague says something', () => {
  it('shows it under their name, in their language, on the incoming side', async () => {
    const { socket, state } = await openPage();
    socket.say({ type: 'room.said', from: 'o1', name: 'Sara', saying: saying() });
    const [entry] = state().transcript;
    expect(entry).toMatchObject({
      channel: 'incoming',
      speaker: 'Sara',
      sourceLang: 'en',
      sourceText: 'Good morning everyone',
      status: 'translating',
    });
  });

  it('has it interpreted from the text, with what their app translated, and has it spoken when the call does not carry it in my language', async () => {
    const { socket, state } = await openPage();
    socket.say({
      type: 'room.said',
      from: 'o1',
      name: 'Sara',
      saying: saying({ translations: { de: 'Guten Morgen zusammen' } }),
    });
    expect(socket.json.filter((message) => message.type === 'utterance.text')).toEqual([
      {
        type: 'utterance.text',
        id: state().transcript[0]!.id,
        channel: 'incoming',
        text: 'Good morning everyone',
        lang: 'en',
        translations: { de: 'Guten Morgen zusammen' },
        voice: true,
      },
    ]);
  });

  it('does not say the text again when the colleague is heard in their own voice', async () => {
    const { socket, sent } = await openPage();
    const urdu = saying({ lang: 'ur', text: 'سب کو صبح بخیر', callLang: 'ur' });
    socket.say({ type: 'room.said', from: 'o1', name: 'Sara', saying: urdu });
    expect(sent('utterance.text')[0]).toMatchObject({ voice: false });
  });

  it('says a colleague who speaks my language when the call hears a translation of them', async () => {
    const { socket, sent } = await openPage();
    const urdu = saying({ lang: 'ur', text: 'سب کو صبح بخیر', callLang: 'de' });
    socket.say({ type: 'room.said', from: 'o1', name: 'Sara', saying: urdu });
    expect(sent('utterance.text')[0]).toMatchObject({ voice: true });
  });

  it('still says a translation that the call carries too while the call is kept low', async () => {
    const { socket, sent } = await openPage();
    // The call hears Sara in Urdu, my language, and my app keeps the call low under its voice.
    socket.say({ type: 'room.said', from: 'o1', name: 'Sara', saying: saying({ callLang: 'ur' }) });
    expect(sent('utterance.text')[0]).toMatchObject({ voice: true });
  });

  it('leaves a sentence to the call for someone who follows the others in their own language', async () => {
    const german = {
      room: ROOM,
      ...DEVICES,
      session: { channels: { incoming: { sourceLang: 'de', targetLang: 'de' } } },
    };
    const { socket, sent } = await openPage(german);
    // In German already, by the translated voice Sara's app puts into the call.
    socket.say({ type: 'room.said', from: 'o1', name: 'Sara', saying: saying({ callLang: 'de' }) });
    // Sara's own English voice is in the call: German has to come from my app.
    socket.say({
      type: 'room.said',
      from: 'o1',
      name: 'Sara',
      saying: saying({ id: 'say-2', callLang: 'en' }),
    });
    expect(sent('utterance.text').map((message) => message.voice)).toEqual([false, true]);
  });

  it('takes the language of the entry from the transcript that comes back', async () => {
    const { socket, state } = await openPage();
    socket.say({ type: 'room.said', from: 'o1', name: 'Sara', saying: saying() });
    const id = state().transcript[0]!.id;
    socket.say({
      type: 'utterance.transcript',
      id,
      channel: 'incoming',
      lang: 'de',
      text: 'Guten Morgen',
      provider: 'stt',
      ms: 1,
    });
    expect(state().transcript[0]).toMatchObject({ sourceLang: 'de', sourceText: 'Guten Morgen' });
  });

  it('removes the entry when the call turned out to carry the same sentence', async () => {
    const { socket, state } = await openPage();
    socket.say({ type: 'room.said', from: 'o1', name: 'Sara', saying: saying() });
    const id = state().transcript[0]!.id;
    socket.say({ type: 'utterance.dropped', id, channel: 'incoming', reason: 'duplicate' });
    expect(state().transcript).toEqual([]);
  });

  it('shows nothing when the text could not be sent', async () => {
    const { socket, state } = await openPage();
    socket.readyState = 3;
    socket.say({ type: 'room.said', from: 'o1', name: 'Sara', saying: saying() });
    expect(state().transcript).toEqual([]);
  });
});

describe('telling the room whether I am in the call', () => {
  it('sends nothing outside a room', async () => {
    const { controller, channel, sent } = await openPage();
    await controller.startChannel('outgoing');
    await tick();
    expect(channel('outgoing').capture).toBe('capturing');
    expect(sent('room.presence')).toEqual([]);
  });

  it('says once that I am in the call when a capture starts, and that I am not when it stops', async () => {
    const { controller, roomIs, channel, sent } = await openPage();
    roomIs([member('me')]);
    expect(sent('room.presence')).toEqual([]);

    const starting = controller.startChannel('outgoing');
    await tick();
    await starting;
    expect(channel('outgoing').capture).toBe('capturing');
    expect(sent('room.presence')).toEqual([{ type: 'room.presence', active: true, audible: false }]);

    controller.stopChannel('outgoing');
    expect(sent('room.presence')).toEqual([
      { type: 'room.presence', active: true, audible: false },
      { type: 'room.presence', active: false, audible: false },
    ]);
  });

  it('says it again after a room is joined anew while a capture runs', async () => {
    const { controller, roomIs, socket, sent } = await openPage();
    roomIs([member('me')]);
    await controller.startChannel('outgoing');
    await tick();
    expect(sent('room.presence')).toHaveLength(1);

    socket.say({ type: 'room.state', state: 'connecting', code: null, you: null, members: [] });
    roomIs([member('me')]);
    expect(sent('room.presence')).toHaveLength(2);
    expect(sent('room.presence')[1]).toEqual({ type: 'room.presence', active: true, audible: false });
  });
});

describe('a colleague is heard in the call', () => {
  async function listening() {
    const page = await openPage();
    page.roomIs([member('me'), member('o1')]);
    await page.controller.startChannel('incoming');
    await tick();
    expect(page.channel('incoming').capture).toBe('capturing');
    return page;
  }

  it('stops listening to the call while they are audible, and listens again when they are not', async () => {
    const { roomIs, channel } = await listening();
    expect(channel('incoming').gated).toBe(false);

    roomIs([member('me'), member('o1', { audible: true })]);
    expect(channel('incoming').gated).toBe(true);

    roomIs([member('me'), member('o1')]);
    expect(channel('incoming').gated).toBe(false);
  });

  it('does not stop listening for my own voice', async () => {
    const { roomIs, channel } = await listening();
    roomIs([member('me', { audible: true }), member('o1')]);
    expect(channel('incoming').gated).toBe(false);
  });

  it('listens again once the room is gone', async () => {
    const { socket, roomIs, channel } = await listening();
    roomIs([member('me'), member('o1', { audible: true })]);
    expect(channel('incoming').gated).toBe(true);

    socket.say({ type: 'room.state', state: 'off', code: null, you: null, members: [] });
    expect(channel('incoming').gated).toBe(false);
  });
});

describe('the connection is lost', () => {
  it('shows the room as being joined again, and joins it again when the server is back', async () => {
    const { controller, socket, roomIs, state } = await openPage();
    controller.joinRoom();
    roomIs([member('me'), member('o1')]);
    expect(state().room.state).toBe('joined');

    socket.close();
    expect(state().room).toEqual({ state: 'connecting', code: null, you: null, members: [], detail: null });

    await tick(10_000);
    const next = FakeWebSocket.instances[1]!;
    next.accept();
    expect(next.json.filter((message) => message.type === 'room.join')).toEqual([
      { type: 'room.join', code: 'standup', name: 'Bilal' },
    ]);
  });

  it('shows no room when none was wanted, and joins none afterwards', async () => {
    const { socket, roomIs, state } = await openPage();
    roomIs([member('me')]);
    socket.close();
    expect(state().room.state).toBe('off');

    await tick(10_000);
    const next = FakeWebSocket.instances[1]!;
    next.accept();
    expect(next.json.filter((message) => message.type === 'room.join')).toEqual([]);
  });

  it('does not join again after the room was left', async () => {
    const { controller, socket, roomIs, state } = await openPage();
    controller.joinRoom();
    roomIs([member('me')]);
    controller.leaveRoom();
    socket.close();
    expect(state().room.state).toBe('off');

    await tick(10_000);
    const next = FakeWebSocket.instances[1]!;
    next.accept();
    expect(next.json.filter((message) => message.type === 'room.join')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------
// The desktop app
// ---------------------------------------------------------------------------------------

const CAPTURE_ID = 7;
const ORIGIN = 'http://localhost:8787';

class FakeWorkletNode {
  readonly port = { postMessage: vi.fn() };
  connect(): void {}
  disconnect(): void {}
}

class DesktopAudioContext extends FakeAudioContext {
  readonly audioWorklet = { addModule: vi.fn(async () => undefined) };
  createMediaStreamDestination() {
    return { stream: fakeStream('Program'), connect: () => undefined };
  }
}

async function openDesktopPage() {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  installBrowser({ incoming: { sourceKind: 'app', appTarget: 'zoom.exe', originalGain: 0.25 } });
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
  const started: AppCaptureRequest[] = [];
  const bridge: DesktopBridge = {
    version: 'test',
    async listAudioApps() {
      return { supported: true, apps: [{ exe: 'zoom.exe', name: 'Zoom', playing: false }] };
    },
    async startAppCapture(request): Promise<AppCaptureStarted> {
      started.push(request);
      onMessage?.({
        source: page,
        origin: ORIGIN,
        data: { type: CAPTURE_PORT_MESSAGE, id: CAPTURE_ID },
        ports: [{ sound: true }],
      });
      return { id: CAPTURE_ID, label: 'Zoom', sampleRate: 48_000 };
    },
    stopAppCapture() {},
    setAppCaptureVolume() {},
    onAppCaptureEvent(_listener: (event: AppCaptureEvent) => void) {
      return () => undefined;
    },
    setBusy() {},
    setTheme() {},
  };
  vi.stubGlobal('tarjumanDesktop', bridge);

  const app = await loadApp();
  const controller = app.createController();
  await controller.init();
  FakeWebSocket.instances[0]!.accept();
  return { app, controller, started, incoming: () => app.useAppStore.getState().channels.incoming };
}

describe('the calling program, when what they say is only shown', () => {
  it('is turned down while their words are spoken to me', async () => {
    const { controller, started, incoming } = await openDesktopPage();
    const starting = controller.startChannel('incoming');
    await tick();
    await starting;
    expect(started).toEqual([{ target: 'zoom.exe', volume: 0.25 }]);
    expect(incoming().turnsDownOriginal).toBe(true);
  });

  it('keeps its volume when nothing is spoken to me', async () => {
    const { controller, started, incoming } = await openDesktopPage();
    controller.updateSettings({ session: { channels: { incoming: { speak: false } } } });
    const starting = controller.startChannel('incoming');
    await tick();
    await starting;
    expect(started).toEqual([{ target: 'zoom.exe', volume: null }]);
    expect(incoming().turnsDownOriginal).toBe(false);
  });
});
