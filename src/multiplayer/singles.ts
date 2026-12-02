import { BALL_RADIUS, GRAVITY, RESTITUTION, launchBall, predictAtZ, stepBall, type BallState } from '../game/ball';
import { CONTACT_WINDOW_S, POINTER_CONTACT_WINDOW_S, resolveHit, type HitTiming, type ReturnShot } from '../game/hit';
import { Match, type ServiceSide, type Winner } from '../game/match';
import { serveFlight, servePosition, serveShot } from '../game/serve';
import type { Handedness, ShotType, Side, SwingEvent, Vec3 } from '../types';
import type { Role } from './transport';

type Phase = 'serving' | 'rally' | 'gameover';
export interface Contact { id: number; receiver: Role; at: number; side: Side; pos: Vec3 }
export interface Serve { id: number; at: number }
export type Fault = 'fault' | 'double-fault';
type ReturnFeedback = { shot: number; hitter: Role } & (
  { timing: HitTiming; shotType: ShotType } | { timing: 'Miss' }
);
export interface Snapshot {
  seq: number;
  at: number;
  phase: Phase;
  paused: boolean;
  scores: Record<Role, number>;
  games: Record<Role, number>;
  server: Role;
  serviceSide: ServiceSide;
  serveAttempt: 1 | 2;
  tiebreak: boolean;
  serve: Serve | null;
  fault: Fault | null;
  ball: BallState | null;
  contact: Contact | null;
  rally: number;
  shotType: ShotType | null;
  feedback: ReturnFeedback | null;
  winner: Role | null;
}
export interface SwingInput {
  type: 'swing';
  shot: number;
  offset: number;
  side: Side;
  speed: number;
  direction: number;
  shotType: ShotType;
}
export interface ServeInput {
  type: 'serve';
  attempt: number;
  offset: number;
  speed: number;
  direction: number;
}

export const other = (role: Role): Role => role === 'host' ? 'guest' : 'host';
export const matchSide = (role: Role): Winner => role === 'host' ? 'player' : 'cpu';
const roleOf = (side: Winner): Role => side === 'player' ? 'host' : 'guest';
const sign = (role: Role) => role === 'host' ? 1 : -1;
export const inView = (v: Vec3, role: Role): Vec3 => ({ x: v.x * sign(role), y: v.y, z: v.z * sign(role) });

export function returnShot(input: SwingInput, contact: Contact, window = CONTACT_WINDOW_S): ReturnShot | null {
  if (input.shot !== contact.id) return null;
  const shot = resolveHit({ ...input, timestamp: input.offset }, { ballSide: contact.side, idealContactTime: 0 }, window);
  return shot && {
    ...shot,
    targetX: shot.targetX * sign(contact.receiver),
    targetZ: shot.targetZ * sign(contact.receiver),
  };
}

export function swingInput(swing: SwingEvent, contact: Contact, localContactAt: number): SwingInput {
  return {
    type: 'swing', shot: contact.id, offset: swing.timestamp - localContactAt,
    side: swing.side, speed: swing.speed, direction: swing.direction, shotType: swing.shotType,
  };
}

const PLANE = 9.8;
const FRAME_STEP = 1 / 120;
const LOCAL_DELIVERY_GRACE = 0.25;
const GUEST_DELIVERY_GRACE = 0.75;
const SERVE_DELAY = 0.65;

export class Singles {
  private match = new Match();
  private ball: BallState | null = null;
  private contact: Contact | null = null;
  private pending: ReturnShot | null = null;
  private feedback: Snapshot['feedback'] = null;
  private rally = 0;
  private shotType: ShotType | null = null;
  private seq = 0;
  private shot = 0;
  private serveId = 0;
  private serve: Serve | null = null;
  private serveAt = 0;
  private fault: Fault | null = null;
  private delivery: (ReturnType<typeof serveFlight> & {
    at: number; targetX: number; bounce: BallState | null;
  }) | null = null;
  private pausedAt: number | null = null;
  private now: number;
  private bounced = false;
  private reachedPlane = false;
  private pointer = { host: false, guest: false };

