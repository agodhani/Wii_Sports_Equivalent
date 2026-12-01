import { describe, expect, it } from 'vitest';
import { launchBall, stepBall, timeToReachZ } from '../src/game/ball';
import { CPU_STRIKE_Z, cpuReturn } from '../src/game/cpu';
import { awaitingReturn, POINTER_CONTACT_WINDOW_S, resolveHit } from '../src/game/hit';
import { serveFlight, serveShot } from '../src/game/serve';
import { PointerSwingDetector, type PointerSample } from '../src/input/pointer';
import { Singles } from '../src/multiplayer/singles';
import type { Role } from '../src/multiplayer/transport';
import type { ShotCommand } from '../src/types';

const hands = { host: 'right', guest: 'right' } as const;
const roles = ['host', 'guest'] as const;

function openServe(server: Role) {
  const engine = new Singles(0);
  for (const role of roles) engine.setPointer(role, true);
  engine.setPaused(false, 0);
  let now = 0;
  if (server === 'host') {
    // Four guest double faults rotate service to the host.
    for (let i = 0; i < 8; i++) {
      engine.advance(++now, hands);
      const { serve, serviceSide } = engine.snapshot(now);
      engine.submit('guest', {
        type: 'serve', attempt: serve!.id, offset: 0, speed: 12, direction: serviceSide === 'deuce' ? 0.5 : -0.5,
      }, now);
      engine.advance(now += 1.1, hands);
    }
  }
  engine.advance(++now, hands);
  const state = engine.snapshot(now);
  expect(state.server).toBe(server);
  return { engine, now, serve: state.serve! };
}

const trials = 1200;
let seed = 74333;
const random = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32);

function detect(samples: PointerSample[], serving: boolean) {
  const detector = new PointerSwingDetector();
  let next = 0;
  const end = samples[samples.length - 1].t + 0.25;
  for (let frame = Math.floor(samples[0].t * 60); frame / 60 <= end; frame++) {
    const now = frame / 60;
    let swing = null;
    while (next < samples.length && samples[next].t <= now) {
      swing = detector.update(samples[next++], serving) ?? swing;
    }
    swing ??= detector.flush(now, serving);
    if (swing) return { swing, emittedAt: now };
  }
  return { swing: null, emittedAt: end };
}

it('counts a soft serve released by the frame loop after the last mouse sample', () => {
  const { swing, emittedAt } = detect([{ t: 0, x: 0.5, y: 0 }, { t: 0.04, x: 0.472, y: 0 }], true);
  expect(swing?.timestamp).toBe(0.04);
  expect(emittedAt).toBeGreaterThanOrEqual(0.12);
});

const PLAYER_STRIKE_Z = 9.8;
const soloLaunch = launchBall({ x: 0, y: 0.8, z: CPU_STRIKE_Z }, cpuReturn(0, 0, 1, () => 0.5)!);
const soloLaunchAt = 1 - timeToReachZ(soloLaunch, PLAYER_STRIKE_Z)!;

function soloReturn(samples: PointerSample[], frameSeconds = 1 / 60): number | null {
  const detector = new PointerSwingDetector();
  const idealContactTime = 1;
  const incoming = { idealContactTime, ballSide: 'forehand' } as const;
  const window = POINTER_CONTACT_WINDOW_S;
  let ball = soloLaunch;
  let pendingShot: ShotCommand | null = null;
  let nextSample = 0;
  for (let frame = 1; frame <= 240; frame++) {
    const now = soloLaunchAt + frame * frameSeconds;
    let swing = null;
    while (nextSample < samples.length && samples[nextSample].t <= now) {
      swing = detector.update(samples[nextSample++]) ?? swing;
    }
    swing ??= detector.flush(now, false);
    ball = stepBall(ball, Math.min(frameSeconds, 0.05));
    if (swing) pendingShot = resolveHit(swing, incoming, window) ?? pendingShot;
    if (ball.pos.z >= PLAYER_STRIKE_Z) {
      if (pendingShot) return now;
      if (!awaitingReturn(now, idealContactTime, window, detector.pendingReturnAt)) return null;
    }
    if (Math.abs(ball.pos.x) > 8 || Math.abs(ball.pos.z) > 16) return null;
  }
  throw new Error('Solo trial did not reach a return or miss');
}

