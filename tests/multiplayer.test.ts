import { describe, expect, it } from 'vitest';
import { inView, returnShot, Singles, type Contact, type ServeInput, type Snapshot, type SwingInput } from '../src/multiplayer/singles';
import { StateSync } from '../src/multiplayer/session';
import { CONTACT_WINDOW_S } from '../src/game/hit';
import { serveFlight, serveShot } from '../src/game/serve';

const contact: Contact = {
  id: 1, receiver: 'host', at: 2, side: 'forehand', pos: { x: 1, y: 1, z: 9.8 },
};
const swing: SwingInput = {
  type: 'swing', shot: 1, offset: 0, side: 'forehand', speed: 6, direction: 0.5, shotType: 'flat',
};
const hands = { host: 'right', guest: 'right' } as const;

function serveInput(state: Snapshot, fault = false): ServeInput {
  return {
    type: 'serve', attempt: state.serve!.id, offset: 0, speed: 12,
    direction: (state.serviceSide === 'deuce' ? -0.5 : 0.5) * (fault ? -1 : 1),
  };
}

function openingServe() {
  const host = new Singles(0);
  host.setPaused(false, 0);
  host.advance(1, hands);
  host.submit('guest', serveInput(host.snapshot(1)), 1);
  host.advance(2.1, hands);
  return { host, first: host.snapshot(2.1).contact! };
}

function hostPointerServe() {
  const match = new Singles(0);
  match.setPaused(false, 0);
  for (let attempt = 1; attempt <= 8; attempt++) {
    const now = attempt * 3;
    match.advance(now, hands);
    match.submit('guest', serveInput(match.snapshot(now), true), now);
    match.advance(now + 1.1, hands);
  }
  match.setPointer('host', true);
  match.advance(27, hands);
  expect(match.snapshot(27)).toMatchObject({ server: 'host', serveAttempt: 1 });
  return match;
}

