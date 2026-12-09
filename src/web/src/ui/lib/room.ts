import type { RoomRuntime } from '../../state/types';

/** The room in one line, for the dialog and for the button that opens it. */
export interface RoomLine {
  text: string;
  tone: 'plain' | 'warn';
}

/** How many colleagues are in the room besides this person. */
export function othersIn(room: RoomRuntime): number {
  return room.members.filter((member) => member.id !== room.you).length;
}

export function roomLine(room: RoomRuntime): RoomLine {
  switch (room.state) {
    case 'off':
      return { text: 'Not in a room.', tone: 'plain' };
    case 'connecting':
      return { text: 'Joining…', tone: 'plain' };
    case 'failed':
      return { text: `${room.detail ?? 'The room could not be joined.'} Trying again.`, tone: 'warn' };
    case 'joined': {
      const others = othersIn(room);
      const who = others === 0 ? 'nobody else yet' : others === 1 ? 'one other person' : `${others} others`;
      return { text: `In "${room.code ?? ''}" with ${who}.`, tone: 'plain' };
    }
  }
}

/** What the button in the top bar says: the word alone, or how many are in the room. */
export function roomButtonLabel(room: RoomRuntime): string {
  if (room.state === 'joined') return `Room · ${othersIn(room) + 1}`;
  return room.state === 'off' ? 'Room' : 'Room …';
}
