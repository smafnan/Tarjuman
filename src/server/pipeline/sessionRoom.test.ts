import { describe, expect, it } from 'vitest';

import { tonePcm } from '../../../tests/unit/helpers';
import type { LangCode } from '../../shared/languages';
import type { ServerMessage } from '../../shared/protocol';
import { ROOM_PROTOCOL } from '../../shared/room';
import { DEFAULT_SESSION_SETTINGS, type ChannelId, type SessionSettings } from '../../shared/settings';
import { FallbackChain } from '../providers/chain';
import type {
  MtProvider,
  MtRequest,
  SttProvider,
  SttRequest,
  TtsProvider,
  TtsRequest,
} from '../providers/types';
import type { RoomConnector, RoomSocketEvents } from '../room/link';
import { InterpreterSession } from './session';

const SENTENCE: Record<LangCode, string> = {
  ur: 'ہم اگلے ہفتے نیا ورژن جاری کریں گے۔',
  de: 'Wir veröffentlichen nächste Woche die neue Version.',
  en: 'We will release the new version next week.',
};

interface FakeHubConnection {
  url: string;
  token: string | undefined;
  events: RoomSocketEvents;
  sent: Record<string, unknown>[];
  closed: boolean;
}

function harness(
  settings: SessionSettings = DEFAULT_SESSION_SETTINGS,
  options: { room?: boolean; stt?: (request: SttRequest) => string } = {},
) {
  const sttRequests: SttRequest[] = [];
  const mtRequests: MtRequest[] = [];
  const ttsRequests: TtsRequest[] = [];
  const hubs: FakeHubConnection[] = [];
  const events: ServerMessage[] = [];

  const stt: SttProvider = {
    id: 'stt',
    kind: 'stt',
    label: 'stt',
    requiresKey: false,
    timeoutMs: 5_000,
    isConfigured: () => true,
    supportsLanguage: () => true,
    prepare: () => undefined,
    transcribe: async (request) => {
      sttRequests.push(request);
      return { text: options.stt ? options.stt(request) : SENTENCE[request.language] };
    },
  };
  const mt: MtProvider = {
    id: 'mt',
    kind: 'mt',
    label: 'mt',
    requiresKey: false,
    contextAware: true,
    timeoutMs: 5_000,
    isConfigured: () => true,
    prepare: () => undefined,
    translate: async (request) => {
      mtRequests.push(request);
      return { translations: Object.fromEntries(request.targetLangs.map((lang) => [lang, SENTENCE[lang]])) };
    },
  };
  const tts: TtsProvider = {
    id: 'tts',
    kind: 'tts',
    label: 'tts',
    requiresKey: false,
    timeoutMs: 5_000,
    isConfigured: () => true,
    supportsLanguage: () => true,
    prepare: () => undefined,
    voices: () => [],
    synthesize: async (request) => {
      ttsRequests.push(request);
      return {
        audio: new TextEncoder().encode(request.text),
        mime: 'audio/mpeg',
        voice: request.voice ?? `default-${request.lang}`,
      };
    },
  };

  const connect: RoomConnector = (url, token, socketEvents) => {
    const connection: FakeHubConnection = { url, token, events: socketEvents, sent: [], closed: false };
    hubs.push(connection);
    return {
      send: (text) => void connection.sent.push(JSON.parse(text) as Record<string, unknown>),
      close: () => {
        connection.closed = true;
      },
    };
  };

  const session = new InterpreterSession({
    chains: {
      stt: new FallbackChain('stt', [stt]),
      mt: new FallbackChain('mt', [mt]),
      tts: new FallbackChain('tts', [tts]),
      sttRank: () => 0,
      recognizerMayTranslate: true,
    },
    room:
      options.room === false
        ? undefined
        : { connect, defaults: { server: 'hub.example.com', token: 'install-token' } },
    logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    transport: {
      send: (message) => void events.push(message),
      sendBinary: () => true,
    },
  });
  session.updateSettings(settings);

  const of = <T extends ServerMessage['type']>(type: T) =>
    events.filter((event): event is Extract<ServerMessage, { type: T }> => event.type === type);
  const hub = () => hubs[hubs.length - 1] as FakeHubConnection;
  const said = () => hub().sent.filter((message) => message.type === 'said');

  /** Join the room and let the hub welcome this member. */
  const join = () => {
    session.joinRoom({ code: 'weekly', name: 'Bilal' });
    hub().events.onOpen();
    hub().events.onMessage(JSON.stringify({ type: 'welcome', you: 'me', members: [] }));
  };

  const audio = (id: string, channel: ChannelId) =>
    session.submitAudio(
      {
        type: 'utterance.audio',
        id,
        channel,
        sampleRate: 16_000,
        durationMs: 4_000,
        endedAt: 0,
        forcedSplit: false,
        playbackLagMs: 0,
      },
      tonePcm(4),
    );

  return { session, events, of, hub, hubs, said, join, audio, sttRequests, mtRequests, ttsRequests };
}

