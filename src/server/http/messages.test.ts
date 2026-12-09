import { describe, expect, it } from 'vitest';

import { DEFAULT_SESSION_SETTINGS } from '../../shared/settings';
import { isLiveAudioFrame, parseAudioHeader, parseClientMessage, parseLiveAudioHeader } from './messages';

const header = {
  type: 'utterance.audio',
  id: 'u1',
  channel: 'incoming',
  sampleRate: 16_000,
  durationMs: 3_000,
  endedAt: 1_700_000_000_000,
  forcedSplit: false,
  playbackLagMs: 0,
};

describe('messages from the browser', () => {
  it('accepts the hint that somebody started to speak', () => {
    expect(parseClientMessage(JSON.stringify({ type: 'speech.start', channel: 'outgoing' }))).toEqual({
      ok: true,
      value: { type: 'speech.start', channel: 'outgoing' },
    });
    expect(parseClientMessage(JSON.stringify({ type: 'speech.start', channel: 'sideways' })).ok).toBe(false);
    expect(parseClientMessage(JSON.stringify({ type: 'speech.start' })).ok).toBe(false);
  });

  it('accepts the requests to open and close the live engine for a channel', () => {
    expect(parseClientMessage(JSON.stringify({ type: 'live.open', channel: 'incoming' }))).toEqual({
      ok: true,
      value: { type: 'live.open', channel: 'incoming' },
    });
    expect(parseClientMessage(JSON.stringify({ type: 'live.close', channel: 'outgoing' }))).toEqual({
      ok: true,
      value: { type: 'live.close', channel: 'outgoing' },
    });
    expect(parseClientMessage(JSON.stringify({ type: 'live.open', channel: 'both' })).ok).toBe(false);
    expect(parseClientMessage(JSON.stringify({ type: 'live.close' })).ok).toBe(false);
  });

  it('repairs settings instead of refusing the session', () => {
    const parsed = parseClientMessage(
      JSON.stringify({
        type: 'session.start',
        protocol: 2,
        settings: { formality: 'casual', glossary: 'no' },
      }),
    );
    expect(parsed).toMatchObject({ ok: true, value: { settings: { formality: 'formal', glossary: [] } } });
    expect(parsed.ok && parsed.value.type === 'session.start' && parsed.value.settings.channels).toEqual(
      DEFAULT_SESSION_SETTINGS.channels,
    );
  });

  it('refuses what is not a message', () => {
    expect(parseClientMessage('{not json')).toEqual({ ok: false, error: 'message is not valid JSON' });
    expect(
      parseClientMessage(
        JSON.stringify({ type: 'utterance.text', id: 'bad id!', channel: 'outgoing', text: 'x' }),
      ).ok,
    ).toBe(false);
    expect(parseClientMessage(JSON.stringify({ type: 'no.such.message' })).ok).toBe(false);
  });
});

describe('audio headers from the browser', () => {
  it('accepts a well-formed header', () => {
    expect(parseAudioHeader(header)).toEqual({ ok: true, value: header });
  });

  // A browser whose output device has stalled reports a queue that grows without end.
  // Refusing its audio for that would add "no interpretation at all" to "no sound".
  it('limits an absurd playback queue instead of refusing the utterance', () => {
    expect(parseAudioHeader({ ...header, playbackLagMs: 86_400_000 })).toMatchObject({
      ok: true,
      value: { id: 'u1', playbackLagMs: 600_000 },
    });
  });

  it('refuses other sample rates, negative numbers and missing fields', () => {
    expect(parseAudioHeader({ ...header, sampleRate: 48_000 }).ok).toBe(false);
    expect(parseAudioHeader({ ...header, playbackLagMs: -1 }).ok).toBe(false);
    expect(parseAudioHeader({ ...header, forcedSplit: undefined }).ok).toBe(false);
    expect(parseAudioHeader(null).ok).toBe(false);
  });
});

