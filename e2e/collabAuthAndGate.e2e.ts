import { expect, test } from '@playwright/test';
import { COMPACT_PLACEMENT_PROTOCOL } from '../src/lib/collab/placementRoomProtocol';
import {
  createWsRoom,
  dropRoomSockets,
  expectNoUnexpectedCollabErrors,
  isCollabSocketUrl,
  type Probe,
  pair,
  preview,
  restoreRoomOnline,
  revokeRoomTokens,
  takeRoomOffline,
  xAt
} from './collab.helpers';
import { expectNoPageErrors, importRoleFile, makeEditorSmokeRole, visibleLayerIds, watchPageErrors, writeRoleFixture } from './editorSmoke.helpers';

test('1. real WebSocket room: PBKDF2 password gate, sync, network outage offline edits, and auto-reconnect merge', async ({ page, context }) => {
  let expectedOutageError: string | undefined;
  const fromTestOutage = (text: string) => text === expectedOutageError;
  const monitorA = watchPageErrors(page, fromTestOutage);
  await page.goto('/');

  // Create real WebSocket room (NOT local mode) with password
  const shareUrl = await createWsRoom(page, { nickname: 'Alice', password: 'ws-secret' });
  expect(shareUrl).toContain('room=');
  expect(shareUrl).not.toContain('transport=local');

  // Page A adds 2 decorations
  await page.locator('.choice-block').nth(0).click();
  await page.locator('.choice-block').nth(1).click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(3);
  const initialOrder = await visibleLayerIds(page);

  // Page B opens share URL over real WebSocket -> password gate rejects wrong pw, accepts right pw
  const pageB = await context.newPage();
  const monitorB = watchPageErrors(pageB, fromTestOutage);
  await pageB.goto(shareUrl);
  await expect(pageB.getByTestId('collab-password-form')).toBeVisible();

  await pageB.getByTestId('collab-unlock-password-input').fill('wrong-pw');
  await pageB.getByTestId('collab-unlock-submit').click();
  await expect(pageB.getByTestId('collab-error-message')).toBeVisible();

  await pageB.getByTestId('collab-unlock-password-input').fill('ws-secret');
  await pageB.getByTestId('collab-unlock-submit').click();
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect.poll(() => visibleLayerIds(pageB)).toEqual(initialOrder);

  // Simulate temporary network outage: drop sockets & reject reconnects momentarily
  const room = new URL(shareUrl);
  const roomWs = `ws://${room.host}/api/collab/rooms/${room.searchParams.get('room')}/ws?placement=${COMPACT_PLACEMENT_PROTOCOL}`;
  expectedOutageError = `WebSocket connection to '${roomWs}' failed: Error during WebSocket handshake: Unexpected response code: 503`;
  await takeRoomOffline(shareUrl);
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-reconnecting/);
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-reconnecting/);

  // Both peers edit offline independently
  await page.locator('.choice-block').nth(2).click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(4);
  const offlineAddedByA = (await visibleLayerIds(page)).find(id => !initialOrder.includes(id))!;

  await pageB.locator('.choice-block').nth(3).click();
  await expect.poll(() => visibleLayerIds(pageB)).toHaveLength(4);
  const offlineAddedByB = (await visibleLayerIds(pageB)).find(id => !initialOrder.includes(id))!;

  // Restore server -> both auto-reconnect and merge both offline edits deterministically!
  await restoreRoomOnline(shareUrl);
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 15_000 });
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 15_000 });
  expectedOutageError = undefined;
  await expect.poll(() => visibleLayerIds(page), { timeout: 10_000 }).toHaveLength(5);
  await expect.poll(() => visibleLayerIds(pageB), { timeout: 10_000 }).toHaveLength(5);

  const mergedA = await visibleLayerIds(page);
  const mergedB = await visibleLayerIds(pageB);
  expect(mergedA).toEqual(mergedB);
  expect(mergedA).toContain(offlineAddedByA);
  expect(mergedA).toContain(offlineAddedByB);

  expectNoUnexpectedCollabErrors(monitorA, { allowWsOutage: true });
  // Page B intentionally triggered one 401 when testing wrong password rejection.
  expectNoUnexpectedCollabErrors(monitorB, { allowWsOutage: true, allow401: true });
});

