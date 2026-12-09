import { describe, expect, it } from 'vitest';

import type { RoomMember } from '../../../../shared/room';
import type { RoomRuntime } from '../../state/types';
import { othersIn, roomButtonLabel, roomLine } from './room';

function member(id: string): RoomMember {
  return { id, name: `Member ${id}`, speaks: 'en', active: true, audible: false };
}

function room(fields: Partial<RoomRuntime> = {}): RoomRuntime {
  return { state: 'off', code: null, you: null, members: [], detail: null, ...fields };
}

const joined = (others: number): RoomRuntime =>
  room({
    state: 'joined',
    code: 'standup',
    you: 'me',
    members: [member('me'), ...Array.from({ length: others }, (_, i) => member(`o${i}`))],
  });

describe('othersIn', () => {
  it('does not count this person', () => {
    expect(othersIn(joined(0))).toBe(0);
    expect(othersIn(joined(3))).toBe(3);
  });

  it('is zero outside a room', () => {
    expect(othersIn(room())).toBe(0);
  });
});

describe('roomLine', () => {
  it('says that there is no room when there is none', () => {
    expect(roomLine(room())).toEqual({ text: 'Not in a room.', tone: 'plain' });
  });

  it('says that the room is being joined', () => {
    expect(roomLine(room({ state: 'connecting' }))).toEqual({ text: 'Joining…', tone: 'plain' });
  });

  it('gives the reason of a failure, warns, and says it is tried again', () => {
    const line = roomLine(room({ state: 'failed', detail: 'The hub did not answer.' }));
    expect(line.tone).toBe('warn');
    expect(line.text).toContain('The hub did not answer.');
    expect(line.text).toContain('Trying again.');
  });

  it('still says something when a failure has no reason', () => {
    const line = roomLine(room({ state: 'failed' }));
    expect(line.text).toContain('Trying again.');
    expect(line.tone).toBe('warn');
  });

  it('says that nobody else is there yet', () => {
    expect(roomLine(joined(0))).toEqual({ text: 'In "standup" with nobody else yet.', tone: 'plain' });
  });

  it('says that one other person is there', () => {
    expect(roomLine(joined(1)).text).toBe('In "standup" with one other person.');
  });

  it('counts several others', () => {
    expect(roomLine(joined(4)).text).toBe('In "standup" with 4 others.');
  });
});

describe('roomButtonLabel', () => {
  it('is the word alone outside a room', () => {
    expect(roomButtonLabel(room())).toBe('Room');
  });

  it('shows that something is going on while joining or failing', () => {
    expect(roomButtonLabel(room({ state: 'connecting' }))).toBe('Room …');
    expect(roomButtonLabel(room({ state: 'failed' }))).toBe('Room …');
  });

  it('counts everyone in the room, this person included', () => {
    expect(roomButtonLabel(joined(0))).toBe('Room · 1');
    expect(roomButtonLabel(joined(2))).toBe('Room · 3');
  });
});
