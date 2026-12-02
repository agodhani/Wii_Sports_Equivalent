import type { SwingEvent, Side, ShotCommand } from '../types';

export const CONTACT_WINDOW_S = 0.15;
export const POINTER_CONTACT_WINDOW_S = 0.20;
const MAX_TARGET_X = 3.5;
const PERFECT_FRACTION = 0.2;
const CLOSE_FRACTION = 0.5;
const EDGE_FLIGHT_TIME_FACTOR = 0.12;
export const RETURN_TIMINGS = ['Perfect', 'Close', 'Little early', 'Little late', 'Miss'] as const;
export type ReturnTiming = typeof RETURN_TIMINGS[number];
export type HitTiming = Exclude<ReturnTiming, 'Miss'>;
export type ReturnShot = ShotCommand & { timing: HitTiming; shotType: SwingEvent['shotType'] };

export interface IncomingBall {
  idealContactTime: number;
  ballSide: Side;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function inContactWindow(offset: number, window: number): boolean {
  return Math.abs(offset) <= window + 1e-9;
}

export function awaitingReturn(now: number, ideal: number, window: number, pendingAt?: number): boolean {
  return now <= ideal + window || (pendingAt !== undefined && inContactWindow(pendingAt - ideal, window));
}

export function returnTiming(offset: number, window: number): ReturnTiming {
  if (!inContactWindow(offset, window)) return 'Miss';
  if (inContactWindow(offset, window * PERFECT_FRACTION)) return 'Perfect';
  if (inContactWindow(offset, window * CLOSE_FRACTION)) return 'Close';
  return offset < 0 ? 'Little early' : 'Little late';
}

export function resolveHit(swing: SwingEvent, incoming: IncomingBall, window = CONTACT_WINDOW_S): ReturnShot | null {
  const dt = swing.timestamp - incoming.idealContactTime;
  const timing = returnTiming(dt, window);
  if (timing === 'Miss' || swing.side !== incoming.ballSide) return null;

  let targetX = (dt / window) * 3.0; // early (−dt) → left, late (+dt) → right
  targetX += swing.direction * 0.8;
  targetX = clamp(targetX, -MAX_TARGET_X, MAX_TARGET_X);

  const p = clamp((swing.speed - 4) / 8, 0, 1);
  const t = clamp((Math.abs(dt) / window - PERFECT_FRACTION) / (1 - PERFECT_FRACTION), 0, 1);
  const pace = 1 + EDGE_FLIGHT_TIME_FACTOR * t * t * (3 - 2 * t);
  const flightTime = 1.4 - 0.5 * p;
  const { shotType } = swing;
  switch (shotType) {
    case 'topspin':
      return { shotType, targetX, targetZ: -(5 + 4.5 * p), flightTime: 0.8 * flightTime * pace, timing };
    case 'lob':
      // Land deep but short of the CPU's strike plane at z = -9.8.
      return { shotType, targetX, targetZ: -(8.8 + 0.7 * p), flightTime: (2.0 - 0.25 * p) * pace, timing };
    case 'slice':
      return { shotType, targetX, targetZ: -(7 + 2.5 * p), flightTime: (flightTime + 0.08) * pace, timing };
    case 'flat':
      return { shotType, targetX, targetZ: -(6 + 5 * p), flightTime: flightTime * pace, timing };
  }
}