function settingsWith(change: (settings: SessionSettings) => void): SessionSettings {
  const settings = structuredClone(DEFAULT_SESSION_SETTINGS);
  change(settings);
  return settings;
}

const noCaptions = settingsWith((settings) => {
  settings.captionLangs = [];
});

describe('a session and its room', () => {
  it('answers joinRoom with a failed room.state when it has no rooms', () => {
    const h = harness(DEFAULT_SESSION_SETTINGS, { room: false });
    h.session.joinRoom({ code: 'weekly', name: 'Bilal' });
    expect(h.of('room.state')).toEqual([expect.objectContaining({ state: 'failed', code: null })]);
    expect(h.of('room.state')[0]?.detail).toBeTruthy();
    h.session.leaveRoom();
    h.session.roomPresence(true, true);
    expect(h.of('room.state')).toHaveLength(1);
  });

  it('connects to the installation hub and reports connecting, then joined', () => {
    const h = harness();
    h.session.joinRoom({ code: 'Weekly', name: 'Bilal' });
    expect(h.hub().url).toBe('wss://hub.example.com/room?code=weekly');
    expect(h.hub().token).toBe('install-token');
    expect(h.of('room.state').map((state) => state.state)).toEqual(['connecting']);
    h.hub().events.onOpen();
    expect(h.hub().sent).toEqual([{ type: 'hello', protocol: ROOM_PROTOCOL, name: 'Bilal', speaks: 'ur' }]);
    h.hub().events.onMessage(JSON.stringify({ type: 'welcome', you: 'me', members: [] }));
    expect(h.of('room.state').at(-1)).toMatchObject({ state: 'joined', code: 'weekly', you: 'me' });
  });

  it('passes presence on to the hub', () => {
    const h = harness();
    h.join();
    h.session.roomPresence(true, true);
    expect(h.hub().sent.at(-1)).toEqual({ type: 'presence', active: true, audible: true });
  });

  it('leaves the room: closes the connection and reports off', () => {
    const h = harness();
    h.join();
    h.session.leaveRoom();
    expect(h.hub().closed).toBe(true);
    expect(h.of('room.state').at(-1)).toMatchObject({ state: 'off', code: null });
  });

  it('tells the hub of a change of the spoken language when the settings change', () => {
    const h = harness();
    h.join();
    h.session.updateSettings(
      settingsWith((settings) => {
        settings.channels.outgoing.sourceLang = 'en';
      }),
    );
    expect(h.hub().sent.at(-1)).toMatchObject({ type: 'hello', speaks: 'en' });
  });

  it('passes what a colleague said on to the page', () => {
    const h = harness();
    h.join();
    const saying = { id: 's1', lang: 'de', text: SENTENCE.de, translations: {}, callLang: 'de' };
    h.hub().events.onMessage(JSON.stringify({ type: 'said', from: 'anna', name: 'Anna', saying }));
    expect(h.of('room.said')).toEqual([{ type: 'room.said', from: 'anna', name: 'Anna', saying }]);
  });

  it('closes the hub connection with the session, without a word', async () => {
    const h = harness();
    h.join();
    const count = h.events.length;
    h.session.close();
    expect(h.hub().closed).toBe(true);
    expect(h.events).toHaveLength(count);
  });
});

