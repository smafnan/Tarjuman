import {
  SPEECH_CHECK_SENTENCES,
  type DiagnosticsReport,
  type KeysResponse,
  type SpeechCheckReport,
} from '../../../shared/api';
import type { ProviderStatus, ServerInfo } from '../../../shared/protocol';
import {
  clearTranscript,
  dismissNotice,
  initialChannelRuntime,
  isInterpreted,
  mergeDeep,
  sanitizeLocalSettings,
  useAppStore,
} from '../state/store';
import type { AppController, TranscriptEntry } from '../state/types';
import { installStandInController } from './controller';
import { pairOf, pairPatch, swappedPair } from './lib/languages';

/**
 * Demo mode (`?demo=1`): the interface filled with realistic sample data and an offline
 * stand-in for the engine. Nothing touches the network, the microphone or saved settings.
 * Used for screenshots, visual tests and for looking at the interface without a server.
 *
 * This is the only UI module that writes to the store.
 */

export function isDemo(): boolean {
  return new URLSearchParams(globalThis.location?.search ?? '').get('demo') === '1';
}

function provider(
  kind: ProviderStatus['kind'],
  order: number,
  id: string,
  label: string,
  state: ProviderStatus['state'],
): ProviderStatus {
  return {
    id,
    kind,
    label,
    order,
    state,
    requiresKey: state !== 'ready' || kind !== 'tts',
    ...(state === 'unconfigured' ? { detail: 'API key not set' } : {}),
    ...(state === 'cooldown'
      ? { detail: 'HTTP 429 — rate limit reached', cooldownUntil: Date.now() + 42_000 }
      : {}),
  };
}

const SERVER: ServerInfo = {
  name: 'tarjuman',
  version: '2.2.0',
  protocol: 1,
  keysWritable: true,
  roomPreset: false,
  authRequired: false,
  live: { available: true, label: 'Google · gemini-3.5-live-translate-preview' },
  providers: {
    stt: [
      provider('stt', 0, 'gemini-audio', 'Google · gemini-3.5-flash-lite (audio)', 'ready'),
      provider('stt', 1, 'groq-whisper-large-v3', 'Groq · whisper-large-v3', 'ready'),
      provider('stt', 2, 'groq-whisper-large-v3-turbo', 'Groq · whisper-large-v3-turbo', 'ready'),
    ],
    mt: [
      provider('mt', 0, 'gemini-flash-lite', 'Google · gemini-3.5-flash-lite', 'cooldown'),
      provider('mt', 1, 'groq-gpt-oss-120b', 'Groq · openai/gpt-oss-120b', 'ready'),
      provider('mt', 2, 'mymemory', 'MyMemory (no key, basic quality)', 'ready'),
    ],
    tts: [
      provider('tts', 0, 'azure', 'Azure AI Speech neural voices', 'unconfigured'),
      provider('tts', 1, 'edge', 'Microsoft Edge neural voices (no key)', 'ready'),
    ],
  },
  voices: [
    {
      id: 'ur-PK-UzmaNeural',
      provider: 'edge',
      lang: 'ur',
      locale: 'ur-PK',
      label: 'Uzma (Pakistan)',
      gender: 'female',
    },
    {
      id: 'ur-PK-AsadNeural',
      provider: 'edge',
      lang: 'ur',
      locale: 'ur-PK',
      label: 'Asad (Pakistan)',
      gender: 'male',
    },
    {
      id: 'de-DE-KatjaNeural',
      provider: 'edge',
      lang: 'de',
      locale: 'de-DE',
      label: 'Katja (Germany)',
      gender: 'female',
    },
    {
      id: 'de-DE-ConradNeural',
      provider: 'edge',
      lang: 'de',
      locale: 'de-DE',
      label: 'Conrad (Germany)',
      gender: 'male',
    },
    {
      id: 'en-US-AvaMultilingualNeural',
      provider: 'edge',
      lang: 'en',
      locale: 'en-US',
      label: 'Ava (US)',
      gender: 'female',
    },
  ],
};

