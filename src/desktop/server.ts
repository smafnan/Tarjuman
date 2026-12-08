/// <reference types="electron" />
import { ConfigError, loadConfig } from '../server/config';
import { startServer } from '../server/start';
import type { EngineMessage } from './engine';

/**
 * The engine of the desktop app: Tarjuman's server, in a process of its own next to the
 * window (Electron's utility process), listening on this computer only. The main process
 * sets its environment, waits for `ready`, and says `shutdown` when the app quits.
 */

const parent = process.parentPort;

function tell(message: EngineMessage): void {
  parent.postMessage(message);
}

async function main(): Promise<void> {
  const config = loadConfig();
  const { app } = await startServer(config);
  parent.on('message', (event) => {
    if ((event.data as { type?: unknown } | null)?.type !== 'shutdown') return;
    // Open calls would otherwise keep the process alive.
    void app.close().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 3_000).unref();
  });
  tell({ type: 'ready', port: config.port });
}

main().catch((error: unknown) => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (error instanceof ConfigError) tell({ type: 'failed', reason: 'settings', message: error.message });
  else if (code === 'EADDRINUSE') tell({ type: 'failed', reason: 'port-in-use', message: '' });
  else if (code === 'EACCES') tell({ type: 'failed', reason: 'port-refused', message: '' });
  else {
    console.error(error);
    tell({
      type: 'failed',
      reason: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
  // Not at once: a message posted in the same moment as the exit can be lost on its way, and
  // the person would be told that the engine stopped, not why.
  setTimeout(() => process.exit(1), 500);
});
