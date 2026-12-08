import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import { launchApp, translateTheirSentence } from './app.js';

/**
 * The desktop app, started for real (Electron, its own server, offline fake providers).
 * Page code is evaluated from strings: this project is typechecked without the browser's types.
 */

const WAV = path.resolve(import.meta.dirname, '..', 'e2e', 'fixtures', 'two-sentences-de.wav');
const SETTINGS_KEY = 'tarjuman.settings.v1';

async function saveIncomingSettings(page: Page, incoming: Record<string, unknown>): Promise<void> {
  await page.evaluate(
    `localStorage.setItem(${JSON.stringify(SETTINGS_KEY)}, ${JSON.stringify(JSON.stringify({ incoming }))})`,
  );
  await page.reload();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });
}

test('opens in a window of its own and interprets typed text', async () => {
  const { app, page, close } = await launchApp(18830);
  try {
    const title = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getTitle());
    expect(title).toBe('Tarjuman');

    const version = await page.evaluate('window.tarjumanDesktop && window.tarjumanDesktop.version');
    expect(typeof version).toBe('string');
    expect(version).not.toBe('');

    await translateTheirSentence(page, 'Guten Morgen, können Sie mich hören?');
    const target = page.locator('.entry__target').first();
    await expect(target).toHaveAttribute('lang', 'ur');
    await expect(target).not.toBeEmpty();
  } finally {
    await close();
  }
});

test("starts with the desktop app's own defaults", async () => {
  const { page, close } = await launchApp(18831);
  try {
    // The sheet of the "They speak" side: its own "Devices and voice" button.
    const theirs = page.getByRole('region', { name: 'They speak' });
    await theirs.getByRole('button', { name: 'Devices and voice' }).click();

    const listenTo = page.getByRole('group', { name: 'Listen to' });
    await expect(listenTo.getByRole('radio', { name: 'A program' })).toBeVisible();
    await expect(listenTo.getByRole('radio', { name: 'Audio device' })).toBeVisible();
    await expect(page.getByRole('radio', { name: 'Browser tab or screen' })).toHaveCount(0);
  } finally {
    await close();
  }
});

test('the captions float in a window of their own', async () => {
  const { app, page, close } = await launchApp(18832);
  try {
    const words = await translateTheirSentence(page, 'Guten Morgen, können Sie mich hören?');

    const open = async () => {
      const [captions] = await Promise.all([
        app.waitForEvent('window'),
        page.getByRole('button', { name: 'Float captions' }).click(),
      ]);
      await captions.waitForLoadState('domcontentloaded');
      return captions;
    };

    const captions = await open();
    const windows = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((w) => ({ title: w.getTitle(), top: w.isAlwaysOnTop() })),
    );
    expect(windows).toContainEqual({ title: 'Tarjuman captions', top: true });
    await expect
      .poll(async () => (await captions.locator('body').innerText()).replace(/\s+/g, ' '))
      .toContain(words);

    await captions.getByRole('button', { name: 'Close captions window' }).click();
    await expect(page.getByRole('button', { name: 'Float captions' })).toBeVisible();
    await expect.poll(() => app.windows().length).toBe(1);

    // Opened again, the captions must not outlive the main window.
    await open();
    await expect.poll(() => app.windows().length).toBe(2);
  } finally {
    await close();
  }
  // close() resolved: the app process, with every window, is gone.
  expect(app.windows()).toHaveLength(0);
});

test('listens to one program', async () => {
  test.skip(process.platform !== 'win32', 'Listening to one program needs Windows.');
  const { page, close } = await launchApp(18833);
  const scratch = mkdtempSync(path.join(tmpdir(), 'tarjuman-desktop-player-'));
  let playerPid = 0;
  try {
    // A program of its own (not a child of the test or the app), so that it can be listened to alone.
    const script = path.join(scratch, 'player.ps1');
    writeFileSync(
      script,
      `$p = New-Object System.Media.SoundPlayer '${WAV.replace(/'/g, "''")}'\n$p.PlayLooping()\nStart-Sleep -Seconds 120\n`,
    );
    const started = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `(Start-Process powershell -WindowStyle Hidden -PassThru -ArgumentList '-NoProfile','-File','${script.replace(/'/g, "''")}').Id`,
      ],
      { encoding: 'utf8' },
    ).trim();
    playerPid = Number(started);
    expect(playerPid).toBeGreaterThan(0);

    let playing = false;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !playing) {
      const apps = (await page.evaluate('window.tarjumanDesktop.listAudioApps()')) as {
        apps: { exe: string; playing: boolean }[];
      };
      playing = apps.apps.some((app) => app.exe === 'powershell.exe' && app.playing);
      if (!playing) await page.waitForTimeout(500);
    }
    test.skip(!playing, 'This machine does not play the test sound (no sound device).');

    await saveIncomingSettings(page, { sourceKind: 'app', appTarget: 'powershell.exe', originalGain: 0.02 });
    await page.getByRole('button', { name: 'Capture their audio' }).click();
    await expect(page.getByRole('button', { name: 'Stop capturing' })).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => page.locator('.entry').count(), { timeout: 45_000 }).toBeGreaterThanOrEqual(2);
    await page.getByRole('button', { name: 'Stop capturing' }).click();
    await expect(page.getByRole('button', { name: 'Capture their audio' })).toBeVisible({ timeout: 10_000 });
  } finally {
    if (playerPid > 0) {
      try {
        process.kill(playerPid);
      } catch {
        // Already gone.
      }
    }
    await close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('says so when the chosen program is not running', async () => {
  const { page, close } = await launchApp(18834);
  try {
    await saveIncomingSettings(page, { sourceKind: 'app', appTarget: 'no-such-program.exe' });
    await page.getByRole('button', { name: 'Capture their audio' }).click();
    await expect(page.getByText(/not running/i).first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: 'Capture their audio' })).toBeVisible();
  } finally {
    await close();
  }
});