function entry(index: number, fields: Partial<TranscriptEntry>): TranscriptEntry {
  const outgoing = fields.channel !== 'incoming';
  return {
    id: `demo${index}`,
    channel: 'outgoing',
    speaker: null,
    createdAt: Date.now() - (9 - index) * 21_000,
    typed: false,
    status: 'done',
    sourceLang: outgoing ? 'ur' : 'de',
    targetLang: outgoing ? 'de' : 'ur',
    sourceText: null,
    translations: {},
    audioMs: 4200,
    latencyMs: 1900,
    textMs: 1100,
    timings: { sttMs: 620, mtMs: 480, ttsFirstChunkMs: 410, ttsMs: 900, totalMs: 2000 },
    providers: { stt: 'gemini-audio', mt: 'gemini-audio', tts: 'edge' },
    dropReason: null,
    error: null,
    spokenBy: null,
    ...fields,
  };
}

const TRANSCRIPT: TranscriptEntry[] = [
  entry(1, {
    channel: 'incoming',
    spokenBy: 'live',
    sourceText: 'Guten Morgen zusammen. Können wir mit dem Stand des aktuellen Sprints anfangen?',
    translations: {
      ur: 'سب کو صبح بخیر۔ کیا ہم موجودہ اسپرنٹ کی صورتحال سے شروع کر سکتے ہیں؟',
      en: 'Good morning, everyone. Can we start with the status of the current sprint?',
    },
    latencyMs: 2100,
    textMs: 1300,
  }),
  entry(2, {
    spokenBy: 'sentence',
    sourceText: 'جی بالکل۔ ہم نے اس ہفتے payment module کا کام مکمل کر لیا ہے اور testing جاری ہے۔',
    translations: {
      de: 'Ja, natürlich. Wir haben diese Woche die Arbeit am Zahlungsmodul abgeschlossen, und die Tests laufen.',
      en: 'Yes, of course. We finished the work on the payment module this week, and testing is in progress.',
    },
    latencyMs: 1700,
    textMs: 900,
  }),
  entry(3, {
    channel: 'incoming',
    // Live did not cover this one: the sentence voice spoke it, and its delay is counted.
    spokenBy: 'sentence',
    sourceText: 'Sehr gut. Gibt es noch offene Fehler, die das Release am Freitag gefährden könnten?',
    translations: {
      ur: 'بہت خوب۔ کیا کوئی ایسی خرابیاں باقی ہیں جو جمعے کی ریلیز کو خطرے میں ڈال سکتی ہیں؟',
      en: 'Very good. Are there any open bugs that could put Friday’s release at risk?',
    },
    latencyMs: 1800,
    textMs: 1000,
  }),
  entry(4, {
    spokenBy: 'sentence',
    sourceText: 'دو چھوٹے bugs باقی ہیں، لیکن وہ کل تک ٹھیک ہو جائیں گے۔',
    translations: {
      de: 'Es sind noch zwei kleine Fehler offen, aber sie werden bis morgen behoben sein.',
      en: 'Two small bugs remain, but they will be fixed by tomorrow.',
    },
    latencyMs: 4600,
    textMs: 1500,
    error: 'Voice unavailable: Edge voice service: connection closed before the audio was complete',
  }),
  entry(5, {
    status: 'dropped',
    dropReason: 'hallucination',
    sourceText: 'Untertitel der Amara.org-Community',
    channel: 'incoming',
  }),
  entry(6, {
    typed: true,
    spokenBy: 'sentence',
    sourceText: 'کیا ہم ریلیز کے بعد ایک مختصر میٹنگ رکھ سکتے ہیں؟',
    translations: {
      de: 'Können wir nach dem Release ein kurzes Meeting ansetzen?',
      en: 'Can we schedule a short meeting after the release?',
    },
    audioMs: 0,
    latencyMs: 1100,
    textMs: 600,
    providers: { mt: 'groq-gpt-oss-120b', tts: 'edge' },
  }),
  entry(7, {
    channel: 'incoming',
    status: 'error',
    sourceText: 'Ja, das passt mir gut.',
    error:
      'Translation failed: groq-gpt-oss-120b: HTTP 429 — rate limit reached. The free-tier limit was reached; try again in a moment.',
    latencyMs: null,
    textMs: null,
  }),
  entry(8, {
    channel: 'incoming',
    status: 'speaking',
    spokenBy: 'live',
    sourceText: 'Dann sehen wir uns am Montag um zehn Uhr. Vielen Dank für die gute Arbeit.',
    translations: {
      ur: 'تو پھر ہم پیر کو دس بجے ملتے ہیں۔ اچھے کام کے لیے بہت شکریہ۔',
      en: 'Then we will see each other on Monday at ten. Thank you very much for the good work.',
    },
    latencyMs: 1600,
    textMs: 900,
  }),
  entry(9, { status: 'transcribing', latencyMs: null, textMs: null, timings: null, providers: {} }),
];

