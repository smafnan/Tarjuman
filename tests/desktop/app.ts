import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { _electron, expect, type ElectronApplication, type Page } from '@playwright/test';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

export interface LaunchedApp {
  app: ElectronApplication;
  page: Page;
  /** Closes the app and removes its home folder. */
  close: () => Promise<void>;
}

/**
 * Starts the built desktop app with offline fake providers, its own fresh home folder and
 * its own port, so that tests neither see each other's settings nor fight over the port.
 */
export async function launchApp(port: number, env: Record<string, string> = {}): Promise<LaunchedApp> {
  const home = mkdtempSync(path.join(tmpdir(), 'tarjuman-desktop-test-'));
  const app = await _electron.launch({
    args: ['.'],
    cwd: ROOT,
    env: {
      ...process.env,
      TARJUMAN_MOCK: '1',
      TARJUMAN_DESKTOP_HOME: home,
      DESKTOP_PORT: String(port),
      ...env,
    },
  });
  const close = async () => {
    try {
      await app.close();
    } finally {
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        // The folder is in the temp directory; a file still held by the dying app is not a failure.
      }
    }
  };
  try {
    const page = await app.firstWindow();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });
    return { app, page, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Types a German sentence as if "they" had said it and waits for its Urdu translation. */
export async function translateTheirSentence(page: Page, sentence: string): Promise<string> {
  await page.getByRole('radio', { name: 'They say' }).check();
  await page.getByRole('textbox', { name: /Type in German/ }).fill(sentence);
  await page.getByRole('button', { name: 'Translate' }).click();
  const target = page.locator('.entry__target').first();
  await expect(target).not.toBeEmpty({ timeout: 20_000 });
  return (await target.innerText()).replace(/\s+/g, ' ').trim();
}
