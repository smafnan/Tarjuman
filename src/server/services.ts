import pkg from '../../package.json';
import type { DiagnosticResult, DiagnosticsReport, SpeechCheckReport } from '../shared/api';
import type { LangCode } from '../shared/languages';
import {
  PROTOCOL_VERSION,
  UTTERANCE_SAMPLE_RATE,
  type LiveInfo,
  type ProviderKind,
  type ProviderStatus,
  type ServerInfo,
  type VoiceInfo,
} from '../shared/protocol';
import type { AppConfig } from './config';
import { KeyStore, type KeyDefinition } from './keys';
import type { PipelineChains, RecognizerRoles, RoomAccess } from './pipeline/session';
import { FallbackChain } from './providers/chain';
import { GeminiAudioSttProvider, GeminiMtProvider, GemmaMtProvider } from './providers/gemini';
import { GeminiLiveProvider } from './providers/live/geminiLive';
import { MockLiveProvider, MockMtProvider, MockSttProvider, MockTtsProvider } from './providers/mock';
import { MyMemoryProvider } from './providers/mt/myMemory';
import { OpenAiCompatMtProvider } from './providers/mt/openaiCompat';
import { createHttpClient, proxyUrl, type HttpClient } from './providers/net';
import { roomConnector } from './room/socket';
import { GroqWhisperProvider } from './providers/stt/groqWhisper';
import { AzureTtsProvider } from './providers/tts/azure';
import { EdgeTtsProvider } from './providers/tts/edge';
import { GeminiTtsProvider } from './providers/tts/geminiTts';
import type {
  AnyProvider,
  LiveProvider,
  MtProvider,
  ProviderBase,
  SttProvider,
  TtsProvider,
} from './providers/types';
import { checkRecognition, notSetUpReason } from './speechCheck';

/**
 * Composition root: the one place that knows which concrete providers exist, in which
 * order they are tried, and which keys they need. Everything else depends on `Services`.
 *
 * To add a provider: implement the interface from providers/types.ts, construct it in
 * `buildProviders`, and (if it needs a key) describe the key in `KEY_DEFINITIONS`.
 */

export const KEY_DEFINITIONS: KeyDefinition[] = [
  {
    name: 'GROQ_API_KEY',
    label: 'Groq',
    description:
      'Speech recognition (Whisper large-v3) and fast translation models. Free tier, no credit card. ' +
      'Fast and accurate for German and English, and the fallback for Urdu.',
    signupUrl: 'https://console.groq.com/keys',
    recommended: true,
  },
  {
    name: 'GEMINI_API_KEY',
    label: 'Google AI Studio (Gemini)',
    description:
      'Most accurate Urdu: hears the audio and translates in one step. Enough by itself to understand speech. ' +
      'Also the key of the live engine, which interprets while the speaker is still talking. Free tier, no credit card. ' +
      "Note: Google's terms require its paid tier for applications offered to users in the EEA, the UK and Switzerland; check them before relying on the free tier there.",
    signupUrl: 'https://aistudio.google.com/apikey',
    recommended: true,
  },
  {
    name: 'AZURE_SPEECH_KEY',
    label: 'Azure AI Speech (optional)',
    description:
      'Official Microsoft neural voices (free F0 tier: 0.5 million characters per month). ' +
      'Enter as region:key, for example westeurope:0123abcd…',
    signupUrl: 'https://portal.azure.com/#create/Microsoft.CognitiveServicesSpeechServices',
    recommended: false,
  },
  {
    name: 'OPENAI_COMPAT_API_KEY',
    label: 'Custom OpenAI-compatible endpoint (optional)',
    description:
      'Key for the translation endpoint set with OPENAI_COMPAT_BASE_URL and OPENAI_COMPAT_MODEL ' +
      '(OpenRouter, a paid provider, or a local Ollama server).',
    signupUrl: 'https://openrouter.ai/keys',
    recommended: false,
  },
];

/** Default model ids. All can be overridden from the environment (see .env.example). */
const DEFAULTS = {
  geminiModels: [
    'gemini-3.5-flash-lite',
    'gemini-flash-lite-latest',
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash-lite',
  ],
  gemmaModels: ['gemma-4-31b-it', 'gemma-4-26b-a4b-it', 'gemma-3-27b-it'],
  groqSttModels: ['whisper-large-v3', 'whisper-large-v3-turbo'],
  groqMtModels: ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'],
  geminiTtsModel: 'gemini-3.8-flash-lite-tts',
};

