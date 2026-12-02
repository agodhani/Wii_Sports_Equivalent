import type { SwingEvent } from '../types';
import { classifyShot } from '../swing/shotType';

/**
 * Swing detection from pointer (mouse/touch) motion — the no-camera input path.
 *
 * Samples carry a timestamp in seconds (performance.now() clock) and a position
 * normalized by viewport width on both axes, so speeds are measured in
 * viewport-widths/sec. Velocity is measured across a short time window rather
 * than between consecutive events, the same trick the pose detector uses to
 * stay independent of event rate.
 *
 * The emitted `side` is always 'forehand' — a placeholder. With a pointer
 * there is no body to infer forehand/backhand from, so the caller overrides it
 * from the incoming ball instead of risking a "Wrong side!" the player can't
 * control.
 */

export interface PointerSample {
  t: number; // seconds (performance clock)
  x: number;
  y: number;
}

export const POINTER_TRIGGER = 0.9; // horizontal speed, viewport-widths/sec
export const POINTER_SERVE_TRIGGER = 0.65;
const WINDOW_S = 0.08;              // measurement window
const MIN_WINDOW_S = 0.03;          // need at least this much span to measure
const MIN_RISE = 0.012;             // viewport widths
const MAX_LOB_SLOPE = 2.5;
const MAX_DOWN_SERVE_SLOPE = 2;
const DOWN_SERVE_SPEED_ALLOWANCE = 1;
const SOFT_SERVE_BUFFER_S = 0.08;
const BRUSH_GRACE_S = 0.025;
const RESET_SPEED = 0.4;
const COOLDOWN_S = 0.25;
const POINTER_POWER_BASE = 1.2;
const POINTER_POWER_RANGE = 2.5;
const MIN_SWING_SPEED = 4;
const SWING_SPEED_RANGE = 8;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export class PointerSwingDetector {
  private state: 'idle' | 'cooldown' = 'idle';
  private history: PointerSample[] = [];
  private triggeredAt = 0;
  private softServe: { swing: SwingEvent; speed: number; deadline: number } | null = null;
  private flatReturn: { swing: SwingEvent; origin: PointerSample } | null = null;

  /** Live horizontal pointer speed, viewport-widths/sec — for the swing meter. */
  strength = 0;

  reset(): void {
    this.state = 'idle';
    this.history = [];
    this.triggeredAt = 0;
    this.strength = 0;
    this.softServe = null;
    this.flatReturn = null;
  }

  beginContact(s: PointerSample): void {
    this.reset();
    this.history.push(s);
  }

  update(s: PointerSample, serving = false, serveAt = -Infinity): SwingEvent | null {
    if (serving) this.flatReturn = null;
    if (!serving || (this.softServe && this.softServe.swing.timestamp < serveAt)) this.softServe = null;
    const trigger = serving ? POINTER_SERVE_TRIGGER : POINTER_TRIGGER;
    const previous = this.history[this.history.length - 1];
    let sparseStart: PointerSample | undefined;
    if (previous && s.t - previous.t > WINDOW_S) {
      this.history = [];
      this.strength = 0;
      const speed = Math.abs(s.x - previous.x) / (s.t - previous.t);
      if (speed + 1e-9 >= trigger) {
        sparseStart = previous;
      } else if (speed < RESET_SPEED && s.t - this.triggeredAt >= COOLDOWN_S) {
        this.state = 'idle';
      }
    }
    this.history.push(s);

    // Keep exactly one sample at or before the window start, so the span always
    // covers the full window rather than falling short of it.
    while (this.history.length > 2 && this.history[1].t <= s.t - WINDOW_S) {
      this.history.shift();
    }

    const oldest = sparseStart ?? this.history[0];
    const span = s.t - oldest.t;
    if (span + 1e-9 < MIN_WINDOW_S) return this.softServe ? this.flush(s.t, serving) : null;

    const vx = (s.x - oldest.x) / span;
    const vy = (s.y - oldest.y) / span;
    const horizontal = Math.abs(vx);
    this.strength = horizontal;

    if (serving && s.t < serveAt) return null;
    if (this.softServe) {
      if (s.t <= this.softServe.deadline) this.measureServeSegments(s);
      return this.flush(s.t, serving);
    }

    if (this.flatReturn) {
      const { swing, origin } = this.flatReturn;
      if (s.t <= swing.timestamp + BRUSH_GRACE_S) {
        const elapsed = s.t - origin.t;
        const brush = this.recognize(s.t, elapsed, (s.x - origin.x) / elapsed, (s.y - origin.y) / elapsed, false);
        if (brush && brush.shotType !== 'flat' && brush.direction * swing.direction > 0) {
          return this.commit({ ...swing, shotType: brush.shotType });
        }
      }
      return this.flush(s.t, serving);
    }

    if (this.state === 'cooldown') {
      if (horizontal < RESET_SPEED && s.t - this.triggeredAt >= COOLDOWN_S) {
        this.state = 'idle';
      }
      return null;
    }

    let swing = this.recognize(s.t, span, vx, vy, serving);
    let speed = horizontal;
    if (!swing && serving && previous && previous.t < serveAt) {
      const spanAcrossCue = s.t - previous.t;
      if (spanAcrossCue + 1e-9 >= MIN_WINDOW_S) {
        const acrossCueVx = (s.x - previous.x) / spanAcrossCue;
        swing = this.recognize(s.t, spanAcrossCue, acrossCueVx, (s.y - previous.y) / spanAcrossCue, true);
        speed = Math.abs(acrossCueVx);
      }
    }
    if (!swing) return null;
    if (serving && speed < POINTER_POWER_BASE) {
      this.softServe = { swing, speed, deadline: s.t + SOFT_SERVE_BUFFER_S };
      for (const end of this.history) {
        if (end.t >= serveAt) this.measureServeSegments(end);
      }
      return null;
    }
    if (!serving && swing.shotType === 'flat' && span < WINDOW_S) {
      this.flatReturn = { swing, origin: oldest };
      return null;
    }
    return this.commit(swing);
  }

  flush(now: number, serving: boolean, contactEnded = false, serveAt = -Infinity): SwingEvent | null {
    if (serving) this.flatReturn = null;
    if (!serving || (this.softServe && this.softServe.swing.timestamp < serveAt)) this.softServe = null;
    if (this.softServe && (contactEnded || now >= this.softServe.deadline)) {
      return this.commit(this.softServe.swing);
    }
    const flat = this.flatReturn?.swing;
    return flat && (contactEnded || now >= flat.timestamp + BRUSH_GRACE_S) ? this.commit(flat) : null;
  }

  get pendingReturnAt(): number | undefined {
    return this.flatReturn?.swing.timestamp;
  }

  private measureServeSegments(end: PointerSample): void {
    const pending = this.softServe!;
    for (const start of this.history) {
      const span = end.t - start.t;
      if (span + 1e-9 < MIN_WINDOW_S || span > WINDOW_S + 1e-9) continue;
      const vx = (end.x - start.x) / span;
      const speed = Math.abs(vx);
      if (speed <= pending.speed + 1e-9) continue;
      const swing = this.recognize(end.t, span, vx, (end.y - start.y) / span, true);
      if (swing) Object.assign(pending, { swing, speed });
    }
  }

  private commit(swing: SwingEvent): SwingEvent {
    this.softServe = null;
    this.flatReturn = null;
    this.state = 'cooldown';
    this.triggeredAt = swing.timestamp;
    return swing;
  }

  private recognize(timestamp: number, span: number, vx: number, vy: number, serving: boolean): SwingEvent | null {
    const horizontal = Math.abs(vx);
    const trigger = serving ? POINTER_SERVE_TRIGGER : POINTER_TRIGGER;
    // A return can trigger before the motion window fills. Use the same
    // minimum rise rate for a partial window without changing the brush slope.
    const minRise = serving ? MIN_RISE : MIN_RISE * Math.min(1, span / WINDOW_S);
    const shotType = classifyShot(horizontal * span, -vy * span, minRise);
    const lateral = serving ? -vy <= horizontal * MAX_LOB_SLOPE &&
      vy <= Math.min(horizontal * MAX_DOWN_SERVE_SLOPE, horizontal + DOWN_SERVE_SPEED_ALLOWANCE) :
      horizontal > Math.abs(vy) || (shotType === 'lob' && -vy <= horizontal * MAX_LOB_SLOPE);
    if (horizontal + 1e-9 < trigger || !lateral) return null;
    return {
      side: 'forehand', // placeholder — caller picks forehand/backhand
      shotType,
      // Map pointer speed onto the shoulder-widths/sec range resolveHit's
      // power curve expects: 1.2 widths/s → 4, 3.7 widths/s → 12.
      speed: MIN_SWING_SPEED + SWING_SPEED_RANGE * clamp((horizontal - POINTER_POWER_BASE) / POINTER_POWER_RANGE, 0, 1),
      direction: clamp(vx / 4, -1, 1), // + = screen right = court +x
      timestamp,
    };
  }

  /** Strength for the meter, or 0 once the pointer has stopped moving. */
  strengthAt(t: number): number {
    const last = this.history[this.history.length - 1];
    if (!last || t - last.t > WINDOW_S) return 0;
    return this.strength;
  }
}
