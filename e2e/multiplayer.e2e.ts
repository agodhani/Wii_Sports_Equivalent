import { chromium, type Page } from '@playwright/test';
import { GL_ARGS, SOFT_SERVE_DISTANCE, expect, openGame, serveWhenReady, state, swingAtNextBall, swingServe, test, type WtState } from './helpers';

const awaitRally = (page: Page, rally: number) => page.waitForFunction(
  (n) => (window as unknown as { __wt?: { state(): { rally: number } } }).__wt?.state().rally === n,
  rally,
  { timeout: 12_000 },
);

const awaitScore = (page: Page, playerScore: number, cpuScore: number) => page.waitForFunction(
  ({ playerScore, cpuScore }) => {
    const s = (window as unknown as { __wt: { state(): WtState } }).__wt.state();
    return s.playerScore === playerScore && s.cpuScore === cpuScore &&
      document.querySelector('#score-points')?.textContent === `${[0, 15, 30, 40][playerScore]} — ${[0, 15, 30, 40][cpuScore]}`;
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
    await guest.addStyleTag({ content: '#flash { transition: none !important; }' });
    await expect(guest.locator('#online-code')).toHaveText(await host.locator('#online-code').innerText());
    await guest.locator('#online-pointer').click();
    await expect(guest.locator('#score-serve')).toHaveText('You serve · Deuce court · First serve');
    await expect(host.locator('#score-serve')).toHaveText('Opponent serves · Deuce court · First serve');
    await serveWhenReady(guest, false, SOFT_SERVE_DISTANCE);
    const hostSwing = await swingAtNextBall(host);
    expect(hostSwing.timing).not.toBeNull();
    const hostFlash = host.locator('#flash');
    const guestFlash = guest.locator('#flash');
    const [guestSwing, hostLabel, guestLabel] = await Promise.all([
      swingAtNextBall(guest, null, -1, 0.55),
      expect(hostFlash).toHaveText(/^Opponent: Topspin! · (Perfect|Close|Little early|Little late)!$/, { timeout: 12_000 })
        .then(() => hostFlash.textContent()),
      expect(guestFlash).toHaveText(/^Topspin! · (Perfect|Close|Little early|Little late)!$/, { timeout: 12_000 })
        .then(async () => {
          await expect(guestFlash).toHaveCSS('opacity', '1');
          return guestFlash.textContent();
        }),
    ]);
    expect(guestSwing.contact).toBe(true);
    expect(guestSwing.timing).not.toBeNull();
    expect(`Opponent: ${guestLabel}`).toBe(hostLabel);
    await Promise.all([awaitRally(host, 2), awaitRally(guest, 2)]);
    await Promise.all([
      awaitScore(host, 0, 1),
      awaitScore(guest, 1, 0),
      host.screenshot({ path: info.outputPath('multiplayer-host.png') }),
      guest.screenshot({ path: info.outputPath('multiplayer-guest.png') }),
    ]);
    await Promise.all([
      expect(hostFlash).toHaveText('Miss!'),
      expect(guest.locator('#flash')).toHaveText('Miss!'),
    ]);
    await expect(guest.locator('#score-serve')).toHaveText('You serve · Ad court · First serve');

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
  test.setTimeout(180_000);
  await openGame(host);
  await host.getByRole('button', { name: /Play Multiplayer/ }).click();
  await expect(host.locator('#online-status')).toHaveText('Waiting for your opponent to join');
  const invite = await host.locator('#online-invite').inputValue();
  await host.locator('#online-pointer').click();

  const guestBrowser = await chromium.launch({ args: GL_ARGS });
  try {
    const guest = await guestBrowser.newPage({ viewport });
    await guest.goto(invite);
    await guest.locator('#online-pointer').click();
    for (let game = 0; game < 6; game++) {
      for (let point = 0; point < 4; point++) {
        const server = game % 2 === 0 ? guest : host;
        await server.waitForFunction(({ game, point, guestServes }) => {
          const s = (window as unknown as { __wt: { state(): WtState } }).__wt.state();
          return s.serveReady && s.serveAttempt === 1 &&
            s.playerGames + s.cpuGames === game && (guestServes ? s.playerScore : s.cpuScore) === point;
        }, { game, point, guestServes: server === guest });
        await swingServe(server, server === host);
        if (server === host) {
          await expect(host.locator('#score-serve')).toContainText('Second serve');
          await serveWhenReady(host, true);
        }
      }
    }
    await Promise.all([
      expect(host.locator('#overlay-main')).toHaveText('Opponent wins', { timeout: 12_000 }),
      expect(guest.locator('#overlay-main')).toHaveText('You win!', { timeout: 12_000 }),
    ]);
    await expect(host.locator('#overlay-sub')).toHaveText('0 — 6');
    await expect(guest.locator('#overlay-sub')).toHaveText('6 — 0');
    expect(await state(host)).toMatchObject({ phase: 'gameover', playerGames: 0, cpuGames: 6 });
    expect(await state(guest)).toMatchObject({ phase: 'gameover', playerGames: 6, cpuGames: 0 });

    await host.locator('#overlay').getByRole('button', { name: 'Back to home' }).click();
    await expect(host.locator('#home')).toBeVisible();
    await guest.waitForFunction(() => {
      const s = (window as unknown as { __wt: { state(): { onlineStatus: string } } }).__wt.state();
      return s.onlineStatus === 'lost';
    });
    await expect(guest.locator('#overlay-main')).toHaveText('You win!');
    await expect(guest.locator('#overlay-sub')).toHaveText('6 — 0');
    await guest.locator('#overlay').getByRole('button', { name: 'Back to home' }).click();
    await expect(guest.locator('#home')).toBeVisible();
  } finally {
    await guestBrowser.close();
  }
});