it('lets an on-time flat return finish classification after the solo deadline, but not a late one', () => {
  const swipe = (triggerAt: number) => [
    { t: triggerAt - 0.04, x: 0, y: 0 },
    { t: triggerAt, x: 0.04, y: 0 },
  ];
  expect(soloReturn(swipe(1.199))).toBeGreaterThan(1.2);
  expect(soloReturn(swipe(1.201))).toBeNull();
  expect(soloReturn([])).toBeNull();
});

it('holds a resolved return until the ball reaches the plane even when physics lags the cue', () => {
  const hitAt = soloReturn([{ t: 0.95, x: 0, y: 0 }, { t: 0.99, x: 0.04, y: 0 }], 0.064);
  expect(hitAt).toBeGreaterThan(1.2);
});

describe('seeded pointer playability', () => {
  // Pre-generate both batches so each test gets the same inputs even when selected alone.
  const batches = [0.1, 0.15].map((jitter) => ({
    jitter,
    swipes: Array.from({ length: trials }, (_, i) => {
      const distance = 0.12 + random() * 0.43;
      const duration = 0.09 + random() * 0.15;
      const angle = (random() * 130 - 65) * Math.PI / 180;
      const direction = random() < 0.1 ? 1 : -1;
      const start = (2 * random() - 1) * jitter;
      const step = 1 / (i % 2 ? 60 : 120);
      return Array.from({ length: Math.floor(duration / step) + 1 }, (_, index) => {
        const elapsed = index * step;
        return {
          t: 1 + elapsed + start,
          x: direction * Math.cos(angle) * distance * elapsed / duration,
          y: Math.sin(angle) * distance * elapsed / duration,
        };
      });
    }),
  }));

  it.each(batches.map(({ jitter }) => jitter))('returns at least 70%% and lands at least 80%% of serves (±%s s)', (jitter) => {
    const { swipes } = batches.find((batch) => batch.jitter === jitter)!;
    const returns = { solo: 0, host: 0, guest: 0 };
    const serves = { solo: 0, host: 0, guest: 0 };
    for (const samples of swipes) {
      const { swing, emittedAt } = detect(samples, false);
      const { swing: serveSwing, emittedAt: serveEmittedAt } = detect(samples, true);
      if (serveSwing) {
        const shot = serveShot('player', 'deuce', serveSwing, 0, true);
        if (!serveFlight('player', 'deuce', shot).fault) serves.solo++;
        for (const role of roles) {
          const { engine, now, serve } = openServe(role);
          const arrival = now + serveEmittedAt - serveSwing.timestamp + (role === 'guest' ? 0.45 : 0) + 0.009;
          engine.submit(role, { ...serveSwing, type: 'serve', attempt: serve.id, offset: 0 }, arrival);
          engine.advance(arrival, hands);
          if (engine.snapshot(arrival).contact) serves[role]++;
        }
      }
      if (soloReturn(samples) !== null) returns.solo++;
      if (!swing) continue;
      for (const role of roles) {
        const server = role === 'host' ? 'guest' : 'host';
        const { engine, now, serve } = openServe(server);
        engine.submit(server, { type: 'serve', attempt: serve.id, offset: 0, speed: 12, direction: -0.5 }, now);
        engine.advance(now, hands);
        const contact = engine.snapshot(now).contact!;
        const offset = swing.timestamp - 1;
        const arrival = contact.at + emittedAt - 1 + (role === 'guest' ? 0.45 : 0) + 0.009;
        engine.advance(arrival, hands);
        engine.submit(role, { ...swing, type: 'swing', shot: contact.id, side: contact.side, offset }, arrival);
        const check = Math.max(arrival + 0.01, contact.at + 0.02);
        engine.advance(check, hands);
        if (engine.snapshot(check).rally === 1) returns[role]++;
      }
    }
    console.info({ jitter, trials, returns, serves });
    for (const role of ['solo', ...roles] as const) {
      expect(returns[role], `${role} successful returns out of ${trials}`).toBeGreaterThanOrEqual(0.7 * trials);
      expect(serves[role], `${role} in-bounds serves out of ${trials}`).toBeGreaterThanOrEqual(0.8 * trials);
    }
  });
});
