import { test, expect, openGame, state, isShown, GL_ARGS } from './helpers';

// Fake camera stream; reaching Calibration also requires network for the
// MediaPipe pose-model/WASM CDN on first load.
test.use({
  launchOptions: {
    args: [...GL_ARGS, '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  },
});

test('granted camera reaches calibration with the preview visible', async ({ page }) => {
  await openGame(page);
  await page.click('#home-camera');
  await page.waitForFunction(
    () => document.querySelector('#overlay-main')?.textContent === 'Calibration',
    undefined,
    { timeout: 45_000, polling: 500 },
  );
  expect(await isShown(page, '#preview')).toBe(true);
  expect((await state(page)).inputMode).toBe('camera');
});

test('camera calibration in a new online room uses the online scoreboard', async ({ page }) => {
  await openGame(page);
  await page.locator('#home-multi').click();
  await expect(page.locator('#online-status')).toHaveText('Waiting for your opponent to join');
  await page.locator('#online-back').click();
  await expect(page.locator('#home')).toBeVisible();
  await page.locator('#home-multi').click();
  await page.locator('#online-camera').click();
  await expect(page.locator('#overlay-main')).toHaveText('Calibration', { timeout: 45_000 });
  await expect(page.locator('#score')).toBeVisible();
  await expect(page.locator('#score-points')).toHaveText('0 — 0');
  await expect(page.locator('#score-games')).toHaveText('You 0 — 0 Opponent · Games');
  await expect(page.locator('#score-serve')).toBeEmpty();
});