describe('what the room is told', () => {
  it('sends one said for an outgoing text, with its language, its translations and the language the call hears', async () => {
    const h = harness();
    h.join();
    h.session.submitText('t1', 'outgoing', SENTENCE.ur);
    await h.session.idle();
    expect(h.said()).toEqual([
      {
        type: 'said',
        id: 't1',
        lang: 'ur',
        text: SENTENCE.ur,
        translations: { de: SENTENCE.de, en: SENTENCE.en },
        callLang: 'de',
      },
    ]);
  });

  it('says that the call hears the speaker in their own language when the outgoing channel does not speak', async () => {
    const h = harness(
      settingsWith((settings) => {
        settings.channels.outgoing.speak = false;
      }),
    );
    h.join();
    h.session.submitText('t1', 'outgoing', SENTENCE.ur);
    await h.session.idle();
    expect(h.said()).toHaveLength(1);
    expect(h.said()[0]).toMatchObject({ callLang: 'ur' });
    expect(h.ttsRequests).toHaveLength(0);
  });

  it('sends one said for a recognised outgoing sentence too', async () => {
    const h = harness();
    h.join();
    h.audio('u1', 'outgoing');
    await h.session.idle();
    expect(h.said()).toHaveLength(1);
    expect(h.said()[0]).toMatchObject({ id: 'u1', lang: 'ur', text: SENTENCE.ur });
  });

  it('never sends a said for incoming texts or incoming speech', async () => {
    const h = harness();
    h.join();
    h.session.submitText('t1', 'incoming', SENTENCE.de);
    h.audio('u1', 'incoming');
    await h.session.idle();
    expect(
      h
        .of('utterance.done')
        .map((done) => done.id)
        .sort(),
    ).toEqual(['t1', 'u1']);
    expect(h.said()).toEqual([]);
  });

  it('sends nothing before the room is joined', async () => {
    const h = harness();
    h.session.submitText('t1', 'outgoing', SENTENCE.ur);
    await h.session.idle();
    expect(h.hubs).toHaveLength(0);
  });
});

