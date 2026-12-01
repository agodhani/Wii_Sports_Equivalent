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
const SERVE_REVERSAL_S = 0.05;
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
  private softServe: { swing: SwingEvent; speed: number; pivot: PointerSample } | null = null;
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

  update(s: PointerSample, serving = false): SwingEvent | null {
    if (serving) this.flatReturn = null;
    else this.softServe = null;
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
    if (span + 1e-9 < MIN_WINDOW_S) return null;

    const vx = (s.x - oldest.x) / span;
    const vy = (s.y - oldest.y) / span;
    const horizontal = Math.abs(vx);
    this.strength = horizontal;

    if (this.softServe) return this.checkServeReversal(s);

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

    const swing = this.recognize(s.t, span, vx, vy, serving);
    if (!swing) return null;
    if (serving && horizontal < POINTER_POWER_BASE) {
      const direction = Math.sign(swing.direction);
      const pivot = this.history.reduceRight((turn, sample) =>
        direction * (sample.x - turn.x) > 0 ? sample : turn, s);
      this.softServe = { swing, speed: horizontal, pivot };
      return this.checkServeReversal(s);
    }
    if (!serving && swing.shotType === 'flat' && span < WINDOW_S) {
      this.flatReturn = { swing, origin: oldest };
      return null;
    }
    return this.commit(swing);
  }

  flush(now: number, serving: boolean, contactEnded = false): SwingEvent | null {
    if (serving) this.flatReturn = null;
    if (!serving) this.softServe = null;
    const pending = this.softServe ?? this.flatReturn;
    const grace = serving ? SERVE_REVERSAL_S : BRUSH_GRACE_S;
    return pending && (contactEnded || now >= pending.swing.timestamp + grace)
      ? this.commit(pending.swing) : null;
  }

  get pendingReturnAt(): number | undefined {
    return this.flatReturn?.swing.timestamp;
  }

  private checkServeReversal(s: PointerSample): SwingEvent | null {
    const pending = this.softServe!;
    const { pivot, swing, speed } = pending;
    if (s.t <= swing.timestamp + SERVE_REVERSAL_S) {
      if ((s.x - pivot.x) * Math.sign(swing.direction) >= 0) {
        pending.pivot = s;
      } else {
        const elapsed = s.t - pivot.t;
        if (elapsed + 1e-9 >= MIN_WINDOW_S) {
          const reverseX = (s.x - pivot.x) / elapsed;
          if (Math.abs(reverseX) > speed) {
            const reversed = this.recognize(s.t, elapsed, reverseX, (s.y - pivot.y) / elapsed, true);
            if (reversed) return this.commit(reversed);
          }
        }
      }
    }
    return this.flush(s.t, true);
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
