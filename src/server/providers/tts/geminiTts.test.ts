import { describe, expect, it } from 'vitest';

import { bodyOf, fakeFetch, must } from '../../../../tests/unit/helpers';
import { ProviderError } from '../types';
import { GeminiTtsProvider } from './geminiTts';

/** Two samples per piece, as 16-bit little-endian PCM in base64. */
function pcm(...samples: number[]): string {
  const bytes = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, i) => bytes.writeInt16LE(sample, i * 2));
  return bytes.toString('base64');
}

function events(...parts: { mimeType?: string; data: string }[]): Response {
  const body = parts
    .map(
      (inlineData) =>
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ inlineData }] } }] })}\r\n\r\n`,
    )
    .join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const request = (overrides: Partial<Parameters<GeminiTtsProvider['synthesize']>[0]> = {}) => ({
  text: 'جی ہاں، بالکل ٹھیک ہے۔',
  lang: 'ur' as const,
  voice: undefined,
  rate: 1,
  signal: new AbortController().signal,
  ...overrides,
});

const provider = (fetchImpl: typeof fetch) =>
  new GeminiTtsProvider({ getKey: () => 'k', model: 'speech-model', fetchImpl });

async function failure(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderError);
    return error as ProviderError;
  }
  throw new Error('expected the request to fail');
}

describe('GeminiTtsProvider', () => {
  it('asks for speech with the key in a header, and joins the pieces into one WAV file', async () => {
    const { fetch, calls } = fakeFetch(() =>
      events(
        { mimeType: 'audio/l16; rate=24000; channels=1', data: pcm(1, -2) },
        { mimeType: 'audio/l16; rate=24000; channels=1', data: pcm(3, 4) },
      ),
    );
    const result = await provider(fetch).synthesize(request());

    const call = must(calls[0]);
    expect(call.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/speech-model:streamGenerateContent?alt=sse',
    );
    expect(call.url).not.toContain('k=');
    expect(call.headers.get('x-goog-api-key')).toBe('k');
    expect(bodyOf(call)).toEqual({
      contents: [{ role: 'user', parts: [{ text: 'جی ہاں، بالکل ٹھیک ہے۔' }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } },
      },
    });

    expect(result.mime).toBe('audio/wav');
    expect(result.voice).toBe('Kore');
    const wav = Buffer.from(result.audio);
    expect(wav.subarray(0, 4).toString()).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(24_000);
    expect([0, 1, 2, 3].map((i) => wav.readInt16LE(44 + i * 2))).toEqual([1, -2, 3, 4]);
  });

  it('takes a voice of the same kind as the one that was chosen for the other voice service', async () => {
    const { fetch, calls } = fakeFetch(() => events({ data: pcm(1, 2) }));
    const result = await provider(fetch).synthesize(request({ voice: 'ur-PK-AsadNeural' }));
    expect(result.voice).toBe('Puck');
    const body = bodyOf(must(calls[0])) as {
      generationConfig: { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } } };
    };
    expect(body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe('Puck');
  });

  it('keeps to the three requests a minute of the free tier, and offers no voices of its own', () => {
    const { fetch } = fakeFetch(() => events({ data: pcm(1) }));
    const tts = provider(fetch);
    expect(tts.requestsPerMinute).toBe(3);
    expect(tts.voices()).toEqual([]);
    expect(tts.supportsLanguage('ur')).toBe(true);
    expect(tts.label).toBe('Google · speech-model');
  });

  it('fails in a way the chain understands', async () => {
    const none = fakeFetch(() => new Response('', { status: 200 }));
    expect((await failure(provider(none.fetch).synthesize(request()))).kind).toBe('bad_response');

    const limited = fakeFetch(() => new Response('{"error":{"code":429}}', { status: 429 }));
    expect((await failure(provider(limited.fetch).synthesize(request()))).kind).toBe('rate_limit');

    const garbled = fakeFetch(() => new Response('data: {not json\r\n\r\n', { status: 200 }));
    expect((await failure(provider(garbled.fetch).synthesize(request()))).kind).toBe('bad_response');

    const withoutKey = new GeminiTtsProvider({ getKey: () => undefined, model: 'speech-model' });
    expect(withoutKey.isConfigured()).toBe(false);
    expect((await failure(withoutKey.synthesize(request()))).kind).toBe('auth');
  });
});
