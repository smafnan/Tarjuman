import { describe, expect, it } from 'vitest';

import { engineLine, engineStatus, liveObstacle, type EngineSituation } from './engine';

function situation(patch: Partial<EngineSituation> = {}): EngineSituation {
  return {
    channel: 'incoming',
    engine: 'live',
    server: { available: true, label: 'Google' },
    live: 'ready',
    liveNote: null,
    capturing: true,
    ...patch,
  };
}

describe('engineLine', () => {
  it('says what each way does, for each side', () => {
    expect(engineLine(situation()).text).toBe('Speaks while they talk, about 3 s behind; less exact.');
    expect(engineLine(situation({ channel: 'outgoing' })).text).toBe(
      'Speaks while you talk, about 3 s behind; less exact.',
    );
    expect(engineLine(situation({ engine: 'sentence' })).text).toBe(
      'Speaks after each sentence; most exact.',
    );
  });

  it('says why live will not run when the server has no live model', () => {
    const line = engineLine(
      situation({ server: { available: false, label: null, detail: 'GEMINI_API_KEY is not set.' } }),
    );
    expect(line.tone).toBe('warn');
    expect(line.text).toBe(
      'Live will not run: GEMINI_API_KEY is not set. Each sentence is spoken after it ends.',
    );
  });

  it('has a reason of its own when the server gives none', () => {
    const line = engineLine(situation({ server: { available: false, label: null } }));
    expect(line.text).toContain('no live model is set up');
  });

  it('shows the session note once capture runs, and not before', () => {
    const note = 'The live model stopped answering.';
    expect(engineLine(situation({ live: 'unavailable', liveNote: note })).text).toBe(
      'The live model stopped answering. Each sentence is spoken after it ends.',
    );
    expect(engineLine(situation({ live: 'unavailable', liveNote: note, capturing: false })).tone).toBe(
      'plain',
    );
  });

  it('is not alarmed by sentence mode, whatever the server says', () => {
    const line = engineLine(situation({ engine: 'sentence', server: { available: false, label: null } }));
    expect(line.tone).toBe('plain');
  });
});

describe('a side that is heard in its own language', () => {
  it('says that the engine is not used, and never warns', () => {
    const idle = situation({ untranslated: true, live: 'unavailable', liveNote: 'No key.' });
    expect(engineLine(idle)).toEqual({
      text: 'Not used while you hear them in their own language.',
      tone: 'plain',
    });
    expect(liveObstacle(idle)).toBeNull();
    expect(engineStatus(idle)).toBeNull();
  });
});

describe('liveObstacle', () => {
  it('prefers the server over the session', () => {
    expect(
      liveObstacle(
        situation({
          server: { available: false, label: null, detail: 'no key' },
          live: 'unavailable',
          liveNote: 'other',
        }),
      ),
    ).toEqual({ kind: 'server', reason: 'no key' });
  });

  it('is null when nothing is in the way', () => {
    expect(liveObstacle(situation())).toBeNull();
    expect(liveObstacle(situation({ server: null }))).toBeNull();
  });
});

describe('engineStatus', () => {
  it('names the state of live', () => {
    expect(engineStatus(situation())).toBe('Live');
    expect(engineStatus(situation({ live: 'connecting' }))).toBe('Connecting live');
  });

  it('says sentence by sentence when live cannot run, and when a note is set', () => {
    expect(engineStatus(situation({ live: 'unavailable' }))).toBe('Sentence by sentence');
    expect(engineStatus(situation({ liveNote: 'one sentence was not covered' }))).toBe(
      'Sentence by sentence',
    );
  });

  it('has nothing to add before capture, in sentence mode, or before live has answered', () => {
    expect(engineStatus(situation({ capturing: false }))).toBeNull();
    expect(engineStatus(situation({ engine: 'sentence' }))).toBeNull();
    expect(engineStatus(situation({ live: 'off' }))).toBeNull();
  });
});
