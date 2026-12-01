import { chromium, type Page, type WebSocketRoute } from '@playwright/test';
import { BASE, GL_ARGS, expect, openGame, serveWhenReady, state, test, type WtState } from './helpers';

const viewport = { width: 800, height: 500 };
const args = [...GL_ARGS, '--disable-features=WebRtcHideLocalIpsWithMdns', '--allow-loopback-in-peer-connection'];
test.use({ viewport, launchOptions: { args } });

async function useLocalIce(page: Page) {
  // Chromium requires media permission to enumerate all host interfaces, including loopback.
  await page.context().grantPermissions(['microphone'], { origin: BASE });
  await page.addInitScript(() => {
    window.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(config?: RTCConfiguration) {
        super({ ...config, iceServers: [] });
        this.addEventListener('icecandidate', (event) => {
          if (event.candidate && event.candidate.address !== '127.0.0.1') event.stopImmediatePropagation();
        });
      }

      override setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
        const sdp = description.sdp?.split('\r\n')
          .filter((line) => !line.startsWith('a=candidate:') || line.split(' ')[4] === '127.0.0.1').join('\r\n');
        return super.setRemoteDescription({ ...description, sdp });
      }
    };
  });
}

type OnlineState = WtState & { onlineStatus: string | null; onlinePath: string | null };
const waitForLiveScore = (page: Page, score: { playerScore: number; cpuScore: number }, path: 'direct' | 'relayed') => page.waitForFunction(
  ({ playerScore, cpuScore, path }) => {
    const s = (window as unknown as { __wt: { state(): OnlineState } }).__wt.state();
    return s.onlineStatus === 'open' && s.onlinePath === path && (s.phase === 'serving' || s.phase === 'rally') &&
      s.playerScore === playerScore && s.cpuScore === cpuScore &&
      document.querySelector<HTMLElement>('#overlay')?.style.display === 'none';
  },
  { ...score, path },
);

async function reconnectPreservesScore(host: Page, path: 'direct' | 'relayed') {
  if (path === 'relayed') {
    await host.addInitScript(() => {
      window.RTCPeerConnection = class extends RTCPeerConnection {
        createOffer(): Promise<RTCSessionDescriptionInit> { return new Promise(() => {}); }
      };
    });
  } else await useLocalIce(host);
  await openGame(host);
  await host.locator('#home-multi').click();
  await expect(host.locator('#online-status')).toHaveText('Waiting for your opponent to join');
  const invite = await host.locator('#online-invite').inputValue();
  await host.locator('#online-pointer').click();

  const guestBrowser = await chromium.launch({ args });
  try {
    const guest = await guestBrowser.newPage({ viewport });
    if (path === 'direct') await useLocalIce(guest);
    let signaling: { page: WebSocketRoute; server: WebSocketRoute } | undefined;
    let allowConnection = Promise.resolve();
    await guest.routeWebSocket('**/tennis-signal', async (route) => {
      await allowConnection;
      signaling = { page: route, server: route.connectToServer() };
    });
    await guest.goto(invite);
    await guest.locator('#online-pointer').click();
    await Promise.all([
      waitForLiveScore(host, { playerScore: 0, cpuScore: 0 }, path),
      waitForLiveScore(guest, { playerScore: 0, cpuScore: 0 }, path),
    ]);
    await serveWhenReady(guest);
    await Promise.all([
      waitForLiveScore(host, { playerScore: 0, cpuScore: 1 }, path),
      waitForLiveScore(guest, { playerScore: 1, cpuScore: 0 }, path),
    ]);

    const reconnect = Promise.withResolvers<void>();
    allowConnection = reconnect.promise;
    const { server, page } = signaling!;
    server.onClose(() => {});
    await server.close({ code: 4000 });
    await expect(host.locator('#overlay-sub')).toHaveText('Opponent disconnected · reconnecting…');
    await page.close({ code: 4000 });
    await expect(guest.locator('#overlay-sub')).toHaveText('Opponent disconnected · reconnecting…');
    const { playerScore, cpuScore } = await state(host);
    expect(playerScore + cpuScore).toBeGreaterThan(0);
    expect(await state(guest)).toMatchObject({ playerScore: cpuScore, cpuScore: playerScore });

    const resumed = Promise.all([
      waitForLiveScore(host, { playerScore, cpuScore }, path),
      waitForLiveScore(guest, { playerScore: cpuScore, cpuScore: playerScore }, path),
    ]);
    reconnect.resolve();
    await resumed;
    await expect(guest.locator('#score-serve')).toHaveText('You serve · Ad court · First serve');
    await serveWhenReady(guest);
    await host.waitForFunction(
      (total) => {
        const s = (window as unknown as { __wt: { state(): OnlineState } }).__wt.state();
        return s.onlineStatus === 'open' && s.playerScore + s.cpuScore > total;
      },
      playerScore + cpuScore,
    );
    await expect(host.locator('#home')).toBeHidden();
    await expect(guest.locator('#home')).toBeHidden();
  } finally {
    await guestBrowser.close();
  }
}

test('a brief signaling drop preserves the score and the same match resumes', async ({ page }) => {
  await reconnectPreservesScore(page, 'direct');
});

test('a brief signaling drop preserves the score and the relayed match resumes', async ({ page }) => {
  await reconnectPreservesScore(page, 'relayed');
});
