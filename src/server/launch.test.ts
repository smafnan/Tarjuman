import { afterEach, describe, expect, it, vi } from 'vitest';

import { IdleExit, isTarjumanAt, localPageUrl, startFailureText } from './launch';

afterEach(() => {
  vi.useRealTimers();
});

const answer = (body: string, status = 200) =>
  (async () => new Response(body, { status })) as unknown as typeof fetch;

describe('isTarjumanAt', () => {
  it('recognizes a Tarjuman by its health answer, on this computer', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return new Response('{"ok":true,"app":"tarjuman"}');
    }) as unknown as typeof fetch;
    expect(await isTarjumanAt(8797, fetchImpl)).toBe(true);
    expect(urls).toEqual(['http://127.0.0.1:8797/api/health']);
  });

  it('does not take another program on the port for a Tarjuman', async () => {
    expect(await isTarjumanAt(8797, answer('{"ok":true}'))).toBe(false);
    expect(await isTarjumanAt(8797, answer('<html>', 200))).toBe(false);
    expect(await isTarjumanAt(8797, answer('{"ok":true,"app":"tarjuman"}', 503))).toBe(false);
    const refused = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    expect(await isTarjumanAt(8797, refused)).toBe(false);
  });
});

describe('localPageUrl', () => {
  it('opens the page by the local name, with the access token once', () => {
    expect(localPageUrl(8797)).toBe('http://localhost:8797');
    expect(localPageUrl(8797, 'a b&c')).toBe('http://localhost:8797/?token=a%20b%26c');
  });
});

describe('IdleExit', () => {
  it('ends after the grace time when no page ever opens', () => {
    vi.useFakeTimers();
    const onIdle = vi.fn();
    const idle = new IdleExit(1_000, onIdle);
    idle.update(0);
    vi.advanceTimersByTime(999);
    expect(onIdle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('waits while a page is open, and counts from the moment the last one closed', () => {
    vi.useFakeTimers();
    const onIdle = vi.fn();
    const idle = new IdleExit(1_000, onIdle);
    idle.update(0);
    vi.advanceTimersByTime(900);
    idle.update(1);
    idle.update(2);
    vi.advanceTimersByTime(10_000);
    idle.update(1);
    vi.advanceTimersByTime(10_000);
    expect(onIdle).not.toHaveBeenCalled();

    idle.update(0);
    vi.advanceTimersByTime(600);
    // A second report of no page does not restart the count.
    idle.update(0);
    vi.advanceTimersByTime(400);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('can be stopped', () => {
    vi.useFakeTimers();
    const onIdle = vi.fn();
    const idle = new IdleExit(1_000, onIdle);
    idle.update(0);
    idle.stop();
    vi.advanceTimersByTime(5_000);
    expect(onIdle).not.toHaveBeenCalled();
  });
});

describe('startFailureText', () => {
  it('tells the reason the server wrote, without its log lines or colours', () => {
    const log = [
      '{"level":30,"msg":"loading"}',
      '',
      '\u001b[31mPort 8797 is already in use.\u001b[39m Otherwise another program uses that port.',
      '{"level":50,"msg":"other"}',
    ].join('\r\n');
    expect(startFailureText(log, 'C:\\log.txt')).toBe(
      'Tarjuman could not start.\n\nPort 8797 is already in use. Otherwise another program uses that port.\n\nDetails: C:\\log.txt',
    );
  });

  it('says so when the server gave no reason', () => {
    expect(startFailureText('{"level":30}\n', 'log.txt')).toContain('The server stopped without saying why.');
  });
});
