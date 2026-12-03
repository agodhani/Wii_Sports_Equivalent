import { describe, it, expect } from 'vitest';
import { launchBall, stepBall, BALL_RADIUS } from '../src/game/ball';
import { resolveHit, returnTiming, CONTACT_WINDOW_S, POINTER_CONTACT_WINDOW_S, type IncomingBall } from '../src/game/hit';
import type { SwingEvent } from '../src/types';

const incoming: IncomingBall = { idealContactTime: 10, ballSide: 'forehand' };
const swing = (over: Partial<SwingEvent> = {}): SwingEvent => ({
  shotType: 'flat',
  side: 'forehand', speed: 8, direction: 0, timestamp: 10, ...over,
});

describe('resolveHit', () => {
  it.each([POINTER_CONTACT_WINDOW_S, CONTACT_WINDOW_S])('grades both sides of a %ss timing window', (window) => {
    for (const sign of [-1, 1]) {
      const earlyOrLate = sign < 0 ? 'Little early' : 'Little late';
      const grade = (offset: number) => returnTiming((10 + sign * offset) - 10, window);
      expect(grade(window * 0.2)).toBe('Perfect');
      expect(grade(window * 0.2 + 0.001)).toBe('Close');
      expect(grade(window * 0.5)).toBe('Close');
      expect(grade(window * 0.5 + 0.001)).toBe(earlyOrLate);
      expect(grade(window)).toBe(earlyOrLate);
      expect(grade(window + 0.001)).toBe('Miss');
    }
  });

  it.each(['flat', 'topspin', 'slice', 'lob'] as const)('scales %s pace without changing depth or losing net clearance at the edge', (shotType) => {
    const shots = [0, 0.04, 0.08, -0.08, 0.12, 0.2].map((offset) =>
      resolveHit(swing({ shotType, timestamp: 10 + offset }), incoming, POINTER_CONTACT_WINDOW_S)!);
    const [ideal, perfect, close, early, late, edge] = shots;
    expect(shots.map((shot) => shot.timing)).toEqual(['Perfect', 'Perfect', 'Close', 'Close', 'Little late', 'Little late']);
    expect(perfect.flightTime).toBeCloseTo(ideal.flightTime, 10);
    expect(early.flightTime).toBeCloseTo(close.flightTime, 10);
    expect(close.flightTime).toBeGreaterThan(perfect.flightTime);
    expect(late.flightTime).toBeGreaterThan(close.flightTime);
    expect(edge.flightTime).toBeGreaterThan(late.flightTime);
    expect(shots.every((shot) => shot.targetZ === ideal.targetZ)).toBe(true);
    for (const speed of [4, 12]) {
      const edgeShot = resolveHit(swing({ shotType, timestamp: 10.2, speed }), incoming, POINTER_CONTACT_WINDOW_S)!;
      let ball = launchBall({ x: 0, y: 0.8, z: 9.8 }, edgeShot);
      while (ball.pos.z > 0) ball = stepBall(ball, 0.05);
      expect(ball.pos.y - BALL_RADIUS).toBeGreaterThan(0.98);
    }
  });

  it('returns a shot for a perfect swing', () => {
    const shot = resolveHit(swing(), incoming);
    expect(shot).not.toBeNull();
    expect(shot!.targetX).toBeCloseTo(0, 1);       // on-time = center
    expect(shot!.targetZ).toBeLessThan(0);          // lands on CPU side
  });

  it('rejects swings outside the contact window', () => {
    expect(resolveHit(swing({ timestamp: 10 + CONTACT_WINDOW_S + 0.01 }), incoming)).toBeNull();
    expect(resolveHit(swing({ timestamp: 10 - CONTACT_WINDOW_S - 0.01 }), incoming)).toBeNull();
  });

  it('rejects wrong-side swings', () => {
    expect(resolveHit(swing({ side: 'backhand' }), incoming)).toBeNull();
  });

  it.each([-1, 1])('allows pointer contact up to 200 ms on side %s of the cue', (sign) => {
    const edge = swing({ timestamp: 10 + sign * 0.2, shotType: 'slice' });
    expect(resolveHit(edge, incoming)).toBeNull();
    expect(resolveHit(edge, incoming, POINTER_CONTACT_WINDOW_S)).toMatchObject({ shotType: 'slice' });
    expect(resolveHit(swing({ timestamp: 10 + sign * 0.201 }), incoming, POINTER_CONTACT_WINDOW_S)).toBeNull();
  });

  it('early swing aims left, late swing aims right', () => {
    const early = resolveHit(swing({ timestamp: 10 - 0.1 }), incoming)!;
    const late = resolveHit(swing({ timestamp: 10 + 0.1 }), incoming)!;
    expect(early.targetX).toBeLessThan(-1);
    expect(late.targetX).toBeGreaterThan(1);
  });

  it('keeps targetX inside the court even at window edges with max direction', () => {
    const shot = resolveHit(swing({ timestamp: 10 + 0.15, direction: 1 }), incoming)!;
    expect(Math.abs(shot.targetX)).toBeLessThanOrEqual(3.5);
  });

  it('harder swings fly faster and land deeper', () => {
    const soft = resolveHit(swing({ speed: 4 }), incoming)!;
    const hard = resolveHit(swing({ speed: 12 }), incoming)!;
    expect(hard.flightTime).toBeLessThan(soft.flightTime);
    expect(hard.targetZ).toBeLessThan(soft.targetZ);
  });

  it.each(['flat', 'topspin', 'lob', 'slice'] as const)(
    'resolves %s without changing timing, side or aim rules',
    (shotType) => {
      const input = swing({ shotType, direction: 0.3, timestamp: 9.9 });
      const shot = resolveHit(input, incoming)!;
      const flat = resolveHit({ ...input, shotType: 'flat' }, incoming)!;
      expect(shot.shotType).toBe(shotType);
      expect(shot.targetX).toBe(flat.targetX);
      expect(shot.targetZ).toBeLessThan(0);
      expect(shot.targetZ).toBeGreaterThanOrEqual(-11);
      expect(resolveHit({ ...input, side: 'backhand' }, incoming)).toBeNull();
      expect(resolveHit({ ...input, timestamp: 9.8 }, incoming)).toBeNull();
    },
  );
});
