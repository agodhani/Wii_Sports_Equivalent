import { test, expect, openGame, state, waitForPhase, swingAtNextBall, swingServe, isShown, hudFps, SOFT_SERVE_DISTANCE } from './helpers';

const HIT_FLASHES = ['Perfect!', 'Close!', 'Little early!', 'Little late!'];
const SERVE_READY_TIMEOUT = 30_000;

test('pointer mode: match starts, swings register, misses score for CPU', async ({ page }) => {
  await openGame(page);
  await page.click('#home-pointer');

  // score + hint visible immediately, serve becomes a live rally
  expect(await isShown(page, '#score')).toBe(true);
  await expect(page.locator('#score-points')).toHaveText('0 — 0');
  expect(await isShown(page, '#hint')).toBe(true);
  await waitForPhase(page, 'rally');
  expect((await state(page)).inputMode).toBe('pointer');
  // a real incoming ball is in flight
  await page.waitForFunction(
    () => (window as unknown as { __wt: { state(): { idealContactTime: number | null } } })
      .__wt.state().idealContactTime !== null,
    undefined,
    { timeout: 15_000, polling: 100 },
  );

  // swing at up to 3 balls — at least one must be accepted
  let hits = 0;
  let prev: number | null = null;
  const attempts: string[] = [];
  for (let i = 0; i < 3; i++) {
    const { flash, ideal, timing } = await swingAtNextBall(page, prev, i % 2 === 0 ? 1 : -1);
    attempts.push(`${flash} ${JSON.stringify(timing)} ${await hudFps(page)}`);
    prev = ideal;
    if (!flash || !HIT_FLASHES.includes(flash)) continue;
    hits++;
    // the how-to hint disappears after the first accepted swing
    if (hits === 1) expect(await isShown(page, '#hint')).toBe(false);
    // The rally counter must match the game's rally. Consecutive hits aren't
    // necessarily one rally: if the CPU misses a return, the point ends and
    // the next hit starts a new rally at 1. Read display and state in one go
    // (contact can land a frame after the swing on slow machines) and retry
    // until they agree.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const rally = (window as unknown as { __wt: { state(): { rally: number } } }).__wt.state().rally;
          const el = document.querySelector('#rally') as HTMLElement;
          const shown = getComputedStyle(el).display !== 'none' ? el.textContent : null;
          return shown === (rally >= 2 ? `Rally ${rally}` : null);
        }),
      )
      .toBe(true);
  }
  expect(hits, `at least one flick should register as a hit; attempts: ${attempts.join(' | ')}`)
    .toBeGreaterThanOrEqual(1);
});

test('idle ball flashes Miss! and scores for the CPU', async ({ page }) => {
  await openGame(page);
  await page.click('#home-pointer');
  await waitForPhase(page, 'rally');
  const cpuBefore = (await state(page)).cpuScore;
  await page.waitForFunction(
    (before) => (window as unknown as { __wt: { state(): { cpuScore: number } } }).__wt.state().cpuScore > before,
    cpuBefore,
    { timeout: 20_000, polling: 100 },
  );
  await expect(page.locator('#flash')).toHaveText('Miss!');
  expect((await state(page)).cpuScore).toBe(cpuBefore + 1);
});

test('quick touch swipe counts from primary touchdown and ignores a second finger', async ({ page }) => {
  await openGame(page);
  await page.click('#home-pointer');

  const { contact, flash, timing } = await swingAtNextBall(page, null, 1, -0.55, true);
  expect(contact, `Touch swipe did not connect: ${flash} ${JSON.stringify(timing)}`).toBe(true);
  expect(flash, `Wrong touch shot: ${JSON.stringify(timing)}`).toMatch(/^Slice! · (Perfect|Close|Little early|Little late)!$/);
});

