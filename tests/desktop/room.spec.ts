import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import { launchApp, type LaunchedApp } from './app.js';

/**
 * A room: a hub and two copies of the desktop app on one computer (offline fake providers).
 * What one person says must reach the other as the original sentence with the speaker's
 * name, turned into the listener's own language.
 *
 * Sentences are typed: what is checked is the way from one app through the hub into the
 * other. That the apps do not hear a colleague a second time through the call's sound
 * depends on a real call and is covered by unit tests of the logic only.
 */

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const HUB_PORT = 18849;
const TOKEN = 'desktop-test-token';
const SETTINGS_KEY = 'tarjuman.settings.v1';

test.skip(
  process.platform !== 'win32',
  'being "in the call" needs the capture of a program, which is Windows only',
);

let hub: ChildProcess;
let work: string;
let playerPid = 0;

/** Five seconds of silence as a WAV file: a program that plays it is in the mixer and makes no sound. */
function silentWav(file: string): void {
  const rate = 16_000;
  const data = Buffer.alloc(rate * 2 * 5);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  writeFileSync(file, Buffer.concat([header, data]));
}

test.beforeAll(async () => {
  work = mkdtempSync(path.join(tmpdir(), 'tarjuman-room-test-'));
  hub = spawn(process.execPath, [path.join(ROOT, 'dist', 'server', 'hub.js')], {
    cwd: work,
    env: {
      ...process.env,
      HUB_TOKEN: TOKEN,
      HUB_PORT: String(HUB_PORT),
      HUB_HOST: '127.0.0.1',
      LOG_LEVEL: 'warn',
    },
    stdio: 'ignore',
  });
  await expect
    .poll(
      async () => {
        try {
          return (await fetch(`http://127.0.0.1:${HUB_PORT}/api/health`)).ok;
        } catch {
          return false;
        }
      },
      { timeout: 15_000 },
    )
    .toBe(true);

  // A program of its own that both apps can listen to, so that each is "in the call".
  const wav = path.join(work, 'silence.wav');
  silentWav(wav);
  const script = path.join(work, 'play.ps1');
  writeFileSync(
    script,
    `$player = New-Object System.Media.SoundPlayer '${wav}'\r\n$player.PlayLooping()\r\nStart-Sleep -Seconds 180\r\n`,
  );
  playerPid = Number(
    execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `(Start-Process powershell -WindowStyle Hidden -PassThru -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','"${script}"').Id`,
      ],
      { encoding: 'utf8' },
    ).trim(),
  );
});

test.afterAll(() => {
  hub?.kill();
  if (playerPid) {
    try {
      process.kill(playerPid);
    } catch {
      // Already ended.
    }
  }
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // In the temp directory; a file still held is not a failure.
  }
});

interface Person {
  name: string;
  speaks: string;
  /** What the call hears from them. */
  call: string;
  hears: string;
  /** Their own voice goes into the call; `call` is then only what their words are written in. */
  ownVoice?: boolean;
}

function settingsOf(person: Person): unknown {
  const channel = (sourceLang: string, targetLang: string, speak = true) => ({
    sourceLang,
    targetLang,
    voice: 'auto',
    speak,
    speechRate: 1,
    engine: 'sentence',
  });
  return {
    session: {
      // The people without Tarjuman speak German in these meetings.
      channels: {
        outgoing: channel(person.speaks, person.call, !person.ownVoice),
        incoming: channel('de', person.hears),
      },
      captionLangs: [],
      formality: 'formal',
      glossary: [],
      meetingContext: '',
    },
    incoming: { sourceKind: 'app', appTarget: 'powershell.exe', originalGain: 1 },
    room: { name: person.name, code: 'Desktop Test', server: `http://127.0.0.1:${HUB_PORT}`, token: TOKEN },
  };
}

/** The app of `person`, in the room and in the call. Null when this computer plays no sound. */
async function join(port: number, person: Person): Promise<LaunchedApp | null> {
  const launched = await launchApp(port);
  const { page } = launched;
  try {
    await page.evaluate(
      `localStorage.setItem(${JSON.stringify(SETTINGS_KEY)}, ${JSON.stringify(JSON.stringify(settingsOf(person)))})`,
    );
    await page.reload();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });

    const listed = await expect
      .poll(
        async () => {
          const list = (await page.evaluate('window.tarjumanDesktop.listAudioApps()')) as {
            apps: { exe: string; playing: boolean }[];
          };
          return list.apps.some((app) => app.exe === 'powershell.exe' && app.playing);
        },
        { timeout: 10_000 },
      )
      .toBe(true)
      .then(
        () => true,
        () => false,
      );
    if (!listed) {
      await launched.close();
      return null;
    }

    await page.getByRole('button', { name: /^Room/ }).click();
    await page.getByRole('button', { name: 'Join', exact: true }).click();
    await expect(page.getByText(/^In "desktop-test" with /)).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: 'Capture their audio' }).click();
    await expect(page.getByRole('button', { name: 'Stop capturing' })).toBeVisible({ timeout: 45_000 });
    return launched;
  } catch (error) {
    await launched.close();
    throw error;
  }
}

async function say(page: Page, language: string, sentence: string): Promise<void> {
  await page.getByRole('textbox', { name: new RegExp(`Type in ${language}`) }).fill(sentence);
  await page.getByRole('button', { name: 'Translate' }).click();
}

