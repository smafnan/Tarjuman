import { describe, expect, it } from 'vitest';

import { flushMicrotasks, tonePcm } from '../../../tests/unit/helpers';
import { LANG_CODES, type LangCode } from '../../shared/languages';
import { isAudible, judgeHeardLanguage } from '../pipeline/liveChannel';
import { MockLiveProvider } from './mock';
import type { LiveEvents } from './types';

function recorder() {
  const log: string[] = [];
  const events: LiveEvents = {
    onAudio: (pcm, sampleRate) =>
      void log.push(`${isAudible(pcm, sampleRate) ? 'tone' : 'silence'}:${pcm.length}@${sampleRate}`),
    onSourceText: (text) => void log.push(`source:${text}`),
    onTargetText: (text) => void log.push(`target:${text}`),
    onClosing: () => void log.push('closing'),
    onClose: (error) => void log.push(`close:${error?.kind ?? 'normal'}`),
  };
  return { log, events };
}

async function open(sourceLang: LangCode = 'de', targetLang: LangCode = 'ur') {
  const recorded = recorder();
  const session = await new MockLiveProvider().open(
    { sourceLang, targetLang, signal: new AbortController().signal },
    recorded.events,
  );
  /** Audio as the browser sends it: 100 ms pieces. */
  const send = (ms: number, loud: boolean) => {
    for (let sent = 0; sent < ms; sent += 100) session.send(loud ? tonePcm(0.1) : new Int16Array(1_600));
  };
  return { session, send, ...recorded };
}

describe('MockLiveProvider', () => {
  it('answers speech with a tone after half a second, and with words once per stretch', async () => {
    const { send, log } = await open();
    send(2_000, true);
    // Two seconds in: eight pieces out, the first two before it "speaks".
    expect(log).toEqual([
      'silence:6000@24000',
      'silence:6000@24000',
      'source:[live] heard German: Guten Morgen, können Sie mich hören? ',
      'tone:6000@24000',
      'target:[live] Urdu: السلام علیکم، کیا آپ مجھے سن سکتے ہیں؟ ',
      'tone:6000@24000',
      'tone:6000@24000',
      'tone:6000@24000',
      'tone:6000@24000',
      'tone:6000@24000',
    ]);
  });

  it('goes silent 600 ms after the input did, and announces the next stretch again', async () => {
    const { send, log } = await open('ur', 'en');
    send(1_000, true);
    log.length = 0;
    send(1_500, false);
    // Still "speaking" through the first half second of silence, then quiet.
    expect(log).toEqual([
      'tone:6000@24000',
      'tone:6000@24000',
      'silence:6000@24000',
      'silence:6000@24000',
      'silence:6000@24000',
      'silence:6000@24000',
    ]);

    log.length = 0;
    send(1_000, true);
    expect(log.filter((entry) => entry.startsWith('source:'))).toEqual([
      'source:[live] heard Urdu: السلام علیکم، کیا آپ مجھے سن سکتے ہیں؟ ',
    ]);
    expect(log.filter((entry) => entry.startsWith('target:'))).toEqual([
      'target:[live] English: Good morning, can you hear me? ',
    ]);
  });

  it('is driven by what it is sent and by nothing else', async () => {
    const first = await open();
    const second = await open();
    for (const call of [first, second]) {
      call.send(700, true);
      call.send(900, false);
      call.send(1_300, true);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(second.log).toEqual(first.log);
    expect(first.log.length).toBeGreaterThan(8);
  });

  it('reports hearing each language in its own script, as the live channel expects', async () => {
    for (const source of LANG_CODES) {
      for (const target of LANG_CODES) {
        if (source === target) continue;
        const { send, log } = await open(source, target);
        send(1_000, true);
        const heard = log.find((entry) => entry.startsWith('source:'))?.slice('source:'.length) ?? '';
        expect(heard).toContain('[live] heard ');
        expect(judgeHeardLanguage(heard, source)).toBe('right');
      }
    }
  });

  it('ends when asked to, once, and is silent afterwards', async () => {
    const { session, send, log } = await open();
    session.close();
    session.close();
    send(1_000, true);
    await flushMicrotasks();
    expect(log).toEqual(['close:normal']);
  });

  it('describes itself and refuses what it cannot do', async () => {
    const live = new MockLiveProvider();
    expect(live).toMatchObject({ id: 'mock-live', requiresKey: false, inputSampleRate: 16_000 });
    expect(live.isConfigured()).toBe(true);
    expect(live.supports('de', 'de')).toBe(false);
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      live.open({ sourceLang: 'de', targetLang: 'ur', signal: aborted.signal }, recorder().events),
    ).rejects.toMatchObject({ kind: 'aborted' });
  });
});