for (const [label, slope, dir] of [['Topspin', 0.55, 1], ['Lob', 1.35, -1], ['Slice', -0.55, 1]] as const) {
  test(`angled pointer swing connects and announces ${label}`, async ({ page }) => {
    await openGame(page);
    await page.addStyleTag({ content: '#flash { transition: none !important; }' });
    await page.click('#home-pointer');
    await expect(page.locator('#hint')).toContainText('lift steeply for lob');

    const { flash, visibleFlash, timing, contact } = await swingAtNextBall(page, null, dir, slope);
    expect(contact, `${label} did not connect: ${flash} ${JSON.stringify(timing)}`).toBe(true);
    expect(visibleFlash ?? '', `${label} never appeared: ${flash} ${JSON.stringify(timing)}`).toMatch(
      new RegExp(`^${label}! · (Perfect|Close|Little early|Little late)!$`),
    );
  });
}

test('a return that starts sideways and then brushes upward keeps its topspin', async ({ page }) => {
  await openGame(page);
  await page.click('#home-pointer');
  const { contact, flash, timing } = await swingAtNextBall(page, null, 1, 1.35, false, undefined, true);
  expect(contact, `Topspin brush did not connect: ${flash} ${JSON.stringify(timing)}`).toBe(true);
  expect(flash).toMatch(/^Topspin! · (Perfect|Close|Little early|Little late)!$/);
});

test('player swings to serve, gets two attempts, and changes court after a double fault', async ({ page }) => {
  await openGame(page);
  await page.click('#home-pointer');
  const waitForServe = () => expect.poll(async () => (await state(page)).serveReady, { timeout: SERVE_READY_TIMEOUT }).toBe(true);
  const points = page.locator('#score-points');
  const serve = page.locator('#score-serve');
  const flash = page.locator('#flash');
  await expect(serve).toContainText('CPU serves');
  await waitForServe();
  await expect(page.locator('#score-games')).toContainText('You 0 — 1 CPU');
  await expect(serve).toHaveText('You serve · Deuce court · First serve');
  await expect(page.locator('#hint')).toHaveText('Swipe left to serve');

  await serve.evaluate((el) => {
    const observer = new MutationObserver(() => {
      if (!el.textContent?.includes('Second serve')) return;
      const hint = document.querySelector('#hint')!;
      el.dataset.retryHintVisible = String(getComputedStyle(hint).display !== 'none');
      observer.disconnect();
    });
    observer.observe(el, { childList: true });
  });
  await swingServe(page, true);
  await expect(flash).toHaveText('Fault');
  await expect(points).toHaveText('0 — 0');
  await expect(serve).toHaveText('You serve · Deuce court · Second serve');
  await expect(serve).toHaveAttribute('data-retry-hint-visible', 'false');
  await waitForServe();
  await expect(page.locator('#hint')).toBeVisible();
  await swingServe(page, true);
  await expect(flash).toHaveText('Double fault');
  await expect(points).toHaveText('0 — 15');
  await expect(serve).toHaveText('You serve · Ad court · First serve');
  await expect(page.locator('#hint')).toHaveText('Swipe right to serve');

  await flash.evaluate((el: HTMLElement) => {
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          const text = node.textContent ?? '';
          if (/Topspin!|Lob!|Slice!/.test(text)) {
            el.dataset.serveShotLabel = text;
            observer.disconnect();
            return;
          }
        }
      }
    });
    observer.observe(el, { childList: true });
  });
  await swingServe(page, false, undefined, 0.55);
  await waitForPhase(page, 'rally');
  expect((await state(page)).idealContactTime).toBeNull(); // ball is heading to the CPU
  await expect.poll(async () => (await state(page)).idealContactTime, { timeout: 10_000 }).not.toBeNull();
  expect(await flash.getAttribute('data-serve-shot-label')).toBeNull();
});

