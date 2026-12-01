import { LANGUAGES, type LangCode } from '../../shared/languages';
import { pcm16ToWav, type VoiceInfo } from '../../shared/protocol';
import {
  ProviderError,
  type LiveEvents,
  type LiveProvider,
  type LiveRequest,
  type LiveSession,
  type MtProvider,
  type MtRequest,
  type MtResult,
  type SttProvider,
  type SttRequest,
  type SttResult,
  type TtsProvider,
  type TtsRequest,
  type TtsResult,
} from './types';

/**
 * Offline stand-ins for every provider (`TARJUMAN_MOCK=1`).
 *
 * They make the whole product runnable without network access or API keys: for the
 * automated end-to-end tests, and for trying the audio routing before signing up for
 * anything. They do not translate; they produce recognisable placeholder output.
 */

const SAMPLE_SENTENCES: Record<LangCode, string[]> = {
  ur: [
    'السلام علیکم، کیا آپ مجھے سن سکتے ہیں؟',
    'ہم اگلے ہفتے نیا ورژن جاری کریں گے۔',
    'مجھے اس بارے میں ایک سوال ہے۔',
  ],
  de: [
    'Guten Morgen, können Sie mich hören?',
    'Wir veröffentlichen nächste Woche die neue Version.',
    'Dazu habe ich eine Frage.',
  ],
  en: [
    'Good morning, can you hear me?',
    'We will release the new version next week.',
    'I have a question about that.',
  ],
};

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('aborted'));
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** "Recognizes" speech by cycling through fixed sample sentences in the requested language. */
export class MockSttProvider implements SttProvider {
  readonly id = 'mock-stt';
  readonly kind = 'stt' as const;
  readonly label = 'Mock recognizer (offline)';
  readonly requiresKey = false;
  readonly timeoutMs = 5_000;
  private counter = 0;

  constructor(private readonly latencyMs = 120) {}

  isConfigured(): boolean {
    return true;
  }

  supportsLanguage(): boolean {
    return true;
  }

  async transcribe(request: SttRequest): Promise<SttResult> {
    await delay(this.latencyMs, request.signal);
    const samples = SAMPLE_SENTENCES[request.language];
    const text = samples[this.counter++ % samples.length] ?? '';
    return { text, noSpeechProb: 0.01, avgLogProb: -0.2, compressionRatio: 1.2 };
  }
}

/**
 * "Translates" by returning a fixed sentence in each target language, tagged with the
 * source length so tests can tell results apart.
 */
export class MockMtProvider implements MtProvider {
  readonly id = 'mock-mt';
  readonly kind = 'mt' as const;
  readonly label = 'Mock translator (offline)';
  readonly requiresKey = false;
  readonly contextAware = true;
  readonly timeoutMs = 5_000;

  constructor(private readonly latencyMs = 80) {}

  isConfigured(): boolean {
    return true;
  }

  async translate(request: MtRequest): Promise<MtResult> {
    await delay(this.latencyMs, request.signal);
    const translations: Partial<Record<LangCode, string>> = {};
    const pick = request.text.length % 3;
    for (const lang of request.targetLangs) {
      translations[lang] = SAMPLE_SENTENCES[lang][pick] ?? SAMPLE_SENTENCES[lang][0] ?? '';
    }
    return { translations };
  }
}

const MOCK_SAMPLE_RATE = 24_000;

/** A short two-tone chime, so "speech" is audible and its length tracks the text length. */
export function synthesizeChime(text: string, rate: number, lang: LangCode): Uint8Array {
  const seconds = Math.min(4, Math.max(0.35, text.length / 22)) / Math.max(0.5, rate);
  const samples = Math.round(seconds * MOCK_SAMPLE_RATE);
  const pcm = new Int16Array(samples);
  // A different pitch per language makes the direction recognisable by ear.
  const base = lang === 'ur' ? 440 : lang === 'de' ? 554 : 659;
  for (let i = 0; i < samples; i++) {
    const t = i / MOCK_SAMPLE_RATE;
    const syllable = Math.floor(t * 5) % 2 === 0 ? base : base * 1.25;
    const fade = Math.min(1, i / 600, (samples - i) / 600);
    const tremolo = 0.6 + 0.4 * Math.sin(2 * Math.PI * 5 * t);
    pcm[i] = Math.round(Math.sin(2 * Math.PI * syllable * t) * 0.25 * fade * tremolo * 32767);
  }
  return pcm16ToWav(pcm, MOCK_SAMPLE_RATE);
}

/** "Speaks" a chime instead of words. */
export class MockTtsProvider implements TtsProvider {
  readonly id = 'mock-tts';
  readonly kind = 'tts' as const;
  readonly label = 'Mock voice (offline chime)';
  readonly requiresKey = false;
  readonly timeoutMs = 5_000;

  constructor(private readonly latencyMs = 60) {}

  isConfigured(): boolean {
    return true;
  }