/**
 * `state=room`: a meeting in a room, as it looks when everything works. Colleagues from the
 * room are named; the call's other side is not. The same languages as the sample: the call
 * speaks German, this person speaks Urdu.
 */
const ROOM_TRANSCRIPT: TranscriptEntry[] = [
  ...TRANSCRIPT.filter((item) => ['demo1', 'demo2', 'demo3'].includes(item.id)),
  entry(10, {
    createdAt: Date.now() - 110_000,
    channel: 'incoming',
    speaker: 'Sara',
    spokenBy: 'sentence',
    sourceLang: 'en',
    sourceText: 'I can add that the load tests passed last night, so the release looks safe.',
    translations: {
      ur: 'میں یہ بتا دوں کہ لوڈ ٹیسٹ کل رات کامیاب رہے، اس لیے ریلیز محفوظ لگتی ہے۔',
      de: 'Ich kann ergänzen, dass die Lasttests letzte Nacht bestanden wurden, das Release sieht also sicher aus.',
    },
    audioMs: 0,
    latencyMs: 2400,
    textMs: 700,
  }),
  entry(11, {
    createdAt: Date.now() - 100_000,
    spokenBy: 'sentence',
    sourceText: 'دو چھوٹے bugs باقی ہیں، لیکن وہ کل تک ٹھیک ہو جائیں گے۔',
    translations: {
      de: 'Es sind noch zwei kleine Fehler offen, aber sie werden bis morgen behoben sein.',
      en: 'Two small bugs remain, but they will be fixed by tomorrow.',
    },
    latencyMs: 2300,
    textMs: 900,
  }),
  entry(12, {
    createdAt: Date.now() - 60_000,
    channel: 'incoming',
    speaker: 'Hamza',
    spokenBy: 'sentence',
    sourceLang: 'de',
    sourceText: 'Ich übernehme die beiden Fehler und melde mich morgen früh.',
    translations: {
      ur: 'میں دونوں خرابیاں اپنے ذمے لیتا ہوں اور کل صبح اطلاع دوں گا۔',
      en: 'I will take both bugs and report back tomorrow morning.',
    },
    audioMs: 0,
    latencyMs: 2600,
    textMs: 800,
  }),
  ...TRANSCRIPT.filter((item) => item.id === 'demo8'),
];

const sampleTimers: number[] = [];

function stopSample() {
  for (const timer of sampleTimers) window.clearTimeout(timer);
  sampleTimers.length = 0;
}

export function replaySample() {
  stopSample();
  const sample = TRANSCRIPT.filter((item) => item.status === 'done' && !item.error);
  const start = Date.now();
  useAppStore.setState({ transcript: [], interpreted: 0, lastDelayMs: null, notices: [] });
  sample.forEach((item, index) => {
    const createdAt = start + index * 3100;
    const id = `sample-${createdAt}-${index}`;
    sampleTimers.push(
      window.setTimeout(() => {
        useAppStore.setState((state) => ({
          transcript: [
            ...state.transcript,
            {
              ...item,
              id,
              createdAt,
              status: 'translating',
              translations: {},
              latencyMs: null,
              textMs: null,
            },
          ],
        }));
      }, index * 3100),
    );
    sampleTimers.push(
      window.setTimeout(
        () => {
          useAppStore.setState((state) => ({
            transcript: state.transcript.map((row) => (row.id === id ? { ...item, id, createdAt } : row)),
            interpreted: state.interpreted + 1,
            lastDelayMs: item.latencyMs ?? state.lastDelayMs,
          }));
        },
        index * 3100 + 800,
      ),
    );
  });
}

