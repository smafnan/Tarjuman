import { describe, expect, it } from 'vitest';

import { externalUrl, isAppUrl, permissionAllowed } from './policy';

const ORIGIN = 'http://localhost:18797';

describe('isAppUrl', () => {
  it('accepts pages of the app and the empty captions window', () => {
    expect(isAppUrl('http://localhost:18797/', ORIGIN)).toBe(true);
    expect(isAppUrl('http://localhost:18797/some/page?x=1#top', ORIGIN)).toBe(true);
    expect(isAppUrl('about:blank', ORIGIN)).toBe(true);
  });

  it('rejects other origins, other ports and other schemes', () => {
    expect(isAppUrl('https://example.com/', ORIGIN)).toBe(false);
    expect(isAppUrl('http://localhost:18798/', ORIGIN)).toBe(false);
    expect(isAppUrl('https://localhost:18797/', ORIGIN)).toBe(false);
    expect(isAppUrl('http://localhost:18797.evil.test/', ORIGIN)).toBe(false);
    expect(isAppUrl('file:///C:/secret.txt', ORIGIN)).toBe(false);
  });

  it('rejects text that is not an address', () => {
    expect(isAppUrl('', ORIGIN)).toBe(false);
    expect(isAppUrl('not a url', ORIGIN)).toBe(false);
  });
});

describe('permissionAllowed', () => {
  const page = 'http://localhost:18797/';

  it('allows what the page needs, from its own address', () => {
    expect(permissionAllowed({ permission: 'media', url: page, mediaTypes: ['audio'] }, ORIGIN)).toBe(true);
    expect(permissionAllowed({ permission: 'media', url: page }, ORIGIN)).toBe(true);
    expect(permissionAllowed({ permission: 'speaker-selection', url: page }, ORIGIN)).toBe(true);
    expect(permissionAllowed({ permission: 'window-management', url: page }, ORIGIN)).toBe(true);
    expect(permissionAllowed({ permission: 'clipboard-sanitized-write', url: page }, ORIGIN)).toBe(true);
  });

  it('never allows a camera', () => {
    expect(permissionAllowed({ permission: 'media', url: page, mediaTypes: ['video'] }, ORIGIN)).toBe(false);
    expect(
      permissionAllowed({ permission: 'media', url: page, mediaTypes: ['audio', 'video'] }, ORIGIN),
    ).toBe(false);
  });

  it('refuses permissions the page has no use for', () => {
    expect(permissionAllowed({ permission: 'geolocation', url: page }, ORIGIN)).toBe(false);
    expect(permissionAllowed({ permission: 'notifications', url: page }, ORIGIN)).toBe(false);
    expect(permissionAllowed({ permission: '', url: page }, ORIGIN)).toBe(false);
  });

  it('refuses everything to a page from somewhere else', () => {
    expect(
      permissionAllowed({ permission: 'media', url: 'https://example.com/', mediaTypes: ['audio'] }, ORIGIN),
    ).toBe(false);
    expect(permissionAllowed({ permission: 'speaker-selection', url: 'garbage' }, ORIGIN)).toBe(false);
  });
});

describe('externalUrl', () => {
  it('passes on https links, written out in full', () => {
    expect(externalUrl('https://example.com/docs?a=1')).toBe('https://example.com/docs?a=1');
    expect(externalUrl('https://example.com')).toBe('https://example.com/');
  });

  it('returns null for anything that must not be opened in a browser', () => {
    expect(externalUrl('http://example.com/')).toBeNull();
    expect(externalUrl('file:///C:/Windows/System32/calc.exe')).toBeNull();
    expect(externalUrl('javascript:alert(1)')).toBeNull();
    expect(externalUrl('ms-settings:privacy-microphone')).toBeNull();
    expect(externalUrl('')).toBeNull();
    expect(externalUrl('example.com')).toBeNull();
  });
});
