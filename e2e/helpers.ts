import { test as base, expect, type Page } from '@playwright/test';

export const BASE = 'http://localhost:5299';
export const GL_ARGS = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
export const RECORDS_KEY = 'webcam-tennis:records:v1';
export const SOFT_SERVE_DISTANCE = 0.062;

export interface WtState {
  phase: string;
  idealContactTime: number | null;
  now: number;
  difficulty: string;
  playerScore: number;
  cpuScore: number;
  playerGames: number;
  cpuGames: number;
  server: 'player' | 'cpu';
  serveAttempt: 1 | 2;
  serveReady: boolean;
  inputMode: string | null;
  rally: number;
  demoZ: number | null;
  reportOpen: boolean;
}

/**
 * Extended test: collects pageerrors + console errors (the favicon 404 the
 * browser requests automatically is ignored) and fails the test at teardown
 * if any occurred.
 */
export const test = base.extend({
  page: async ({ page }, use) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      const url = m.location()?.url ?? '';
      if (url.includes('favicon') || m.text().includes('favicon')) return;
      errors.push(`console ${m.type()}: ${m.text()} @${url}`);
    });
    await use(page);
    expect(errors, 'unexpected console errors / pageerrors').toEqual([]);
  },
});
export { expect };

/**
 * Load the game at the home screen. Installs a getUserMedia call counter
 * (window.__gumCalls) and removes navigator.share, which hangs forever in
 * headless so the game's clipboard fallback must be used deterministically.
 */
export async function openGame(page: Page, query = ''): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __gumCalls: number };
    w.__gumCalls = 0;
    const md = navigator.mediaDevices;
    if (md?.getUserMedia) {
      const orig = md.getUserMedia.bind(md);
      md.getUserMedia = (...args: Parameters<MediaDevices['getUserMedia']>) => {
        w.__gumCalls++;
        return orig(...args);
      };
    }
    delete (Navigator.prototype as Navigator & { share?: unknown }).share;
  });
  // E2E_FRAME_LOAD_MS=100 burns that much main-thread time every frame (~9 fps),
  // reproducing GitHub runners, where software WebGL makes every frame slow
  // and every timer fire late. CPU throttling alone can't: rendering happens
  // in the unthrottled GPU process.
  const frameLoad = Number(process.env.E2E_FRAME_LOAD_MS ?? 0);
  if (frameLoad > 0) {
    await page.addInitScript((ms) => {
      const burn = () => {
        const end = performance.now() + ms;
        while (performance.now() < end) { /* simulated slow frame */ }
        requestAnimationFrame(burn);
      };
      requestAnimationFrame(burn);
    }, frameLoad);
  }
  await page.goto(`${BASE}/${query}`);
  await page.waitForSelector('#home', { state: 'visible' });
}

export const state = (page: Page): Promise<WtState> =>
  page.evaluate(() => (window as unknown as { __wt: { state(): WtState } }).__wt.state());

export async function waitForPhase(page: Page, phase: string, timeout = 90_000): Promise<void> {
  await page.waitForFunction(
    (p) => (window as unknown as { __wt?: { state(): { phase: string } } }).__wt?.state().phase === p,
    phase,
    { timeout, polling: 100 },
  );
}

export interface FlickTiming {
  startOffsetMs: number; // flick start relative to ideal contact (negative = before)
  durationMs: number;
  events: number;
}

/**
 * Wait for a fresh ball incoming to the player, then flick so the
 * pointer-swing detector fires ~at idealContactTime. Returns the flash text
 * at contact and when it was visibly announced, whether the racket connected,
 * and the flick's measured timing for failure messages.
 *
 * The flick runs inside the page, positioned by the page's own clock and
 * dispatched to the game's real pointermove listener. Driving it with
 * page.mouse.move instead costs a runner↔browser round trip per step, which
 * on a slow CI machine stretches the flick until it's too slow to count as a
 * swing at all.
 */