const SPEECH_CHECK: SpeechCheckReport[] = [
  {
    lang: 'ur',
    expected: SPEECH_CHECK_SENTENCES.ur,
    results: [
      {
        id: 'gemini-audio',
        label: 'Google · gemini-3.5-flash-lite (audio)',
        outcome: 'ok',
        ms: 1_204,
        heard: 'صبح بخیر، کیا آپ مجھے اچھی طرح سن سکتے ہیں؟',
        accuracy: 1,
        detail: '',
      },
      {
        id: 'groq-whisper-large-v3',
        label: 'Groq · whisper-large-v3',
        outcome: 'ok',
        ms: 512,
        heard: 'صبح بخیر کیا آپ مجھے اچھی طرح سنتے ہیں',
        accuracy: 0.8,
        detail: '',
      },
    ],
  },
  {
    lang: 'de',
    expected: SPEECH_CHECK_SENTENCES.de,
    results: [
      {
        id: 'gemini-audio',
        label: 'Google · gemini-3.5-flash-lite (audio)',
        outcome: 'ok',
        ms: 988,
        heard: 'Guten Morgen, können Sie mich gut hören?',
        accuracy: 1,
        detail: '',
      },
      {
        id: 'groq-whisper-large-v3',
        label: 'Groq · whisper-large-v3',
        outcome: 'ok',
        ms: 446,
        heard: 'Guten Morgen, können Sie mich gut hören?',
        accuracy: 1,
        detail: '',
      },
    ],
  },
];

const KEYS: KeysResponse = {
  writable: true,
  problems: [],
  info: SERVER,
  keys: [
    {
      name: 'GROQ_API_KEY',
      label: 'Groq',
      description:
        'Speech recognition (Whisper large-v3) and fast translation models. Free tier, no credit card.',
      signupUrl: 'https://console.groq.com/keys',
      set: true,
      source: 'file',
      hint: 'gsk_…x9Qd',
      recommended: true,
    },
    {
      name: 'GEMINI_API_KEY',
      label: 'Google AI Studio (Gemini)',
      description:
        'Most accurate Urdu: hears the audio and translates in one step. Free tier, no credit card.',
      signupUrl: 'https://aistudio.google.com/apikey',
      set: true,
      source: 'env',
      hint: 'AIza…4f2c',
      recommended: true,
    },
    {
      name: 'AZURE_SPEECH_KEY',
      label: 'Azure AI Speech (optional)',
      description: 'Official Microsoft neural voices. Enter as region:key.',
      signupUrl: 'https://portal.azure.com/',
      set: false,
      source: null,
      hint: null,
      recommended: false,
    },
  ],
};

const DIAGNOSTICS: DiagnosticsReport = {
  startedAt: Date.now(),
  results: [
    {
      kind: 'stt',
      id: 'gemini-audio',
      label: 'Google · gemini-3.5-flash-lite (audio)',
      outcome: 'ok',
      ms: 912,
      detail: 'connection OK; heard no words in a tone without speech',
    },
    {
      kind: 'stt',
      id: 'groq-whisper-large-v3',
      label: 'Groq · whisper-large-v3',
      outcome: 'warning',
      ms: 431,
      detail:
        'connection OK, but it heard words in a tone without speech ("Vielen Dank."): it may invent sentences from noise',
    },
    {
      kind: 'mt',
      id: 'groq-gpt-oss-120b',
      label: 'Groq · openai/gpt-oss-120b',
      outcome: 'ok',
      ms: 688,
      detail: 'صبح بخیر، کیا آپ مجھے اچھی طرح سن سکتے ہیں؟ | Good morning, can you hear me well?',
    },
    {
      kind: 'tts',
      id: 'azure',
      label: 'Azure AI Speech neural voices',
      outcome: 'skipped',
      ms: 0,
      detail: 'API key not set',
    },
    {
      kind: 'tts',
      id: 'edge',
      label: 'Microsoft Edge neural voices (no key)',
      outcome: 'failed',
      ms: 6004,
      detail: 'Edge voice service: handshake rejected with HTTP 403',
    },
  ],
};