describe('live audio headers from the browser', () => {
  const live = { type: 'live.audio', channel: 'incoming', sampleRate: 16_000, speech: true };

  it('tells live audio from an utterance by the header', () => {
    expect(isLiveAudioFrame(live)).toBe(true);
    expect(isLiveAudioFrame(header)).toBe(false);
    expect(isLiveAudioFrame(null)).toBe(false);
    expect(isLiveAudioFrame('live.audio')).toBe(false);
  });

  it('accepts a tenth of a second of 16 kHz audio, with or without speech', () => {
    expect(parseLiveAudioHeader(live, 3_200)).toEqual({ ok: true, value: live });
    expect(parseLiveAudioHeader({ ...live, speech: false, channel: 'outgoing' }, 3_200)).toEqual({
      ok: true,
      value: { ...live, speech: false, channel: 'outgoing' },
    });
    // Empty and full frames are whole frames too.
    expect(parseLiveAudioHeader(live, 0).ok).toBe(true);
    expect(parseLiveAudioHeader(live, 32_000).ok).toBe(true);
  });

  it('refuses half samples and frames longer than a second', () => {
    expect(parseLiveAudioHeader(live, 3_201)).toEqual({
      ok: false,
      error: 'live audio must be 16-bit PCM: an even number of bytes',
    });
    expect(parseLiveAudioHeader(live, 32_002)).toEqual({
      ok: false,
      error: 'a live audio frame holds at most 1000 ms',
    });
  });

  it('refuses other sample rates, unknown channels and missing fields', () => {
    expect(parseLiveAudioHeader({ ...live, sampleRate: 48_000 }, 3_200).ok).toBe(false);
    expect(parseLiveAudioHeader({ ...live, channel: 'sideways' }, 3_200).ok).toBe(false);
    expect(parseLiveAudioHeader({ ...live, speech: 'yes' }, 3_200).ok).toBe(false);
    expect(parseLiveAudioHeader({ type: 'live.audio' }, 3_200).ok).toBe(false);
  });
});

describe('room messages from the browser', () => {
  const parse = (message: unknown) => parseClientMessage(JSON.stringify(message));

  it('accepts text with its language, translations and the wish to say it as it is', () => {
    const message = {
      type: 'utterance.text',
      id: 't1',
      channel: 'incoming',
      text: 'Guten Morgen zusammen.',
      lang: 'ur',
      translations: { en: 'Good morning.' },
      voice: true,
    };
    expect(parse(message)).toEqual({ ok: true, value: message });
  });

  it('still accepts plain typed text', () => {
    expect(parse({ type: 'utterance.text', id: 't1', channel: 'outgoing', text: 'Hallo' }).ok).toBe(true);
  });

  it('refuses text in an unknown language or with a translation into one', () => {
    const base = { type: 'utterance.text', id: 't1', channel: 'incoming', text: 'Bonjour' };
    expect(parse({ ...base, lang: 'fr' }).ok).toBe(false);
    expect(parse({ ...base, translations: { fr: 'Bonjour' } }).ok).toBe(false);
    expect(parse({ ...base, voice: 'yes' }).ok).toBe(false);
  });

  it('accepts room.join with and without a server', () => {
    expect(parse({ type: 'room.join', code: 'weekly', name: 'Anna' })).toEqual({
      ok: true,
      value: { type: 'room.join', code: 'weekly', name: 'Anna' },
    });
    expect(
      parse({ type: 'room.join', code: 'weekly', name: 'Anna', server: 'hub.example.com', token: 'secret' })
        .ok,
    ).toBe(true);
    expect(parse({ type: 'room.join', code: '', name: 'Anna' }).ok).toBe(false);
    expect(parse({ type: 'room.join', code: 'weekly' }).ok).toBe(false);
  });

  it('accepts room.leave', () => {
    expect(parse({ type: 'room.leave' })).toEqual({ ok: true, value: { type: 'room.leave' } });
  });

  it('accepts room.presence with two booleans and refuses anything else', () => {
    expect(parse({ type: 'room.presence', active: true, audible: false })).toEqual({
      ok: true,
      value: { type: 'room.presence', active: true, audible: false },
    });
    expect(parse({ type: 'room.presence', active: 'yes', audible: false }).ok).toBe(false);
    expect(parse({ type: 'room.presence', active: true, audible: 1 }).ok).toBe(false);
    expect(parse({ type: 'room.presence', active: true }).ok).toBe(false);
  });
});
