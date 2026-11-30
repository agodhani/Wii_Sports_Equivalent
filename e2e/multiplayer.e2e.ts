import { chromium, type Page } from '@playwright/test';
import { GL_ARGS, expect, openGame, state, swingAtNextBall, test, type WtState } from './helpers';

const awaitRally = (page: Page, rally: number) => page.waitForFunction(
  (n) => (window as unknown as { __wt?: { state(): { rally: number } } }).__wt?.state().rally === n,
  rally,
  { timeout: 12_000 },
);

const awaitScore = (page: Page, playerScore: number, cpuScore: number) => page.waitForFunction(
  ({ playerScore, cpuScore }) => {
    const s = (window as unknown as { __wt: { state(): WtState } }).__wt.state();
    return s.playerScore === playerScore && s.cpuScore === cpuScore &&
      document.querySelector('#score-points')?.textContent === `${playerScore} — ${cpuScore}`;
  },
  { playerScore, cpuScore },
);

const viewport = { width: 800, height: 500 };
test.use({ viewport });

test('two browsers join a room, trade returns, agree on the score and handle a disconnect', async ({ page: host }, info) => {
  await openGame(host);
  await host.getByRole('button', { name: /Play Multiplayer/ }).click();
  await expect(host.locator('#online-status')).toHaveText('Waiting for your opponent to join');
  const invite = await host.locator('#online-invite').inputValue();
  expect(new URL(invite).searchParams.get('room')).toMatch(/^[A-F0-9]{10}$/);
  await host.locator('#online-pointer').click();

  const guestBrowser = await chromium.launch({ args: GL_ARGS });
  try {
    const guest = await guestBrowser.newPage({ viewport });
    const guestErrors: string[] = [];
    guest.on('pageerror', (err) => guestErrors.push(err.message));
    await guest.goto(invite);
    await expect(guest.locator('#online-code')).toHaveText(await host.locator('#online-code').innerText());
    const [hostSwing] = await Promise.all([
      swingAtNextBall(host),
      guest.locator('#online-pointer').click(),
    ]);
    expect(hostSwing.timing).not.toBeNull();
    const [guestSwing] = await Promise.all([
      swingAtNextBall(guest, null, -1, 0.55),
      expect(host.locator('#flash')).toHaveText('Opponent: Topspin', { timeout: 12_000 }),
      guest.waitForFunction(() => {
        const flash = document.querySelector('#flash');
        return flash?.textContent === 'Topspin!' && Number(getComputedStyle(flash).opacity) > 0;
      }, undefined, { timeout: 12_000 }),
    ]);
    expect(guestSwing.contact).toBe(true);
    expect(guestSwing.timing).not.toBeNull();
    await Promise.all([awaitRally(host, 2), awaitRally(guest, 2)]);
    await Promise.all([
      awaitScore(host, 0, 1),
      awaitScore(guest, 1, 0),
      host.screenshot({ path: info.outputPath('multiplayer-host.png') }),
      guest.screenshot({ path: info.outputPath('multiplayer-guest.png') }),
    ]);

    await guest.getByRole('button', { name: 'Leave room' }).click();
    await expect(guest.locator('#home')).toBeVisible();
    await expect(host.locator('#overlay-sub')).toHaveText('Opponent disconnected · reconnecting…');
    expect(await state(host)).toMatchObject({ onlineStatus: 'lost' });
    await expect(host.locator('#home')).toBeVisible({ timeout: 12_000 });
    await expect(host.locator('#toast')).toHaveText('Your opponent disconnected.');
    expect(guestErrors).toEqual([]);
  } finally {
    await guestBrowser.close();
  }
});

test('both players see mirrored results after a full match and can return home', async ({ page: host }) => {
  await openGame(host);
  await host.getByRole('button', { name: /Play Multiplayer/ }).click();
  await expect(host.locator('#online-status')).toHaveText('Waiting for your opponent to join');
  const invite = await host.locator('#online-invite').inputValue();
  await host.locator('#online-pointer').click();

  const guestBrowser = await chromium.launch({ args: GL_ARGS });
  try {
    const guest = await guestBrowser.newPage({ viewport });
    await guest.goto(invite);
    const [hostSwing] = await Promise.all([
      swingAtNextBall(host),
      guest.locator('#online-pointer').click(),
    ]);
    expect(hostSwing.timing).not.toBeNull();
    await awaitRally(host, 1);
    await Promise.all([awaitScore(host, 1, 0), awaitScore(guest, 0, 1)]);

    // Neither player returns the remaining alternating serves.
    await Promise.all([
      expect(host.locator('#overlay-main')).toHaveText('You win!', { timeout: 85_000 }),
      expect(guest.locator('#overlay-main')).toHaveText('Opponent wins', { timeout: 85_000 }),
    ]);
    await expect(host.locator('#overlay-sub')).toHaveText('7 — 5');
    await expect(guest.locator('#overlay-sub')).toHaveText('5 — 7');
    expect(await state(host)).toMatchObject({ phase: 'gameover', playerScore: 7, cpuScore: 5 });
    expect(await state(guest)).toMatchObject({ phase: 'gameover', playerScore: 5, cpuScore: 7 });

    await host.locator('#overlay').getByRole('button', { name: 'Back to home' }).click();
    await expect(host.locator('#home')).toBeVisible();
    await guest.waitForFunction(() => {
      const s = (window as unknown as { __wt: { state(): { onlineStatus: string } } }).__wt.state();
      return s.onlineStatus === 'lost';
    });
    await expect(guest.locator('#overlay-main')).toHaveText('Opponent wins');
    await expect(guest.locator('#overlay-sub')).toHaveText('5 — 7');
    await guest.locator('#overlay').getByRole('button', { name: 'Back to home' }).click();
    await expect(guest.locator('#home')).toBeVisible();
  } finally {
    await guestBrowser.close();
  }
});