/** An engine that only edits the store, so controls respond without doing anything real. */
function standIn(): AppController {
  const nothing = () => undefined;
  const later = async () => undefined;
  return {
    init: later,
    startChannel: later,
    stopChannel: nothing,
    setPushToTalk: (held) =>
      useAppStore.setState((state) => ({
        channels: { ...state.channels, outgoing: { ...state.channels.outgoing, pttHeld: held } },
      })),
    // Nothing is sent in the demo, so what was typed stays in the box.
    sendText: () => false,
    updateSettings: (patch) =>
      useAppStore.setState((state) => ({
        settings: sanitizeLocalSettings(mergeDeep(state.settings, patch)),
      })),
    swapLanguages: () =>
      useAppStore.setState((state) => {
        const patch = pairPatch(state.settings.session, swappedPair(pairOf(state.settings.session)));
        return patch ? { settings: sanitizeLocalSettings(mergeDeep(state.settings, patch)) } : {};
      }),
    unlockDeviceLabels: later,
    refreshDevices: later,
    listAudioApps: async () => ({ supported: false, apps: [] }),
    joinRoom: nothing,
    leaveRoom: nothing,
    flushPlayback: nothing,
    resumeAudio: async () =>
      useAppStore.setState((state) => ({
        channels: {
          outgoing: { ...state.channels.outgoing, outputBlocked: false },
          incoming: { ...state.channels.incoming, outputBlocked: false },
        },
      })),
    playTestPhrase: later,
    clearTranscript: () => {
      stopSample();
      clearTranscript();
    },
    exportTranscript: nothing,
    resetContext: nothing,
    getKeys: async () => KEYS,
    saveKeys: async () => KEYS,
    runDiagnostics: async () => DIAGNOSTICS,
    runSpeechCheck: async () => SPEECH_CHECK,
    dismissNotice,
  };
}

/**
 * Extra demo states for looking at them: `?demo=1&state=blocked`, `state=toasts`, `state=idle`,
 * `state=livedown` (live asked for and not running), `state=nolive` (the server has no live
 * model), `state=warning` (a problem with the capture that the user can fix) or `state=room`
 * (a meeting in a room, without the sample's errors).
 */
function demoScenario(): string | null {
  return new URLSearchParams(globalThis.location?.search ?? '').get('state');
}