test('compact-placement-v1 rooms retain password gating and require support before sync', async ({ page, context }, info) => {
  await importRoleFile(page, await writeRoleFixture(info, 'placement-password', makeEditorSmokeRole(1)), 1);
  const url = await createWsRoom(page, { password: 'fixture-room' });
  const roomId = new URL(url).searchParams.get('room');
  expect(roomId).toMatch(/^v3\.[A-Za-z0-9_-]{12}$/);

  const oldClient = await context.request.get('/api/collab/rooms/' + roomId + '/info');
  expect(oldClient.status()).toBe(426);
  const guest = await context.newPage();
  const password = guest.getByTestId('collab-unlock-password-input');
  const submit = guest.getByTestId('collab-unlock-submit');
  const layer = guest.getByTestId('layer-row-e2e-deco-1');
  await guest.goto(url);
  await expect(password).toBeVisible();
  await expect(layer).toHaveCount(0);
  await password.fill('incorrect');
  await submit.click();
  await expect(guest.getByTestId('collab-error-message')).toBeVisible();
  await expect(layer).toHaveCount(0);
  await password.fill('fixture-room');
  await submit.click();
  await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect(layer).toBeVisible();

  await guest.reload();
  await expect(password).toBeVisible();
  await expect(layer).toHaveCount(0);
  await password.fill('fixture-room');
  await submit.click();
  await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect(layer).toBeVisible();
});

test('an older room service does not silently create a legacy room', async ({ page }) => {
  await page.route('**/collab/rooms', route => route.fulfill({ status: 404 }));
  await page.goto('/');
  await page.getByTestId('collab-open-button').click();
  await page.getByTestId('collab-create-submit').click();
  await expect(page.getByTestId('collab-error-message')).toContainText('compact sync');
  await expect(page.getByTestId('collab-connected-summary')).toHaveCount(0);
});

test('10. invalid room ID, non-existent room, password room reload, and revoked auth token recovery', async ({ page, context }) => {
  const monitorA = watchPageErrors(page);

  // 1. Invalid room ID -> immediate error state (not infinite reconnecting), clean leave
  await page.goto('/?room=bad');
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-error/, { timeout: 10_000 });
  await page.getByTestId('collab-status-chip').click();
  await expect(page.getByTestId('collab-error-message')).toContainText(/Invalid room ID|無效的房間 ID/);
  await page.getByTestId('collab-dialog').locator('.modal-close').click();
  await page.getByTestId('collab-leave-button').click();
  await expect(page.getByTestId('collab-open-button')).toBeVisible();
  expect(page.url()).not.toContain('room=');

  // 2. Valid-format non-existent room -> immediate Room not found error, clean leave
  await page.goto('/?room=v3.NoSuchRoom12');
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-error/, { timeout: 10_000 });
  await page.getByTestId('collab-status-chip').click();
  await expect(page.getByTestId('collab-error-message')).toContainText(/Room not found|找不到此協作房間/);
  await page.getByTestId('collab-dialog').locator('.modal-close').click();
  await page.getByTestId('collab-leave-button').click();
  await expect(page.getByTestId('collab-open-button')).toBeVisible();

  // 3. Password-protected room reload -> password never leaked to URL; reload re-prompts password gate
  const shareUrl = await createWsRoom(page, { nickname: 'Alice', password: 'reload-secret' });
  expect(shareUrl).not.toContain('reload-secret');
  expect(shareUrl).not.toContain('token');

  await page.locator('.choice-block').nth(0).click();
  await page.locator('.choice-block').nth(1).click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(3);
  const expectedOrder = await visibleLayerIds(page);

  const pageB = await context.newPage();
  const monitorB = watchPageErrors(pageB);
  await pageB.goto(shareUrl);
  await expect(pageB.getByTestId('collab-password-form')).toBeVisible();
  await pageB.getByTestId('collab-unlock-password-input').fill('reload-secret');
  await pageB.getByTestId('collab-unlock-submit').click();
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect.poll(() => visibleLayerIds(pageB)).toEqual(expectedOrder);

  // Reload Page B -> must re-prompt password gate, then unlock cleanly
  await pageB.reload();
  await expect(pageB.getByTestId('collab-password-form')).toBeVisible({ timeout: 10_000 });
  await pageB.getByTestId('collab-unlock-password-input').fill('reload-secret');
  await pageB.getByTestId('collab-unlock-submit').click();
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect.poll(() => visibleLayerIds(pageB)).toEqual(expectedOrder);

  // 4. Revoked/expired auth token -> reconnect triggers auth-error and re-opens password gate for recovery
  await revokeRoomTokens(shareUrl);
  await dropRoomSockets(shareUrl);
  await expect(pageB.getByTestId('collab-password-form')).toBeVisible({ timeout: 15_000 });
  await expect(pageB.getByTestId('collab-error-message')).toBeVisible();

  await expect.poll(() => visibleLayerIds(pageB)).toEqual(['head']);

  // Re-authenticate Page B (and Page A) and confirm live sync resumes
  await pageB.getByTestId('collab-unlock-password-input').fill('reload-secret');
  await pageB.getByTestId('collab-unlock-submit').click();
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 10_000 });

  await expect(page.getByTestId('collab-password-form')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('collab-unlock-password-input').fill('reload-secret');
  await page.getByTestId('collab-unlock-submit').click();
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 10_000 });

  await page.locator('.choice-block').nth(2).click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(4);
  await expect.poll(() => visibleLayerIds(pageB)).toHaveLength(4);

  // Page A intentionally requested /info with invalid room ID (?room=bad -> HTTP 400).
  expect(monitorA.errors.filter(msg => !msg.includes('400'))).toEqual([]);
  expectNoPageErrors(monitorB);
});

