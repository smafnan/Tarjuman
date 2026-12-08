/**
 * What the engine (server.ts, in its own process) tells the main process, and what the main
 * process makes of a failed start.
 */
export type EngineMessage =
  | { type: 'ready'; port: number }
  | {
      type: 'failed';
      reason: 'port-in-use' | 'port-refused' | 'settings' | 'error';
      /** The detail, where there is one beyond the reason. */
      message: string;
    };

/** Why Tarjuman did not start, for a message box: there is no console to read. */
export function startFailure(
  failure: Extract<EngineMessage, { type: 'failed' }>,
  context: { port: number; envFile: string; logFile: string },
): string {
  const otherPort =
    `To give Tarjuman another port, write a line DESKTOP_PORT=<number> into\n${context.envFile}\n` +
    'Its settings belong to the port, so they start fresh on another one.';
  switch (failure.reason) {
    case 'port-in-use':
      return (
        `Tarjuman cannot start: port ${context.port} of this computer is used by another program.\n\n` +
        `Close that program and start Tarjuman again.\n\n${otherPort}`
      );
    case 'port-refused':
      return `Tarjuman cannot start: Windows does not let it use port ${context.port}.\n\n${otherPort}`;
    case 'settings':
      return `Tarjuman cannot start: a setting in\n${context.envFile}\nis not valid.\n\n${failure.message}`;
    default:
      return `Tarjuman could not start.\n\n${failure.message}\n\nDetails: ${context.logFile}`;
  }
}