describe('text that comes from the room', () => {
  const colleague = 'Das neue Release kommt schon nächste Woche zu euch.';

  it('does not translate a text that already is in the target language, and speaks nothing', async () => {
    const h = harness(noCaptions);
    h.session.submitText('r1', 'incoming', SENTENCE.ur, { lang: 'ur' });
    await h.session.idle();
    expect(h.mtRequests).toHaveLength(0);
    expect(h.ttsRequests).toHaveLength(0);
    expect(h.of('utterance.transcript')[0]).toMatchObject({
      id: 'r1',
      lang: 'ur',
      text: SENTENCE.ur,
      provider: 'room',
    });
    expect(h.of('utterance.translation')[0]?.translations).toEqual({});
    expect(h.of('utterance.done')).toHaveLength(1);
    expect(h.of('utterance.error')).toEqual([]);
  });

  it('speaks the text itself when it already is in the target language and is to be spoken', async () => {
    const h = harness(noCaptions);
    h.session.submitText('r1', 'incoming', SENTENCE.ur, { lang: 'ur', voice: true });
    await h.session.idle();
    expect(h.mtRequests).toHaveLength(0);
    expect(h.ttsRequests).toHaveLength(1);
    expect(h.ttsRequests[0]).toMatchObject({ lang: 'ur', text: SENTENCE.ur });
    expect(h.of('utterance.translation')[0]?.translations).toEqual({});
  });

  it('only translates into the caption languages when the text is in the target language', async () => {
    const h = harness();
    h.session.submitText('r1', 'incoming', SENTENCE.ur, { lang: 'ur' });
    await h.session.idle();
    expect(h.mtRequests).toHaveLength(1);
    expect(h.mtRequests[0]?.targetLangs).toEqual(['en']);
    expect(h.mtRequests[0]?.sourceLang).toBe('ur');
    expect(h.of('utterance.translation')[0]?.translations).toEqual({ en: SENTENCE.en });
    expect(h.ttsRequests).toHaveLength(0);
  });

  it('speaks the given translation instead of asking the translator', async () => {
    const h = harness(noCaptions);
    const given = 'ہم اگلے ہفتے یہ جاری کر رہے ہیں۔';
    h.session.submitText('r1', 'incoming', colleague, { lang: 'de', translations: { ur: given, en: 'x' } });
    await h.session.idle();
    expect(h.mtRequests).toHaveLength(0);
    expect(h.of('utterance.transcript')[0]).toMatchObject({ lang: 'de', provider: 'room' });
    expect(h.of('utterance.translation')[0]).toMatchObject({ translations: { ur: given }, provider: 'room' });
    expect(h.ttsRequests).toHaveLength(1);
    expect(h.ttsRequests[0]).toMatchObject({ lang: 'ur', text: given });
  });

  it('translates itself when the given translation fails the check every translation passes', async () => {
    const h = harness(noCaptions);
    // "Urdu" that is the German sentence again: another computer's app sent something wrong.
    h.session.submitText('r1', 'incoming', colleague, { lang: 'de', translations: { ur: colleague } });
    await h.session.idle();
    expect(h.mtRequests).toHaveLength(1);
    expect(h.ttsRequests[0]).toMatchObject({ lang: 'ur', text: SENTENCE.ur });
    expect(h.of('utterance.translation')[0]?.provider).toBe('mt');
  });

  it('asks the translator when the given translations do not contain the target language', async () => {
    const h = harness(noCaptions);
    h.session.submitText('r1', 'incoming', colleague, { lang: 'de', translations: { en: 'English only.' } });
    await h.session.idle();
    expect(h.mtRequests).toHaveLength(1);
    expect(h.mtRequests[0]).toMatchObject({ sourceLang: 'de', targetLangs: ['ur'] });
    expect(h.ttsRequests[0]).toMatchObject({ lang: 'ur', text: SENTENCE.ur });
    expect(h.of('utterance.translation')[0]?.provider).toBe('mt');
  });

  it('keeps typed text as it was: keyboard, translated', async () => {
    const h = harness();
    h.session.submitText('k1', 'incoming', colleague);
    await h.session.idle();
    expect(h.of('utterance.transcript')[0]?.provider).toBe('keyboard');
    expect(h.mtRequests).toHaveLength(1);
  });
});