test('16. room setup opens a centered modal and local tabs announce departures', async ({ page, context }, testInfo) => {
  await page.goto('/');
  await page.getByTestId('collab-open-button').click();
  const modal = page.locator('dialog.collab-dialog:modal');
  await expect(modal).toBeVisible();
  await expect(page.getByTestId('collab-dialog-nickname')).toBeFocused();
  const rect = (await modal.boundingBox())!;
  const size = page.viewportSize()!;
  expect(Math.abs(rect.x + rect.width / 2 - size.width / 2)).toBeLessThan(2);
  expect(Math.abs(rect.y + rect.height / 2 - size.height / 2)).toBeLessThan(2);
  await page.screenshot({ path: testInfo.outputPath('room-modal.png') });
  await page.getByTestId('collab-tab-join').click();
  await expect(page.getByTestId('collab-join-submit')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
  const url = await createWsRoom(page, { local: true, nickname: 'Alice' });
  const peer = await context.newPage();
  await peer.goto(url);
  await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect(page.locator('[data-testid^="collab-remote-peer-"]')).toHaveCount(1);
  const name = await page.locator('[data-testid^="collab-remote-peer-"]').getAttribute('title');
  await peer.getByTestId('collab-leave-button').click();
  await expect(page.getByTestId('collab-departure')).toContainText(name!);
  await expect(page.locator('[data-testid^="collab-remote-peer-"]')).toHaveCount(0);
});

for (const local of [true, false]) {
  test('password gate hides cached decorations until verified (' + (local ? 'local' : 'WebSocket') + ')', async ({ page, context }, testInfo) => {
    await importRoleFile(page, await writeRoleFixture(testInfo, 'protected', makeEditorSmokeRole(1)), 1);
    const url = await createWsRoom(page, { password: 'private-room', local });
    const guest = await context.newPage();
    const locked = async () => {
      await expect(guest.getByTestId('collab-password-form')).toBeVisible();
      await expect.poll(() => visibleLayerIds(guest)).toEqual(['head']);
      await expect(guest.getByTestId('layer-row-e2e-deco-1')).toHaveCount(0);
    };
    if (!local) {
      const forged = new URL(url);
      forged.searchParams.set('transport', 'local');
      await guest.goto(forged.toString());
      await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-error/);
      await expect.poll(() => visibleLayerIds(guest)).toEqual(['head']);
      await guest.route('**/collab/rooms/*/info', route => route.fulfill({ status: 503 }));
    }
    await guest.goto(url);
    await locked();
    await guest.keyboard.press('Escape');
    await expect(guest.getByTestId('collab-open-button')).toBeVisible();
    await guest.getByTestId('collab-open-button').click();
    await guest.getByTestId('collab-tab-join').click();
    await guest.getByTestId('collab-join-input').fill(url);
    await guest.getByTestId('collab-join-password-input').fill('wrong-password');
    await guest.getByTestId('collab-join-submit').click();
    await locked();
    await expect(guest.getByTestId('collab-error-message')).toBeVisible();
    await guest.getByTestId('collab-unlock-password-input').fill('private-room');
    await guest.getByTestId('collab-unlock-submit').click();
    await expect.poll(() => visibleLayerIds(guest)).toEqual(['e2e-deco-1', 'head']);
    await guest.reload();
    await locked();
  });
}

test('25. legacy capability fallback and no live frames before password verification', async ({ page, context }, info) => {
  const { b } = await pair(page, info, false, true);
  await preview(page, 17);
  await expect.poll(() => xAt(b)).toBe(17);
  expect(await page.evaluate(() => (window as Probe).engine?.awareness.getLocalState()?.dragPreview.dx)).toBe(17);
  await preview(page, null);
  await expect.poll(() => xAt(b)).toBe(0);
  await page.getByTestId('collab-leave-button').click();
  const url = await createWsRoom(page, { password: 'secret' });
  const guest = await context.newPage();
  const frames: number[] = [];
  guest.on('websocket', ws =>
    ws.on('framereceived', ({ payload }) => {
      if (Buffer.isBuffer(payload)) frames.push(payload[0]);
    })
  );
  await guest.goto(url);
  await expect(guest.getByTestId('collab-password-form')).toBeVisible();
  await preview(page, 27);
  await page.waitForTimeout(120);
  expect(frames.filter(type => type !== 2)).toEqual([]);
  await expect(guest.getByTestId('layer-row-e2e-deco-1')).toHaveCount(0);
});

