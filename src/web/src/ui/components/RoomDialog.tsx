import { Users } from 'lucide-react';
import { useId, type ReactNode } from 'react';

import { LANGUAGES } from '../../../../shared/languages';
import { roomCode, ROOM_LIMITS } from '../../../../shared/room';
import { useAppStore } from '../../state/store';
import type { RoomLocalSettings, RoomRuntime } from '../../state/types';
import { controller } from '../controller';
import { roomLine } from '../lib/room';
import { Dialog } from './Dialog';

function TextField({
  label,
  value,
  onChange,
  placeholder,
  maxLength,
  secret,
  note,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  maxLength: number;
  secret?: boolean;
  note?: ReactNode;
}) {
  const id = useId();
  const noteId = useId();
  return (
    <div className="field">
      <div className="field__head">
        <label className="field__label" htmlFor={id}>
          {label}
        </label>
      </div>
      <input
        id={id}
        className="input"
        type={secret ? 'password' : 'text'}
        autoComplete="off"
        spellCheck={false}
        dir="auto"
        value={value}
        placeholder={placeholder}
        maxLength={maxLength}
        aria-describedby={note ? noteId : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
      {note ? (
        <p className="field__note" id={noteId}>
          {note}
        </p>
      ) : null}
    </div>
  );
}

function Members({ room }: { room: RoomRuntime }) {
  if (room.state !== 'joined') return null;
  return (
    <ul className="members" aria-label="In this room">
      {room.members.map((member) => (
        <li key={member.id} className="member">
          <span className={`dot ${member.active ? 'dot--ok' : 'dot--idle'}`} aria-hidden="true" />
          <span className="member__name">
            {member.name}
            {member.id === room.you ? <span className="member__you"> (you)</span> : null}
          </span>
          <span className="member__speaks">speaks {LANGUAGES[member.speaks].name}</span>
          <span className="member__state">{member.active ? 'in the call' : 'not in a call'}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * The room of a meeting: where the Tarjuman apps of the people in it pass each other what was
 * really said (see shared/room.ts). Everyone types the same room name; that is all there is
 * to agree on.
 */
export function RoomDialog({
  open,
  onClose,
  overlay,
}: {
  open: boolean;
  onClose: () => void;
  overlay?: ReactNode;
}) {
  const room = useAppStore((state) => state.room);
  const saved = useAppStore((state) => state.settings.room);
  const preset = useAppStore((state) => state.server?.roomPreset ?? false);
  const set = (patch: Partial<RoomLocalSettings>) => controller().updateSettings({ room: patch });
  const inRoom = room.state !== 'off';
  const usable =
    saved.name.trim() !== '' && roomCode(saved.code) !== null && (preset || saved.server.trim() !== '');
  const line = roomLine(room);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Room for this meeting"
      icon={<Users size={18} aria-hidden="true" />}
      overlay={overlay}
    >
      <div className="stack">
        <p className="muted">
          When several people in a meeting use Tarjuman, their apps pass each other what was really said.
          Everyone then gets one translation from the original into their own language, and not a translation
          of a translation. Agree on a room name and type the same one.
        </p>
        <div className="row">
          <TextField
            label="Your name"
            value={saved.name}
            maxLength={ROOM_LIMITS.nameChars}
            placeholder="As the others should see you"
            onChange={(name) => set({ name })}
          />
          <TextField
            label="Room name"
            value={saved.code}
            maxLength={64}
            placeholder="For example berlin-monday"
            onChange={(code) => set({ code })}
            note={
              saved.code.trim() !== '' && roomCode(saved.code) === null
                ? '3 to 64 letters, digits, dots or dashes.'
                : undefined
            }
          />
        </div>

        {preset && saved.server.trim() === '' ? (
          <p className="muted small">The room server is set for this installation.</p>
        ) : null}
        <details className="advanced" open={!preset && saved.server.trim() === '' ? true : undefined}>
          <summary>Room server</summary>
          <div className="advanced__body">
            <TextField
              label="Address"
              value={saved.server}
              maxLength={300}
              placeholder={
                preset ? 'Leave empty to use this installation’s own' : 'For example https://hub.example.com'
              }
              onChange={(server) => set({ server })}
              note="One small server that every Tarjuman of the office reaches. Whoever set it up knows the address and the token."
            />
            <TextField
              label="Token"
              value={saved.token}
              maxLength={300}
              secret
              onChange={(token) => set({ token })}
            />
          </div>
        </details>

        <div className="step__actions">
          {inRoom ? (
            <button type="button" className="button" onClick={() => controller().leaveRoom()}>
              Leave the room
            </button>
          ) : (
            <button
              type="button"
              className="button button--primary"
              disabled={!usable}
              onClick={() => controller().joinRoom()}
            >
              Join
            </button>
          )}
          <span className={line.tone === 'warn' ? 'field__note--warn' : 'muted'} role="status">
            {line.text}
          </span>
        </div>

        <Members room={room} />

        <p className="muted small">
          People without Tarjuman hear what each speaker lets the call hear. A room passes sentences on
          between the apps and keeps none of them.
        </p>
      </div>
    </Dialog>
  );
}