export function loadDemo(): void {
  installStandInController(standIn());
  const scenario = demoScenario();
  // Before the call: nothing captured yet, nothing said.
  const idle = scenario === 'idle';
  const inRoom = scenario === 'room';
  const transcript = idle ? [] : inRoom ? ROOM_TRANSCRIPT : TRANSCRIPT;
  // The defaults (sentence for your side, live for theirs), unless the state is about live.
  const bothLive = scenario === 'livedown' || scenario === 'nolive';
  const server: ServerInfo =
    scenario === 'nolive'
      ? {
          ...SERVER,
          live: {
            available: false,
            label: null,
            detail: 'GEMINI_API_KEY is not set, and the live model needs it.',
          },
        }
      : SERVER;
  useAppStore.setState((state) => ({
    settings: sanitizeLocalSettings(
      mergeDeep(state.settings, {
        outgoing: { sinkId: 'cable-in' },
        incoming: { sinkId: 'headset-out' },
        session: {
          channels: {
            outgoing: { sourceLang: 'ur', targetLang: 'de', engine: bothLive ? 'live' : 'sentence' },
            incoming: { sourceLang: 'de', targetLang: 'ur', engine: 'live' },
          },
        },
        ...(inRoom ? { room: { name: 'Bilal', code: 'weekly-sync' } } : {}),
      }),
    ),
    connection: 'connected',
    server,
    providers: server.providers,
    channels: idle
      ? { outgoing: initialChannelRuntime(), incoming: initialChannelRuntime() }
      : {
          outgoing: {
            ...initialChannelRuntime(),
            capture: 'capturing',
            sourceLabel: 'Headset Microphone (Jabra Evolve2 65)',
            speaking: true,
            level: 0.62,
            pending: 1,
            sinkLabel: 'CABLE Input (VB-Audio Virtual Cable)',
            outputBlocked: scenario === 'blocked',
            ...(scenario === 'livedown'
              ? { live: 'connecting' as const }
              : scenario === 'nolive'
                ? { live: 'off' as const }
                : {}),
            captureWarning:
              scenario === 'warning'
                ? 'This microphone is the virtual cable: the other side would hear only silence. Choose your headset.'
                : null,
          },
          incoming: {
            ...initialChannelRuntime(),
            capture: 'capturing',
            sourceLabel: 'Browser tab audio',
            level: 0.18,
            playing: true,
            queueMs: 3400,
            sinkLabel: 'Headphones (Jabra Evolve2 65)',
            ...(scenario === 'livedown'
              ? {
                  live: 'unavailable' as const,
                  liveNote: 'The live model stopped answering.',
                }
              : scenario === 'nolive'
                ? { live: 'off' as const }
                : {
                    live: 'ready' as const,
                    liveSource:
                      'Dann sehen wir uns am Montag um zehn Uhr. Vielen Dank für die gute Arbeit, wir hatten viel zu tun diese Woche und wollen am Montag mit dem Release weitermachen, und',
                    liveTarget:
                      'تو پھر ہم پیر کو دس بجے ملتے ہیں۔ اچھے کام کے لیے بہت شکریہ، اس ہفتے ہمارے پاس بہت کام تھا اور ہم پیر کو ریلیز کے ساتھ آگے بڑھنا چاہتے ہیں، اور',
                    liveLagMs: 3100,
                  }),
          },
        },
    transcript,
    interpreted: transcript.filter((item) => isInterpreted(item.status)).length,
    lastDelayMs: transcript.findLast((item) => item.latencyMs !== null)?.latencyMs ?? null,
    ...(inRoom
      ? {
          room: {
            state: 'joined' as const,
            code: 'weekly-sync',
            you: 'm1',
            members: [
              { id: 'm1', name: 'Bilal', speaks: 'ur' as const, active: true, audible: false },
              { id: 'm2', name: 'Sara', speaks: 'en' as const, active: true, audible: false },
              { id: 'm3', name: 'Hamza', speaks: 'de' as const, active: true, audible: true },
            ],
            detail: null,
          },
        }
      : {}),
    devices: {
      inputs: [
        { deviceId: 'headset-in', label: 'Headset Microphone (Jabra Evolve2 65)', virtual: false },
        { deviceId: 'cable-out', label: 'CABLE Output (VB-Audio Virtual Cable)', virtual: true },
      ],
      outputs: [
        { deviceId: 'headset-out', label: 'Headphones (Jabra Evolve2 65)', virtual: false },
        { deviceId: 'speakers', label: 'Speakers (Realtek(R) Audio)', virtual: false },
        { deviceId: 'cable-in', label: 'CABLE Input (VB-Audio Virtual Cable)', virtual: true },
      ],
      labelsAvailable: true,
      canChooseOutput: true,
      canCaptureDisplayAudio: true,
      canCaptureApps: false,
    },
    notices:
      idle || inRoom || scenario === 'studio'
        ? []
        : [
            {
              id: 'demo-notice',
              level: 'info' as const,
              message: 'Playing a test phrase on: CABLE Input (VB-Audio Virtual Cable)',
              at: Date.now(),
            },
            ...(scenario === 'toasts'
              ? [
                  {
                    id: 'demo-warning',
                    level: 'warning' as const,
                    message: 'Speech recognition is cooling down.',
                    at: Date.now(),
                  },
                  {
                    id: 'demo-error',
                    level: 'error' as const,
                    message: 'Could not reach the translation service.',
                    at: Date.now(),
                  },
                ]
              : []),
          ],
  }));
  if (scenario === 'studio') replaySample();
}
