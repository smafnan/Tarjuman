/**
 * The messages between the desktop app's main process and its page (through preload.ts).
 * The page never sees these names: it uses `DesktopBridge` from src/shared/desktop.ts.
 */
export const CHANNELS = {
  /** invoke → Result<AudioAppList> */
  audioApps: 'tarjuman:audio-apps',
  /** invoke(AppCaptureRequest) → Result<AppCaptureStarted>; the sound's port follows on `capturePort`. */
  captureStart: 'tarjuman:capture-start',
  /** send(id) */
  captureStop: 'tarjuman:capture-stop',
  /** send(id, volume) */
  captureVolume: 'tarjuman:capture-volume',
  /** main → page: AppCaptureEvent */
  captureEvent: 'tarjuman:capture-event',
  /** main → page: id, with the MessagePort of the capture's sound */
  capturePort: 'tarjuman:capture-port',
  /** send(busy) */
  busy: 'tarjuman:busy',
  /** send('light' | 'dark') */
  theme: 'tarjuman:theme',
} as const;

/**
 * What an `invoke` answers with. A rejected `invoke` reaches the page as "Error invoking
 * remote method ...", which is nothing to show to a person, so failures travel as values.
 */
export type Result<T> = { ok: true; value: T } | { ok: false; message: string };

/** The argument the main process passes the app's version to the preload script with. */
export const VERSION_ARGUMENT = '--tarjuman-version=';