for (const scenario of ['open socket', 'room info', 'protected room info'] as const) {
  test(`a guest recovers from a stalled ${scenario} during room join`, async ({ page, context }, info) => {
    test.setTimeout(110_000);
    const password = scenario === 'protected room info' ? 'join-fixture-password' : undefined;
    await importRoleFile(page, await writeRoleFixture(info, 'silent-join', makeEditorSmokeRole(2)), 2);
    const url = await createWsRoom(page, { password });
    const guest = await context.newPage();
    let requests = 0;
    let sockets = 0;
    if (scenario === 'open socket') {
      await guest.routeWebSocket(isCollabSocketUrl, socket => {
        if (++sockets > 1) socket.connectToServer();
      });
    } else {
      await guest.route(
        url => /^\/api\/collab\/rooms\/[^/]+\/info$/.test(url.pathname),
        () => {
          requests++;
        }
      );
    }
    try {
      await guest.goto(url);
      if (password) {
        await expect(guest.getByTestId('collab-password-form')).toBeVisible({ timeout: 15_000 });
        await expect(guest.getByTestId('layer-row-e2e-deco-1')).toHaveCount(0);
        await guest.getByTestId('collab-unlock-password-input').fill(password);
        await guest.getByTestId('collab-unlock-submit').click();
      }
      await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 60_000 });
      if (scenario === 'open socket') expect(sockets).toBe(2);
      else expect(requests).toBe(1);
      await expect(guest.getByTestId('layer-row-e2e-deco-1')).toBeVisible();
    } finally {
      await guest.close();
    }
  });
}

for (const action of ['import', 'merge'] as const) {
  test('delayed ' + action + ' cannot write into a different room', async ({ page, context }, info) => {
    const source = await writeRoleFixture(info, 'slow-file', makeEditorSmokeRole(6));
    const host = await context.newPage();
    await host.goto('/');
    await importRoleFile(host, await writeRoleFixture(info, 'target-room', makeEditorSmokeRole(3)), 3);
    const targetRoom = await createWsRoom(host);
    const expected = await visibleLayerIds(host);
    await page.goto('/');
    await importRoleFile(page, await writeRoleFixture(info, 'source-room', makeEditorSmokeRole(1)), 1);
    await createWsRoom(page);
    await page.evaluate(() => {
      const original = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = async function () {
        if (this.name.includes('slow-file'))
          await new Promise<void>(resolve => {
            File.prototype.arrayBuffer = original;
            Object.assign(window, { releaseFileRead: resolve });
          });
        return original.call(this);
      };
    });
    await page.getByTestId(action + '-file-input').setInputFiles(source);
    await expect.poll(() => page.evaluate(() => typeof (window as unknown as { releaseFileRead?: () => void }).releaseFileRead)).toBe('function');
    await page.getByTestId('collab-leave-button').click();
    await page.getByTestId('collab-open-button').click();
    await page.getByTestId('collab-tab-join').click();
    await page.getByTestId('collab-join-input').fill(targetRoom);
    await page.getByTestId('collab-join-submit').click();
    await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
    const dialog = page.getByTestId('collab-dialog');
    if (await dialog.isVisible()) await dialog.locator('.modal-close').click();
    await expect.poll(() => visibleLayerIds(page)).toEqual(expected);
    await page.evaluate(() => (window as unknown as { releaseFileRead: () => void }).releaseFileRead());
    await expect(page.locator('.status-pill')).toContainText(/(slow-file|取消)/);
    expect(await visibleLayerIds(page)).toEqual(expected);
    expect(await visibleLayerIds(host)).toEqual(expected);
    await expect(page.getByTestId('undo-button')).toBeDisabled();
    // A new file action in the intended room is still functional.
    await page.getByTestId(action + '-file-input').setInputFiles(source);
    await expect.poll(() => visibleLayerIds(host)).toHaveLength(action === 'import' ? 7 : 10);
    await expect(page.getByTestId('undo-button')).toBeEnabled();
    await page.getByTestId('undo-button').click();
    await expect.poll(() => visibleLayerIds(host)).toEqual(expected);
  });
}