/** Id of the recognizer that hears the audio and translates in the same call. */
const ONE_CALL_RECOGNIZER = 'gemini-audio';
/** The translator that runs on the same model, and therefore stands for it in MT_PROVIDERS. */
const ONE_CALL_TRANSLATOR = 'gemini-flash-lite';

/**
 * Languages for which the multimodal recognizer is tried before Whisper.
 *
 * Urdu: a model that hears the audio is far more accurate than Whisper, above all when
 * English terms are mixed in. German and English: Whisper is excellent and faster, and
 * keeping them off Gemini saves its small free quota for Urdu.
 */
const MULTIMODAL_FIRST: ReadonlySet<LangCode> = new Set(['ur']);

/**
 * Of the pure recognizers, the one whose model id contains this is the quickest (0.4 s against
 * 0.7 s) and writes the second opinion; the other is the more exact and is tried first.
 */
const QUICK_RECOGNIZER = 'turbo';

/**
 * Start a second recognizer alongside the first when it has not answered after this long.
 * Whisper on Groq answers in 0.4 to 0.7 s, and in 1.1 s for one request in ten.
 */
const STT_HEDGE_MS = 1_500;
/** The multimodal recognizer takes about 1.8 s for a transcript alone: it is given that. */
const MULTIMODAL_HEDGE_MS = 2_500;
/**
 * The recognizer that also translates replaces two requests, and for Urdu its transcript is
 * the better one by far. Starting Whisper next to it too early throws that answer away for a
 * weaker one that still needs a translation afterwards, so it gets a second longer.
 */
const ONE_CALL_HEDGE_MS = 3_500;
/**
 * ... and more for a longer utterance: it has to write the transcript and every translation,
 * so its answer grows with what was said (Whisper's time hardly does).
 */
