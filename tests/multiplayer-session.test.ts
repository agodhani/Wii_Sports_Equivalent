import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SinglesSession } from '../src/multiplayer/session';
import type { Snapshot } from '../src/multiplayer/singles';
import { openRoom } from '../src/multiplayer/transport';

vi.mock('../src/multiplayer/transport', () => ({ openRoom: vi.fn() }));

const serveSwing = (timestamp: number, direction: number) => ({
  side: 'forehand', shotType: 'flat', speed: 12, timestamp, direction,
} as const);

function guestSession() {
  const transport = { path: null, send: vi.fn(), close: vi.fn() };
  const end = vi.fn();
  vi.mocked(openRoom).mockReturnValue(transport);
  const session = new SinglesSession('ABCDEF0123', 'guest', end);
  const events = vi.mocked(openRoom).mock.lastCall![2];
  events.status('open');
  return { session, events, transport, end };
}

beforeEach(() => {
  vi.stubGlobal('window', globalThis);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('keeps the final score available after the other player disconnects', () => {
  const { session, events, transport, end } = guestSession();
  const result: Snapshot = {
    seq: 1, at: 0, phase: 'gameover', paused: false, scores: { host: 0, guest: 0 },
    games: { host: 6, guest: 4 }, server: 'guest', serviceSide: 'deuce',
    serveAttempt: 1, tiebreak: false, serve: null, fault: null,
    ball: null, contact: null, rally: 0, shotType: null, feedback: null, winner: 'host',
  };
  events.message({ type: 'state', state: result });
  events.status('lost');
  events.error('Room expired.');
  vi.advanceTimersByTime(25_000);
  expect(transport.close).toHaveBeenCalled();
  expect(end).not.toHaveBeenCalled();
  expect(session.snapshot).toEqual(result);
});

it('publishes the host’s actual match result and keeps it on both peers after disconnect', () => {
  const { session: guest, events: guestEvents, end: guestEnd } = guestSession();
  const hostTransport = {
    path: null,
    send: vi.fn((message: unknown) => guestEvents.message(message)),
    close: vi.fn(),
  };
  const hostEnd = vi.fn();
  vi.mocked(openRoom).mockReturnValue(hostTransport);
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now * 1000);
  try {
    const host = new SinglesSession('ABCDEF0123', 'host', hostEnd);
    const hostEvents = vi.mocked(openRoom).mock.lastCall![2];
    hostEvents.status('open');
    hostEvents.message({ type: 'ready', ready: true, hand: 'right' });
    host.tick(0, true, 'right', null, false);
    while (host.snapshot!.phase !== 'gameover' && now < 200) {
      const ready = host.tick(++now, true, 'right', null, false)!;
      const direction = ready.serviceSide === 'deuce' ? -0.5 : 0.5;
      if (ready.server === 'guest') {
        hostEvents.message({ type: 'serve', attempt: ready.serve!.id, offset: 0, speed: 12, direction });
      } else {
        host.tick(now, true, 'right', serveSwing(now, -direction), false);
      }
      host.tick(now += 1.1, true, 'right', null, false);
      if (ready.server === 'guest') host.tick(now += 3, true, 'right', null, false);
    }

    const result = host.snapshot;
    expect(result).toMatchObject({
      phase: 'gameover', games: { host: 0, guest: 6 }, winner: 'guest', ball: null, contact: null,
    });
    expect(hostTransport.send).toHaveBeenLastCalledWith({ type: 'state', state: result });
    expect(guest.snapshot).toEqual(result);
    hostEvents.status('lost');
    guestEvents.status('lost');
    vi.advanceTimersByTime(25_000);
    expect(hostEnd).not.toHaveBeenCalled();
    expect(guestEnd).not.toHaveBeenCalled();
    expect(host.snapshot).toEqual(result);
    expect(guest.snapshot).toEqual(result);
  } finally {
    clock.mockRestore();
  }
});

it.each([
  ['topspin', 1, 0],
  ['lob', 0, 0],
  ['slice', -1, 0],
  ['topspin', 1, 0.18],
] as const)('applies a guest %s (spin %s, offset %ss) on the host and publishes the resulting shot', (shotType, spin, offset) => {
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now * 1000);
  try {
    const { session: guest, events: guestEvents, transport: guestTransport } = guestSession();
    vi.mocked(openRoom).mockReturnValue({
      path: 'relayed',
      send: (message) => guestEvents.message(JSON.parse(JSON.stringify(message))),
      close: vi.fn(),
    });
    const host = new SinglesSession('ABCDEF0123', 'host', vi.fn());
    const hostEvents = vi.mocked(openRoom).mock.lastCall![2];
    guestTransport.send.mockImplementation((message) => hostEvents.message(JSON.parse(JSON.stringify(message))));
    hostEvents.status('open');
    guest.tick(now, true, 'right', null, true);
    host.tick(now, true, 'right', null, true);
    host.tick(now = 1, true, 'right', null, true);
    guest.tick(now, true, 'right', serveSwing(now, -0.5), true);
    const serve = host.tick(now = 2.1, true, 'right', null, true)!.contact!;
    host.tick(now = serve.at + 0.02, true, 'right', serveSwing(serve.at, 0), true);

    const incoming = guest.snapshot!.contact!;
    expect(incoming.receiver).toBe('guest');
    now = incoming.at + offset;
    hostEvents.message({
      type: 'swing', shot: incoming.id, side: incoming.side, offset: 0, speed: 8, direction: 0, shotType: 'unknown',
    });
    guest.tick(now, true, 'right', {
      side: incoming.side, speed: 8, direction: 0, timestamp: guest.localContactAt + offset, shotType,
    }, true);
    now += 0.02;
    const returned = host.tick(now, true, 'right', null, true);

    expect(guestTransport.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'swing', shotType }));
    expect(returned).toMatchObject({
      scores: { host: 0, guest: 0 }, rally: 2, shotType,
      feedback: { shot: incoming.id, hitter: 'guest', shotType, timing: offset === 0 ? 'Perfect' : 'Little late' },
      ball: { spin, vel: { z: expect.any(Number) } }, contact: { receiver: 'host' },
    });
    expect(returned!.ball!.vel.z).toBeGreaterThan(0);
    if (shotType === 'lob') expect(returned!.ball!.vel.y).toBeGreaterThan(7);
    expect(guest.snapshot).toEqual(returned);
  } finally {
    clock.mockRestore();
  }
});

