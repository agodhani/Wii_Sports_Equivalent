import { BALL_RADIUS, GRAVITY, launchBall, timeToReachZ, type BallState } from './ball';
import { CPU_STRIKE_Z } from './cpu';
import type { ServiceSide, Winner } from './match';
import type { ShotCommand, SwingEvent, Vec3 } from '../types';

export const COURT_HALF_W = 4.11;
export const SERVICE_Z = 6.4;
const NET_HEIGHT = 0.98;
const SERVE_Z = 11.95;
const SERVICE_OFFSET = 1.8;
const SERVE_WIDE_RETURN_X = 3.5;
const MIN_SWING_SPEED = 4;
const SWING_SPEED_RANGE = 8;

export function serviceBoxX(server: Winner, side: ServiceSide): number {
  return (server === 'player') === (side === 'deuce') ? -1 : 1;
}

export function serveContact(server: Winner, side: ServiceSide): Vec3 {
  return { x: -SERVICE_OFFSET * serviceBoxX(server, side), y: 1.65, z: server === 'player' ? SERVE_Z : -SERVE_Z };
}

export function serveShot(
  server: Winner, side: ServiceSide, swing: SwingEvent | null, cpuAim = 0, pointer = false,
): ShotCommand {
  const box = serviceBoxX(server, side);
  const speed = swing && pointer ? Math.max(swing.speed, POINTER_SERVE_MIN_SPEED) : swing?.speed;
  const power = speed === undefined ? 0.8 : Math.min(1, Math.max(0, (speed - MIN_SWING_SPEED) / SWING_SPEED_RANGE));
  const depth = Math.min(0.5 + 17 * power, 3.8 + 2 * power);
  const landingWidth = (SERVE_WIDE_RETURN_X + SERVICE_OFFSET) *
    (SERVE_Z + depth) / (SERVE_Z - CPU_STRIKE_Z) - SERVICE_OFFSET;
  return {
    targetX: swing ? landingWidth * swing.direction : box * (2 + cpuAim * (cpuAim < 0 ? 2.7 : 1.4)),
    targetZ: (server === 'player' ? -1 : 1) * depth,
    flightTime: 1.14 - 0.12 * power,
  };
}

export function servePosition(ball: BallState, t: number): Vec3 {
  return {
    x: ball.pos.x + ball.vel.x * t,
    y: ball.pos.y + (ball.vel.y + GRAVITY * t / 2) * t,
    z: ball.pos.z + ball.vel.z * t,
  };
}

export function serveFlight(server: Winner, side: ServiceSide, shot: ShotCommand) {
  const ball = launchBall(serveContact(server, side), shot);
  const netTime = timeToReachZ(ball, 0);
  if (netTime !== null && netTime < shot.flightTime &&
      servePosition(ball, netTime).y - BALL_RADIUS <= NET_HEIGHT) {
    return { ball, duration: netTime, fault: true, hitNet: true };
  }
  const x = serviceBoxX(server, side) * shot.targetX;
  const depth = (server === 'player' ? -1 : 1) * shot.targetZ;
  return { ball, duration: shot.flightTime, fault: x < 0 || x > COURT_HALF_W || depth <= 0 || depth > SERVICE_Z, hitNet: false };
}

export function netClearingServeSpeed(): number {
  let below = MIN_SWING_SPEED;
  let above = MIN_SWING_SPEED + SWING_SPEED_RANGE;
  for (let i = 0; i < 20; i++) {
    const speed = (below + above) / 2;
    const shot = serveShot('player', 'deuce', { speed, side: 'forehand', timestamp: 0, direction: -1, shotType: 'flat' });
    if (serveFlight('player', 'deuce', shot).hitNet) below = speed;
    else above = speed;
  }
  return above;
}

const POINTER_SERVE_MIN_SPEED = netClearingServeSpeed();