export async function swingAtNextBall(
  page: Page,
  prevIdeal: number | null = null,
  dir = 1,
  upwardSlope = 0,
  touch = false,
  onlinePath?: 'relayed',
  flatStart = false,
): Promise<{
  flash: string | null;
  visibleFlash: string | null;
  ideal: number | null;
  timing: FlickTiming | null;
  contact: boolean;
}> {
  // A 0.36-viewport flick over 80 ms (~4.5 widths/s, well past the 1.2
  // trigger) starting 60 ms before ideal: the detector trips ~30 ms in, which
  // lands inside the pointer's ±40 ms Perfect band.
  //
  // Frame-rate independent: on CI the software-rendered game runs at ~9 fps,
  // The renderer can stall past the intended start. These synthetic pointer
  // samples keep their source timestamps even if the batch is delivered late,
  // like coalesced motion. The real detector and contact still run in the game.
  return page.evaluate(
    async ({ prevIdeal, dir, upwardSlope, touch, onlinePath, flatStart }) => {
      const LEAD_S = 0.06;
      const DUR_S = 0.08;
      const SPIN_S = 0.4;
      const nowS = () => performance.now() / 1000;
      const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
      const read = () => (window as unknown as {
        __wt: { state(): WtState & { onlinePath: string | null } };
      }).__wt.state();
      const deadline = nowS() + 15;
      let ideal: number | null = null;
      let rally = 0;
      while (nowS() < deadline) {
        const s = read();
        if (
          s.phase === 'rally' &&
          (!onlinePath || s.onlinePath === onlinePath) &&
          s.idealContactTime !== null &&
          s.idealContactTime > s.now + LEAD_S &&
          s.idealContactTime !== prevIdeal
        ) {
          ideal = s.idealContactTime;
          rally = s.rally;
          break;
        }
        await nextFrame();
      }
      if (ideal === null) return { flash: null, visibleFlash: null, ideal, timing: null, contact: false };

      const flashEl = document.querySelector('#flash');
      const previousFlash = flashEl?.firstChild;
      const readVisibleFlash = () => {
        if (!flashEl || flashEl.firstChild === previousFlash) return null;
        const style = getComputedStyle(flashEl);
        return style.display !== 'none' && style.visibility === 'visible' && Number(style.opacity) > 0
          ? flashEl.textContent
          : null;
      };
      let visibleFlash: string | null = null;
      const flashObserver = new MutationObserver(() => {
        visibleFlash ??= readVisibleFlash();
      });
      if (flashEl) flashObserver.observe(flashEl, { childList: true, attributes: true, attributeFilter: ['style'] });

      const start = ideal - LEAD_S;
      while (nowS() < start - SPIN_S) await nextFrame();
      while (nowS() < start) { /* spin: a frame here would make the flick late */ }
      const t0 = performance.now();
      let events = 0;
      const dispatch = (type: string, k: number, offset: number, pointerId = 1) => {
        const fx = dir > 0 ? 0.32 + 0.36 * k : 0.68 - 0.36 * k;
        const progress = flatStart ? Math.max(0, k - 0.42) : k - 0.5;
        const y = innerHeight / 2 - upwardSlope * 0.36 * innerWidth * progress;
        const event = new PointerEvent(type, {
          clientX: fx * innerWidth,
          clientY: y,
          pointerType: touch ? 'touch' : 'mouse',
          pointerId,
          isPrimary: pointerId === 1,
        });
        Object.defineProperty(event, 'timeStamp', { value: (start + offset) * 1000 });
        window.dispatchEvent(event);
        events++;
      };
      if (touch) {
        dispatch('pointerdown', 0, 0);
        dispatch('pointerdown', 1.4, 0.004, 2);
        dispatch('pointermove', -0.5, 0.035, 2);
        dispatch('pointermove', 0.5, 0.04);
        dispatch('pointerup', 1.4, 0.043, 2);
        dispatch('pointermove', 1, 0.055);
        dispatch('pointerup', 1, 0.056);
      } else if (flatStart) {
        for (const offset of [0, 0.02, 0.032, 0.05, 0.08]) {
          while (performance.now() < t0 + offset * 1000) { /* keep the samples in one browser task */ }
          dispatch('pointermove', offset / DUR_S, offset);
        }
      } else {
        for (let i = 0; i <= 10; i++) {
          const k = i / 10;
          const offset = k * DUR_S;
          while (performance.now() < t0 + offset * 1000) { /* keep the samples in one browser task */ }
          dispatch('pointermove', k, offset);
        }
      }
      const timing = {
        startOffsetMs: Math.round(t0 - ideal * 1000),
        durationMs: Math.round(performance.now() - t0),
        events,
      };
      const contactDeadline = nowS() + 15;
      let s = read();
      while (s.idealContactTime === ideal && s.rally === rally && nowS() < contactDeadline) {
        await nextFrame();
        s = read();
      }
      flashObserver.disconnect();
      return {
        flash: flashEl?.textContent ?? null,
        visibleFlash: visibleFlash ?? readVisibleFlash(),
        ideal,
        timing,
        contact: s.rally > rally,
      };
    },
    { prevIdeal, dir, upwardSlope, touch, onlinePath, flatStart },
  );
}

/** Smoothed fps from the HUD counter, for failure diagnostics. */
export const hudFps = (page: Page): Promise<string | null> =>
  page.$eval('#fps', (e) => e.textContent).catch(() => null);

/** Flick through the real pointer input; aim into the box unless testing a fault. */
export async function swingServe(page: Page, fault = false, distance = 0.36, upwardSlope = 0): Promise<void> {
  const s = await state(page);
  const target = (s.playerScore + s.cpuScore) % 2 === 0 ? -1 : 1;
  await page.evaluate(({ dir, distance, upwardSlope }) => {
    const t0 = performance.now();
    for (let offset = 0; offset <= 80; offset += 8) {
      while (performance.now() < t0 + offset) { /* keep the samples in one browser task */ }
      const k = offset / 80;
      const event = new PointerEvent('pointermove', {
        clientX: (0.5 + dir * distance * (k - 0.5)) * innerWidth,
        clientY: innerHeight / 2 + upwardSlope * distance * innerWidth * (0.5 - k),
      });
      Object.defineProperty(event, 'timeStamp', { value: t0 + offset });
      window.dispatchEvent(event);
    }
  }, { dir: fault ? -target : target, distance, upwardSlope });
  await page.waitForFunction(() => !(window as unknown as { __wt: { state(): WtState } }).__wt.state().serveReady);
}

export async function serveWhenReady(page: Page, fault = false, distance?: number): Promise<void> {
  await page.waitForFunction(() => (window as unknown as { __wt: { state(): WtState } }).__wt.state().serveReady);
  await swingServe(page, fault, distance);
}

/** Ignore CPU serves and fault intentionally on both attempts at player serves. */
export async function loseMatch(page: Page): Promise<void> {
  for (;;) {
    await page.waitForFunction(() => {
      const { phase, serveReady } = (window as unknown as { __wt: { state(): WtState } }).__wt.state();
      return phase === 'gameover' || serveReady;
    }, undefined, { timeout: 30_000, polling: 100 });
    const s = await state(page);
    if (s.phase === 'gameover') return;
    await swingServe(page, true);
  }
}

export const isShown = (page: Page, sel: string): Promise<boolean> =>
  page.$eval(sel, (e) => getComputedStyle(e).display !== 'none').catch(() => false);