describe('multiplayer singles', () => {
  it('keeps the server for a game, rotates after each game, and ends at six games with a two-game margin', () => {
    const match = new Singles(0);
    match.setPaused(false, 0);
    let now = 0;
    for (let game = 0; game < 6; game++) {
      for (let point = 0; point < 4; point++) {
        match.advance(++now, hands);
        const state = match.snapshot(now);
        expect(state).toMatchObject({
          server: game % 2 ? 'host' : 'guest',
          serviceSide: point % 2 ? 'ad' : 'deuce',
          scores: { host: 0, guest: point },
        });
        const attempts = state.server === 'host' ? 2 : 1;
        for (let attempt = 0; attempt < attempts; attempt++) {
          match.advance(++now, hands);
          const open = match.snapshot(now);
          match.submit(state.server, { ...serveInput(open, state.server === 'host'), offset: now - open.serve!.at }, now);
          now += 1.1;
          match.advance(now, hands);
          now += 3;
          match.advance(now, hands);
        }
      }
    }
    expect(match.snapshot(now)).toMatchObject({
      phase: 'gameover', games: { host: 0, guest: 6 }, winner: 'guest', contact: null,
    });
  });

  it('waits for a current guest serve and scores only the second fault', () => {
    const match = new Singles(0);
    match.setPaused(false, 0);
    match.advance(1, hands);
    const ready = match.snapshot(1);
    const input = serveInput(ready, true);
    match.submit('host', input, 1);
    match.submit('guest', { ...input, attempt: input.attempt - 1 }, 1);
    match.submit('guest', { ...input, offset: -0.001 }, 1);
    match.submit('guest', input, 1.751);
    match.advance(3, hands);
    expect(match.snapshot(3)).toMatchObject({ serve: ready.serve, ball: null, serveAttempt: 1 });
    match.submit('guest', { ...input, offset: 2 }, 3);
    match.advance(4.1, hands);
    expect(match.snapshot(4.1)).toMatchObject({
      fault: 'fault', serveAttempt: 2, scores: { host: 0, guest: 0 }, serviceSide: 'deuce',
    });
    match.advance(5, hands);
    const second = match.snapshot(5);
    expect(second.serve!.id).not.toBe(input.attempt);
    match.submit('guest', serveInput(second, true), 5);
    match.advance(6.1, hands);
    expect(match.snapshot(6.1)).toMatchObject({
      fault: 'double-fault', serveAttempt: 1, scores: { host: 1, guest: 0 }, server: 'guest', serviceSide: 'ad',
    });
  });

  it('publishes deuce, advantage, and tiebreak state with the correct servers', () => {
    const match = new Singles(0);
    const guest = new StateSync();
    match.setPaused(false, 0);
    let now = 0;
    const current = () => {
      expect(guest.accept(match.snapshot(now))).toBe(true);
      return guest.snapshot!;
    };
    const playPoint = (winner: 'host' | 'guest') => {
      match.advance(now += 1, hands);
      const ready = current();
      const fault = ready.server !== winner;
      for (let attempt = 0; attempt < (fault ? 2 : 1); attempt++) {
        const open = current();
        match.submit(ready.server, { ...serveInput(open, fault), offset: now - open.serve!.at }, now);
        match.advance(now += 1.1, hands);
        match.advance(now += 3, hands);
      }
    };
    for (let i = 0; i < 3; i++) {
      playPoint('guest');
      playPoint('host');
    }
    expect(current()).toMatchObject({ scores: { host: 3, guest: 3 }, serviceSide: 'deuce' });
    playPoint('guest');
    expect(current()).toMatchObject({ scores: { host: 3, guest: 4 }, serviceSide: 'ad' });
    playPoint('guest');
    for (let game = 1; game < 12; game++) {
      for (let i = 0; i < 4; i++) playPoint(game % 2 ? 'host' : 'guest');
    }
    expect(current()).toMatchObject({ games: { host: 6, guest: 6 }, tiebreak: true });
    for (const server of ['guest', 'host', 'host', 'guest', 'guest', 'host', 'host']) {
      expect(current().server).toBe(server);
      playPoint('guest');
    }
    expect(current()).toMatchObject({ phase: 'gameover', games: { host: 6, guest: 7 }, winner: 'guest' });
  });

  it('uses the same input and timing in both players’ views', () => {
    const near = returnShot(swing, contact)!;
    const far = returnShot(swing, { ...contact, receiver: 'guest' })!;
    expect(near.targetX).toBeGreaterThan(0);
    expect(near.targetZ).toBeLessThan(0);
    expect(inView({ x: far.targetX, y: 0, z: far.targetZ }, 'guest'))
      .toEqual({ x: near.targetX, y: 0, z: near.targetZ });
    expect(far.flightTime).toBe(near.flightTime);
    expect(returnShot({ ...swing, offset: 0.2 }, contact)).toBeNull();
    expect(returnShot({ ...swing, shot: 0 }, contact)).toBeNull();
  });

  it('accepts a current host pointer serve after a delayed frame', () => {
    const match = hostPointerServe();
    const ready = match.snapshot(27);
    expect(ready.server).toBe('host');
    const input = { ...serveInput(ready), offset: 0.23 };
    match.submit('host', { ...input, attempt: input.attempt - 1 }, 27.55);
    match.submit('guest', input, 27.55);
    match.submit('host', { ...input, offset: -0.01 }, 27.55);
    match.submit('host', { ...input, offset: 2 }, 27.55);
    expect(match.snapshot(27.55).serve).toEqual(ready.serve);
    match.submit('host', input, 27.55);
    match.advance(27.55, hands);
    expect(match.snapshot(27.55)).toMatchObject({
      serve: null, phase: 'rally', contact: { receiver: 'guest' },
    });
    const accepted = match.snapshot(27.55);
    match.submit('host', { ...input, direction: 1 }, 27.56);
    match.advance(27.56, hands);
    expect(match.snapshot(27.56)).toMatchObject({ serve: null, contact: accepted.contact, fault: null });
  });

  it('rekeys a waiting serve on reconnect and resumes an in-flight fault exactly once', () => {
    const match = hostPointerServe();
    const ready = match.snapshot(27);
    const input = { ...serveInput(ready, true), speed: 4, direction: 0.65 / 4 };
    match.setPaused(true, 27.1);
    match.submit('host', input, 27.5);
    expect(match.snapshot(27.5)).toMatchObject({ paused: true, serve: ready.serve });
    match.setPaused(false, 28);
    const reopened = match.snapshot(28).serve!;
    expect(reopened.id).not.toBe(input.attempt);
    match.submit('host', input, 28.4);
    expect(match.snapshot(28.4).serve).toEqual(reopened);

    const valid = { ...input, attempt: reopened.id };
    match.submit('host', valid, 28.4);
    match.advance(28.5, hands);
    match.setPaused(true, 28.5);
    match.advance(30, hands);
    expect(match.snapshot(30)).toMatchObject({ paused: true, serve: null, fault: null, serveAttempt: 1 });
    match.setPaused(false, 31);
    match.submit('host', valid, 31);
    match.advance(31.5, hands);
    expect(match.snapshot(31.5)).toMatchObject({ serve: null, fault: null, serveAttempt: 1 });
    match.advance(32.2, hands);
    expect(match.snapshot(32.2)).toMatchObject({ fault: 'fault', serveAttempt: 2, scores: { host: 0, guest: 0 } });
    match.advance(33, hands);
    const second = match.snapshot(33).serve;
    expect(second).not.toBeNull();
    match.submit('host', valid, 33);
    expect(match.snapshot(33).serve).toEqual(second);
  });

  it('keeps the 250 ms local camera serve delivery limit', () => {
    const match = hostPointerServe();
    match.setPointer('host', false);
    const ready = match.snapshot(27);
    const input = serveInput(ready);
    match.submit('host', input, 27.251);
    expect(match.snapshot(27.251).serve).toEqual(ready.serve);
    match.submit('host', { ...input, offset: 0.003 }, 27.252);
    match.advance(27.252, hands);
    expect(match.snapshot(27.252)).toMatchObject({ serve: null, contact: { receiver: 'guest' } });
  });

  it.each([
    [true, -0.2, 0.749, 1],
    [true, 0.2, 0.749, 1],
    [true, -0.201, 0.749, 0],
    [true, 0.201, 0.749, 0],
    [true, 0.2, 0.751, 0],
    [false, 0.15, 0.749, 1],
    [false, 0.151, 0.749, 0],
  ] as const)('checks guest return contact (pointer %s, offset %s, delivery delay %s)', (pointer, offset, delay, rally) => {
    const match = hostPointerServe();
    match.setPointer('guest', pointer);
    match.submit('host', { ...serveInput(match.snapshot(27)), speed: 4, direction: -0.65 / 4 }, 27);
    match.advance(27, hands);
    const contact = match.snapshot(27).contact!;
    const delivery = contact.at + offset + delay;
    match.submit('guest', { ...swing, shot: contact.id, side: contact.side, offset }, delivery);
    match.advance(delivery, hands);
    expect(match.snapshot(delivery).rally).toBe(rally);
  });

  it('publishes a full-power host serve cue early enough for a relayed guest to return it', () => {
    const host = new Singles(0);
    const guest = new StateSync();
    host.setPaused(false, 0);
    let now = 0;
    for (let attempt = 0; attempt < 8; attempt++) {
      host.advance(++now, hands);
      host.submit('guest', serveInput(host.snapshot(now), true), now);
      host.advance(now += 1.1, hands);
    }
    const launchedAt = ++now;
    host.advance(launchedAt, hands);
    const ready = host.snapshot(launchedAt);
    expect(ready.server).toBe('host');
    const input = serveInput(ready);
    const flight = serveFlight('player', ready.serviceSide,
      serveShot('player', ready.serviceSide, { ...input, timestamp: launchedAt, side: 'forehand', shotType: 'flat' }));
    expect(flight.fault).toBe(false);
    host.submit('host', input, launchedAt);
    host.advance(launchedAt, hands);
    const latency = 0.45;
    const firstPacket = JSON.parse(JSON.stringify(host.snapshot(launchedAt)));
    const receivedAt = launchedAt + latency;
    host.advance(receivedAt, hands);
    expect(guest.accept(firstPacket)).toBe(true);
    expect(guest.snapshot).toMatchObject({ phase: 'rally', contact: { receiver: 'guest' } });
    const cue = guest.snapshot!.contact!;
    const bounceAt = launchedAt + flight.duration;
    expect(receivedAt).toBeLessThan(cue.at - CONTACT_WINDOW_S);
    expect(bounceAt + latency).toBeGreaterThan(cue.at + CONTACT_WINDOW_S);
    host.advance(cue.at, hands);
    const crossing = host.snapshot(cue.at);
    expect(crossing.contact).toEqual(cue);
    expect(crossing.ball!.pos.z).toBeCloseTo(cue.pos.z, 5);
    const arrival = cue.at + latency;
    host.advance(arrival, hands);
    host.submit('guest', { ...swing, shot: cue.id, side: cue.side }, arrival);
    host.advance(arrival + 0.01, hands);
    expect(host.snapshot(arrival + 0.01)).toMatchObject({ rally: 1, contact: { receiver: 'host' } });
  });

  it('ignores stale and wrong-player swings, and accepts a current remote return', () => {
    const { host, first } = openingServe();
    host.submit('host', { ...swing, shot: first.id, side: first.side }, first.at);
    host.advance(first.at + 0.02, hands);
    const second = host.snapshot(first.at + 0.02).contact!;
    expect(second.receiver).toBe('guest');
    host.submit('guest', { ...swing, shot: first.id, side: second.side }, second.at - 0.05);
    host.submit('host', { ...swing, shot: second.id, side: second.side }, second.at - 0.05);
    host.advance(second.at + 0.02, hands);
    expect(host.snapshot(second.at + 0.02).contact?.id).toBe(second.id);
    host.submit('guest', { ...swing, shot: second.id, side: second.side }, second.at + 0.05);
    host.advance(second.at + 0.06, hands);
    expect(host.snapshot(second.at + 0.06).rally).toBe(2);
  });

  it.each(['slice', 'topspin', 'lob'] as const)('cues the guest at the bounced %s strike-plane crossing', (shotType) => {
    const { host, first: serve } = openingServe();
    host.submit('host', { ...swing, shot: serve.id, side: serve.side, speed: 8, shotType }, serve.at);
    const launchAt = serve.at + 0.02;
    host.advance(launchAt, hands);
    const launch = host.snapshot(launchAt);
    expect(launch).toMatchObject({ rally: 1, shotType, contact: { receiver: 'guest' } });
    const cue = launch.contact!;

    let previousBall = launch.ball!;
    let bounced = false;
    let crossedAt: number | null = null;
    const frame = 1 / 120;
    for (let i = 1; i <= 600; i++) {
      const now = launchAt + i * frame;
      host.advance(now, hands);
      const ball = host.snapshot(now).ball!;
      bounced ||= previousBall.vel.y < 0 && ball.vel.y > 0;
      if (ball.pos.z <= -9.8) {
        crossedAt = now;
        break;
      }
      previousBall = ball;
    }

    expect(bounced).toBe(true);
    expect(crossedAt).not.toBeNull();
    expect(Math.abs(crossedAt! - cue.at)).toBeLessThanOrEqual(frame + 1e-9);
    host.submit('guest', { ...swing, shot: cue.id, side: cue.side, offset: crossedAt! - cue.at }, crossedAt!);
    host.advance(crossedAt! + frame, hands);
    expect(host.snapshot(crossedAt! + frame)).toMatchObject({ rally: 2, contact: { receiver: 'host' } });
  });

  it('freezes the ball during a pause and only applies newer authoritative snapshots', () => {
    const { host, first } = openingServe();
    const guest = new StateSync();
    const before = host.snapshot(2.1);
    host.setPaused(true, 2.1);
    host.advance(5.1, hands);
    const paused = host.snapshot(5.1);
    expect(paused.ball).toEqual(before.ball);
    expect(paused.paused).toBe(true);
    host.setPaused(false, 5.1);
    const resumed = host.snapshot(5.1);
    expect(resumed.contact?.at).toBeCloseTo(first.at + 3);
    host.advance(resumed.contact!.at + 0.5, hands);
    const scored = host.snapshot(resumed.contact!.at + 0.5);
    expect(guest.accept(paused)).toBe(true);
    expect(guest.accept(scored)).toBe(true);
    expect(guest.accept(resumed)).toBe(false);
    expect(guest.accept(scored)).toBe(false);
    expect(guest.accept({ ...scored, seq: scored.seq + 1, ball: { pos: null } })).toBe(false);
    expect(guest.accept({ ...scored, seq: scored.seq + 1, shotType: 'unknown' })).toBe(false);
    expect(guest.accept({
      ...scored, seq: scored.seq + 1, feedback: { shot: first.id, hitter: 'host', timing: 'unknown', shotType: 'flat' },
    })).toBe(false);
    expect(guest.accept({ ...before, seq: scored.seq + 1, ball: { ...before.ball, spin: 'topspin' } })).toBe(false);
    expect(guest.snapshot).toMatchObject({
      scores: { host: 0, guest: 1 }, phase: 'serving', feedback: { shot: first.id, hitter: 'host', timing: 'Miss' },
    });
  });

  it.each([
    { offset: 0, delay: 0.6, hit: true },
    { offset: 0.2, delay: 0.6, hit: false },
    { offset: 0, delay: 0.8, hit: false },
    { offset: 0.05, delay: 0.799, hit: true },
    { offset: 0.05, delay: 0.801, hit: false },
  ])('bounds guest delivery independently of contact accuracy ($offset, $delay)', ({ offset, delay, hit }) => {
    const { host, first } = openingServe();
    host.submit('host', { ...swing, shot: first.id, side: first.side }, first.at);
    host.advance(first.at + 0.02, hands);
    const guest = host.snapshot(first.at + 0.02).contact!;
    expect(guest.receiver).toBe('guest');

    const arrival = guest.at + delay;
    host.advance(arrival, hands);
    expect(host.snapshot(arrival).contact?.id).toBe(guest.id);
    host.submit('guest', { ...swing, shot: guest.id, side: guest.side, offset }, arrival);
    host.advance(arrival + 0.01, hands);
    expect(host.snapshot(arrival + 0.01).rally).toBe(hit ? 2 : 1);
    if (!hit) {
      host.advance(guest.at + 1, hands);
      expect(host.snapshot(guest.at + 1)).toMatchObject({ phase: 'serving', scores: { host: 1, guest: 0 } });
    }
  });

  it.each([[false, 0.9], [true, 0.95]] as const)('holds a missed guest shot through the delivery window (pointer: %s)', (pointer, cutoff) => {
    const { host, first } = openingServe();
    host.setPointer('guest', pointer);
    host.submit('host', { ...swing, shot: first.id, side: first.side }, first.at);
    host.advance(first.at + 0.02, hands);
    const guest = host.snapshot(first.at + 0.02).contact!;
    expect(guest.receiver).toBe('guest');

    host.advance(guest.at + 0.401, hands);
    const holding = host.snapshot(guest.at + 0.401);
    expect(holding).toMatchObject({ phase: 'rally', scores: { host: 0, guest: 0 } });
    host.advance(guest.at + cutoff - 0.001, hands);
    expect(host.snapshot(guest.at + cutoff - 0.001)).toMatchObject({
      phase: 'rally', scores: { host: 0, guest: 0 }, ball: holding.ball,
    });
    host.advance(guest.at + cutoff + 0.001, hands);
    expect(host.snapshot(guest.at + cutoff + 0.001)).toMatchObject({
      phase: 'serving', scores: { host: 1, guest: 0 }, ball: null,
    });
  });
});