/** The entry of the conversation that `name` said. */
function saidBy(page: Page, name: string) {
  return page.locator('.entry').filter({ has: page.locator('.speaker__name', { hasText: name }) });
}

test('what a colleague says arrives by name, from the original, in my own language', async () => {
  const ali = await join(18835, { name: 'Ali', speaks: 'ur', call: 'de', hears: 'ur' });
  test.skip(ali === null, 'this computer plays no sound, so nobody can be "in the call"');
  const sara = await join(18836, { name: 'Sara', speaks: 'en', call: 'de', hears: 'en' });
  try {
    if (!ali || !sara) return;

    // Each sees the other, in the call.
    await sara.page.getByRole('button', { name: /^Room/ }).click();
    const members = sara.page.locator('.member');
    await expect(members).toHaveCount(2);
    await expect(members.filter({ hasText: 'Ali' })).toContainText('speaks Urdu');
    await expect(members.filter({ hasText: 'Ali' })).toContainText('in the call');
    await sara.page.keyboard.press('Escape');

    // Ali speaks Urdu. The call would carry German; Sara gets English made from the Urdu.
    const urdu = 'ہم اگلے ہفتے نیا ورژن جاری کریں گے۔';
    await say(ali.page, 'Urdu', urdu);
    const heard = saidBy(sara.page, 'Ali');
    await expect(heard).toHaveCount(1, { timeout: 20_000 });
    await expect(heard.locator('.entry__source')).toHaveAttribute('lang', 'ur');
    await expect(heard.locator('.entry__source')).toHaveText(urdu);
    await expect(heard.locator('.entry__target')).toHaveAttribute('lang', 'en');
    await expect(heard.locator('.entry__target')).not.toBeEmpty();

    // Sara answers in English, which reaches Ali as Urdu.
    await say(sara.page, 'English', 'Thank you, that works for us.');
    const answer = saidBy(ali.page, 'Sara');
    await expect(answer).toHaveCount(1, { timeout: 20_000 });
    await expect(answer.locator('.entry__source')).toHaveText('Thank you, that works for us.');
    await expect(answer.locator('.entry__target')).toHaveAttribute('lang', 'ur');

    // Someone who leaves is gone for the others.
    await sara.page.getByRole('button', { name: /^Room/ }).click();
    await sara.page.getByRole('button', { name: 'Leave the room' }).click();
    await ali.page.getByRole('button', { name: /^Room/ }).click();
    await expect(ali.page.getByText('In "desktop-test" with nobody else yet.')).toBeVisible({
      timeout: 10_000,
    });
  } finally {
    await ali?.close();
    await sara?.close();
  }
});

test('a colleague who speaks my language is shown as said, without a translation', async () => {
  const ali = await join(18837, { name: 'Ali', speaks: 'ur', call: 'de', hears: 'ur' });
  test.skip(ali === null, 'this computer plays no sound, so nobody can be "in the call"');
  const usman = await join(18838, { name: 'Usman', speaks: 'ur', call: 'de', hears: 'ur' });
  try {
    if (!ali || !usman) return;
    const urdu = 'کیا آپ مجھے سن سکتے ہیں؟';
    await say(ali.page, 'Urdu', urdu);
    const heard = saidBy(usman.page, 'Ali');
    await expect(heard).toHaveCount(1, { timeout: 20_000 });
    await expect(heard.locator('.entry__source')).toHaveText(urdu);
    // Nothing was translated: the sentence stands once, in the language it was said in.
    await expect(heard.locator('p[lang="de"], p[lang="en"]')).toHaveCount(0);
  } finally {
    await ali?.close();
    await usman?.close();
  }
});

test('someone who follows the others in German gets a colleague in German, and answers in their own voice', async () => {
  const ali = await join(18839, { name: 'Ali', speaks: 'ur', call: 'de', hears: 'ur' });
  test.skip(ali === null, 'this computer plays no sound, so nobody can be "in the call"');
  const gul = await join(18840, { name: 'Gul', speaks: 'de', call: 'en', hears: 'de', ownVoice: true });
  try {
    if (!ali || !gul) return;
    // Nothing of the call's sound is translated for Gul: both of her sides stay as they are.
    await expect(gul.page.getByText('German, their own voice').first()).toBeVisible();
    await expect(gul.page.getByText('German, my own voice').first()).toBeVisible();

    // Ali's Urdu reaches Gul in German: the translation his app made for the call anyway.
    const urdu = 'ہم اگلے ہفتے نیا ورژن جاری کریں گے۔';
    await say(ali.page, 'Urdu', urdu);
    const heard = saidBy(gul.page, 'Ali');
    await expect(heard).toHaveCount(1, { timeout: 20_000 });
    await expect(heard.locator('.entry__source')).toHaveText(urdu);
    await expect(heard.locator('.entry__target')).toHaveAttribute('lang', 'de');
    await expect(heard.locator('.entry__target')).not.toBeEmpty();

    // Gul speaks German herself; Ali gets it in Urdu.
    await say(gul.page, 'German', 'Danke, das passt für uns.');
    const answer = saidBy(ali.page, 'Gul');
    await expect(answer).toHaveCount(1, { timeout: 20_000 });
    await expect(answer.locator('.entry__source')).toHaveAttribute('lang', 'de');
    await expect(answer.locator('.entry__target')).toHaveAttribute('lang', 'ur');
  } finally {
    await ali?.close();
    await gul?.close();
  }
});