  supportsLanguage(): boolean {
    return true;
  }

  voices(): VoiceInfo[] {
    return (Object.keys(LANGUAGES) as LangCode[]).map((lang) => ({
      id: `mock-${lang}`,
      provider: this.id,
      lang,
      locale: LANGUAGES[lang].locale,
      label: `Chime (${LANGUAGES[lang].name})`,
      gender: 'female' as const,
    }));
  }

  async synthesize(request: TtsRequest): Promise<TtsResult> {
    await delay(this.latencyMs, request.signal);
    return {
      audio: synthesizeChime(request.text, request.rate, request.lang),
      mime: 'audio/wav',
      voice: `mock-${request.lang}`,
    };
  }
}

const LIVE_OUTPUT_RATE = 24_000;
const LIVE_CHUNK_MS = 250;
/** How much of a stretch of sound it hears before it starts to "speak". */
const LIVE_LEAD_MS = 500;
/** Input below this (RMS, full scale = 1) is silence to it ... */
const LIVE_QUIET_RMS = 0.005;
/** ... and this much silence in a row ends the stretch. */
const LIVE_QUIET_MS = 600;

function rms(pcm: Int16Array): number {
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) {
    const sample = (pcm[i] ?? 0) / 32768;
    sum += sample * sample;
  }
  return pcm.length === 0 ? 0 : Math.sqrt(sum / pcm.length);
}

/**
 * "Interprets" live: answers the audio it is sent with a continuous stream of its own, a
 * quiet tone while somebody is speaking and silence otherwise, and reports placeholder words
 * once per stretch of speech (in the script of each language, as a real model would).
 *
 * It has no clock of its own: every piece of output is the answer to a piece of input, so
 * what it does depends on what it was sent and on nothing else.
 */
export class MockLiveProvider implements LiveProvider {
  readonly id = 'mock-live';
  readonly label = 'Mock live interpreter (offline tone)';
  readonly requiresKey = false;
  readonly inputSampleRate = 16_000;
  readonly timeoutMs = 5_000;

  isConfigured(): boolean {
    return true;
  }

  supports(sourceLang: LangCode, targetLang: LangCode): boolean {
    return sourceLang !== targetLang;
  }

  open(request: LiveRequest, events: LiveEvents): Promise<LiveSession> {
    if (request.signal.aborted) {
      return Promise.reject(new ProviderError(this.id, 'aborted', 'request aborted'));
    }
    const chunkSamples = (LIVE_OUTPUT_RATE * LIVE_CHUNK_MS) / 1000;
    let closed = false;
    /** Inside a stretch of sound, and how much of it has been heard. */
    let hearing = false;
    let stretchMs = 0;
    let quietMs = 0;
    let announced = false;
    /** Input received that has not been answered with output yet. */
    let owedMs = 0;
    /** Position in the tone, so that consecutive chunks join without a click. */
    let tonePosition = 0;

    const chunk = (voiced: boolean): Int16Array => {
      const pcm = new Int16Array(chunkSamples);
      if (!voiced) return pcm;
      for (let i = 0; i < chunkSamples; i++) {
        pcm[i] = Math.round(
          Math.sin((2 * Math.PI * 440 * (tonePosition + i)) / LIVE_OUTPUT_RATE) * 0.1 * 32767,
        );
      }
      tonePosition += chunkSamples;
      return pcm;
    };

    const session: LiveSession = {
      send: (pcm) => {
        if (closed || pcm.length === 0) return;
        const ms = (pcm.length / this.inputSampleRate) * 1000;
        if (rms(pcm) < LIVE_QUIET_RMS) {
          quietMs += ms;
          if (quietMs >= LIVE_QUIET_MS) hearing = false;
        } else {
          quietMs = 0;
          if (!hearing) {
            hearing = true;
            stretchMs = 0;
            announced = false;
          }
        }
        if (hearing) stretchMs += ms;

        owedMs += ms;
        while (owedMs >= LIVE_CHUNK_MS && !closed) {
          owedMs -= LIVE_CHUNK_MS;
          const voiced = hearing && stretchMs > LIVE_LEAD_MS;
          if (voiced && !announced) {
            announced = true;
            const source = LANGUAGES[request.sourceLang];
            const target = LANGUAGES[request.targetLang];
            events.onSourceText(`[live] heard ${source.name}: ${SAMPLE_SENTENCES[source.code][0] ?? ''} `);
            events.onAudio(chunk(true), LIVE_OUTPUT_RATE);
            events.onTargetText(`[live] ${target.name}: ${SAMPLE_SENTENCES[target.code][0] ?? ''} `);
          } else {
            events.onAudio(chunk(voiced), LIVE_OUTPUT_RATE);
          }
        }
      },
      close: () => {
        if (closed) return;
        closed = true;
        queueMicrotask(() => events.onClose(undefined));
      },
    };
    return Promise.resolve(session);
  }
}
