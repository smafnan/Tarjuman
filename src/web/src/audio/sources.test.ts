import { afterEach, describe, expect, it } from 'vitest';

import { describeSourceError, SourceError } from './sources';

afterEach(() => {
  delete (globalThis as { tarjumanDesktop?: unknown }).tarjumanDesktop;
});

function domError(name: string): DOMException {
  return new DOMException('x', name);
}

describe('describeSourceError', () => {
  it('passes on what a source error already says', () => {
    expect(describeSourceError(new SourceError('Nothing to hear.'), 'app')).toBe('Nothing to hear.');
  });

  it('names the program when a program cannot be opened', () => {
    expect(describeSourceError(domError('NotReadableError'), 'app')).toBe(
      'Could not open the program. Another application may be using it exclusively.',
    );
    expect(describeSourceError(new Error('boom'), 'app')).toBe('Could not open the program: boom');
  });

  it('says the device is missing for a program that is not found', () => {
    expect(describeSourceError(domError('NotFoundError'), 'app')).toContain('for the program was not found');
  });

  it('tells a blocked microphone to be allowed in the browser address bar', () => {
    const text = describeSourceError(domError('NotAllowedError'), 'microphone');
    expect(text).toContain("browser's address bar");
    expect(text).not.toContain('Windows');
  });

  it('points to the Windows privacy settings for a blocked microphone in the desktop app', () => {
    (globalThis as { tarjumanDesktop?: unknown }).tarjumanDesktop = {};
    const text = describeSourceError(domError('NotAllowedError'), 'microphone');
    expect(text).toContain('Windows Settings, Privacy & security, Microphone');
    expect(text).not.toContain('address bar');
  });

  it('keeps the sharing wording for a cancelled screen share in the desktop app as well', () => {
    (globalThis as { tarjumanDesktop?: unknown }).tarjumanDesktop = {};
    expect(describeSourceError(domError('NotAllowedError'), 'display')).toContain('Sharing was cancelled');
  });
});
