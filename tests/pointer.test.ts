import { describe, it, expect } from 'vitest';
import {
  PointerSwingDetector,
  POINTER_TRIGGER,
  type PointerSample,
} from '../src/input/pointer';
import { serveFlight, serveShot } from '../src/game/serve';

const HZ = 120;

/** Feed samples at 120 Hz while fn maps progress p∈[0,1] to {x,y}; collect events. */
function feed(
  d: PointerSwingDetector,
  t0: number,
  dur: number,
  fn: (p: number) => { x: number; y: number },
) {
  const events: { event: NonNullable<ReturnType<PointerSwingDetector['update']>>; s: PointerSample }[] = [];
  const n = Math.round(dur * HZ);
  for (let i = 0; i <= n; i++) {
    const s: PointerSample = { t: t0 + i / HZ, ...fn(i / n) };
    const e = d.update(s);
    if (e) events.push({ event: e, s });
  }
  return events;
}

const horizontal = (x0: number, x1: number) => (p: number) => ({
  x: x0 + (x1 - x0) * p,
  y: 0.5,
});

describe('PointerSwingDetector', () => {
  it('includes exactly 30 ms at a nonzero clock origin', () => {
    const detector = new PointerSwingDetector();
    detector.update({ t: 10, x: 0, y: 0 }, true);
    expect(detector.update({ t: 10.029, x: 0.058, y: 0 }, true)).toBeNull();
    expect(detector.update({ t: 10.030, x: 0.060, y: 0 }, true))
      .toMatchObject({ timestamp: 10.030 });
  });

  it('rejects a steep downward serve but permits the same lift or a diagonal slice', () => {
    const serve = (slope: number) => {
      const detector = new PointerSwingDetector();
      detector.update({ t: 0, x: 0, y: 0 }, true);
      return detector.update({ t: 0.04, x: -0.06, y: slope * 0.06 }, true);
    };
    expect(serve(Math.sqrt(3))).toBeNull();
    expect(serve(-Math.sqrt(3))).toMatchObject({ shotType: 'lob' });
    expect(serve(0.55)).toMatchObject({ shotType: 'slice' });
  });

  it.each([[false, 0.9], [true, 0.65]] as const)('uses the right speed boundary (serving: %s)', (serving, threshold) => {
    const swipe = (speed: number, dy = 0) => {
      const d = new PointerSwingDetector();
      d.update({ t: 0, x: 0, y: 0 }, serving);
      return d.update({ t: 0.04, x: speed * 0.04, y: dy }, serving) ?? d.flush(0.13, serving);
    };
    expect(swipe(threshold - 0.001)).toBeNull();
    expect(swipe(threshold)).toMatchObject({ direction: expect.any(Number) });
    expect(swipe(threshold, 0.2)).toBeNull();
  });

  it('uses the stronger reversal instead of the soft lead-in to a deuce serve', () => {
    const detector = new PointerSwingDetector();
    detector.update({ t: 0, x: 0.5, y: 0 }, true);
    expect(detector.update({ t: 0.04, x: 0.528, y: 0 }, true)).toBeNull();
    expect(detector.flush(0.065, true)).toBeNull();
    expect(detector.update({ t: 0.08, x: 0.395, y: 0 }, true)).toBeNull();
    const swing = detector.flush(0.12, true)!;
    expect(swing.direction).toBeLessThan(0);
    expect(serveFlight('player', 'deuce', serveShot('player', 'deuce', swing, 0, true)).fault).toBe(false);
    expect(detector.flush(0.15, true)).toBeNull();
  });

  it('keeps a valid soft serve instead of selecting a stronger segment that ended before the prompt', () => {
    const detector = new PointerSwingDetector();
    detector.beginContact({ t: 0, x: 0.5, y: 0 });
    expect(detector.update({ t: 0.03, x: 0.4733, y: 0 })).toBeNull();
    expect(detector.update({ t: 0.06, x: 0.458, y: 0 }, true, 0.045)).toBeNull();
    expect(detector.flush(0.15, true, false, 0.045)?.timestamp).toBe(0.06);
  });

  it('recognizes the reversal when a coarse pointer sample crosses the serve prompt', () => {
    const detector = new PointerSwingDetector();
    detector.beginContact({ t: 0, x: 0.5, y: 0 });
    expect(detector.update({ t: 0.03, x: 0.5267, y: 0 })).toBeNull();
    const cue = 0.05;
    expect(detector.update({ t: 0.109, x: 0.4564, y: 0 }, true, cue)).toBeNull();
    const swing = detector.flush(0.2, true, false, cue);
    expect(swing).toMatchObject({ timestamp: 0.109, direction: expect.closeTo(-0.0703 / 0.079 / 4, 8) });
    expect(serveFlight('player', 'deuce', serveShot('player', 'deuce', swing, 0, true)).fault).toBe(false);
  });

  it('commits a deliberate wrong-way soft serve once, even when the pointer stops', () => {
    const detector = new PointerSwingDetector();
    detector.update({ t: 0, x: 0.5, y: 0 }, true);
    expect(detector.update({ t: 0.04, x: 0.528, y: 0 }, true)).toBeNull();
    const swing = detector.flush(0.12, true)!;
    expect(swing.timestamp).toBe(0.04);
    expect(serveFlight('player', 'deuce', serveShot('player', 'deuce', swing, 0, true)))
      .toMatchObject({ fault: true, hitNet: false });
    expect(detector.flush(0.13, true)).toBeNull();
  });

  it('measures a quick serve reversal from the turn even if the wind-up qualifies afterward', () => {
    const detector = new PointerSwingDetector();
    detector.beginContact({ t: 0, x: 0.5, y: 0 });
    expect(detector.update({ t: 0.025, x: 0.535, y: 0 }, true)).toBeNull();
    expect(detector.update({ t: 0.034, x: 0.53, y: 0 }, true)).toBeNull();
    expect(detector.update({ t: 0.055, x: 0.45, y: 0 }, true)).toBeNull();
    const swing = detector.flush(0.056, true, true);
    expect(swing?.direction).toBeLessThan(0);
    expect(serveFlight('player', 'deuce', serveShot('player', 'deuce', swing, 0, true)).fault).toBe(false);
  });

  it('uses a fast finishing segment even when the average from the turn is slower than the wind-up', () => {
    const detector = new PointerSwingDetector();
    detector.beginContact({ t: 0, x: 0.5, y: 0 });
    for (const [t, x] of [[0.025, 0.535], [0.034, 0.53], [0.053, 0.529], [0.083, 0.491]]) {
      expect(detector.update({ t, x, y: 0 }, true)).toBeNull();
    }
    const swing = detector.flush(0.0835, true, true);
    expect(swing).toMatchObject({ direction: expect.closeTo(-0.038 / 0.03 / 4, 8), timestamp: 0.083 });
    expect(serveFlight('player', 'deuce', serveShot('player', 'deuce', swing, 0, true)).fault).toBe(false);
  });

  it('fires once on a brisk rightward flick, direction > 0', () => {
    const d = new PointerSwingDetector();
    // 0.3 widths in 0.1s = 3 viewport-widths/sec
    const events = feed(d, 0, 0.1, horizontal(0.3, 0.6));
    expect(events).toHaveLength(1);
    const { event, s } = events[0];
    expect(event.direction).toBeGreaterThan(0);
    expect(event.speed).toBeGreaterThanOrEqual(4);
    expect(event.speed).toBeLessThanOrEqual(12);
    expect(event.timestamp).toBeCloseTo(4 / HZ);
    expect(s.t).toBeGreaterThanOrEqual(event.timestamp);
  });

  it('fires direction < 0 on a leftward flick', () => {
    const d = new PointerSwingDetector();
    const events = feed(d, 0, 0.1, horizontal(0.7, 0.4));
    expect(events).toHaveLength(1);
    expect(events[0].event.direction).toBeLessThan(0);
  });

  it('ignores a slow drift', () => {
    const d = new PointerSwingDetector();
    // 0.3 widths in 1s = 0.3 widths/sec, well under the trigger
    const events = feed(d, 0, 1.0, horizontal(0.2, 0.5));
    expect(events).toHaveLength(0);
    expect(d.strength).toBeLessThan(POINTER_TRIGGER);
  });

  it('ignores a fast purely vertical flick', () => {
    const d = new PointerSwingDetector();
    const events = feed(d, 0, 0.1, (p) => ({ x: 0.5, y: 0.2 + 0.6 * p }));
    expect(events).toHaveLength(0);
  });

  it.each([
    ['flat', 0.02],
    ['topspin', -0.15],
    ['lob', -0.4],
    ['slice', 0.18],
  ] as const)('classifies a %s flick from the pointer path', (shotType, deltaY) => {
    const d = new PointerSwingDetector();
    const events = feed(d, 0, 0.1, (p) => ({ x: 0.3 + 0.3 * p, y: 0.5 + deltaY * p }));
    expect(events).toMatchObject([{ event: { shotType } }]);
  });

  it.each([['topspin', -1], ['slice', 1]] as const)(
    'recognizes %s as an accelerating brush passes the return trigger',
    (shotType, sign) => {
      const detector = new PointerSwingDetector();
      const samples = [
        { t: 0, x: 0, y: 0 },
        { t: 0.02, x: 0.012, y: sign * 0.0045 },
        { t: 0.033, x: 0.031, y: sign * 0.0118 },
        { t: 0.05, x: 0.065, y: sign * 0.025 },
      ];
      expect(samples.map((sample) => detector.update(sample)).filter(Boolean)).toMatchObject([
        { shotType, timestamp: 0.033 },
      ]);
    },
  );

  it.each([['topspin', -1], ['slice', 1]] as const)(
    'upgrades a flat-start brush to %s without changing its contact timestamp',
    (shotType, sign) => {
      const detector = new PointerSwingDetector();
      detector.update({ t: 0, x: 0, y: 0 });
      detector.update({ t: 0.02, x: 0.012, y: sign * 0.001 });
      expect(detector.update({ t: 0.033, x: 0.033, y: sign * 0.004 })).toBeNull();
      expect(detector.pendingReturnAt).toBe(0.033);
      expect(detector.flush(0.045, false)).toBeNull();
      expect(detector.update({ t: 0.05, x: 0.065, y: sign * 0.026 }))
        .toMatchObject({ shotType, timestamp: 0.033 });
      expect(detector.flush(0.1, false)).toBeNull();
    },
  );

  it('emits one flat return on expiry with no new pointer motion', () => {
    const detector = new PointerSwingDetector();
    detector.update({ t: 0, x: 0, y: 0 });
    expect(detector.update({ t: 0.04, x: 0.04, y: 0 })).toBeNull();
    expect(detector.flush(0.064, false)).toBeNull();
    expect(detector.flush(0.065, false)).toMatchObject({ shotType: 'flat', timestamp: 0.04 });
    expect(detector.pendingReturnAt).toBeUndefined();
    expect(detector.flush(0.1, false)).toBeNull();
  });

  it('rejects an upward flick with too little sideways intent', () => {
    const d = new PointerSwingDetector();
    const events = feed(d, 0, 0.1, (p) => ({ x: 0.3 + 0.15 * p, y: 0.7 - 0.5 * p }));
    expect(events).toHaveLength(0);
  });

  it('registers a short slice after an idle gap with no pointer samples', () => {
    const d = new PointerSwingDetector();
    const lob = feed(d, 0, 0.075, (p) => ({ x: 0.68 - 0.36 * p, y: 0.75 - 0.48 * p }));
    expect(lob).toMatchObject([{ event: { shotType: 'lob' } }]);
    const slice = feed(d, 3, 0.075, (p) => ({ x: 0.32 + 0.36 * p, y: 0.3 + 0.20 * p }));
    expect(slice).toMatchObject([{ event: { shotType: 'slice' } }]);
  });

  it('registers a fast sparse swipe without double-firing during continuous motion', () => {
    const d = new PointerSwingDetector();
    const events = [0, 0.1, 0.2, 0.3, 0.4, 0.5]
      .map((t) => d.update({ t, x: 0.1 + 1.5 * t, y: 0.5 - 0.8 * t }))
      .filter(Boolean);
    expect(events).toMatchObject([{ shotType: 'topspin', timestamp: 0.1 }]);
  });

  it('does not rearm when a continuous sparse swipe briefly slows down', () => {
    const d = new PointerSwingDetector();
    const events = [[0, 0.1], [0.1, 0.28], [0.4, 0.52], [0.5, 0.7]]
      .map(([t, x]) => d.update({ t, x, y: 0.5 }))
      .filter(Boolean);

    expect(events).toMatchObject([{ timestamp: 0.1 }]);
  });

  it('ignores repositioning between touch contacts and registers the next swipe', () => {
    const d = new PointerSwingDetector();
    d.update({ t: 0, x: 0.2, y: 0.5 });
    d.reset();
    const reposition = d.update({ t: 0.1, x: 0.6, y: 0.5 });
    const swipe = feed(d, 0.11, 0.075, (p) => ({ x: 0.6 - 0.3 * p, y: 0.5 + 0.15 * p }));

    expect(reposition).toBeNull();
    expect(swipe).toMatchObject([{ event: { shotType: 'slice' } }]);
  });

  it('includes touchdown in the motion window for a quick touch swipe', () => {
    const d = new PointerSwingDetector();
    d.beginContact({ t: 0, x: 0.2, y: 0.5 });
    d.reset();
    d.beginContact({ t: 0.1, x: 0.2, y: 0.5 });

    expect(d.update({ t: 0.12, x: 0.35, y: 0.5 })).toBeNull();
    expect(d.update({ t: 0.14, x: 0.5, y: 0.5 })).toBeNull();
    expect(d.flush(0.145, false, true)).toMatchObject({ shotType: 'flat', timestamp: 0.14 });
  });

  it('merges back-to-back flicks into one event, fires again after a hold', () => {
    const d = new PointerSwingDetector();
    expect(feed(d, 0, 0.1, horizontal(0.3, 0.6))).toHaveLength(1);
    // second flick immediately after — still inside the cooldown
    expect(feed(d, 0.1, 0.1, horizontal(0.6, 0.3))).toHaveLength(0);
    // hold still for 0.3s (past the 0.25s cooldown), then flick again
    feed(d, 0.2, 0.3, () => ({ x: 0.3, y: 0.5 }));
    expect(feed(d, 0.5, 0.1, horizontal(0.3, 0.6))).toHaveLength(1);
  });

  it('strengthAt decays to 0 once the pointer stops moving', () => {
    const d = new PointerSwingDetector();
    feed(d, 0, 0.1, horizontal(0.3, 0.6));
    expect(d.strengthAt(0.1)).toBeGreaterThan(0);
    expect(d.strengthAt(0.1 + 0.09)).toBe(0); // > WINDOW_S since the last sample
  });
});