  constructor(now: number) {
    this.now = now;
    this.serveAt = now + SERVE_DELAY;
    this.pausedAt = now;
    this.match.start();
    this.match.calibrated();
  }

  setPointer(role: Role, pointer: boolean): void {
    this.pointer[role] = pointer;
  }

  private contactWindow(role: Role): number {
    return this.pointer[role] ? POINTER_CONTACT_WINDOW_S : CONTACT_WINDOW_S;
  }

  setPaused(paused: boolean, now: number): void {
    if (paused && this.pausedAt === null) this.pausedAt = now;
    if (!paused && this.pausedAt !== null) {
      const duration = now - this.pausedAt;
      this.serveAt += duration;
      if (this.serve) this.serve = { id: ++this.serveId, at: now };
      if (this.delivery) this.delivery.at += duration;
      if (this.contact) this.contact = { ...this.contact, at: this.contact.at + duration };
      this.pausedAt = null;
      this.now = now;
    }
  }

  submit(role: Role, input: SwingInput | ServeInput, now: number): void {
    if (this.pausedAt !== null) return;
    if (input.type === 'serve') {
      const serve = this.serve;
      const server = this.match.server;
      if (!serve || role !== roleOf(server) || input.attempt !== serve.id || input.offset < 0) return;
      const swingAt = serve.at + input.offset;
      if (now < swingAt - LOCAL_DELIVERY_GRACE) return;
      // A local pointer serve has no contact deadline or network delivery.
      const deliveryGrace = role === 'guest' ? GUEST_DELIVERY_GRACE :
        this.pointer.host ? Infinity : LOCAL_DELIVERY_GRACE;
      if (now > swingAt + deliveryGrace) return;
      const side = this.match.serviceSide;
      const shot = serveShot(server, side, {
        side: 'forehand', shotType: 'flat', timestamp: swingAt, speed: input.speed,
        direction: sign(role) * input.direction,
      }, 0, this.pointer[role]);
      const flight = serveFlight(server, side, shot);
      const bounce = flight.fault ? null : {
        pos: { ...servePosition(flight.ball, flight.duration), y: BALL_RADIUS },
        vel: { ...flight.ball.vel, y: -(flight.ball.vel.y + GRAVITY * flight.duration) * RESTITUTION },
      };
      this.delivery = { ...flight, at: now, targetX: shot.targetX, bounce };
      this.serve = null;
      this.fault = null;
      return;
    }
    const contact = this.contact;
    if (this.match.phase !== 'rally' || !contact || this.pending ||
        role !== contact.receiver) return;
    if (role === 'guest') {
      const swingAt = contact.at + input.offset;
      if (now < swingAt - LOCAL_DELIVERY_GRACE || now > swingAt + GUEST_DELIVERY_GRACE) return;
    } else if (Math.abs(now - contact.at) > this.contactWindow(role) + LOCAL_DELIVERY_GRACE) {
      return;
    }
    this.pending = returnShot(input, contact, this.contactWindow(role));
  }