const ONE_CALL_HEDGE_PER_AUDIO_MS = 0.12;

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function slug(model: string): string {
  return model
    .toLowerCase()
    .replace(/^.*\//, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** Reasoning controls that keep Groq's reasoning models fast, by model family. */
function groqReasoning(model: string): Record<string, unknown> {
  if (model.includes('gpt-oss')) return { reasoning_effort: 'low', include_reasoning: false };
  if (model.includes('qwen')) return { reasoning_effort: 'none', reasoning_format: 'hidden' };
  return {};
}

interface ProviderSet {
  stt: SttProvider[];
  mt: MtProvider[];
  tts: TtsProvider[];
}

function buildProviders(
  keys: KeyStore,
  env: NodeJS.ProcessEnv,
  mock: boolean,
  http: HttpClient,
): ProviderSet {
  // One client for all of them: connections are kept open between sentences and opened ahead.
  const net = { fetchImpl: http.fetch, warm: http.warm };
  if (mock) {
    return { stt: [new MockSttProvider()], mt: [new MockMtProvider()], tts: [new MockTtsProvider()] };
  }

  const groqKey = () => keys.get('GROQ_API_KEY');
  const geminiKey = () => keys.get('GEMINI_API_KEY');
  const geminiModels = [...list(env.GEMINI_MODEL), ...DEFAULTS.geminiModels];
  const gemmaModels = [...list(env.GEMMA_MODEL), ...DEFAULTS.gemmaModels];
  const groqSttModels =
    list(env.GROQ_STT_MODELS).length > 0 ? list(env.GROQ_STT_MODELS) : DEFAULTS.groqSttModels;
  const groqMtModels = list(env.GROQ_MT_MODELS).length > 0 ? list(env.GROQ_MT_MODELS) : DEFAULTS.groqMtModels;

  const stt: SttProvider[] = [
    new GeminiAudioSttProvider({ getKey: geminiKey, models: geminiModels, ...net }),
    ...groqSttModels.map(
      (model) => new GroqWhisperProvider({ id: `groq-${slug(model)}`, model, getKey: groqKey, ...net }),
    ),
  ];

  // In the order of what was measured on the same sentences (chrF++ over all six directions,
  // median time): Gemini Flash-Lite 60 in 0.8 s, gpt-oss-120b 58 in 0.7 s, qwen 57 in 0.4 s,
  // gpt-oss-20b 57 in 0.6 s. Gemma comes after them: it did not answer within 15 s when tried,
  // and a translator that hangs must not be the first one to step in.
  const mt: MtProvider[] = [
    new GeminiMtProvider({ getKey: geminiKey, models: geminiModels, ...net }),
    ...groqMtModels.map(
      (model) =>
        new OpenAiCompatMtProvider({
          id: `groq-${slug(model)}`,
          vendor: 'Groq',
          getBaseUrl: () => 'https://api.groq.com/openai/v1',
          getModel: () => model,
          getKey: groqKey,
          keyName: 'GROQ_API_KEY',
          requiresKey: true,
          reasoning: groqReasoning(model),
          // Free tier: 30 requests/min but only 8,000 tokens/min, i.e. roughly 14 of our requests.
          requestsPerMinute: 14,
          ...net,
        }),
    ),
    new GemmaMtProvider({ getKey: geminiKey, models: gemmaModels, ...net }),
    new OpenAiCompatMtProvider({
      id: 'custom',
      vendor: 'Custom endpoint',
      getBaseUrl: () => env.OPENAI_COMPAT_BASE_URL?.trim() || undefined,
      getModel: () => env.OPENAI_COMPAT_MODEL?.trim() || undefined,
      getKey: () => keys.get('OPENAI_COMPAT_API_KEY'),
      keyName: 'OPENAI_COMPAT_API_KEY',
      // Local servers (Ollama, LM Studio) need no key; the endpoint decides.
      requiresKey: false,
      timeoutMs: 12_000,
      ...net,
    }),
    new MyMemoryProvider({ getEmail: () => env.MYMEMORY_EMAIL?.trim() || undefined, ...net }),
  ];

  const tts: TtsProvider[] = [
    new AzureTtsProvider({
      getKey: () => keys.get('AZURE_SPEECH_KEY'),
      getRegion: () => env.AZURE_SPEECH_REGION,
      ...net,
    }),
    // Node's WebSocket client does not pick up a proxy from the environment by itself.
    new EdgeTtsProvider({ proxyUrl: proxyUrl(env.https_proxy?.trim() || env.HTTPS_PROXY?.trim() || '') }),
    // Last: three requests a minute on the free tier. It speaks the sentences the others fail on.
    new GeminiTtsProvider({
      getKey: geminiKey,
      model: env.GEMINI_TTS_MODEL?.trim() || DEFAULTS.geminiTtsModel,
      ...net,
    }),
  ];

  return { stt, mt, tts };
}

/**
 * The live engine's model, or undefined when this server never interprets live.
 * `LIVE_ENGINE=off` holds for the offline fake as well, so that the sentence-by-sentence
 * behaviour can be tried without it.
 */
function buildLive(keys: KeyStore, env: NodeJS.ProcessEnv, config: AppConfig): LiveProvider | undefined {
  if (!config.live.enabled) return undefined;
  if (config.mock) return new MockLiveProvider();
  return new GeminiLiveProvider({
    getKey: () => keys.get('GEMINI_API_KEY'),
    model: config.live.model,
    // Node's WebSocket client does not pick up a proxy from the environment by itself.
    proxyUrl: proxyUrl(env.https_proxy?.trim() || env.HTTPS_PROXY?.trim() || ''),
  });
}

const SENTENCE_MEANWHILE = 'Each sentence is interpreted once it has ended.';
const LIVE_SWITCHED_OFF = `Live interpreting is switched off on this server (LIVE_ENGINE=off). ${SENTENCE_MEANWHILE}`;
const LIVE_NEEDS_KEY =
  'Live interpreting needs a Google AI Studio key (GEMINI_API_KEY, free): add it under Settings → API keys ' +
  `or in the .env file. Until then: ${SENTENCE_MEANWHILE.toLowerCase()}`;

/** The outcome of opening one session with the live model and closing it again. */
export interface LiveCheck {
  /** Name of the live model, or null when there is none. */
  label: string | null;
  outcome: 'ok' | 'failed' | 'skipped';
  ms: number;
  detail: string;
}

export interface ProviderSelection<P> {
  providers: P[];
  /** Ids from the configured list that match no provider (typos, retired ids). */
  unknown: string[];
}

/**
 * Apply an explicit provider list. The list is exclusive: only the listed providers are
 * used, in that order. This is what makes "translate locally only" or "never send audio to
 * provider X" a guarantee rather than a preference. Without a list, all providers are used
 * in their default order.
 */
export function selectProviders<P extends ProviderBase>(
  all: P[],
  order: string[] | undefined,
): ProviderSelection<P> {
  if (!order || order.length === 0) return { providers: all, unknown: [] };
  const providers: P[] = [];
  const unknown: string[] = [];
  for (const id of order) {
    const match = all.find((provider) => provider.id === id);
    if (!match) unknown.push(id);
    else if (!providers.includes(match)) providers.push(match);
  }
  return { providers, unknown };
}

export interface Services {
  readonly config: AppConfig;
  readonly keys: KeyStore;
  readonly chains: PipelineChains;
  /** How sessions reach a room hub (see src/shared/room.ts). */
  readonly room: RoomAccess;
  /** Configuration problems worth showing at start-up (e.g. unknown provider ids). */
  readonly warnings: readonly string[];
  info(): ServerInfo;
  providerStatus(): Record<ProviderKind, ProviderStatus[]>;
  voices(): VoiceInfo[];
  /** Subscribe to provider health changes. Returns an unsubscribe function. */
  onStatusChange(listener: () => void): () => void;
  /** Send one small real request to every configured provider and report what came back. */
  diagnose(): Promise<DiagnosticsReport>;
  /** Have every recognizer write down `pcm`, the speech check's sentence in `lang` (see speechCheck.ts). */
  checkSpeech(lang: LangCode, pcm: Int16Array): Promise<SpeechCheckReport>;
  /** Open a session with the live model and close it again. Sends no audio, so it costs nothing. */
  checkLive(): Promise<LiveCheck>;
}

/** A short burst of harmonics: enough for a recognizer to accept the request, without real speech. */
function diagnosticAudio(): Int16Array {
  const samples = new Int16Array(UTTERANCE_SAMPLE_RATE * 1.2);
  for (let i = 0; i < samples.length; i++) {
    const t = i / UTTERANCE_SAMPLE_RATE;
    const envelope = Math.sin(Math.PI * (i / samples.length));
    samples[i] = Math.round(
      (Math.sin(2 * Math.PI * 180 * t) + 0.5 * Math.sin(2 * Math.PI * 360 * t)) * 0.2 * envelope * 32767,
    );
  }
  return samples;
}

const DIAGNOSTIC_TIMEOUT_MS = 15_000;

/**
 * The speech check sends a tone without words, so its answer tells two things apart: the
 * connection (the key and the model accepted the request) and false speech (a recognizer
 * that hears words in sound that has none). It does not measure how well real speech is
 * recognized, and says nothing that would suggest it does.
 */
export function judgeToneCheck(heard: string): Pick<DiagnosticResult, 'outcome' | 'detail'> {
  const words = heard.trim();
  if (!words) return { outcome: 'ok', detail: 'connection OK; heard no words in a tone without speech' };
  return {
    outcome: 'warning',
    detail: `connection OK, but it heard words in a tone without speech ("${words.slice(0, 60)}"): it may invent sentences from noise`,
  };
}

async function probe(provider: AnyProvider): Promise<DiagnosticResult> {
  const base = { kind: provider.kind, id: provider.id, label: provider.label };
  if (!provider.isConfigured()) {
    return {
      ...base,
      outcome: 'skipped',
      ms: 0,
      detail: notSetUpReason(provider),
    };
  }
  const signal = AbortSignal.timeout(DIAGNOSTIC_TIMEOUT_MS);
  const startedAt = Date.now();
  try {
    let detail: string;
    let outcome: DiagnosticResult['outcome'] = 'ok';
    if (provider.kind === 'stt') {
      const result = await provider.transcribe({
        pcm: diagnosticAudio(),
        sampleRate: UTTERANCE_SAMPLE_RATE,
        language: 'de',
        hints: [],
        signal,
      });
      ({ outcome, detail } = judgeToneCheck(result.text));
    } else if (provider.kind === 'mt') {
      const result = await provider.translate({
        text: 'Guten Morgen, können Sie mich gut hören?',
        sourceLang: 'de',
        targetLangs: ['ur', 'en'],
        formality: 'formal',
        glossary: [],
        meetingContext: '',
        history: [],
        fragment: false,
        signal,
      });
      detail = `${result.translations.ur ?? '—'} | ${result.translations.en ?? '—'}`;
    } else {
      const result = await provider.synthesize({
        text: 'Guten Morgen, das ist ein Test.',
        lang: 'de',
        voice: undefined,
        rate: 1,
        signal,
      });
      detail = `${Math.round(result.audio.byteLength / 1024)} kB of ${result.mime} (${result.voice})`;
    }
    return { ...base, outcome, ms: Date.now() - startedAt, detail };
  } catch (error) {
    const detail = signal.aborted
      ? 'no answer within 15 s'
      : error instanceof Error
        ? error.message
        : String(error);
    return { ...base, outcome: 'failed', ms: Date.now() - startedAt, detail };
  }
}

export async function createServices(
  config: AppConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Services> {
  const keys = new KeyStore({ definitions: KEY_DEFINITIONS, env, dataDir: config.dataDir });
  await keys.load();

  const listeners = new Set<() => void>();
  let notifyTimer: ReturnType<typeof setTimeout> | undefined;
  // Several providers often change state together (a key was saved); coalesce the notifications.
  const notify = () => {
    if (notifyTimer) return;
    notifyTimer = setTimeout(() => {
      notifyTimer = undefined;
      for (const listener of listeners) listener();
    }, 100);
    notifyTimer.unref?.();
  };

  const http = createHttpClient({ env });
  const providers = buildProviders(keys, env, config.mock, http);
  const warnings: string[] = [...http.problems];
  const chain = <P extends ProviderBase>(kind: ProviderKind, all: P[], variable: string) => {
    // The mock providers stand in for everything; a production provider list does not apply to them.
    const selection = selectProviders(all, config.mock ? undefined : config.providerOrder[kind]);
    if (selection.unknown.length > 0) {
      warnings.push(
        `${variable} names unknown provider(s) ${selection.unknown.join(', ')}. Known ids: ${all.map((p) => p.id).join(', ')}.`,
      );
    }
    return new FallbackChain(kind, selection.providers, { onStatusChange: notify });
  };
  const stt = chain('stt', providers.stt, 'STT_PROVIDERS');
  const mt = chain('mt', providers.mt, 'MT_PROVIDERS');
  const tts = chain('tts', providers.tts, 'TTS_PROVIDERS');
  const live = buildLive(keys, env, config);
  const liveNote = live ? LIVE_NEEDS_KEY : LIVE_SWITCHED_OFF;
  const liveInfo = (): LiveInfo => {
    if (!live) return { available: false, label: null, detail: liveNote };
    if (!live.isConfigured()) return { available: false, label: live.label, detail: liveNote };
    return { available: true, label: live.label };
  };

  const checkLive = async (): Promise<LiveCheck> => {
    if (!live) return { label: null, outcome: 'skipped', ms: 0, detail: 'switched off (LIVE_ENGINE=off)' };
    const base = { label: live.label };
    if (!live.isConfigured())
      return { ...base, outcome: 'skipped', ms: 0, detail: 'GEMINI_API_KEY is not set' };
    const signal = AbortSignal.timeout(DIAGNOSTIC_TIMEOUT_MS);
    const startedAt = Date.now();
    try {
      const session = await live.open(
        { sourceLang: 'de', targetLang: 'ur', signal },
        {
          onAudio: () => undefined,
          onSourceText: () => undefined,
          onTargetText: () => undefined,
          onClosing: () => undefined,
          onClose: () => undefined,
        },
      );
      const ms = Date.now() - startedAt;
      session.close();
      return { ...base, outcome: 'ok', ms, detail: 'session opened and closed; no audio was sent' };
    } catch (error) {
      const detail = signal.aborted
        ? 'no answer within 15 s'
        : error instanceof Error
          ? error.message
          : String(error);
      return { ...base, outcome: 'failed', ms: Date.now() - startedAt, detail };
    }
  };

  // An explicit STT_PROVIDERS order is taken literally; otherwise prefer per language. The rule
  // is "multimodal first or last", not a list of ids, so it survives a change of Whisper models.
  const explicitSttOrder = Boolean(config.providerOrder.stt?.length);
  const sttRank = (provider: SttProvider, lang: LangCode): number => {
    if (explicitSttOrder) return 0;
    const multimodal = provider.id === ONE_CALL_RECOGNIZER;
    return multimodal === MULTIMODAL_FIRST.has(lang) ? 0 : 1;
  };

  // Whisper on Groq is quick and has the larger quota: it may start before an utterance is
  // known to be over, and for the languages the multimodal recognizer is tried first for, it
  // writes that one a second opinion (the quick model first). An explicit STT_PROVIDERS order
  // is taken literally there too: nobody is asked for a second opinion.
  const recognizers: RecognizerRoles = {
    ahead: (provider) => provider.id !== ONE_CALL_RECOGNIZER,
    opinionRank: (provider) => (provider.id.includes(QUICK_RECOGNIZER) ? 0 : 1),
    wantsSecondOpinion: (lang) => !explicitSttOrder && MULTIMODAL_FIRST.has(lang),
    takesSecondOpinion: (provider) => provider.id === ONE_CALL_RECOGNIZER,
  };

  // A recognizer that also translates would bypass the translation chain. With an explicit
  // MT_PROVIDERS list that is only acceptable when the list includes the same model.
  const mtList = config.mock ? undefined : config.providerOrder.mt;
  const recognizerMayTranslate = !mtList?.length || mtList.includes(ONE_CALL_TRANSLATOR);
  const sttHedgeMs = (provider: SttProvider, audioMs: number): number => {
    if (provider.id !== ONE_CALL_RECOGNIZER) return STT_HEDGE_MS;
    return recognizerMayTranslate
      ? ONE_CALL_HEDGE_MS + Math.round(audioMs * ONE_CALL_HEDGE_PER_AUDIO_MS)
      : MULTIMODAL_HEDGE_MS;
  };

  // New keys deserve a fresh start: forget "key rejected" states and cooldowns.
  keys.onChange(() => {
    stt.resetHealth();
    mt.resetHealth();
    tts.resetHealth();
  });

  const providerStatus = () => ({ stt: stt.status(), mt: mt.status(), tts: tts.status() });

  const voices = (): VoiceInfo[] => {
    // Offer the voices of the first usable voice provider; the catalogues of the others are identical or irrelevant.
    const active = tts.providers.find((provider) => provider.isConfigured()) ?? tts.providers[0];
    return active ? active.voices() : [];
  };

  let diagnosing: Promise<DiagnosticsReport> | undefined;

  return {
    config,
    keys,
    chains: { stt, mt, tts, sttRank, recognizerMayTranslate, sttHedgeMs, recognizers, live, liveNote },
    room: {
      // Node's WebSocket client does not pick up a proxy from the environment by itself.
      connect: roomConnector(proxyUrl(env.https_proxy?.trim() || env.HTTPS_PROXY?.trim() || '')),
      defaults: config.room,
    },
    // Read when asked: a problem with the key file can also turn up later, when a key is saved.
    get warnings() {
      return [...warnings, ...keys.problems];
    },
    providerStatus,
    voices,
    info: () => ({
      name: 'tarjuman',
      version: pkg.version,
      protocol: PROTOCOL_VERSION,
      providers: providerStatus(),
      live: liveInfo(),
      voices: voices(),
      keysWritable: config.keysWritable,
      authRequired: Boolean(config.accessToken),
      roomPreset: Boolean(config.room.server),
    }),
    onStatusChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    diagnose: () => {
      // Diagnostics spend real quota: never run two at once.
      diagnosing ??= (async () => {
        const startedAt = Date.now();
        try {
          // Kinds in parallel, providers of one kind in sequence (several share a key and a rate limit).
          const perKind = await Promise.all(
            [stt.providers, mt.providers, tts.providers].map(async (group: readonly AnyProvider[]) => {
              const results: DiagnosticResult[] = [];
              for (const provider of group) results.push(await probe(provider));
              return results;
            }),
          );
          return { startedAt, results: perKind.flat() };
        } finally {
          diagnosing = undefined;
        }
      })();
      return diagnosing;
    },
    checkSpeech: (lang, pcm) => checkRecognition(stt.providers, lang, pcm),
    checkLive,
  };
}
