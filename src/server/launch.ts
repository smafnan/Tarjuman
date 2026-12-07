import { spawn } from 'node:child_process';

import { API, HEALTH_APP, type HealthResponse } from '../shared/api';

/**
 * Starting and stopping Tarjuman for one person on one computer: the browser it opens, how a
 * running Tarjuman is recognized, and when a server started by the installed app's launcher
 * ends by itself.
 */

/**
 * How long a server started by the launcher stays up with no page open. Long enough for a
 * reload, a browser restart or a tab closed by mistake; short enough that closing the browser
 * also ends Tarjuman without anyone having to find a process.
 */
export const IDLE_EXIT_MS = 5 * 60_000;

/** The address a browser on this computer opens: always by the local name (see index.ts). */
export function localPageUrl(port: number, accessToken?: string): string {
  // With an access token the page needs it once; it removes it from the address bar itself.
  const token = accessToken ? `/?token=${encodeURIComponent(accessToken)}` : '';
  return `http://localhost:${port}${token}`;
}

/** Show a page in the default browser. Best effort: without a desktop there is nothing to open. */
export function openInBrowser(url: string, env: NodeJS.ProcessEnv = process.env): void {
  // As with other development servers: start without showing a page (tests, remote use).
  if (env.BROWSER === 'none') return;
  const [command, args]: [string, string[]] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  // Hidden: started from the installed app, which has no console, cmd would open a window.
  spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true })
    .on('error', () => undefined)
    .unref();
}

/** True when a Tarjuman answers on `port` of this computer. */
export async function isTarjumanAt(port: number, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}${API.health}`, {
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) return false;
    const body = (await response.json()) as Partial<HealthResponse>;
    return body.app === HEALTH_APP;
  } catch {
    return false;
  }
}

/**
 * What to tell someone whose Tarjuman did not start, from the server's log: the plain lines
 * the server writes for setup problems (port in use, a bad setting), not the JSON log lines.
 */
export function startFailureText(log: string, logFile: string): string {
  const plain = log
    .split(/\r?\n/)
    // eslint-disable-next-line no-control-regex -- colour codes of a terminal
    .map((line) => line.replace(/\u001b\[[0-9;]*m/g, '').trimEnd())
    .filter((line) => line.trim() !== '' && !line.trimStart().startsWith('{'));
  const reason = plain.slice(-12).join('\n').slice(-1_500);
  return `Tarjuman could not start.\n\n${reason || 'The server stopped without saying why.'}\n\nDetails: ${logFile}`;
}

/**
 * Calls `onIdle` once no page has been open for `graceMs`, counted from the start or from the
 * moment the last page closed. A page that opens in the meantime cancels it.
 */
export class IdleExit {
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly graceMs: number,
    private readonly onIdle: () => void,
  ) {}

  /** The number of open pages, whenever it changes and once at the start. */
  update(openPages: number): void {
    if (openPages > 0) {
      this.stop();
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.onIdle();
    }, this.graceMs);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
