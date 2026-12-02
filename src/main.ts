import { startCamera } from './camera';
import { PoseTracker } from './tracking/pose';
import { SwingDetector, TRIGGER_SCORE } from './swing/detector';
import { PointerSwingDetector, POINTER_TRIGGER, POINTER_SERVE_TRIGGER } from './input/pointer';
import { Match, type ServiceSide, type Winner } from './game/match';
import { BALL_RADIUS, GRAVITY, RESTITUTION, stepBall, timeToReachZ, launchBall, predictAtZ, type BallState } from './game/ball';
import { COURT_HALF_W, serveContact, serveFlight, servePosition, serveShot, serviceBoxX } from './game/serve';
import { resolveHit, awaitingReturn, CONTACT_WINDOW_S, POINTER_CONTACT_WINDOW_S, type IncomingBall } from './game/hit';
import { timingCue } from './game/timing';
import { newStats, summarize } from './game/stats';
import { loadRecords, saveRecords, applyResult, type Records } from './game/records';
import {
  encodeChallenge,
  parseChallenge,
  compareToChallenge,
} from './game/challenge';
import { cpuReturn, CPU_STRIKE_Z, CPU_Z } from './game/cpu';
import { Scene } from './render/scene';
import { Hud } from './render/hud';
import { Sfx } from './audio/sfx';
import { SinglesSession } from './multiplayer/session';
import { inView, matchSide, other, type Fault } from './multiplayer/singles';
import type { Role } from './multiplayer/transport';
import type {
  CpuDifficulty,
  Handedness,
  PoseFrame,
  ShotCommand,
  SwingEvent,
  Vec2,
  Vec3,
} from './types';

const PLAYER_Z = 11;
const SHOT_LABELS = { topspin: 'Topspin', lob: 'Lob', slice: 'Slice' };
const SHOT_HINT = 'Sideways for flat · brush up for topspin · lift steeply for lob · swing down for slice';

// Calibration: how vigorously the playing hand must wave to start the match.
// Measured as average wrist speed in shoulder-widths/sec, so it is independent
// of both frame rate and how far back the player is standing.
const WAVE_TAU = 0.5;
const WAVE_TRIGGER_SPEED = 2.5;

// On-screen arm: court metres per shoulder-width, and where the shoulder sits.
const ARM_SCALE = 0.55;
const SHOULDER_HEIGHT = 1.45;

// The avatar auto-runs to stand this far beside an incoming ball rather than
// under it, so the ball visibly passes on the forehand or backhand side the
// game decided at launch (Wii Tennis style). Clears the 0.3 m avatar radius.
const BALL_SIDE_OFFSET = 0.6;

const video = document.getElementById('webcam') as HTMLVideoElement;
const canvas = document.getElementById('game') as HTMLCanvasElement;
const hudRoot = document.getElementById('hud') as HTMLElement;

// constructed at the top of main() before any await, so it's available to the
// top-level .catch() below even if main() rejects partway through startup.
let hud: Hud;

type InputMode = 'camera' | 'pointer';