it('sends the guest serve, refreshes the open attempt on reconnect, and mirrors the fault state', () => {
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now * 1000);
  try {
    const { session: guest, events: guestEvents, transport: guestTransport } = guestSession();
    vi.mocked(openRoom).mockReturnValue({
      path: 'relayed', send: (message) => guestEvents.message(message), close: vi.fn(),
    });
    const host = new SinglesSession('ABCDEF0123', 'host', vi.fn());
    const hostEvents = vi.mocked(openRoom).mock.lastCall![2];
    guestTransport.send.mockImplementation((message) => hostEvents.message(message));
    hostEvents.status('open');
    guest.tick(now, true, 'right', null, true);
    host.tick(now, true, 'right', null, true);
    const first = host.tick(now = 1, true, 'right', null, true)!;
    expect(guest.canServe).toBe(true);
    guest.tick(now, true, 'right', serveSwing(now, 0.5), true);
    expect(guestTransport.send).toHaveBeenCalledWith({
      type: 'serve', attempt: first.serve!.id, offset: 0, speed: 12, direction: 0.5,
    });
    host.tick(now = 2.1, true, 'right', null, true);
    const before = host.tick(now = 3, true, 'right', null, true)!;
    expect(before).toMatchObject({
      fault: 'fault', serveAttempt: 2, serviceSide: 'deuce', server: 'guest',
      scores: { host: 0, guest: 0 }, games: { host: 0, guest: 0 },
    });
    expect(guest.snapshot).toEqual(before);
    hostEvents.status('lost');
    guestEvents.status('lost');
    expect(guest.canServe).toBe(false);
    now = 4;
    hostEvents.status('open');
    guestEvents.status('open');
    const resumed = host.tick(now, true, 'right', null, true)!;
    expect(resumed).toMatchObject({
      fault: 'fault', serveAttempt: 2, serviceSide: 'deuce', server: 'guest', paused: false,
    });
    expect(resumed.serve!.id).not.toBe(before.serve!.id);
    expect(guest.snapshot).toEqual(resumed);
    hostEvents.message({ type: 'serve', attempt: before.serve!.id, offset: 0, speed: 12, direction: -0.5 });
    hostEvents.message({ type: 'serve', attempt: resumed.serve!.id, offset: 0, speed: 12, direction: Infinity });
    expect(host.tick(now, true, 'right', null, true)!.serve).toEqual(resumed.serve);
    guest.tick(now, true, 'right', serveSwing(now, -0.5), true);
    const inPlay = host.tick(now = 5.1, true, 'right', null, true)!;
    expect(inPlay).toMatchObject({ phase: 'rally', serveAttempt: 2, fault: null, contact: { receiver: 'host' } });
    expect(guest.snapshot).toEqual(inPlay);
  } finally {
    clock.mockRestore();
  }
});

it('uses the same clock offset for drawing and submitting a shot despite later samples', () => {
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const { session, events, transport } = guestSession();
  const shot: NonNullable<Snapshot['contact']> = {
    id: 1, receiver: 'guest', at: 5, side: 'forehand', pos: { x: 0, y: 1, z: -9.8 },
  };
  const snapshot: Snapshot = {
    seq: 1, at: 4, phase: 'rally', paused: false, scores: { host: 0, guest: 0 },
    games: { host: 0, guest: 0 }, server: 'host', serviceSide: 'deuce',
    serveAttempt: 1, tiebreak: false, serve: null, fault: null,
    ball: null, contact: shot, rally: 0, shotType: null, feedback: null, winner: null,
  };
  events.message({ type: 'state', state: snapshot });
  expect(session.localContactAt).toBeCloseTo(1);
  expect(session.hostTime(1)).toBeCloseTo(5);

  now = 100;
  events.message({ type: 'pong', sent: 0, at: 4.25 });
  events.message({ type: 'state', state: { ...snapshot, seq: 2, contact: { ...shot, at: 5.5 } } });
  expect(session.localContactAt).toBeCloseTo(1.5);
  expect(session.hostTime(1.5)).toBeCloseTo(5.5);
  session.tick(1.5, true, 'right', { side: 'forehand', speed: 5, direction: 0, timestamp: 1.5, shotType: 'flat' }, false);
  expect(transport.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'swing', shot: 1, offset: 0 }));

  events.message({ type: 'state', state: { ...snapshot, seq: 3, contact: { ...shot, id: 2, receiver: 'host' } } });
  expect(session.hostTime(1)).toBeCloseTo(5.2);
  events.message({ type: 'state', state: { ...snapshot, seq: 4, contact: { ...shot, id: 3 } } });
  expect(session.localContactAt).toBeCloseTo(0.8);
  session.close();
  clock.mockRestore();
});
