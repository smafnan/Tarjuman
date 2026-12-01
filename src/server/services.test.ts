import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { loadConfig } from './config';
import { createServices, judgeToneCheck, selectProviders } from './services';

const dirs: string[] = [];

async function services(env: Record<string, string>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tarjuman-services-'));
  dirs.push(dir);
  const fullEnv = { DATA_DIR: dir, ...env };
  return createServices(loadConfig(fullEnv, dir), fullEnv);
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const ids = (providers: readonly { id: string }[]) => providers.map((provider) => provider.id);

describe('provider selection', () => {
  const all = [{ id: 'a' }, { id: 'b' }, { id: 'c' }] as never[];

  it('uses every provider in default order without a list', () => {
    expect(selectProviders(all, undefined)).toEqual({ providers: all, unknown: [] });
    expect(selectProviders(all, [])).toEqual({ providers: all, unknown: [] });
  });

  it('treats a list as exclusive and reports ids it does not know', () => {
    const selection = selectProviders(all as { id: string }[] as never[], ['c', 'nope', 'a', 'c']);
    expect(ids(selection.providers)).toEqual(['c', 'a']);
    expect(selection.unknown).toEqual(['nope']);
  });
});

describe('createServices', () => {
  it('wires the default chains: Gemini and Whisper for speech, LLMs then MyMemory for text, Azure then Edge for voice', async () => {
    const s = await services({});
    expect(ids(s.chains.stt.providers)).toEqual([
      'gemini-audio',
      'groq-whisper-large-v3',
      'groq-whisper-large-v3-turbo',
    ]);
    // Gemma after the Groq models: a translator that hung when measured must not step in first.
    expect(ids(s.chains.mt.providers)).toEqual([
      'gemini-flash-lite',
      'groq-gpt-oss-120b',
      'groq-qwen3-8-27b',
      'groq-gpt-oss-20b',
      'gemma',
      'custom',
      'mymemory',
    ]);
    // The speech model last: a safety net of three requests a minute, not the voice of a call.
    expect(ids(s.chains.tts.providers)).toEqual(['azure', 'edge', 'gemini-tts']);
    expect(s.warnings).toEqual([]);
  });

  it('prefers the multimodal recognizer for Urdu and Whisper for German', async () => {
    const s = await services({});
    const order = (lang: 'ur' | 'de') =>
      [...s.chains.stt.providers]
        .sort((a, b) => s.chains.sttRank(a, lang) - s.chains.sttRank(b, lang))
        .map((p) => p.id);
    expect(order('ur')[0]).toBe('gemini-audio');
    expect(order('de')).toEqual(['groq-whisper-large-v3', 'groq-whisper-large-v3-turbo', 'gemini-audio']);
  });

  it('keeps a "local translator only" setup local: no other translator is in the chain', async () => {
    const s = await services({
      OPENAI_COMPAT_BASE_URL: 'http://localhost:11434/v1',
      OPENAI_COMPAT_MODEL: 'gemma3:12b',
      MT_PROVIDERS: 'custom',
      STT_PROVIDERS: 'groq-whisper-large-v3',
      GROQ_API_KEY: 'gsk_test',
    });
    expect(ids(s.chains.mt.providers)).toEqual(['custom']);
    expect(ids(s.chains.stt.providers)).toEqual(['groq-whisper-large-v3']);
    expect(s.providerStatus().mt).toMatchObject([{ id: 'custom', state: 'ready' }]);
  });

  it('lets the recognizer translate only when the translator list allows the same model', async () => {
    expect((await services({})).chains.recognizerMayTranslate).toBe(true);
    expect(
      (await services({ MT_PROVIDERS: 'gemini-flash-lite,groq-gpt-oss-120b' })).chains.recognizerMayTranslate,
    ).toBe(true);
    expect((await services({ MT_PROVIDERS: 'custom' })).chains.recognizerMayTranslate).toBe(false);
  });

  it('keeps the per-language preference when the Whisper models are changed', async () => {
    const s = await services({ GROQ_STT_MODELS: 'whisper-large-v4,whisper-large-v4-turbo' });
    const order = (lang: 'ur' | 'de' | 'en') =>
      [...s.chains.stt.providers]
        .sort((a, b) => s.chains.sttRank(a, lang) - s.chains.sttRank(b, lang))
        .map((p) => p.id);
    expect(order('de')).toEqual(['groq-whisper-large-v4', 'groq-whisper-large-v4-turbo', 'gemini-audio']);
    expect(order('en')[0]).toBe('groq-whisper-large-v4');
    expect(order('ur')[0]).toBe('gemini-audio');
  });

  it('does not pick up a Google key that was exported for something else', async () => {
    const s = await services({ GOOGLE_API_KEY: 'AIzaSomethingElse', GROQ_API_KEY: 'gsk_test' });
    expect(s.keys.has('GEMINI_API_KEY')).toBe(false);
    expect(s.providerStatus().stt.find((p) => p.id === 'gemini-audio')?.state).toBe('unconfigured');
  });

  it('warns about provider ids that do not exist instead of silently ignoring them', async () => {
    const s = await services({ MT_PROVIDERS: 'groq-llama-3.3-70b,mymemory' });
    expect(ids(s.chains.mt.providers)).toEqual(['mymemory']);
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings[0]).toContain('MT_PROVIDERS');
    expect(s.warnings[0]).toContain('groq-llama-3.3-70b');
  });

  it('follows the configured Groq model lists', async () => {
    const s = await services({ GROQ_MT_MODELS: 'vendor/New-Model_2', GROQ_STT_MODELS: 'whisper-next' });
    expect(ids(s.chains.mt.providers)).toContain('groq-new-model-2');
    expect(ids(s.chains.stt.providers)).toEqual(['gemini-audio', 'groq-whisper-next']);
  });

  it('uses only the offline fakes in mock mode, whatever lists are configured', async () => {
    const s = await services({ TARJUMAN_MOCK: '1', MT_PROVIDERS: 'custom' });
    expect(ids(s.chains.mt.providers)).toEqual(['mock-mt']);
    expect(s.warnings).toEqual([]);
  });
});

