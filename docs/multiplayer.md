# Online singles

Choose **Play Multiplayer**, copy the room's invite link, and send it to one
friend. Open the link in a second browser and choose camera or mouse/touch on
each side. Each player sees their own avatar and score first. Online matches
use the same one-set tennis rules as solo play: win six games with a lead of
two, or win the tiebreak at six games all. Points use 0, 15, 30, 40, deuce,
and advantage. The guest serves first; service changes after each game and
rotates during the tiebreak. When it is your turn, swing or swipe in the
direction shown to serve. A first fault gives you a second serve; a double
fault awards the point to your opponent. The host validates guest serves
and decides ball flight, faults, and scoring. No webcam video or pose
landmarks are sent to the peer or signaling server.
Flat shots, topspin, lobs, and slices use the same gestures as solo play.
In both modes, **Perfect** returns travel fastest for the same swing and shot
type. The host judges the timing online, so both players see the same result.
In mouse/touch play, **Perfect** is within 40 ms of the contact cue, **Close**
within 100 ms, and **Little early** or **Little late** up to the 200 ms limit.
The corresponding camera limits are 30, 75, and 150 ms. A ball that goes
unreturned is a **Miss**. Mouse/touch serves need only a gentle sideways swipe:
if you aim toward the prompted box, the game gives the ball enough power to
clear the net. Wrong-way serves
still fault. Serving is unaffected by return timing.

If the connection drops, the match pauses. The open tabs try to reconnect; if
the peer is still unavailable after eight seconds, the match ends and returns
to the home screen. Reloading or closing either tab does not preserve a match.

## Running and deploying

- `npm run dev` or `npm run build && npm run preview` serves the app and its
  WebSocket signaling endpoint (`/tennis-signal`). Use the same app URL on both
  devices; remote players need a reachable HTTPS URL. Localhost works for
  local testing.
- For a static deployment, run `npm run signaling` (port 5300 by default,
  configurable via `PORT`). Route `/tennis-signal` to it through a TLS/Upgrade
  proxy on the app origin, or set `VITE_SIGNAL_URL` to its full public
  `wss://…/tennis-signal` URL. Room membership is in memory, so route both
  peers' signaling to the same instance.
- STUN defaults to `stun:stun.l.google.com:19302`; set `VITE_STUN_URL` to
  replace it. For players whose networks cannot connect directly, optionally
  configure `VITE_TURN_URL` (comma-separated TURN URLs), `VITE_TURN_USERNAME`,
  and `VITE_TURN_CREDENTIAL`. These Vite values are included in the client
  build: use browser-safe, restricted credentials, never a TURN admin secret.
  Rebuild after changing `VITE_*` settings. TURN is optional.

The WebSocket server matches the two room members and relays WebRTC setup.
If the data channel fails or cannot open within five seconds, the room switches
to relaying gameplay over the signaling WebSocket, including after reconnects.
The game labels the connection **Direct** (WebRTC, including optional TURN) or
**Relayed** (signaling WebSocket). The host still owns ball physics, scoring,
and phase changes, and camera data is never sent.

Each instance holds up to 128 two-player rooms. Rooms expire two hours after
creation, even if both players are still connected. The relay accepts up to
4 KiB per message and 60 messages per second per player (120 per room), with a
60-message burst per player. Messages over the limits or sent to a backed-up
connection are dropped. Serve the app and signaling over HTTPS/WSS for remote
play.