describe('someone who follows the others in their own language', () => {
  const german = settingsWith((settings) => {
    settings.captionLangs = [];
    settings.channels.incoming.targetLang = 'de';
  });

  it('gets what they say as it was said: nothing is translated, nothing is spoken', async () => {
    const h = harness(german);
    h.session.submitText('t1', 'incoming', SENTENCE.de);
    await h.session.idle();
    expect(h.mtRequests).toHaveLength(0);
    expect(h.ttsRequests).toHaveLength(0);
    expect(h.of('utterance.translation')[0]).toMatchObject({ translations: {}, provider: 'none' });
    expect(h.of('utterance.done')).toHaveLength(1);
    expect(h.of('utterance.error')).toEqual([]);
  });

  it('gets what a colleague says in another language in that language, spoken', async () => {
    const h = harness(german);
    h.session.submitText('r1', 'incoming', SENTENCE.ur, { lang: 'ur' });
    await h.session.idle();
    expect(h.mtRequests).toHaveLength(1);
    expect(h.mtRequests[0]).toMatchObject({ sourceLang: 'ur', targetLangs: ['de'] });
    expect(h.ttsRequests).toHaveLength(1);
    expect(h.ttsRequests[0]).toMatchObject({ lang: 'de' });
  });

  it('shows a translation without speaking it when the call already carries it', async () => {
    const h = harness(german);
    h.session.submitText('r1', 'incoming', SENTENCE.ur, {
      lang: 'ur',
      translations: { de: SENTENCE.de },
      voice: false,
    });
    await h.session.idle();
    expect(h.mtRequests).toHaveLength(0);
    expect(h.ttsRequests).toHaveLength(0);
    expect(h.of('utterance.translation')[0]).toMatchObject({
      translations: { de: SENTENCE.de },
      provider: 'room',
    });
  });

  it('never opens the live engine for that side', () => {
    const h = harness(
      settingsWith((settings) => {
        settings.channels.incoming.targetLang = 'de';
        settings.channels.incoming.engine = 'live';
      }),
    );
    h.session.openLive('incoming');
    expect(h.of('live.state').at(-1)).toMatchObject({ channel: 'incoming', state: 'off' });
  });
});

describe('the same sentence twice', () => {
  const said = (text: string) =>
    JSON.stringify({
      type: 'said',
      from: 'anna',
      name: 'Anna',
      saying: { id: 's1', lang: 'de', text, translations: {}, callLang: 'en' },
    });
  /** Anna's app speaks for her in the call, or no longer. */
  const annaHeard = (audible: boolean) =>
    JSON.stringify({
      type: 'members',
      members: [
        { id: 'me', name: 'Bilal', speaks: 'ur', active: true, audible: false },
        { id: 'anna', name: 'Anna', speaks: 'de', active: true, audible },
      ],
    });

  it('drops a recognised incoming sentence that a room member sent as text, and keeps it after leaving', async () => {
    const h = harness();
    h.join();
    h.hub().events.onMessage(annaHeard(true));
    h.hub().events.onMessage(said(SENTENCE.de));

    h.audio('a1', 'incoming');
    await h.session.idle();
    expect(h.of('utterance.dropped')).toEqual([
      expect.objectContaining({ id: 'a1', channel: 'incoming', reason: 'duplicate' }),
    ]);
    expect(h.of('utterance.translation')).toEqual([]);
    expect(h.mtRequests).toHaveLength(0);

    h.session.leaveRoom();
    h.audio('a2', 'incoming');
    await h.session.idle();
    expect(h.of('utterance.dropped')).toHaveLength(1);
    expect(h.of('utterance.done').map((done) => done.id)).toEqual(['a2']);
  });

  it('keeps the same words when no colleague was heard in the call while they were spoken', async () => {
    const h = harness();
    h.join();
    h.hub().events.onMessage(said(SENTENCE.de));
    h.audio('a1', 'incoming');
    await h.session.idle();
    expect(h.of('utterance.dropped')).toEqual([]);
    expect(h.of('utterance.done').map((done) => done.id)).toEqual(['a1']);
  });

  it('keeps a sentence that is not what the room said', async () => {
    const h = harness();
    h.join();
    h.hub().events.onMessage(annaHeard(true));
    h.hub().events.onMessage(said('Der Termin wurde auf Montag verschoben, bitte alle kommen.'));
    h.audio('a1', 'incoming');
    await h.session.idle();
    expect(h.of('utterance.dropped')).toEqual([]);
    expect(h.of('utterance.done').map((done) => done.id)).toEqual(['a1']);
  });

  it('does not drop outgoing speech that repeats a room sentence', async () => {
    const h = harness(DEFAULT_SESSION_SETTINGS, { stt: () => SENTENCE.de });
    h.join();
    h.hub().events.onMessage(said(SENTENCE.de));
    h.audio('a1', 'outgoing');
    await h.session.idle();
    expect(h.of('utterance.dropped')).toEqual([]);
  });
});