test('a soft serve wind-up followed by a stronger reversal goes into the intended box', async ({ page }) => {
  await openGame(page);
  await page.click('#home-pointer');
  await expect.poll(async () => (await state(page)).serveReady, { timeout: SERVE_READY_TIMEOUT }).toBe(true);
  await expect(page.locator('#hint')).toHaveText('Swipe left to serve');
  await page.evaluate(() => {
    const start = performance.now();
    for (const [offset, x] of [[0, 0.5], [40, 0.528], [80, 0.395]]) {
      while (performance.now() < start + offset) { /* keep the gesture in one browser task */ }
      const e = new PointerEvent('pointermove', { clientX: x * innerWidth, clientY: innerHeight / 2 });
      Object.defineProperty(e, 'timeStamp', { value: start + offset });
      window.dispatchEvent(e);
    }
  });
  await waitForPhase(page, 'rally');
  expect((await state(page)).serveAttempt).toBe(1);
});

test('a gentle, correctly aimed pointer serve clears the net and lights the meter', async ({ page }) => {
  await openGame(page);
  await page.click('#home-pointer');
  await expect.poll(async () => (await state(page)).serveReady, { timeout: SERVE_READY_TIMEOUT }).toBe(true);
  const fill = page.locator('#meter-fill');
  const captureServeColor = () => fill.evaluate((el: HTMLElement) => {
    const { state } = (window as unknown as {
      __wt: { state(): { phase: string; server: string } };
    }).__wt;
    delete el.dataset.swingColor;
    const observer = new MutationObserver(() => {
      const { phase, server } = state();
      if (Number.parseFloat(el.style.width) > 0) {
        el.dataset.swingColor = el.style.backgroundColor;
        observer.disconnect();
      } else if (phase !== 'serving' || server !== 'player') {
        observer.disconnect();
      }
    });
    observer.observe(el, { attributes: true, attributeFilter: ['style'] });
  });
  await captureServeColor();
  await swingServe(page, false, SOFT_SERVE_DISTANCE);
  await waitForPhase(page, 'rally');
  await expect(fill).toHaveAttribute('data-swing-color', 'rgb(92, 230, 92)');

  await expect.poll(async () => (await state(page)).serveReady, { timeout: SERVE_READY_TIMEOUT }).toBe(true);
  await captureServeColor();
  await swingServe(page, true);
  await expect(page.locator('#flash')).toHaveText('Fault');
  await expect(fill).toHaveAttribute('data-swing-color', 'rgb(92, 230, 92)');
});

test('a swipe during the retry delay does not block the swipe at the prompt', async ({ page }) => {
  await openGame(page);
  await page.click('#home-pointer');
  await expect.poll(async () => (await state(page)).serveReady, { timeout: SERVE_READY_TIMEOUT }).toBe(true);

  const hint = page.locator('#hint');
  await hint.evaluate((el) => {
    const { state } = (window as unknown as {
      __wt: { state(): { serveAt: number; serveReady: boolean } };
    }).__wt;
    const score = document.querySelector('#score-serve')!;
    const flick = (direction: number, start: number) => {
      let last = -Infinity;
      while (performance.now() < start) { /* time the gesture against the retry deadline */ }
      for (;;) {
        const now = performance.now();
        const progress = Math.min(1, (now - start) / 60);
        if (now - last >= 6 || progress === 1) {
          window.dispatchEvent(new PointerEvent('pointermove', {
            clientX: (0.5 + 0.36 * direction * (progress - 0.5)) * innerWidth,
            clientY: innerHeight / 2,
          }));
          last = now;
        }
        if (progress === 1) break;
      }
    };
    const prompt = new MutationObserver(() => {
      if (!state().serveReady || !el.textContent?.includes('Swipe left')) return;
      prompt.disconnect();
      flick(-1, performance.now());
    });
    const fault = new MutationObserver(() => {
      if (!score.textContent?.includes('Second serve')) return;
      fault.disconnect();
      prompt.observe(el, { childList: true, attributes: true });
      const retryAt = state().serveAt * 1000;
      el.dataset.earlySwipeReady = String(state().serveReady);
      flick(1, retryAt - 60);
    });
    fault.observe(score, { childList: true });
  });

  await swingServe(page, true);
  await expect(hint).toHaveAttribute('data-early-swipe-ready', 'false');
  await waitForPhase(page, 'rally', 10_000);
  expect((await state(page)).idealContactTime).toBeNull();
});
