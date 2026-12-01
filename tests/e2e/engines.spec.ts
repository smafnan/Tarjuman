import { expect, test, type Page } from '@playwright/test';

/**
 * The two engines and the language menus, against the real server with the offline fakes
 * (which include a fake live model). The microphone is a recording of two German sentences.
 */

function watchForProblems(page: Page): string[] {
  const problems: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`console: ${message.text()}`);
  });
  page.on('pageerror', (error) => problems.push(`exception: ${error.message}`));
  page.on('response', (response) => {
    if (response.status() >= 400) problems.push(`HTTP ${response.status()}: ${response.url()}`);
  });
  return problems;
}

/** Start the page with the microphone channel set to German -> Urdu and the given engine. */
async function openWith(page: Page, engine: 'live' | 'sentence'): Promise<void> {
  await page.addInitScript((chosen) => {
    if (localStorage.getItem('tarjuman.settings.v1')) return;
    const channel = (sourceLang: string, targetLang: string, own: string) => ({
      sourceLang,
      targetLang,
      voice: 'auto',
      speak: true,
      speechRate: 1,
      engine: own,
    });
    localStorage.setItem(
      'tarjuman.settings.v1',
      JSON.stringify({
        version: 1,
        session: {
          channels: { outgoing: channel('de', 'ur', chosen), incoming: channel('ur', 'de', 'sentence') },
          captionLangs: ['en'],
          formality: 'formal',
          glossary: [],
          meetingContext: '',
        },
      }),
    );
  }, engine);
  await page.goto('/');
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
}

const mine = (page: Page) => page.getByRole('group', { name: 'You speak: how it is interpreted' });

test('live: the voice follows the speaker, and the conversation says who spoke', async ({ page }) => {
  const problems = watchForProblems(page);
  await openWith(page, 'live');
  await expect(mine(page).getByRole('radio', { name: 'Live' })).toBeChecked();

  await page.getByRole('button', { name: 'Start microphone' }).click();
  await expect(page.getByRole('button', { name: 'Stop microphone' })).toBeVisible({ timeout: 20_000 });

  // The running words of the live model, while the recording is still playing.
  const lines = page.getByLabel('What the live voice hears and says');
  await expect(lines).toContainText('[live] heard German', { timeout: 30_000 });
  await expect(lines).toContainText('[live] Urdu');

  // Each sentence is written by the sentence pipeline, once, and marked as spoken live.
  const entries = page.locator('.entry');
  await expect(entries).toHaveCount(2, { timeout: 40_000 });
  await expect(page.locator('.entry__latency--live').first()).toBeVisible();
  await expect(page.locator('.entry .entry__target').first()).not.toBeEmpty();
  expect(problems).toEqual([]);
});

test('sentence: each sentence is spoken after it ends, with its delay, and appears once', async ({
  page,
}) => {
  const problems = watchForProblems(page);
  await openWith(page, 'sentence');
  await expect(mine(page).getByRole('radio', { name: 'Sentence' })).toBeChecked();

  await page.getByRole('button', { name: 'Start microphone' }).click();
  await expect(page.getByRole('button', { name: 'Stop microphone' })).toBeVisible({ timeout: 20_000 });

  // The audio goes ahead at the first short pause and is confirmed afterwards: still one
  // entry per sentence, none for half a sentence.
  await expect(page.locator('.entry .entry__target')).toHaveCount(2, { timeout: 40_000 });
  await expect(page.locator('.entry .entry__latency').first()).toHaveText(/\d\.\d s/);
  await expect(page.locator('.entry__latency--live')).toHaveCount(0);
  await expect(page.locator('.entry')).toHaveCount(2);
  expect(problems).toEqual([]);
});

test('the engine of a side is chosen on that side and survives a reload', async ({ page }) => {
  await openWith(page, 'sentence');
  await mine(page).getByRole('radio', { name: 'Live' }).check();
  await expect(mine(page).getByRole('radio', { name: 'Live' })).toBeChecked();
  await page.reload();
  await expect(mine(page).getByRole('radio', { name: 'Live' })).toBeChecked();
});

test('the language menus reach every direction, by keyboard too', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'I speak: Urdu' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'They speak: German' })).toBeVisible();

  // Urdu <-> English.
  await page.getByRole('button', { name: 'They speak: German' }).click();
  await page.getByRole('menuitemradio', { name: /English/ }).click();
  await expect(page.getByRole('button', { name: 'They speak: English' })).toBeVisible();
  await expect(page.getByText('Urdu → English')).toBeVisible();
  await expect(page.getByText('English → Urdu')).toBeVisible();

  // German <-> English.
  await page.getByRole('button', { name: 'I speak: Urdu' }).click();
  await page.getByRole('menuitemradio', { name: /German/ }).click();
  await expect(page.getByText('German → English')).toBeVisible();
  await expect(page.getByText('English → German')).toBeVisible();

  // Choosing the other side's language swaps the two.
  await page.getByRole('button', { name: 'I speak: German' }).click();
  await page.getByRole('menuitemradio', { name: /English/ }).click();
  await expect(page.getByRole('button', { name: 'I speak: English' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'They speak: German' })).toBeVisible();

  // Keyboard: open, move, choose; Escape closes without choosing.
  await page.getByRole('button', { name: 'They speak: German' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu', { name: 'They speak' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu', { name: 'They speak' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'They speak: German' })).toBeFocused();
});

test('the setup guide is written for the chosen calling app and remembers it', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Setup guide', exact: true }).click();
  const guide = page.getByRole('dialog', { name: 'Use Tarjuman in a call' });
  await expect(
    guide.getByRole('heading', { name: /Send your translated voice into Microsoft Teams/ }),
  ).toBeVisible();

  await guide.getByRole('radio', { name: 'Zoom desktop app' }).check();
  await expect(guide.getByRole('heading', { name: /Send your translated voice into Zoom/ })).toBeVisible();

  await page.reload();
  await page.getByRole('button', { name: 'Setup guide', exact: true }).click();
  await expect(
    page
      .getByRole('dialog', { name: 'Use Tarjuman in a call' })
      .getByRole('heading', { name: /Send your translated voice into Zoom/ }),
  ).toBeVisible();
});
