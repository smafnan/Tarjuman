import { LANG_CODES, type LangCode } from '../../../shared/languages';
import { pcm16ToWav, type VoiceInfo } from '../../../shared/protocol';
import { httpRequest } from '../http';
import { ProviderError, type TtsProvider, type TtsRequest, type TtsResult } from '../types';
import { NEURAL_VOICES } from './voices';

/**
 * Google's speech generation models on the Gemini API (AI Studio key).
 *
 * A safety net, not the voice of a call: the free tier allows three requests a minute.
 * It is there for the sentences the keyless voice fails on, which on a bad day of that
 * service is one in three for Urdu, and a sentence that is shown but not spoken is the one
 * failure a listener cannot recover from. Measured: it speaks Urdu, German and English
 * intelligibly (a recognizer wrote its Urdu back word for word) and is complete in 1.0 to 1.6 s.
 */

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_SAMPLE_RATE = 24_000;
/** The free tier's limit per model and minute. The chain skips the provider once it is used up. */
const FREE_REQUESTS_PER_MINUTE = 3;

/** The model's voices speak whatever language the text is in; one of each kind is enough here. */
const VOICE = { female: 'Kore', male: 'Puck' } as const;

interface SpeechPart {
  inlineData?: { mimeType?: string; data?: string };
}
interface SpeechEvent {
  candidates?: { content?: { parts?: SpeechPart[] } }[];
  promptFeedback?: { blockReason?: string };
}

export interface GeminiTtsOptions {
  getKey: () => string | undefined;
  /** Model id, e.g. `gemini-3.8-flash-lite-tts`. */
  model: string;
  fetchImpl?: typeof fetch;
  /** Opens a connection to the host of a URL ahead of a request (see `prepare`). */
  warm?: (url: string) => void;
}

/** The voice of the same kind as the one asked for (ids are those of the neural voices). */
function voiceFor(requested: string | undefined): string {
  const known = NEURAL_VOICES.find((voice) => voice.id === requested);
  return VOICE[known?.gender ?? 'female'];
}

/** The `data:` payloads of a server-sent-events body, in order. */
function eventPayloads(body: string): string[] {
  const payloads: string[] = [];
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('');
    if (data) payloads.push(data);
  }
  return payloads;
}

export class GeminiTtsProvider implements TtsProvider {
  readonly id = 'gemini-tts';
  readonly kind = 'tts' as const;
  readonly requiresKey = true;
  readonly requestsPerMinute = FREE_REQUESTS_PER_MINUTE;
  readonly timeoutMs = 8_000;

  constructor(private readonly options: GeminiTtsOptions) {}

  get label(): string {
    return `Google · ${this.options.model}`;
  }

  isConfigured(): boolean {
    return Boolean(this.options.getKey());
  }

  supportsLanguage(lang: LangCode): boolean {
    return (LANG_CODES as readonly string[]).includes(lang);
  }

  /** None of its own: it stands in for another provider's voice, with one of the same kind. */
  voices(): VoiceInfo[] {
    return [];
  }

  prepare(): void {
    if (this.isConfigured()) this.options.warm?.(`${API_BASE}/models`);
  }

  async synthesize(request: TtsRequest): Promise<TtsResult> {
    const apiKey = this.options.getKey();
    if (!apiKey) throw new ProviderError(this.id, 'auth', 'GEMINI_API_KEY is not set');
    const voice = voiceFor(request.voice);

    // Streamed, although the pieces are joined here: the streamed answer is complete sooner
    // than the one that is sent in one piece.
    const response = await httpRequest({
      providerId: this.id,
      url: `${API_BASE}/models/${encodeURIComponent(this.options.model)}:streamGenerateContent?alt=sse`,
      // The key travels in a header, never in the URL, so it cannot leak into logs.
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: request.text }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
        },
      }),
      signal: request.signal,
      fetchImpl: this.options.fetchImpl,
    });

    const pieces: Buffer[] = [];
    let sampleRate = DEFAULT_SAMPLE_RATE;
    for (const payload of eventPayloads(await response.text())) {
      let event: SpeechEvent;
      try {
        event = JSON.parse(payload) as SpeechEvent;
      } catch {
        throw new ProviderError(this.id, 'bad_response', 'speech answer is not valid JSON');
      }
      if (event.promptFeedback?.blockReason) {
        throw new ProviderError(
          this.id,
          'bad_response',
          `request blocked by the model (${event.promptFeedback.blockReason})`,
        );
      }
      for (const part of event.candidates?.[0]?.content?.parts ?? []) {
        const data = part.inlineData?.data;
        if (!data) continue;
        const rate = Number(/rate=(\d+)/.exec(part.inlineData?.mimeType ?? '')?.[1]);
        if (Number.isFinite(rate) && rate > 0) sampleRate = rate;
        pieces.push(Buffer.from(data, 'base64'));
      }
    }
    const bytes = Buffer.concat(pieces);
    if (bytes.byteLength < 2) throw new ProviderError(this.id, 'bad_response', 'model returned no audio');

    // 16-bit little-endian samples; the browser decodes a WAV file as it does the MP3 of the others.
    const samples = new Int16Array(Math.floor(bytes.byteLength / 2));
    for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(i * 2);
    return { audio: pcm16ToWav(samples, sampleRate), mime: 'audio/wav', voice };
  }
}