  advance(now: number, hands: Record<Role, Handedness>): void {
    if (this.pausedAt !== null || this.match.phase === 'gameover') return;
    const delivery = this.delivery;
    if (delivery) {
      const bounceAt = delivery.at + delivery.duration;
      if (delivery.bounce && !this.contact) {
        const receiver = other(roleOf(this.match.server));
        this.match.serveIn();
        this.trackBall(delivery.bounce, receiver, bounceAt, hands[receiver], delivery.targetX, null);
        this.bounced = true;
      }
      if (now < bounceAt) {
        const elapsed = now - delivery.at;
        this.ball = {
          pos: servePosition(delivery.ball, elapsed),
          vel: { ...delivery.ball.vel, y: delivery.ball.vel.y + GRAVITY * elapsed },
        };
        this.now = now;
        return;
      }
      this.delivery = null;
      if (!delivery.bounce) {
        this.fault = this.match.serveFault();
        this.resetPoint(now);
        this.now = now;
        return;
      }
      this.ball = delivery.bounce;
      this.now = bounceAt;
    }
    if (this.match.phase === 'serving') {
      if (!this.serve && now >= this.serveAt) {
        this.serve = { id: ++this.serveId, at: now };
      }
      this.now = now;
      return;
    }
    if (this.match.phase === 'rally' && this.ball && this.contact) {
      const receiver = this.contact.receiver;
      while (!this.reachedPlane && this.now < now) {
        const dt = Math.min(now - this.now, FRAME_STEP);
        const vy = this.ball.vel.y;
        this.ball = stepBall(this.ball, dt);
        this.now += dt;
        const { pos, vel } = this.ball;
        if (!this.bounced && vy < 0 && vel.y > 0) {
          this.bounced = true;
          if (Math.abs(pos.x) > 4.11 || Math.abs(pos.z) > 11.9) {
            this.point(receiver, now);
            return;
          }
        }
        this.reachedPlane = pos.z * sign(receiver) >= PLANE;
      }
      if (this.reachedPlane && this.pending) {
        const from = { ...this.ball.pos, y: Math.max(this.ball.pos.y, 0.8) };
        const next = other(receiver);
        this.rally++;
        this.feedback = {
          shot: this.contact.id, hitter: receiver, timing: this.pending.timing, shotType: this.pending.shotType,
        };
        this.launch(from, this.pending, next, now, hands[next]);
      } else if (this.reachedPlane && now >= this.contact.at + this.contactWindow(receiver) +
          (receiver === 'guest' ? GUEST_DELIVERY_GRACE : LOCAL_DELIVERY_GRACE)) {
        this.feedback = { shot: this.contact.id, hitter: receiver, timing: 'Miss' };
        this.point(other(receiver), now);
      }
    }
    this.now = now;
  }

  private launch(from: Vec3, shot: ReturnShot, receiver: Role, now: number, hand: Handedness): void {
    this.ball = launchBall(from, shot);
    this.trackBall(this.ball, receiver, now, hand, shot.targetX, shot.shotType ?? null);
  }

  private trackBall(ball: BallState, receiver: Role, now: number, hand: Handedness, targetX: number, shotType: ShotType | null): void {
    const plane = PLANE * sign(receiver);
    const predicted = predictAtZ(ball, plane, FRAME_STEP);
    const at = now + (predicted?.t ?? 0);
    const pos = predicted?.pos ?? ball.pos;
    const side = (targetX * sign(receiver) >= 0) === (hand === 'right') ? 'forehand' : 'backhand';
    this.contact = { id: ++this.shot, receiver, at, side, pos };
    this.shotType = shotType;
    this.pending = null;
    this.bounced = false;
    this.reachedPlane = false;
  }

  private point(winner: Role, now: number): void {
    this.match.pointTo(matchSide(winner));
    this.resetPoint(now);
  }

  private resetPoint(now: number): void {
    this.ball = null;
    this.contact = null;
    this.shotType = null;
    this.pending = null;
    if (this.match.phase !== 'gameover') {
      if (this.match.phase === 'point') this.match.nextPoint();
      this.serveAt = now + SERVE_DELAY;
      this.rally = 0;
    }
  }

  snapshot(now: number): Snapshot {
    const match = this.match;
    const phase = match.phase === 'rally' || match.phase === 'gameover' ? match.phase : 'serving';
    return {
      seq: ++this.seq, at: now, phase, paused: this.pausedAt !== null,
      scores: { host: match.playerScore, guest: match.cpuScore },
      games: { host: match.playerGames, guest: match.cpuGames },
      server: roleOf(match.server), serviceSide: match.serviceSide, serveAttempt: match.serveAttempt,
      tiebreak: match.tiebreak, serve: this.serve, fault: this.fault,
      ball: this.ball, contact: this.contact, rally: this.rally, shotType: this.shotType,
      feedback: this.feedback,
      winner: match.winner ? roleOf(match.winner) : null,
    };
  }
}
