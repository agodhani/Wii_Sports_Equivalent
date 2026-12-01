import { describe, expect, it } from 'vitest';
import { awaitingReturn, POINTER_CONTACT_WINDOW_S, resolveHit } from '../src/game/hit';
import { serveFlight, serveShot } from '../src/game/serve';
import { PointerSwingDetector, type PointerSample } from '../src/input/pointer';
import { Singles } from '../src/multiplayer/singles';
import type { Role } from '../src/multiplayer/transport';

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
  for (const sample of samples) {
    const swing = detector.update(sample, serving) ?? detector.flush(sample.t, serving);
    if (swing) return { swing, emittedAt: sample.t };
  }
  const emittedAt = samples[samples.length - 1].t + 0.05;
  const swing = detector.flush(emittedAt, serving);
  return { swing, emittedAt };
}

function soloReturn(samples: PointerSample[]) {
  const detector = new PointerSwingDetector();
  const idealContactTime = 1;
  const incoming = { idealContactTime, ballSide: 'forehand' } as const;
  const window = POINTER_CONTACT_WINDOW_S;
  let nextSample = 0;
  for (let frame = 0; frame <= 90; frame++) {
    const now = frame / 60;
    let swing = null;
    while (nextSample < samples.length && samples[nextSample].t <= now) {
      swing = detector.update(samples[nextSample++]) ?? swing;
    }
    swing ??= detector.flush(now, false);
    if (swing && resolveHit(swing, incoming, window)) return true;
    if (!awaitingReturn(now, idealContactTime, window, detector.pendingReturnAt)) return false;
  }
  return false;
}

it('lets an on-time flat return finish classification after the solo deadline, but not a late one', () => {
  const swipe = (triggerAt: number) => [
    { t: triggerAt - 0.04, x: 0, y: 0 },
    { t: triggerAt, x: 0.04, y: 0 },
  ];
  expect(soloReturn(swipe(1.199))).toBe(true);
  expect(soloReturn(swipe(1.201))).toBe(false);
  expect(soloReturn([])).toBe(false);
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
      if (soloReturn(samples)) returns.solo++;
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
