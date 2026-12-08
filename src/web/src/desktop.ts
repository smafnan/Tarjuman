import {
  CAPTURE_PORT_MESSAGE,
  DESKTOP_BRIDGE,
  type CapturePortMessage,
  type DesktopBridge,
} from '../../shared/desktop';

/**
 * The page's side of the desktop app (see src/shared/desktop.ts). In a browser there is no
 * bridge, and everything that needs one is simply not offered.
 */

/** The desktop app, or null when the page runs in a browser. */
export function desktop(): DesktopBridge | null {
  return (globalThis as { [DESKTOP_BRIDGE]?: DesktopBridge })[DESKTOP_BRIDGE] ?? null;
}

const arrived = new Map<number, MessagePort>();
const awaited = new Map<number, (port: MessagePort) => void>();
let listening = false;

/**
 * Start collecting the ports on which captured sound arrives. The app posts each one to the
 * window, possibly before the answer that names its capture, so they are kept until asked for.
 */
export function collectCapturePorts(): void {
  if (listening) return;
  listening = true;
  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data as Partial<CapturePortMessage> | null;
    const port = event.ports[0];
    if (data?.type !== CAPTURE_PORT_MESSAGE || typeof data.id !== 'number' || !port) return;
    const resolve = awaited.get(data.id);
    if (resolve) {
      awaited.delete(data.id);
      resolve(port);
    } else {
      arrived.set(data.id, port);
    }
  });
}

/** The port of capture `id`. Call `collectCapturePorts()` before starting the capture. */
export function capturePort(id: number, timeoutMs = 5_000): Promise<MessagePort> {
  const port = arrived.get(id);
  if (port) {
    arrived.delete(id);
    return Promise.resolve(port);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      awaited.delete(id);
      reject(new Error('The captured sound did not arrive.'));
    }, timeoutMs);
    awaited.set(id, (found) => {
      clearTimeout(timer);
      resolve(found);
    });
  });
}