describe('how long a recognizer may take before a second one is started', () => {
  it('has the live model but does not offer it without the Gemini key, and says which key is missing', async () => {
    const without = await services({});
    expect(without.chains.live?.id).toBe('gemini-live-translate');
    expect(without.chains.live?.isConfigured()).toBe(false);
    const info = without.info().live;
    expect(info).toMatchObject({ available: false, label: 'Google · gemini-3.5-live-translate-preview' });
    expect(info.detail).toContain('GEMINI_API_KEY');
    expect(without.chains.liveNote).toBe(info.detail);

    const withKey = await services({ GEMINI_API_KEY: 'test-key' });
    expect(withKey.info().live).toEqual({
      available: true,
      label: 'Google · gemini-3.5-live-translate-preview',
    });
  });

  it('takes the live model from LIVE_MODEL', async () => {
    const s = await services({ GEMINI_API_KEY: 'test-key', LIVE_MODEL: 'live-next' });
    expect(s.info().live).toEqual({ available: true, label: 'Google · live-next' });
  });

  it('never has a live model with LIVE_ENGINE=off, key or no key, mock or not', async () => {
    const environments: Record<string, string>[] = [
      { GEMINI_API_KEY: 'test-key' },
      {},
      { TARJUMAN_MOCK: '1' },
    ];
    for (const env of environments) {
      const s = await services({ ...env, LIVE_ENGINE: 'off' });
      expect(s.chains.live).toBeUndefined();
      expect(s.info().live).toEqual({ available: false, label: null, detail: s.chains.liveNote });
      expect(s.chains.liveNote).toContain('LIVE_ENGINE=off');
      expect(await s.checkLive()).toMatchObject({ outcome: 'skipped', label: null });
    }
  });

  it('uses the offline live interpreter in mock mode', async () => {
    const s = await services({ TARJUMAN_MOCK: '1', LIVE_MODEL: 'ignored' });
    expect(s.chains.live?.id).toBe('mock-live');
    expect(s.info().live).toEqual({ available: true, label: 'Mock live interpreter (offline tone)' });
    expect(await s.checkLive()).toMatchObject({
      outcome: 'ok',
      label: 'Mock live interpreter (offline tone)',
    });
  });

  it('skips the check of the live model without its key instead of calling the service', async () => {
    const s = await services({});
    expect(await s.checkLive()).toEqual({
      label: 'Google · gemini-3.5-live-translate-preview',
      outcome: 'skipped',
      ms: 0,
      detail: 'GEMINI_API_KEY is not set',
    });
  });

  it('gives the recognizer that also translates a second longer than plain recognizers', async () => {
    const s = await services({});
    const [oneCall, whisper] = s.chains.stt.providers;
    expect(s.chains.sttHedgeMs?.(oneCall!, 0)).toBe(3_500);
    expect(s.chains.sttHedgeMs?.(whisper!, 0)).toBe(1_500);
    // It writes the transcript and the translations, so a long utterance takes it longer;
    // Whisper's time hardly depends on the length.
    expect(s.chains.sttHedgeMs?.(oneCall!, 10_000)).toBe(4_700);
    expect(s.chains.sttHedgeMs?.(whisper!, 10_000)).toBe(1_500);
  });

  it('lets the pure recognizers run ahead and write the second opinion for Urdu, the quick one first', async () => {
    const s = await services({});
    const roles = s.chains.recognizers!;
    const [oneCall, whisper, turbo] = s.chains.stt.providers;
    expect([oneCall, whisper, turbo].map((p) => roles.ahead(p!))).toEqual([false, true, true]);
    expect(roles.opinionRank(turbo!)).toBeLessThan(roles.opinionRank(whisper!));
    expect(roles.takesSecondOpinion(oneCall!)).toBe(true);
    expect(roles.takesSecondOpinion(whisper!)).toBe(false);
    expect((['ur', 'de', 'en'] as const).map((lang) => roles.wantsSecondOpinion(lang))).toEqual([
      true,
      false,
      false,
    ]);
    // An explicit order is taken literally: nobody is asked for a second opinion.
    const explicit = await services({ STT_PROVIDERS: 'gemini-audio,groq-whisper-large-v3' });
    expect(explicit.chains.recognizers!.wantsSecondOpinion('ur')).toBe(false);
  });

  it('treats it like any other recognizer when it is not allowed to translate', async () => {
    const s = await services({ MT_PROVIDERS: 'groq-gpt-oss-120b' });
    expect(s.chains.recognizerMayTranslate).toBe(false);
    // Still longer than Whisper gets: a transcript alone takes this model about 1.8 s.
    expect(s.chains.sttHedgeMs?.(s.chains.stt.providers[0]!, 10_000)).toBe(2_500);
    expect(s.chains.sttHedgeMs?.(s.chains.stt.providers[1]!, 10_000)).toBe(1_500);
  });
});