async function main() {
  const scene = new Scene(canvas);
  hud = new Hud(hudRoot, video);
  const match = new Match();
  const sfx = new Sfx();
  let pointerDetector = new PointerSwingDetector();

  // ---- runtime state ----
  let inputMode: InputMode | null = null; // null until the player picks on the home screen
  let tracker: PoseTracker | null = null;
  // The pose model downloads without needing camera permission, so it is
  // prefetched in the background and the camera path is warm when clicked.
  let trackerPromise: Promise<PoseTracker> | null = null;
  const loadTracker = () =>
    (trackerPromise ??= PoseTracker.create().catch((e) => {
      trackerPromise = null; // allow retry instead of caching a rejection
      throw e;
    }));
  let detector: SwingDetector | null = null;
  let handedness: Handedness = 'right';
  let difficulty: CpuDifficulty = 'hard';
  let ball: BallState | null = null;
  let incoming: IncomingBall | null = null;   // set while ball travels toward player
  let pendingShot: ShotCommand | null = null; // player's accepted shot awaiting contact
  let pendingPower = 0; // 0..1 swing power of pendingShot, for the contact sound
  let cpuX = 0; // CPU's actual standing position on court (updated only when CPU strikes)
  let playerX = 0;
  let serveAt = 0;
  let servePromptPending = false;
  let delivery: (ReturnType<typeof serveFlight> & { startedAt: number }) | null = null;
  let finalDoubleFault: string | null = null;
  let paused = false;
  let pauseStart = 0;
  let lastNow: number | null = null;
  let fpsSmoothed = 60;
  let lastLaunchAt = 0;
  let bouncedSinceLaunch = false;
  let demo: BallState | null = null; // attract-mode demo rally behind the home screen
  let pendingPointerSwing: SwingEvent | null = null;
  let pointerPos: Vec2 = { x: 0.5, y: 0.5 }; // latest pointer, viewport-normalized
  let hintCleared = false;
  let incomingContact: Vec3 | null = null; // predicted contact point for the timing reticle
  let pendingPerfect = false; // was pendingShot a Perfect! (for burst color)
  let hitStopUntil = 0; // sim-freeze end time — the "hit-stop" impact beat
  let rally = 0;
  let stats = newStats();
  // localStorage may be outright inaccessible (Safari private mode throws on
  // any touch) — probe once and hand records.ts null if so.
  const storage = (() => {
    try {
      const s = window.localStorage;
      s.getItem('');
      return s;
    } catch {
      return null;
    }
  })();
  let records: Records = loadRecords(storage);
  // A friend-challenge link, if this session was opened from one. Kept for
  // the whole session so every match report can compare against it.
  const challenge = parseChallenge(location.search);
  let reportOpen = false;
  let confettiUntil = 0;
  let confettiNext = 0;
  let online: SinglesSession | null = null;
  let onlineNotice = '';
  let onlineRally = 0;
  let onlineFault: Fault | null = null;
  let onlineFeedbackShot = 0;
  let onlineLobby = true;
  let loadingOnlineCamera = false;

  // calibration state
  let visibleSince: number | null = null;
  let waveL = 0, waveR = 0;
  let prevFrame: PoseFrame | null = null;
  let countdownEnd: number | null = null;

  const homeHandlers = {
    onCamera: (d: CpuDifficulty) => { void startCameraMode(d); },
    onPointer: (d: CpuDifficulty) => startPointerMode(d),
    // the challenge CTA goes straight to pointer mode — instant, no camera
    onChallenge: () => challenge && startPointerMode(challenge.cpu),
    onMultiplayer: () => {
      const bytes = crypto.getRandomValues(new Uint8Array(5));
      const code = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
      startOnline(code, 'host');
    },
  };
  hud.showHome(homeHandlers, challenge);

  // Prefetch the pose model once the home screen has painted — no permission
  // needed for the download itself.
  setTimeout(() => loadTracker().catch(() => {}), 1500);

  /** Leave the menu: stop the demo rally and put the camera back in play framing. */
  function leaveMenu() {
    demo = null;
    hintCleared = false;
    playerX = 0;
    scene.setPlayerX(0);
    scene.setBallVisible(false);
    scene.setAttractCamera(null);
    hud.setScoreVisible(true);
  }

  const pointerFallback = (d: CpuDifficulty) => ({
    label: 'Play with mouse / touch instead',
    onClick: () => startPointerMode(d),
  });

  async function startCameraMode(d: CpuDifficulty) {
    const room = online;
    if (room) {
      if (loadingOnlineCamera || inputMode) return;
      loadingOnlineCamera = true;
      onlineLobby = false;
      hud.hideOnlineLobby();
    }
    sfx.unlock(); // the Play click is the user gesture browsers require for audio
    difficulty = d;
    stats = newStats();
    hud.showOverlay(
      'Turning on your camera',
      'Video is processed on this device and never uploaded.',
    );
    try {
      // a second run (Change mode → camera again) reuses the live stream
      if (!video.srcObject) await startCamera(video);
    } catch (e) {
      if (online !== room) return;
      loadingOnlineCamera = false;
      hud.showOverlay(
        'Camera unavailable',
        e instanceof Error && e.message === 'camera-denied'
          ? 'Please allow camera access and reload the page.'
          : 'No usable camera was found. Plug one in and reload.',
        pointerFallback(d),
      );
      return;
    }
    if (online !== room) return;
    hud.showOverlay('Loading motion tracking…', 'First load can take a few seconds');
    try {
      tracker = await loadTracker();
    } catch {
      if (online !== room) return;
      loadingOnlineCamera = false;
      hud.showOverlay(
        'Could not load motion tracking',
        'Check your connection, or play without a camera.',
        pointerFallback(d),
      );
      return;
    }
    if (online !== room) return;
    loadingOnlineCamera = false;
    inputMode = 'camera';
    leaveMenu();
    // clean calibration slate — a previous run leaves these primed
    detector = null;
    visibleSince = null;
    waveL = 0;
    waveR = 0;
    prevFrame = null;
    countdownEnd = null;
    match.start();
    hud.showPreview();
    hud.showOverlay('Calibration', 'Step back until your whole upper body has green dots');
  }

  function startPointerMode(d: CpuDifficulty) {
    if (online && (loadingOnlineCamera || inputMode)) return;
    sfx.unlock();
    difficulty = d;
    stats = newStats();
    inputMode = 'pointer';
    leaveMenu();
    hud.hideOverlay();
    match.start();
    match.calibrated(); // pointer input needs no calibration
    if (!online) beginServe(performance.now() / 1000);
    else {
      if (online.status !== 'open') {
        onlineLobby = true;
        hud.showWaitingOnlineLobby();
      }
      hud.setHint(null);
    }
  }

  function startOnline(code: string, role: Role) {
    if (online) return;
    try {
      online = new SinglesSession(code, role, finishOnline);
    } catch {
      hud.toast('Multiplayer needs a secure connection and a browser with WebSocket support.');
      return;
    }
    onlineLobby = true;
    onlineNotice = '';
    onlineRally = 0;
    onlineFault = null;
    onlineFeedbackShot = 0;
    hud.setOnlineScore(null, role);
    const invite = role === 'host' ? `${location.origin}${location.pathname}?room=${code}` : null;
    hud.showOnlineLobby(code, invite, {
      camera: () => { void startCameraMode(difficulty); },
      pointer: () => startPointerMode(difficulty),
      leave: () => finishOnline(),
    });
  }

  function finishOnline(reason?: string) {
    online?.close();
    online = null;
    loadingOnlineCamera = false;
    hud.closeOnlineLobby();
    hud.hidePreview();
    hud.clearFlash();
    hud.setHint(null);
    scene.setTimingCue(null);
    const url = new URL(location.href);
    if (url.searchParams.has('room')) {
      url.searchParams.delete('room');
      history.replaceState(null, '', url);
    }
    onChangeMode();
    if (reason) hud.toast(reason);
  }

  function stepOnline(room: SinglesSession, now: number, dt: number, frame: PoseFrame | null, lost: boolean) {
    hud.setOnlinePath(room.path);
    const ready = match.phase === 'serving' && !lost;
    const swing = !ready ? null : inputMode === 'pointer' ? pendingPointerSwing :
      frame && detector ? detector.update(frame) : null;
    pendingPointerSwing = null;
    const state = room.tick(now, ready, inputMode === 'pointer' ? 'right' : handedness, swing, inputMode === 'pointer');
    if (onlineLobby) {
      const notice = room.status === 'open' ? 'Connected · choose how to play' :
        room.status === 'waiting' ? 'Waiting for your opponent to join' :
        room.status === 'lost' ? 'Opponent disconnected · reconnecting…' : 'Connecting…';
      if (notice !== onlineNotice) {
        onlineNotice = notice;
        hud.setOnlineLobbyStatus(notice);
      }
      if (!inputMode || room.status !== 'open') return;
      onlineLobby = false;
      onlineNotice = '';
      hud.hideOnlineLobby();
    }
    if (!inputMode || match.phase === 'calibration') return;

    const opponent = other(room.role);
    const notice = state?.phase === 'gameover' ? (state.winner === room.role ? 'You win!' : 'Opponent wins') :
      room.status === 'lost' ? 'Opponent disconnected · reconnecting…' :
      room.status !== 'open' ? 'Waiting for your opponent to join' :
      lost ? 'Step back into frame to continue' :
      !state || state.paused ? 'Waiting for both players to be ready' : '';
    if (notice !== onlineNotice) {
      onlineNotice = notice;
      if (state?.phase === 'gameover') {
        hud.showOverlay(notice, `${state.games[room.role]} — ${state.games[opponent]}`, {
          label: 'Back to home', onClick: () => finishOnline(),
        });
      } else if (notice) {
        hud.showOverlay('Paused', notice);
      } else {
        hud.hideOverlay();
      }
    }
    if (!state) return;
    hud.setOnlineScore(state, room.role);
    hud.setHint(notice ? null : room.canServe ? playerServeHint(state.serviceSide) :
      state.phase === 'rally' ? SHOT_HINT : null);
    if (state.fault !== onlineFault) {
      onlineFault = state.fault;
      if (onlineFault) hud.flash(onlineFault === 'fault' ? 'Fault' : 'Double fault', 'bad');
    }
    if (state.rally !== onlineRally) {
      if (state.rally > onlineRally) {
        sfx.hit(0.5);
        if (state.contact?.receiver === room.role) scene.cpuSwing();
      }
      onlineRally = state.rally;
      hud.setRally(onlineRally);
    }
    const feedback = state.feedback;
    if (feedback && feedback.shot > onlineFeedbackShot) {
      onlineFeedbackShot = feedback.shot;
      if (feedback.timing === 'Miss') hud.flash('Miss!', 'bad');
      else {
        const opponentHit = feedback.hitter !== room.role;
        const shotLabel = feedback.shotType !== 'flat' ? SHOT_LABELS[feedback.shotType] : null;
        const timing = `${feedback.timing}!`;
        const message = shotLabel ? `${shotLabel}! · ${timing}` : timing;
        hud.flash(opponentHit ? `Opponent: ${message}` : message, feedback.timing === 'Perfect' ? 'great' : 'good');
      }
    }
    const contact = state.contact?.receiver === room.role ? state.contact : null;
    const ball = state.ball;
    const frozen = state.paused || room.status !== 'open';
    const extra = frozen || !state.contact ? 0 :
      Math.max(0, Math.min(0.1, room.hostTime(now) - state.at, state.contact.at - state.at));
    const position = ball ? inView(extra > 0 ? stepBall(ball, extra).pos : ball.pos, room.role) :
      state.serve ? inView(serveContact(matchSide(state.server), state.serviceSide), room.role) : null;
    if (position) scene.setBall(position);
    scene.setBallVisible(!!position);
    scene.setTimingCue(contact && !frozen ? {
      pos: inView(contact.pos, room.role), ...timingCue(now, room.localContactAt, contactWindow()),
    } : null);
    if (!frozen) {
      const ballOnRight = (contact?.side === 'forehand') ===
        ((inputMode === 'pointer' ? 'right' : handedness) === 'right');
      const target = state.serve && state.server === room.role ? position!.x :
        contact && position ? position.x + (ballOnRight ? -BALL_SIDE_OFFSET : BALL_SIDE_OFFSET) : 0;
      playerX += (target - playerX) * (1 - Math.pow(0.92, dt * 60));
      scene.setPlayerX(playerX);
      scene.setCpuX(position && !contact && (!state.serve || state.server === opponent) ? position.x * 0.9 : 0);
    }
  }

  function contactWindow() {
    return inputMode === 'pointer' ? POINTER_CONTACT_WINDOW_S : CONTACT_WINDOW_S;
  }

  function isPlayerServing() {
    return online ? online.canServe : match.phase === 'serving' && match.server === 'player';
  }

  function pointerSample(e: PointerEvent) {
    return {
      t: e.timeStamp / 1000, // same clock as performance.now()
      x: e.clientX / window.innerWidth,
      y: e.clientY / window.innerWidth,
    };
  }

  for (const type of ['pointerdown', 'pointerup', 'pointercancel'] as const) {
    window.addEventListener(type, (e) => {
      if (inputMode !== 'pointer' || e.pointerType !== 'touch' || !e.isPrimary) return;
      if (type === 'pointerdown') pointerDetector.beginContact(pointerSample(e));
      else {
        if (type === 'pointerup') {
          pendingPointerSwing ??= pointerDetector.flush(
            e.timeStamp / 1000, isPlayerServing(), true, online?.serveAvailableAt ?? serveAt,
          );
        }
        pointerDetector.reset();
      }
    });
  }

  window.addEventListener('pointermove', (e) => {
    if (inputMode !== 'pointer' || (e.pointerType === 'touch' && !e.isPrimary)) return;
    // Coalesced events recover the sub-frame motion Chrome batches per frame —
    // the difference between a 120 Hz and a 60 Hz swing measurement.
    const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    const serving = isPlayerServing();
    for (const ev of events.length ? events : [e]) {
      const sample = pointerSample(ev);
      pointerPos = {
        x: sample.x,
        y: ev.clientY / window.innerHeight,
      };
      const swing = pointerDetector.update(sample, serving, online?.serveAvailableAt ?? serveAt);
      if (swing) pendingPointerSwing = swing;
    }
  });

  /**
   * Map a pose-space landmark onto court space beside the player avatar.
   * Offsets are measured in shoulder-widths so the arm is the same size on
   * screen however far back the player stands; pose y grows downward, court y up.
   */
  function toCourt(p: Vec2, f: PoseFrame): Vec3 {
    const midX = (f.leftShoulder.x + f.rightShoulder.x) / 2;
    const midY = (f.leftShoulder.y + f.rightShoulder.y) / 2;
    return {
      x: playerX + ((p.x - midX) / f.shoulderWidth) * ARM_SCALE,
      y: SHOULDER_HEIGHT - ((p.y - midY) / f.shoulderWidth) * ARM_SCALE,
      z: PLAYER_Z - 0.35,
    };
  }

  /** Award a point and play the matching crowd reaction. */
  function awardPoint(w: Winner) {
    match.pointTo(w);
    pointReaction(w);
  }

  function pointReaction(w: Winner) {
    sfx.point(w === 'player');
    scene.cheer(w === 'player' ? 1 : 0.35);
  }

  function beginServe(t: number) {
    serveAt = t + (match.serveAttempt === 2 ? 0.55 : match.server === 'cpu' ? 0.65 : 0);
    delivery = null;
    pendingPointerSwing = null;
    pointerDetector = new PointerSwingDetector();
    ball = null;
    incoming = null;
    pendingShot = null;
    const from = serveContact(match.server, match.serviceSide);
    const playerServing = match.server === 'player';
    playerX = playerServing ? from.x : 0;
    cpuX = playerServing ? 0 : from.x;
    scene.setPlayerX(playerX);
    scene.setCpuX(cpuX);
    incomingContact = null;
    rally = 0;
    hud.setScore(match);
    hud.setRally(0);
    scene.setTimingCue(null);
    scene.setBall(from);
    scene.setBallVisible(true);
    servePromptPending = playerServing && match.serveAttempt === 2;
    hud.setHint(playerServing
      ? servePromptPending ? null : playerServeHint()
      : hintCleared ? null : SHOT_HINT);
  }

  function playerServeHint(side: ServiceSide = match.serviceSide): string {
    const aim = serviceBoxX('player', side) > 0 ? 'right' : 'left';
    return `${inputMode === 'pointer' ? 'Swipe' : 'Swing'} ${aim} to serve`;
  }

  /** Restart the match after gameover without re-running calibration. */
  function restart() {
    sfx.unlock();
    stats = newStats();
    match.reset();
    hintCleared = false;
    finalDoubleFault = null;
    match.start();
    match.calibrated();
    beginServe(performance.now() / 1000);
    hud.hideOverlay();
  }

  function closeReport() {
    reportOpen = false;
    window.removeEventListener('keydown', onReportKeydown);
    hud.hideReport();
  }

  function onReportKeydown(e: KeyboardEvent) {
    if (e.code === 'Space' || e.code === 'Enter') onRematch();
  }

  function onRematch() {
    closeReport();
    scene.setAttractCamera(null); // back to the gameplay framing
    restart();
  }

  function onChangeMode() {
    closeReport();
    match.reset(); // → 'menu': the attract rally resumes on the next frame
    inputMode = null;
    pendingPointerSwing = null;
    hintCleared = false;
    finalDoubleFault = null;
    hud.setScore(match);
    hud.setScoreVisible(false);
    hud.setRally(0);
    hud.hideOverlay();
    scene.setArmVisible(false);
    hud.showHome(homeHandlers, challenge);
  }

  /** Build the challenge link + share text and hand it to the OS or clipboard. */
  async function onShare() {
    const won = match.winner === 'player';
    const cpuName = difficulty === 'easy' ? 'Easy' : 'Hard';
    const url = `${location.origin}${location.pathname}?${encodeChallenge({
      format: 'games',
      cpu: difficulty,
      you: match.playerGames,
      them: match.cpuGames,
      rally: stats.longestRally,
    })}`;
    const text = won
      ? `I beat the ${cpuName} CPU ${match.playerGames}–${match.cpuGames} in Webcam Tennis (longest rally ${stats.longestRally}). Can you beat that?`
      : `I took ${match.playerGames} games off the ${cpuName} CPU in Webcam Tennis (longest rally ${stats.longestRally}). Can you do better?`;
    if (navigator.share) {
      // No timeout: on phones the sheet legitimately stays open while the
      // player picks an app. Cancelling (AbortError) is a choice, not a
      // failure; any other error falls through to the clipboard.
      try {
        await navigator.share({ title: 'Webcam Tennis', text, url });
        hud.toast('Thanks for sharing!');
        return;
      } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(`${text} ${url}`);
      hud.toast('Challenge link copied!');
    } catch {
      hud.toast(url); // last resort: show it so it can be copied by hand
    }
  }

  /** First frame of gameover: freeze the mess, then bring up the report. */
  function endMatch() {
    hud.setScore(match);
    hud.clearFlash();
    hud.setHint(null);
    hud.hideSwingMeter();
    scene.setBallVisible(false);
    scene.setTimingCue(null);
    scene.setArmVisible(false);

    const won = match.winner === 'player';
    const applied = applyResult(records, {
      won,
      difficulty,
      longestRally: stats.longestRally,
      perfects: stats.perfects,
    });
    records = applied.records;
    saveRecords(storage, records);

    if (won) {
      scene.cheer(1);
      // gold/white confetti over the player for ~1.5 s — scheduled by time in
      // step() so it stays synced with the render loop, not wall timers.
      confettiUntil = performance.now() / 1000 + 1.5;
      confettiNext = 0;
    }

    hud.showReport(
      {
        won,
        player: match.playerGames,
        cpu: match.cpuGames,
        finalDoubleFault,
        difficulty,
        stats: {
          perfects: stats.perfects,
          longestRally: stats.longestRally,
          ...summarize(stats),
        },
        newBests: applied.newBests,
        records,
        challengeResult: challenge
          ? compareToChallenge(
              { format: 'games', you: match.playerGames, them: match.cpuGames, rally: stats.longestRally },
              challenge,
            )
          : null,
        challenge,
      },
      { onRematch, onShare, onChangeMode },
    );
    reportOpen = true;
    window.addEventListener('keydown', onReportKeydown);
  }

  /** Launch the ball and, if it heads to the player, precompute the contact info. */
  function launch(from: { x: number; y: number; z: number }, shot: ShotCommand, now: number) {
    trackFlight(launchBall(from, shot), now, shot.targetX);
  }

  function trackFlight(state: BallState, now: number, targetX?: number) {
    ball = state;
    pendingShot = null;
    lastLaunchAt = now;
    bouncedSinceLaunch = false;
    if (state.vel.z > 0) {
      // toward player: ideal contact when ball reaches the player's strike plane
      const tHit = timeToReachZ(ball, PLAYER_Z - 1.2);
      incoming = tHit
        ? {
            idealContactTime: now + tHit,
            ballSide:
              ((targetX ?? state.pos.x + state.vel.x * tHit) >= playerX) === (handedness === 'right')
                ? 'forehand'
                : 'backhand',
          }
        : null;
      if (incoming) stats.chances++;
      // bounce-aware contact point for the reticle (timeToReachZ ignores the floor)
      incomingContact = predictAtZ(ball, PLAYER_Z - 1.2)?.pos ?? null;
    } else {
      // toward CPU: cpuX (the CPU's standing position) is updated only when
      // the CPU actually strikes the return, not from the shot's target.
      incoming = null;
      incomingContact = null;
    }
  }

  function stepServe(now: number, swing: SwingEvent | null) {
    if (!delivery) {
      if (now < serveAt) return;
      if (servePromptPending) {
        servePromptPending = false;
        serveAt = now;
        pointerDetector = new PointerSwingDetector();
        pendingPointerSwing = null;
        hud.setHint(playerServeHint());
        return;
      }
      const playerServing = match.server === 'player';
      if (playerServing && (!swing || swing.timestamp < serveAt)) return;
      const shot = serveShot(match.server, match.serviceSide, playerServing ? swing : null, Math.random() - 0.5, inputMode === 'pointer');
      delivery = { ...serveFlight(match.server, match.serviceSide, shot), startedAt: now };
      if (!delivery.fault) {
        trackFlight(delivery.ball, now, shot.targetX);
        match.serveIn();
      }
      if (!playerServing) scene.cpuSwing();
      else hud.setHint(null);
      sfx.hit(0.5);
      return;
    }

    const elapsed = now - delivery.startedAt;
    const pos = servePosition(delivery.ball, Math.min(elapsed, delivery.duration));
    scene.setBall(pos);
    if (elapsed < delivery.duration) {
      if (incoming && incomingContact) {
        scene.setTimingCue({ pos: incomingContact, ...timingCue(now, incoming.idealContactTime, contactWindow()) });
      }
      return;
    }
    if (delivery.fault) {
      const playerServing = match.server === 'player';
      const guidance = playerServing && delivery.hitNet ? ' — into the net. Swing faster.' : '';
      delivery = null;
      const receiver = playerServing ? 'cpu' : 'player';
      if (match.serveFault() === 'fault') {
        hud.flash(`Fault${guidance}`, 'bad');
        beginServe(now);
      } else {
        const message = `Double fault${guidance}`;
        hud.flash(message, 'bad');
        if (match.winner) finalDoubleFault = message;
        pointReaction(receiver);
      }
      return;
    }

    const { duration, ball: initial } = delivery;
    ball = {
      pos: { ...pos, y: BALL_RADIUS },
      vel: { ...initial.vel, y: -(initial.vel.y + GRAVITY * duration) * RESTITUTION },
    };
    lastLaunchAt = now;
    bouncedSinceLaunch = true;
    sfx.bounce();
    scene.burst(pos, 0, 0xcfd8e3);
    delivery = null;
  }

  function loop() {
    try {
      step();
    } catch {
      hud.showOverlay('Something went wrong', 'Reload the page to restart.');
      return; // stop scheduling frames
    }
  }

  function step() {
    const now = performance.now() / 1000;
    const rawDt = now - (lastNow ?? now);
    const dt = Math.min(rawDt, 0.05); // clamp only what drives physics/lerps
    lastNow = now;
    if (rawDt > 0) {
      // Exponential average, not a raw instantaneous reading — a per-frame FPS
      // number jitters too much to read while the pose model's inference time
      // varies frame to frame.
      fpsSmoothed += (1 / rawDt - fpsSmoothed) * 0.1;
    }
    hud.setFps(fpsSmoothed);
    const frame = inputMode === 'camera' && tracker ? tracker.process(video, now) : null;
    if (inputMode === 'camera') hud.setPreviewFrame(frame);
    // Tracking loss only pauses the camera game — pointer mode has nothing to lose.
    const lost = inputMode === 'camera' && (!frame || frame.trackingLost);

    // Mirror the playing arm and its racket into the scene every frame, in every
    // phase — during calibration it doubles as proof that tracking is working.
    if (inputMode === 'pointer' && match.phase !== 'menu') {
      // The racket follows the pointer: shoulder fixed beside the avatar, wrist
      // tracking the pointer across a ~2.4 m reach, clamped to arm's length.
      const shoulder: Vec3 = { x: playerX + 0.25, y: SHOULDER_HEIGHT, z: PLAYER_Z - 0.35 };
      const wrist: Vec3 = {
        x: playerX + (pointerPos.x - 0.5) * 2.4,
        y: SHOULDER_HEIGHT - (pointerPos.y - 0.5) * 1.6,
        z: PLAYER_Z - 0.35,
      };
      const dx = wrist.x - shoulder.x;
      const dy = wrist.y - shoulder.y;
      const reach = Math.hypot(dx, dy);
      if (reach > 0.75) {
        wrist.x = shoulder.x + (dx / reach) * 0.75;
        wrist.y = shoulder.y + (dy / reach) * 0.75;
      }
      const elbow: Vec3 = {
        x: (shoulder.x + wrist.x) / 2,
        y: (shoulder.y + wrist.y) / 2 - 0.15,
        z: shoulder.z,
      };
      scene.setArm(shoulder, elbow, wrist);
    } else if (frame && !lost) {
      const pick = (r: Vec2, l: Vec2) => (handedness === 'right' ? r : l);
      scene.setArm(
        toCourt(pick(frame.rightShoulder, frame.leftShoulder), frame),
        toCourt(pick(frame.rightElbow, frame.leftElbow), frame),
        toCourt(pick(frame.rightWrist, frame.leftWrist), frame),
      );
    } else {
      scene.setArmVisible(false);
    }
    const playerServing = isPlayerServing();
    if (inputMode === 'pointer') {
      pendingPointerSwing ??= pointerDetector.flush(now, playerServing, false, online?.serveAvailableAt ?? serveAt);
    }
    if (match.phase === 'menu' || match.phase === 'gameover' || online?.snapshot?.phase === 'gameover') {
      hud.hideSwingMeter();
    } else if (inputMode === 'pointer') {
      const strength = Math.max(pointerDetector.strengthAt(now),
        playerServing && pendingPointerSwing ? POINTER_SERVE_TRIGGER : 0);
      hud.setSwingMeter(
        strength,
        playerServing ? POINTER_SERVE_TRIGGER : POINTER_TRIGGER,
        playerServing && (servePromptPending || delivery) ? false : undefined,
      );
    } else if (detector) {
      hud.setSwingMeter(detector.strength, TRIGGER_SCORE, playerServing ? null : undefined);
    }

    // ---- calibration phase ----
    if (match.phase === 'calibration' && frame) {
      if (lost) {
        visibleSince = null;
      } else {
        visibleSince ??= now;
        if (prevFrame && now - visibleSince > 1.0 && countdownEnd === null) {
          const frameDt = frame.t - prevFrame.t;
          if (frameDt > 0 && frame.shoulderWidth > 1e-6) {
            // Running average of each wrist's speed, in shoulder-widths/sec, over
            // roughly the last WAVE_TAU seconds. Averaging by elapsed time rather
            // than by frame keeps this identical at 30 and 120 fps.
            const alpha = 1 - Math.exp(-frameDt / WAVE_TAU);
            const speed = (a: Vec2, b: Vec2) =>
              Math.hypot(a.x - b.x, a.y - b.y) / frameDt / frame.shoulderWidth;
            waveL += (speed(frame.leftWrist, prevFrame.leftWrist) - waveL) * alpha;
            waveR += (speed(frame.rightWrist, prevFrame.rightWrist) - waveR) * alpha;
          }
          const progress = Math.min(1, Math.max(waveL, waveR) / WAVE_TRIGGER_SPEED);
          hud.showOverlay(
            'Wave your playing hand!',
            `Keep waving until the countdown starts   ${'█'.repeat(Math.round(progress * 20))
              .padEnd(20, '░')}`,
          );
          if (Math.max(waveL, waveR) > WAVE_TRIGGER_SPEED) {
            handedness = waveR >= waveL ? 'right' : 'left';
            detector = new SwingDetector(handedness);
            countdownEnd = now + 3;
          }
        }
      }
      if (countdownEnd !== null) {
        const left = Math.ceil(countdownEnd - now);
        if (left > 0) {
          hud.showOverlay(String(left), `${handedness}-handed — get ready!`);
        } else {
          hud.hideOverlay();
          match.calibrated();
          if (!online) beginServe(now);
          else if (online.status !== 'open') {
            onlineLobby = true;
            hud.showWaitingOnlineLobby();
          }
        }
      }
      prevFrame = frame;
    }

    if (online) {
      stepOnline(online, now, dt, frame, lost);
      scene.update(dt);
      scene.render();
      requestAnimationFrame(loop);
      return;
    }

    // ---- pause on tracking loss during play ----
    if (match.phase === 'rally' || match.phase === 'serving') {
      if (lost && !paused) {
        paused = true;
        pauseStart = now;
        hud.showOverlay('Paused', 'Step back into frame to continue');
      } else if (!lost && paused) {
        paused = false;
        hud.hideOverlay();
        // shift every pending wall-clock deadline forward by the pause
        // duration so tracking loss never costs the player a point.
        const pausedFor = now - pauseStart;
        serveAt += pausedFor;
        if (delivery) delivery.startedAt += pausedFor;
        if (incoming) incoming.idealContactTime += pausedFor;
      }
    }

    if (!paused) {
      // Feed the detector every frame of play, not just while a ball is incoming,
      // so the swing meter stays live and its history never goes stale between
      // shots. A pointer
      // swing is consumed the frame after it was emitted and always cleared, so
      // a stale flick can never apply to a later ball.
      let swing: SwingEvent | null = null;
      if (inputMode === 'pointer') {
        if (match.phase === 'serving' || match.phase === 'rally') {
          swing = pendingPointerSwing;
          // A pointer flick has no body side to infer — take the side the ball
          // demands so "Wrong side!" can never fire (Wii-casual auto side).
          if (swing) swing = { ...swing, side: incoming?.ballSide ?? 'forehand' };
        }
        pendingPointerSwing = null;
      } else if (
        (match.phase === 'serving' || match.phase === 'rally') && frame && detector
      ) {
        swing = detector.update(frame);
      }

      if (match.phase === 'serving') {
        stepServe(now, swing);
        swing = null;
      } else if (delivery) {
        stepServe(now, null);
      }

      // ---- rally ----
      // Hit-stop: freeze ball motion (and the avatar's run) briefly on player
      // contact so the hit lands with a beat. Real time still flows, so the
      // timing windows and effects don't shift.
      const simDt = now < hitStopUntil || lastLaunchAt === now ? 0 : dt;
      if (match.phase === 'rally' && ball && !delivery) {
        const preVelY = ball.vel.y;
        ball = stepBall(ball, simDt);
        if (preVelY < 0 && ball.vel.y > 0) {
          sfx.bounce();
          scene.burst(ball.pos, 0, 0xcfd8e3); // small dust puff at the bounce
        }
        if (preVelY < 0 && ball.vel.y > 0 && !bouncedSinceLaunch) {
          bouncedSinceLaunch = true;
          if (Math.abs(ball.pos.x) > COURT_HALF_W || Math.abs(ball.pos.z) > 11.9) {
            awardPoint(ball.vel.z > 0 ? 'player' : 'cpu');
            hud.flash(ball.vel.z > 0 ? 'Out — your point!' : 'Out!', ball.vel.z > 0 ? 'good' : 'bad');
          }
        }

        // player swing? (only a ball on its way to the player can be hit)
        if (match.phase === 'rally' && incoming) {
          if (swing) {
            const shot = resolveHit(swing, incoming, contactWindow());
            if (shot) {
              const off = Math.abs(swing.timestamp - incoming.idealContactTime);
              stats.swings++;
              stats.offSumS += off;
              const perfect = shot.timing === 'Perfect';
              const timing = `${shot.timing}!`;
              hud.flash(
                swing.shotType === 'flat' ? timing : `${SHOT_LABELS[swing.shotType]}! · ${timing}`,
                perfect ? 'great' : 'good',
              );
              pendingPerfect = perfect;
              scene.popTimingCue(perfect);
              pendingShot = shot; // strike when the ball reaches the plane
              pendingPower = Math.max(0, Math.min(1, (swing.speed - 4) / 8));
              if (!hintCleared) { // first accepted swing — the how-to hint has done its job
                hintCleared = true;
                hud.setHint(null);
              }
            } else if (swing.side !== incoming.ballSide) {
              hud.flash('Wrong side!', 'bad');
              sfx.miss();
            }
          }
        }

        // Timing reticle: while a hittable ball is coming, shrink the outer
        // ring onto the contact point; hide it the rest of the time.
        if (incoming && !pendingShot && ball.vel.z > 0 && incomingContact) {
          scene.setTimingCue({
            pos: incomingContact,
            ...timingCue(now, incoming.idealContactTime, contactWindow()),
          });
        } else {
          scene.setTimingCue(null);
        }

        // ball reaches the player's strike plane
        if (match.phase === 'rally' && ball.vel.z > 0 && ball.pos.z >= PLAYER_Z - 1.2) {
          if (pendingShot) {
            sfx.hit(pendingPower);
            scene.burst(ball.pos, pendingPower, pendingPerfect ? 0xffd23f : 0xffffff);
            scene.shake(0.25 + 0.35 * pendingPower);
            hitStopUntil = now + 0.05 + 0.04 * pendingPower;
            scene.setTrailHot(pendingPower);
            hud.setRally(++rally);
            stats.hits++;
            if (pendingPerfect) stats.perfects++;
            stats.longestRally = Math.max(stats.longestRally, rally);
            launch({ x: ball.pos.x, y: Math.max(ball.pos.y, 0.8), z: ball.pos.z }, pendingShot, now);
          } else if (incoming && awaitingReturn(now, incoming.idealContactTime, contactWindow(),
            inputMode === 'pointer' ? pointerDetector.pendingReturnAt : undefined)) {
            // The window is still open, or an on-time pointer stroke is being classified.
          } else {
            // missed
            awardPoint('cpu');
            hud.flash('Miss!', 'bad');
          }
        }

        // ball reaches CPU's strike plane
        if (match.phase === 'rally' && ball.vel.z < 0 && ball.pos.z <= CPU_STRIKE_Z) {
          const reachTime = 1.0; // CPU had the ball's flight to react; fixed budget
          const ret = cpuReturn(ball.pos.x, cpuX, reachTime, Math.random, difficulty);
          if (ret) {
            cpuX = ball.pos.x; // CPU moved to the ball to strike it
            sfx.hit(0.5);
            scene.cpuSwing();
            scene.burst(ball.pos, 0.3, 0xaabbff);
            scene.setTrailHot(0);
            launch({ x: ball.pos.x, y: Math.max(ball.pos.y, 0.8), z: ball.pos.z }, ret, now);
          } else {
            awardPoint('player');
            hud.flash('Winner!', 'great');
          }
        }

        // far-out safety net for balls that never bounce (e.g. hit long in the air
        // past the fence) — guarded so it can never fire on the frame it launched.
        if (match.phase === 'rally' && now - lastLaunchAt > 0.1 &&
            (Math.abs(ball.pos.x) > 8 || Math.abs(ball.pos.z) > 16)) {
          // whoever hit it last loses the point: ball moving +z = CPU hit it out
          awardPoint(ball.vel.z > 0 ? 'player' : 'cpu');
          hud.flash(ball.vel.z > 0 ? 'Out — your point!' : 'Out!', ball.vel.z > 0 ? 'good' : 'bad');
        }

        // player avatar auto-runs beside the incoming ball (frame-rate independent
        // lerp), leaving it on the side that ballSide expects. Court +x is the
        // player's right (camera sits behind at +z looking toward -z), and a
        // right-hander's forehand is on their right; left-handers are mirrored.
        let targetX = 0;
        if (incoming && ball.vel.z > 0) {
          const ballOnRight = (incoming.ballSide === 'forehand') === (handedness === 'right');
          targetX = ball.pos.x + (ballOnRight ? -BALL_SIDE_OFFSET : BALL_SIDE_OFFSET);
        }
        playerX += (targetX - playerX) * (1 - Math.pow(0.92, simDt * 60));
        scene.setPlayerX(playerX);
        const cpuDrawX = ball.vel.z < 0 ? ball.pos.x : cpuX;
        scene.setCpuX(cpuDrawX * 0.9);

        scene.setBall(ball.pos);
        scene.setBallVisible(true);
      }

      // the reticle only lives during a rally — beginServe also clears it on
      // point transitions, this covers every other way out (e.g. gameover).
      if (match.phase !== 'rally') scene.setTimingCue(null);

      // ---- attract mode: CPU-vs-CPU demo rally behind the home screen ----
      if (match.phase === 'menu') {
        scene.setAttractCamera(now);
        if (!demo) {
          demo = launchBall(
            { x: 0, y: 1.2, z: CPU_Z },
            { targetX: -2 + 4 * Math.random(), targetZ: 8.5, flightTime: 1.5 },
          );
        }
        demo = stepBall(demo, dt);
        if (demo.vel.z > 0 && demo.pos.z >= PLAYER_Z - 1.2) {
          // the demo "player" returns it toward the CPU
          scene.burst(demo.pos, 0.3, 0xffffff);
          demo = launchBall(
            { x: demo.pos.x, y: Math.max(demo.pos.y, 0.8), z: demo.pos.z },
            {
              targetX: -3 + 6 * Math.random(),
              targetZ: -(7 + 3 * Math.random()),
              flightTime: 1.1 + 0.3 * Math.random(),
            },
          );
        } else if (demo.vel.z < 0 && demo.pos.z <= CPU_STRIKE_Z) {
          // the demo "CPU" returns it toward the player
          scene.cpuSwing();
          scene.burst(demo.pos, 0.3, 0xffffff);
          demo = launchBall(
            { x: demo.pos.x, y: Math.max(demo.pos.y, 0.8), z: demo.pos.z },
            {
              targetX: -3 + 6 * Math.random(),
              targetZ: 7 + 3 * Math.random(),
              flightTime: 1.2 + 0.3 * Math.random(),
            },
          );
        }
        // Avatars chase the demo ball: player beside an incoming ball (else
        // back to center), CPU under a ball travelling toward it.
        const demoTargetX = demo.vel.z > 0 ? demo.pos.x - BALL_SIDE_OFFSET : 0;
        playerX += (demoTargetX - playerX) * (1 - Math.pow(0.92, dt * 60));
        scene.setPlayerX(playerX);
        scene.setCpuX(demo.vel.z < 0 ? demo.pos.x * 0.9 : 0);
        scene.setBall(demo.pos);
        scene.setBallVisible(true);
      }

      // ---- point / gameover transitions ----
      if (match.phase === 'point') {
        match.nextPoint();
        beginServe(now);
      }
      if (match.phase === 'gameover') {
        scene.setAttractCamera(now); // slow orbit behind the report card
        // winner's confetti, ~6 bursts sprinkled over the celebration window
        if (now < confettiUntil && now >= confettiNext) {
          confettiNext = now + 0.25;
          scene.burst(
            {
              x: playerX + (Math.random() - 0.5) * 3,
              y: 1 + Math.random() * 1.6,
              z: PLAYER_Z - 0.5 - Math.random() * 2,
            },
            0.5 + Math.random() * 0.4,
            Math.random() < 0.5 ? 0xffd23f : 0xffffff,
          );
        }
        if (!reportOpen) endMatch();
      }
    }

    scene.update(dt); // real-time effects keep running through hit-stop
    scene.render();
    requestAnimationFrame(loop);
  }

  // Play-test hook for automated runs (Playwright): lets a script read the
  // clock and the incoming ball's ideal contact time to time its swings.
  // import.meta.env.DEV is stripped from production builds by Vite.
  if (import.meta.env.DEV) {
    (window as unknown as Record<string, unknown>).__wt = {
      characters: () => scene.characterState(),
      state: () => ({
        phase: online?.snapshot && inputMode && match.phase !== 'calibration' ? online.snapshot.phase : match.phase,
        idealContactTime: online ? (
          online.snapshot?.contact?.receiver === online.role && !online.snapshot.paused &&
          online.status === 'open' ? online.localContactAt : null
        ) : incoming?.idealContactTime ?? null,
        now: performance.now() / 1000,
        difficulty,
        playerScore: online?.snapshot?.scores[online.role] ?? match.playerScore,
        cpuScore: online?.snapshot?.scores[other(online.role)] ?? match.cpuScore,
        playerGames: online?.snapshot?.games[online.role] ?? match.playerGames,
        cpuGames: online?.snapshot?.games[other(online.role)] ?? match.cpuGames,
        server: online?.snapshot ? online.snapshot.server === online.role ? 'player' : 'cpu' : match.server,
        serveAttempt: online?.snapshot?.serveAttempt ?? match.serveAttempt,
        serveAt,
        serveReady: online ? online.canServe : match.phase === 'serving' && match.server === 'player' &&
          !delivery && !paused && !servePromptPending,
        inputMode,
        rally: online?.snapshot?.rally ?? rally,
        demoZ: demo?.pos.z ?? null,
        reportOpen,
        onlineRole: online?.role ?? null,
        onlineStatus: online?.status ?? null,
        onlinePath: online?.path ?? null,
        shot: online?.snapshot?.contact?.id ?? null,
      }),
    };
  }

  const invite = new URLSearchParams(location.search).get('room')?.toUpperCase();
  if (invite && /^[A-F0-9]{10}$/.test(invite)) startOnline(invite, 'guest');
  requestAnimationFrame(loop);
}

main().catch(() => {
  hud.showOverlay(
    'Could not start',
    'Check your internet connection and reload — the pose model failed to load.',
  );
});