describe('the speech check', () => {
  it('passes a recognizer that hears nothing in a tone without speech', () => {
    expect(judgeToneCheck('  ')).toEqual({ outcome: 'ok', detail: expect.stringMatching(/^connection OK/) });
  });

  it('reports the connection apart from words invented out of the tone, and quotes them', () => {
    const verdict = judgeToneCheck('Vielen Dank.');
    expect(verdict.outcome).toBe('warning');
    expect(verdict.detail).toMatch(/^connection OK, but/);
    expect(verdict.detail).toContain('"Vielen Dank."');
  });
});

describe('half-configured providers', () => {
  it('tells an Azure key without a region apart from a missing key, in the status and the diagnostics', async () => {
    // Only providers that are not set up, so that the diagnostics send nothing anywhere.
    const s = await services({
      AZURE_SPEECH_KEY: '0123456789abcdef0123456789abcdef',
      TTS_PROVIDERS: 'azure',
      MT_PROVIDERS: 'custom',
    });
    expect(s.providerStatus().tts[0]).toMatchObject({
      id: 'azure',
      state: 'disabled',
      detail: expect.stringMatching(/region is missing/),
    });
    const report = await s.diagnose();
    expect(report.results.find((result) => result.id === 'azure')).toMatchObject({
      outcome: 'skipped',
      detail: expect.stringMatching(/region is missing/),
    });
  });

  it('accepts the region as the Azure portal writes it', async () => {
    const s = await services({
      AZURE_SPEECH_KEY: '0123456789abcdef0123456789abcdef',
      AZURE_SPEECH_REGION: 'West Europe',
    });
    expect(s.providerStatus().tts[0]).toMatchObject({ id: 'azure', state: 'ready' });
  });
});
