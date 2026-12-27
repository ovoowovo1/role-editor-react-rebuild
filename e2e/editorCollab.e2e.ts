import { HEAD_LAYER_ID } from '../src/constants/layers';
import * as Y from 'yjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { decodeMotion, type Motion } from '../src/lib/collab/livePresence';
import { COMPACT_PLACEMENT_PROTOCOL } from '../src/lib/collab/placementRoomProtocol';
import type { DecorationLayer, RoleDocument } from '../src/types/role';
import { startCollabTestServer, type CollabTestServerHandle } from './collabTestServer';
import {
  downloadJsonExport,
  expectNoPageErrors,
  findDecoEntry,
  firstGroupId,
  importRoleFile,
  makeEditorSmokeRole,
  readLegacyPayload,
  visibleLayerIds,
  watchPageErrors,
  writeRoleFixture
} from './editorSmoke.helpers';

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZckcAAAAASUVORK5CYII=',
  'base64'
);

let collabServer: CollabTestServerHandle;

function isCollabSocketUrl(url: URL): boolean {
  return /^\/api\/collab\/rooms\/[^/]+\/ws$/.test(url.pathname);
}

test.describe.configure({ mode: 'default' });

test.beforeAll(async () => {
  collabServer = await startCollabTestServer(8787);
});

test.afterAll(async () => {
  await collabServer?.close();
});

test.afterEach(() => {
  collabServer?.setAcceptingWs(true);
});

async function createWsRoom(
  page: Page,
  options: { nickname?: string; password?: string; local?: boolean; largeRoom?: boolean } = {}
): Promise<string> {
  await expect(page.getByTestId('collab-open-button')).toBeVisible();
  await page.getByTestId('collab-open-button').click();
  await expect(page.locator('dialog.collab-dialog:modal')).toBeVisible({ timeout: 20_000 });
  if (options.nickname) {
    await page.getByTestId('collab-dialog-nickname').fill(options.nickname);
  }
  if (options.password) {
    await page.getByTestId('collab-create-password-input').fill(options.password);
  }
  if (options.local) {
    await page.getByTestId('collab-local-mode-checkbox').check();
  }
  const start = Date.now();
  let syncRequests = 0;
  if (options.largeRoom) {
    const mark = (phase: string) => console.log(`Room setup +${Date.now() - start}ms ${phase}`);
    page.on('response', response => {
      if (response.url().endsWith('/collab/rooms')) mark(`HTTP ${response.status()}`);
    });
    page.on('websocket', socket => {
      if (!isCollabSocketUrl(new URL(socket.url()))) return;
      mark('WebSocket');
      socket.on('framesent', ({ payload }) => {
        if (typeof payload !== 'string' && payload[0] === 0 && payload[1] === 0) syncRequests++;
      });
      socket.on('framereceived', function receive({ payload }: { payload: string | Buffer }) {
        if (typeof payload === 'string') return;
        if (payload[0] === 2 && payload.subarray(1).toString().includes('"auth-ok"')) mark('auth-ok');
        if (payload[0] === 0 && payload[1] === 1) {
          mark('sync step 2 received');
          socket.off('framereceived', receive);
        }
      });
    });
  }
  await page.getByTestId('collab-create-submit').click();
  await expect(page.getByTestId('collab-connected-summary')).toBeVisible(options.largeRoom ? { timeout: 15_000 } : {});
  const shareUrl = await page.getByTestId('collab-share-url-input').inputValue();
  if (options.largeRoom) {
    await expect.poll(() => syncRequests).toBe(1);
    console.log(`Room setup +${Date.now() - start}ms share URL available`);
  }
  await page.getByTestId('collab-dialog').locator('.modal-close').click();
  await expect(page.getByTestId('collab-dialog')).toBeHidden();
  return shareUrl;
}

async function pointerDrag(
  page: Page,
  source: Locator,
  target: Locator,
  targetVerticalRatio = 0.2
): Promise<void> {
  const sourceBox = await source.boundingBox();
  const targetBox = await target.boundingBox();
  if (!sourceBox || !targetBox) throw new Error('Expected both drag source and target to be visible.');
  await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    targetBox.x + targetBox.width / 2,
    targetBox.y + targetBox.height * targetVerticalRatio,
    { steps: 6 }
  );
  await page.mouse.up();
}

test('1. real WebSocket room: PBKDF2 password gate, sync, network outage offline edits, and auto-reconnect merge', async ({
  page,
  context
}) => {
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
  collabServer.setAcceptingWs(false);
  collabServer.dropAllSockets();
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-reconnecting/);
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-reconnecting/);

  // Both peers edit offline independently
  await page.locator('.choice-block').nth(2).click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(4);
  const offlineAddedByA = (await visibleLayerIds(page)).find((id) => !initialOrder.includes(id))!;

  await pageB.locator('.choice-block').nth(3).click();
  await expect.poll(() => visibleLayerIds(pageB)).toHaveLength(4);
  const offlineAddedByB = (await visibleLayerIds(pageB)).find((id) => !initialOrder.includes(id))!;

  // Restore server -> both auto-reconnect and merge both offline edits deterministically!
  collabServer.setAcceptingWs(true);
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

  const isExpectedWsOutage = (msg: string) =>
    msg.includes('Unexpected response code: 503') && msg.includes('/api/collab/rooms/');
  expect(monitorA.errors.filter((msg) => !isExpectedWsOutage(msg))).toEqual([]);
  // Page B intentionally triggered one 401 when testing wrong password rejection.
  expect(monitorB.errors.filter((msg) => !msg.includes('401') && !isExpectedWsOutage(msg))).toEqual([]);
});

test('2. HEAD & layer drag reorder sync, concurrent field-level merge, and delete-while-selected safety', async ({
  page,
  context
}, testInfo) => {
  const monitorA = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'collab-reorder-source', makeEditorSmokeRole(3));
  await importRoleFile(page, fixture, 3);
  const shareUrl = await createWsRoom(page, { nickname: 'Alice' });

  const pageB = await context.newPage();
  const monitorB = watchPageErrors(pageB);
  await pageB.goto(shareUrl);
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect.poll(() => visibleLayerIds(pageB)).toEqual(['e2e-deco-1', 'e2e-deco-2', 'e2e-deco-3', 'head']);

  // Page A drags HEAD above e2e-deco-2 -> Page B immediately gets identical layerOrder
  await pointerDrag(
    page,
    page.getByTestId('layer-drag-head'),
    page.getByTestId('layer-row-e2e-deco-2'),
    0.15
  );
  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-1', 'head', 'e2e-deco-2', 'e2e-deco-3']);
  await expect.poll(() => visibleLayerIds(pageB)).toEqual(['e2e-deco-1', 'head', 'e2e-deco-2', 'e2e-deco-3']);

  // Concurrent field-level merge on e2e-deco-1: A nudges position (ArrowRight), B toggles visibility
  await page.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await expect(page.getByTestId('layer-row-e2e-deco-1')).toHaveClass(/selected/);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await pageB.getByTestId('layer-visibility-e2e-deco-1').click();

  // Both A's nudge AND B's visibility toggle converge on both pages
  await expect(page.getByTestId('layer-row-e2e-deco-1')).toHaveClass(/muted/);
  await expect(pageB.getByTestId('layer-row-e2e-deco-1')).toHaveClass(/muted/);

  // Re-show e2e-deco-1 on B so legacy export includes it, then verify A's x nudge survived on B!
  await pageB.getByTestId('layer-visibility-e2e-deco-1').click();
  await expect(page.getByTestId('layer-row-e2e-deco-1')).not.toHaveClass(/muted/);
  const exportPath = await downloadJsonExport(pageB, testInfo, 'collab-field-merge.json');
  const payload = await readLegacyPayload(exportPath);
  const topDeco = payload.data.cr.deco[payload.data.cr.deco.length - 1];
  expect(topDeco.x).toBeGreaterThan(0);

  // Delete-while-selected safety: A selects e2e-deco-3, B deletes it -> A removes cleanly without errors
  await page.getByTestId('layer-row-e2e-deco-3').locator('.layer-badge').click();
  await expect(page.getByTestId('layer-row-e2e-deco-3')).toHaveClass(/selected/);
  await pageB.getByTestId('layer-delete-e2e-deco-3').click();

  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-1', 'head', 'e2e-deco-2']);
  await expect.poll(() => visibleLayerIds(pageB)).toEqual(['e2e-deco-1', 'head', 'e2e-deco-2']);

  const isExpectedWsOutage = (msg: string) =>
    msg.includes('Unexpected response code: 503') && msg.includes('/api/collab/rooms/');
  expect(monitorA.errors.filter((msg) => !isExpectedWsOutage(msg))).toEqual([]);
  // Page B intentionally triggered one 401 when testing wrong password rejection.
  expect(monitorB.errors.filter((msg) => !msg.includes('401') && !isExpectedWsOutage(msg))).toEqual([]);
});

test('3. groups create/rename/ungroup sync while collapsedGroupIds stays strictly local', async ({
  page,
  context
}, testInfo) => {
  const monitorA = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'collab-groups-source', makeEditorSmokeRole(3));
  await importRoleFile(page, fixture, 3);
  const shareUrl = await createWsRoom(page, { nickname: 'Alice' });

  const pageB = await context.newPage();
  const monitorB = watchPageErrors(pageB);
  await pageB.goto(shareUrl);
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect.poll(() => visibleLayerIds(pageB)).toHaveLength(4);

  // Page A groups e2e-deco-1 + e2e-deco-2
  await page.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await page.getByTestId('layer-row-e2e-deco-2').locator('.layer-badge').click({ modifiers: ['ControlOrMeta'] });
  await page.getByTestId('group-selected-button').click();

  await expect(page.locator('[data-testid^="group-row-"]')).toHaveCount(1);
  await expect(pageB.locator('[data-testid^="group-row-"]')).toHaveCount(1);
  const groupId = await firstGroupId(page);

  // Local-only collapse isolation: Page A collapses -> A hides children, Page B stays expanded!
  await page.getByTestId(`group-toggle-${groupId}`).click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-3', 'head']);
  await expect.poll(() => visibleLayerIds(pageB)).toEqual(['e2e-deco-1', 'e2e-deco-2', 'e2e-deco-3', 'head']);

  // Page B renames the group -> Page A sees updated name immediately
  await pageB.getByTestId(`group-edit-${groupId}`).click();
  await pageB.getByTestId(`group-name-input-${groupId}`).fill('Shared Armor');
  await pageB.getByTestId(`group-name-input-${groupId}`).press('Enter');
  await expect(page.getByTestId(`group-row-${groupId}`)).toContainText('Shared Armor');

  // Page B ungroups -> disappears on both Page A and Page B
  await pageB.getByTestId(`group-ungroup-${groupId}`).click();
  await expect(page.locator('[data-testid^="group-row-"]')).toHaveCount(0);
  await expect(pageB.locator('[data-testid^="group-row-"]')).toHaveCount(0);
  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-1', 'e2e-deco-2', 'e2e-deco-3', 'head']);

  const isExpectedWsOutage = (msg: string) =>
    msg.includes('Unexpected response code: 503') && msg.includes('/api/collab/rooms/');
  expect(monitorA.errors.filter((msg) => !isExpectedWsOutage(msg))).toEqual([]);
  // Page B intentionally triggered one 401 when testing wrong password rejection.
  expect(monitorB.errors.filter((msg) => !msg.includes('401') && !isExpectedWsOutage(msg))).toEqual([]);
});

test('offline drop into a concurrently removed group keeps every layer through reconnect and reload', async ({ page, context }, info) => {
  const guest = await context.newPage();
  const peers = [page, guest];
  const role = makeEditorSmokeRole(3, { grouped: true });
  await importRoleFile(page, await writeRoleFixture(info, 'offline-drop-removed-group', role), 3);
  const groupId = await firstGroupId(page);
  const url = await createWsRoom(page);
  await guest.goto(url);
  for (const p of peers) {
    await expect(p.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
    await expect(p.getByTestId('group-row-' + groupId)).toBeVisible();
  }

  collabServer.setAcceptingWs(false);
  collabServer.dropAllSockets();
  for (const p of peers) await expect(p.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);

  await page.getByTestId('group-ungroup-' + groupId).click();
  await expect(page.getByTestId('group-row-' + groupId)).toHaveCount(0);
  await pointerDrag(guest, guest.getByTestId('layer-drag-e2e-deco-3'), guest.getByTestId('group-row-' + groupId), 0.5);
  await expect(guest.getByTestId('layer-row-e2e-deco-3')).toHaveClass(/group-child/);

  collabServer.setAcceptingWs(true);
  const assertLayers = async (p: Page) => {
    await expect(p.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
    await expect(p.locator('[data-testid^="group-row-"]')).toHaveCount(0);
    await expect.poll(async () => [...await visibleLayerIds(p)].sort())
      .toEqual(['e2e-deco-1', 'e2e-deco-2', 'e2e-deco-3', 'head']);
  };
  await Promise.all(peers.map(assertLayers));
  const mergedOrder = await visibleLayerIds(guest);
  await expect.poll(() => visibleLayerIds(page)).toEqual(mergedOrder);
  await guest.reload();
  await assertLayers(guest);
  await expect.poll(() => visibleLayerIds(guest)).toEqual(mergedOrder);
});

test('offline overlapping groups keep one parent through ungroup, undo, redo and reload', async ({ page, context }, info) => {
  const guest = await context.newPage();
  const peers = [page, guest];
  await Promise.all(peers.map(p => observeStage(p)));
  await importRoleFile(page, await writeRoleFixture(info, 'overlapping-groups', makeEditorSmokeRole(5)), 5);
  const url = await createWsRoom(page);
  await guest.goto(url);
  await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 15_000 });
  await expect.poll(() => visibleLayerIds(guest), { timeout: 15_000 }).toHaveLength(6);
  const owners = (p: Page) => p.evaluate(() => (window as Probe).engine.committedRole().groups
    .filter(group => group.members.some(member => member.id === 'e2e-deco-5'))
    .map(group => group.id));
  const createGroup = async (p: Page, ids: number[]) => {
    for (const [i, id] of ids.entries()) {
      await p.getByTestId('layer-row-e2e-deco-' + id).locator('.layer-badge')
        .click({ modifiers: i ? ['ControlOrMeta'] : [] });
    }
    await p.getByTestId('group-selected-button').click();
    return firstGroupId(p);
  };
  collabServer.setAcceptingWs(false);
  collabServer.dropAllSockets();
  for (const p of peers) await expect(p.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
  const ids = await Promise.all([createGroup(page, [1, 2, 5]), createGroup(guest, [3, 4, 5])]);
  const winner = ids.sort()[0];
  collabServer.setAcceptingWs(true);
  for (const p of peers) {
    await expect(p.locator('[data-testid^="group-row-"]')).toHaveCount(2, { timeout: 15_000 });
    await expect.poll(() => owners(p)).toEqual([winner]);
  }
  await guest.getByTestId('group-ungroup-' + winner).click();
  for (const p of peers) await expect.poll(() => owners(p)).toEqual([]);
  await guest.keyboard.press('Control+z');
  for (const p of peers) await expect.poll(() => owners(p)).toEqual([winner]);
  await guest.keyboard.press('Control+Shift+z');
  for (const p of peers) await expect.poll(() => owners(p)).toEqual([]);
  await page.reload();
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect(page.locator('[data-testid^="group-row-"]')).toHaveCount(1);
  expect(await owners(page)).toEqual([]);
});

for (const [dissolved, recreate, dropDestination] of [
  [false, false, false], [true, false, false], [false, true, false], [false, true, true]
]) {
  test(`undoing an older group move does not take a layer back from a peer (source dissolved: ${dissolved}, recreated: ${recreate}, destination deleted: ${dropDestination})`, async ({ page, context }, info) => {
    test.setTimeout(90_000);
    const role = makeEditorSmokeRole(7);
    const id = 'e2e-deco-1';
    role.groups = ['a', 'b', 'c'].map((groupId, i) => ({
      id: groupId,
      name: 'Group ' + groupId,
      visible: true,
      members: [
        ...(i === 0 ? [{ type: 'layer' as const, id }] : []),
        ...role.decorations.slice(i * 2 + 1, i === 0 && dissolved ? 2 : i * 2 + 3).map(layer => ({ type: 'layer' as const, id: layer.id }))
      ]
    }));
    const peer = await context.newPage();
    const remover = dropDestination ? await context.newPage() : undefined;
    const pages = remover ? [page, peer, remover] : [page, peer];
    for (const p of pages) {
      await p.setViewportSize({ width: 1280, height: 1120 });
      await observeStage(p);
    }
    await importRoleFile(page, await writeRoleFixture(info, 'undo-superseded-membership', role), 7);
    const room = await createWsRoom(page);
    for (const p of pages.slice(1)) await p.goto(room);
    const expectOwner = async (p: Page, owner: string | null, online = true) => {
      await expect(p.getByTestId('collab-status-chip')).toHaveClass(
        online ? /collab-status-connected/ : /reconnecting/, { timeout: 15_000 });
      await expect.poll(() => p.evaluate(id => (window as Probe).engine?.committedRole().groups
        .filter(group => group.members.some(member => member.type === 'layer' && member.id === id))
        .map(group => group.id), id)).toEqual(owner ? [owner] : []);
      await expect(p.getByTestId('layer-row-' + id)).toHaveCount(1);
    };
    for (const p of pages) await expectOwner(p, 'a');

    await pointerDrag(page, page.getByTestId('layer-drag-' + id), page.getByTestId('group-row-b'), 0.5);
    for (const p of pages) {
      await expectOwner(p, 'b');
      await expect(p.getByTestId('group-row-a')).toHaveCount(dissolved ? 0 : 1);
    }
    collabServer.setAcceptingWs(false);
    collabServer.dropAllSockets();
    for (const p of pages) await expectOwner(p, 'b', false);
    if (recreate) {
      // Reuse an imported ID through the production editor session, while
      // both browsers still have independent offline histories.
      expect(await peer.evaluate(layerId => {
        const { engine } = window as Probe;
        const before = engine.committedRole();
        const groups = before.groups.map(group => ({
          ...group, members: group.members.filter(member => member.type !== 'layer' || member.id !== layerId)
        }));
        engine.applyLocalDiff(before, {
          ...before, groups,
          decorations: before.decorations.filter(layer => layer.id !== layerId),
          layerOrder: before.layerOrder.filter(current => current !== layerId)
        });
        const removed = engine.committedRole();
        engine.applyLocalDiff(removed, {
          ...before,
          decorations: before.decorations.map(layer => layer.id === layerId ? { ...layer, x: 99 } : layer),
          groups: groups.map(group => group.id === 'c'
            ? { ...group, members: [...group.members, { type: 'layer', id: layerId }] } : group)
        });
        return engine.committedRole().decorations.find(layer => layer.id === layerId)?.x;
      }, id)).toBe(99);
    } else {
      await pointerDrag(peer, peer.getByTestId('layer-drag-' + id), peer.getByTestId('group-row-c'), 0.5);
    }
    await expectOwner(peer, 'c', false);
    if (remover) {
      await remover.getByTestId('group-ungroup-c').click();
      await expect(remover.getByTestId('group-row-c')).toHaveCount(0);
    }

    await page.getByTestId('undo-button').click();
    await expect(page.getByTestId('undo-button')).toBeDisabled();
    await expectOwner(page, 'a', false);
    collabServer.setAcceptingWs(true);
    const finalOwner = dropDestination ? null : 'c';
    for (const p of pages) await expectOwner(p, finalOwner);
    await page.keyboard.press('ControlOrMeta+Shift+z');
    for (const p of pages) await expectOwner(p, finalOwner);

    const fresh = await context.browser()!.newPage();
    try {
      await observeStage(fresh);
      await fresh.goto(room);
      await expectOwner(fresh, finalOwner);
      if (recreate) {
        for (const p of [...pages, fresh]) {
          await expect.poll(() => p.evaluate(layerId => (window as Probe).engine.committedRole()
            .decorations.find(layer => layer.id === layerId)?.x, id)).toBe(99);
          if (dropDestination) await expect(p.getByTestId('group-row-c')).toHaveCount(0);
        }
      }
    } finally {
      await fresh.close();
    }
  });
}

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

test('offline imports select a single complete role through undo, redo and a fresh join', async ({ page, context }, info) => {
  const { b, url } = await pair(page, info);
  const peers = [page, b];
  const ids = ['left-import', 'right-import'];
  const files = await Promise.all(ids.map(id => {
    const role = makeEditorSmokeRole(1);
    role.decorations[0].id = id;
    return writeRoleFixture(info, id, role);
  }));
  collabServer.setAcceptingWs(false);
  collabServer.dropAllSockets();
  await Promise.all(peers.map(async (peer, index) => {
    await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
    await peer.getByTestId('import-file-input').setInputFiles(files[index]);
    await expect.poll(() => visibleLayerIds(peer)).toEqual([ids[index], 'head']);
  }));
  collabServer.setAcceptingWs(true);
  for (const peer of peers) {
    await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 15_000 });
  }
  await expect.poll(async () => JSON.stringify(await visibleLayerIds(page)) === JSON.stringify(await visibleLayerIds(b))).toBe(true);
  const merged = await visibleLayerIds(page);
  const winner = ids.indexOf(merged[0]);
  expect(winner).toBeGreaterThanOrEqual(0);
  expect(merged).toEqual([ids[winner], 'head']);
  await peers[winner].getByTestId('undo-button').click();
  for (const peer of peers) await expect.poll(() => visibleLayerIds(peer)).toEqual([ids[1 - winner], 'head']);
  await peers[winner].keyboard.press('Control+Shift+z');
  for (const peer of peers) await expect.poll(() => visibleLayerIds(peer)).toEqual(merged);
  const fresh = await context.browser()!.newPage();
  try {
    await fresh.goto(url);
    await expect.poll(() => visibleLayerIds(fresh)).toEqual(merged);
  } finally {
    await fresh.close();
  }
});

test('a full offline import survives reload before reauth and reaches a fresh peer', async ({ page, context }, info) => {
  test.setTimeout(80_000);
  await importRoleFile(page, await writeRoleFixture(info, 'before-offline-import', makeEditorSmokeRole(1)), 1);
  const url = await createWsRoom(page);
  const b = await context.newPage();
  await b.goto(url);
  await expect(b.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 20_000 });
  const previous = ['e2e-deco-1', 'head'];
  await expect.poll(() => visibleLayerIds(b)).toEqual(previous);

  const imported = makeEditorSmokeRole(2, { grouped: true });
  imported.decorations[0].id = 'recovered-a';
  imported.decorations[1].id = 'recovered-b';
  imported.groups = [{ id: 'offline-import-group', name: 'Recovered group', visible: true,
    members: imported.decorations.map(layer => ({ type: 'layer', id: layer.id })) }];
  const file = await writeRoleFixture(info, 'offline-import-before-reload', imported);
  const recovered = ['recovered-a', 'recovered-b', 'head'];
  const expectImported = async (p: Page) => {
    await expect.poll(() => visibleLayerIds(p)).toEqual(recovered);
    await expect(p.getByTestId('group-row-offline-import-group').locator('strong')).toHaveText('Recovered group');
  };

  collabServer.setAcceptingWs(false);
  collabServer.dropAllSockets();
  for (const p of [page, b]) await expect(p.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
  // Keep the IndexedDB write pending so this reload must use the same-tab checkpoint.
  await page.evaluate(() => {
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (name, version) => name === 'tw-role-editor-collab-v1'
      ? {} as IDBOpenDBRequest : open(name, version);
  });
  await page.getByTestId('import-file-input').setInputFiles(file);
  await expectImported(page);
  await expect.poll(() => visibleLayerIds(b)).toEqual(previous);

  await page.reload();
  await expect.poll(() => page.evaluate(() =>
    Object.keys(sessionStorage).some(key => key.startsWith('tw-collab-pending:')))).toBe(true);
  // A WebSocket room must reauthenticate before displaying its cached role.
  await expect(page.getByTestId('group-row-offline-import-group')).toHaveCount(0);
  collabServer.setAcceptingWs(true);

  for (const p of [page, b]) {
    await expect(p.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 20_000 });
    await expectImported(p);
  }
  const fresh = await context.browser()!.newPage();
  try {
    await fresh.goto(url);
    await expect(fresh.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 20_000 });
    await expectImported(fresh);
  } finally {
    await fresh.close();
  }
  await expect.poll(() => page.evaluate(() =>
    Object.keys(sessionStorage).some(key => key.startsWith('tw-collab-pending:')))).toBe(false);
});

test('4. camp, gender, body parts, and in-room role file import sync atomically across peers', async ({
  page,
  context
}, testInfo) => {
  const monitorA = watchPageErrors(page);
  await page.goto('/');
  const shareUrl = await createWsRoom(page, { nickname: 'Alice' });

  const pageB = await context.newPage();
  const monitorB = watchPageErrors(pageB);
  await pageB.goto(shareUrl);
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);

  // Camp & gender change on Page A -> syncs to Page B
  const campA = page.locator('.menu-selects select').nth(0);
  const genderA = page.locator('.menu-selects select').nth(1);
  const campB = pageB.locator('.menu-selects select').nth(0);
  const genderB = pageB.locator('.menu-selects select').nth(1);

  await campA.selectOption('royal');
  await genderA.selectOption('female');
  await expect(campB).toHaveValue('royal');
  await expect(genderB).toHaveValue('female');

  // Body part change (Head tab) on Page A -> syncs to Page B
  await page.locator('[data-tab-mode="head"]').click();
  await page.locator('.choice-block').nth(1).click();
  const exportA = await downloadJsonExport(page, testInfo, 'collab-part-a.json');
  const exportB = await downloadJsonExport(pageB, testInfo, 'collab-part-b.json');
  const payloadA = await readLegacyPayload(exportA);
  const payloadB = await readLegacyPayload(exportB);
  expect(payloadB.data.cr.head.f).toBe(payloadA.data.cr.head.f);

  // Full role import while inside room -> atomically replaces document on Page B
  const importedFixture = await writeRoleFixture(testInfo, 'collab-import-role', {
    ...makeEditorSmokeRole(2),
    camp: 'third',
    gender: 'male'
  });
  await page.getByTestId('import-file-input').setInputFiles(importedFixture);
  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-1', 'e2e-deco-2', 'head']);
  await expect.poll(() => visibleLayerIds(pageB)).toEqual(['e2e-deco-1', 'e2e-deco-2', 'head']);
  await expect(campB).toHaveValue('third');
  await expect(genderB).toHaveValue('male');

  const isExpectedWsOutage = (msg: string) =>
    msg.includes('Unexpected response code: 503') && msg.includes('/api/collab/rooms/');
  expect(monitorA.errors.filter((msg) => !isExpectedWsOutage(msg))).toEqual([]);
  // Page B intentionally triggered one 401 when testing wrong password rejection.
  expect(monitorB.errors.filter((msg) => !msg.includes('401') && !isExpectedWsOutage(msg))).toEqual([]);
});

test('5. per-user Undo & Redo isolation interleaved with local Reference Image history', async ({
  page,
  context
}) => {
  const monitorA = watchPageErrors(page);
  await page.goto('/');
  const shareUrl = await createWsRoom(page, { nickname: 'Alice' });

  const pageB = await context.newPage();
  const monitorB = watchPageErrors(pageB);
  await pageB.goto(shareUrl);
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);

  // Step 1: Page A adds decoA
  await page.locator('.choice-block').nth(0).click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(2);
  await expect.poll(() => visibleLayerIds(pageB)).toHaveLength(2);
  const decoA = (await visibleLayerIds(page)).find((id) => id !== 'head')!;

  // Step 2: Page A uploads a local-only Reference Image
  await page.locator('[data-tab-mode="extra"]').click();
  await page.getByTestId('extra-entry-reference-image-button').click();
  await page.locator('#extra-panel-reference-image input[type="file"]').setInputFiles({
    name: 'collab-ref.png',
    mimeType: 'image/png',
    buffer: ONE_PIXEL_PNG
  });
  await expect(page.getByTestId('extra-add-reference-image-button')).toBeEnabled();
  await page.getByTestId('extra-add-reference-image-button').click();
  await expect(page.locator('[data-testid^="reference-image-row-"]')).toHaveCount(1);
  // Reference images stay strictly local (Page B must NOT see them)
  await expect(pageB.locator('[data-testid^="reference-image-row-"]')).toHaveCount(0);

  // Step 3: Page B adds decoB concurrently
  await pageB.locator('.choice-block').nth(1).click();
  await expect.poll(() => visibleLayerIds(pageB)).toHaveLength(3);
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(3);
  const decoB = (await visibleLayerIds(page)).find((id) => id !== 'head' && id !== decoA)!;

  // Page A Undo #1 -> reverts local Reference Image only
  await page.getByTestId('undo-button').click();
  await expect(page.locator('[data-testid^="reference-image-row-"]')).toHaveCount(0);
  await expect.poll(() => visibleLayerIds(page)).toContain(decoA);
  await expect.poll(() => visibleLayerIds(page)).toContain(decoB);

  // Page A Undo #2 -> reverts ONLY decoA on both pages; decoB remains intact on both!
  await page.getByTestId('undo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toEqual([decoB, 'head']);
  await expect.poll(() => visibleLayerIds(pageB)).toEqual([decoB, 'head']);

  // Page A Redo #1 -> restores decoA on both pages while keeping decoB!
  await page.getByTestId('redo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(3);
  await expect.poll(() => visibleLayerIds(pageB)).toHaveLength(3);
  expect(await visibleLayerIds(pageB)).toContain(decoA);
  expect(await visibleLayerIds(pageB)).toContain(decoB);

  // Page A Redo #2 -> restores Page A's local Reference Image
  await page.getByTestId('redo-button').click();
  await expect(page.locator('[data-testid^="reference-image-row-"]')).toHaveCount(1);
  await expect(pageB.locator('[data-testid^="reference-image-row-"]')).toHaveCount(0);

  const isExpectedWsOutage = (msg: string) =>
    msg.includes('Unexpected response code: 503') && msg.includes('/api/collab/rooms/');
  expect(monitorA.errors.filter((msg) => !isExpectedWsOutage(msg))).toEqual([]);
  // Page B intentionally triggered one 401 when testing wrong password rejection.
  expect(monitorB.errors.filter((msg) => !msg.includes('401') && !isExpectedWsOutage(msg))).toEqual([]);
});

test('6. full Presence lifecycle: nickname/color edit, live canvas cursor broadcast/clear, leave & hard tab close cleanup', async ({
  page,
  context
}, testInfo) => {
  const monitorA = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'collab-presence-source', makeEditorSmokeRole(2));
  await importRoleFile(page, fixture, 2);
  const shareUrl = await createWsRoom(page, { nickname: 'Alice' });

  const pageB = await context.newPage();
  const monitorB = watchPageErrors(pageB);
  await pageB.goto(shareUrl);
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect(page.locator('[data-testid^="collab-remote-peer-"]')).toHaveCount(1);

  // Page B selects e2e-deco-1 -> Page A sees colored peer badge on that row
  await pageB.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await expect(page.getByTestId('layer-peer-badge-e2e-deco-1')).toBeVisible();

  // Page B edits nickname to 'BobPro' and picks a color -> Page A updates live
  await pageB.getByTestId('collab-self-avatar').click();
  await expect(pageB.getByTestId('collab-profile-popover')).toBeVisible();
  await pageB.getByTestId('collab-nickname-input').fill('BobPro');
  await pageB.getByTestId('collab-profile-popover').locator('.collab-color-swatch').nth(4).click();
  await pageB.getByTestId('collab-profile-popover').locator('button.primary-button').click();
  await expect(page.locator('[data-testid^="collab-remote-peer-"]').first()).toHaveAttribute('title', 'BobPro');
  await expect(page.locator('[data-testid^="collab-remote-peer-"]').first()).toHaveText('BO');

  // Page B moves cursor onto Pixi canvas -> Page A detects active remote cursor; moving off clears it
  const canvasB = pageB.locator('.pixi-host canvas').first();
  await expect(canvasB).toBeVisible();
  const box = (await canvasB.boundingBox())!;
  await pageB.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.getByTestId('collab-toolbar')).toHaveAttribute('data-remote-cursor-count', '1');
  await pageB.mouse.move(4, 4);
  await expect(page.getByTestId('collab-toolbar')).toHaveAttribute('data-remote-cursor-count', '0');

  // Explicit leave clears presence and announces the most recent display name.
  await pageB.getByTestId('collab-leave-button').click();
  await expect(page.getByTestId('collab-departure')).toContainText('BobPro');
  await expect(page.locator('[data-testid^="collab-remote-peer-"]')).toHaveCount(0);
  await expect(page.getByTestId('layer-peer-badge-e2e-deco-1')).toHaveCount(0);

  // Hard tab close (Page C joins, selects e2e-deco-2, then closes tab) -> zero ghost peers/badges!
  const pageC = await context.newPage();
  const monitorC = watchPageErrors(pageC);
  await pageC.goto(shareUrl);
  await expect(pageC.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await pageC.getByTestId('layer-row-e2e-deco-2').locator('.layer-badge').click();
  await expect(page.locator('[data-testid^="collab-remote-peer-"]')).toHaveCount(1);
  await expect(page.getByTestId('layer-peer-badge-e2e-deco-2')).toBeVisible();

  await pageC.close();
  await expect(page.locator('[data-testid^="collab-remote-peer-"]')).toHaveCount(0);
  await expect(page.getByTestId('layer-peer-badge-e2e-deco-2')).toHaveCount(0);

  expectNoPageErrors(monitorA);
  expectNoPageErrors(monitorB);
  expectNoPageErrors(monitorC);
});

test('a returning tab displays edits received while another tab was active', async ({ page, context }) => {
  await page.goto('/');
  const url = await createWsRoom(page);
  const peer = await context.newPage();
  await peer.goto(url);
  await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await peer.bringToFront();
  await peer.locator('.choice-block').first().click();
  await expect.poll(() => visibleLayerIds(peer)).toHaveLength(2);
  const order = await visibleLayerIds(peer);
  await expect.poll(() => visibleLayerIds(page)).toEqual(order);
  await page.bringToFront();
  expect(await visibleLayerIds(page)).toEqual(order);
  await peer.close();
});

test('local recovery is room-scoped and a storage failure does not lose the edit', async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto('/');
  await createWsRoom(page, { local: true });
  await page.evaluate(() => {
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (name, version) => {
      if (name === 'role-editor-local-recovery') {
        indexedDB.open = open;
        throw new DOMException('Unavailable', 'QuotaExceededError');
      }
      return open(name, version);
    };
  });
  await page.locator('.choice-block').first().click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(2);
  await expect(page.getByText(/本機修改紀錄未能保存|Local history could not be saved/)).toBeVisible();
  // No later edit should be required to persist the failed copy.
  await expect.poll(() => page.evaluate(async () => {
    const { readRecovery } = await import('/src/lib/collab/recoveryStore.ts');
    return (await readRecovery('local:' + new URL(location.href).searchParams.get('room'))).length;
  })).toBe(1);
  await page.keyboard.press('ArrowRight');
  await page.getByTestId('collab-recovery').click();
  await expect(page.getByTestId('recover-x-before')).toBeEnabled();
  await page.keyboard.press('Escape');
  await page.getByTestId('collab-leave-button').click();
  await createWsRoom(page, { local: true });
  await page.getByTestId('collab-recovery').click();
  await expect(page.getByText(/尚無本機修改|No local edits yet/)).toBeVisible();
});

test('immediate reload preserves a local room edit before the debounce expires', async ({ page }) => {
  const monitor = watchPageErrors(page);
  await page.goto('/');
  await createWsRoom(page, { nickname: 'FastReload', local: true });
  // Reproduce an IDB open request that is still pending when the page exits.
  await page.evaluate(() => {
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (name, version) => name === 'tw-role-editor-collab-v1'
      ? {} as IDBOpenDBRequest : open(name, version);
  });
  await page.locator('.choice-block').nth(0).click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(2);
  const order = await visibleLayerIds(page);
  await page.reload();
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect.poll(() => visibleLayerIds(page)).toEqual(order);
  await expect.poll(() => page.evaluate(() =>
    Object.keys(sessionStorage).some(key => key.startsWith('tw-collab-pending:')))).toBe(false);
  await page.reload();
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect.poll(() => visibleLayerIds(page)).toEqual(order);
  expectNoPageErrors(monitor);
});

test('7. full page reload restores room state from IndexedDB offline cache with zero peers online', async ({
  page
}) => {
  const monitor = watchPageErrors(page);
  await page.goto('/');

  // Local multi-tab room with NO second tab open: only IndexedDB persists across reload!
  await createWsRoom(page, { nickname: 'SoloCache', local: true });
  await page.locator('.choice-block').nth(0).click();
  await page.locator('.choice-block').nth(1).click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(3);
  const expectedOrder = await visibleLayerIds(page);

  // Wait past the 450ms debounced IndexedDB save window, then reload
  await page.waitForTimeout(700);
  await page.reload();

  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect.poll(() => visibleLayerIds(page)).toEqual(expectedOrder);

  expectNoPageErrors(monitor);
});

for (const stalled of [false, true]) {
  test(`an idle local room persists a pending edit after ${stalled ? 'one stalled IndexedDB write open' : 'two IndexedDB write failures'}`, async ({ page, context }) => {
    await page.goto('/');
    const url = await createWsRoom(page, { nickname: 'CacheRetry', local: true });
    const room = new URL(url).searchParams.get('room')!;
    await page.evaluate(stalled => {
      if (stalled) {
        const open = indexedDB.open.bind(indexedDB);
        let stallOnce = true;
        indexedDB.open = (name, version) => {
          if (name === 'tw-role-editor-collab-v1' && stallOnce) {
            stallOnce = false;
            sessionStorage.setItem('fixture-idb-write-open-stalled', '1');
            return {} as IDBOpenDBRequest;
          }
          return open(name, version);
        };
        return;
      }
      const original = IDBDatabase.prototype.transaction;
      let failures = 2;
      IDBDatabase.prototype.transaction = function (...args) {
        if (this.name === 'tw-role-editor-collab-v1' && args[1] === 'readwrite' && failures > 0) {
          failures -= 1;
          throw new DOMException('Simulated temporary storage error', 'UnknownError');
        }
        return original.apply(this, args);
      };
    }, stalled);
    await page.locator('.choice-block').nth(0).click();
    await expect.poll(() => visibleLayerIds(page)).toHaveLength(2);
    const order = await visibleLayerIds(page);
    if (stalled) {
      // Wait for the first attempted save, not a diagnostic journal read, to consume the stall.
      await expect.poll(() => page.evaluate(() => sessionStorage.getItem('fixture-idb-write-open-stalled'))).toBe('1');
    }

    // Check the journal before closing, reloading or making another edit: those
    // actions could flush the queue and mask the missing idle retry.
    await expect.poll(() => page.evaluate(roomId => new Promise<number>((resolve, reject) => {
      const request = indexedDB.open('tw-role-editor-collab-v1', 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('rooms', 'readonly');
        const count = tx.objectStore('rooms').count(IDBKeyRange.bound([roomId], [roomId, []], true, true));
        tx.oncomplete = () => { db.close(); resolve(count.result); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    }), room), { timeout: stalled ? 14_000 : 7000 }).toBeGreaterThan(0);

    await page.close();
    const restored = await context.newPage();
    await restored.goto(url);
    await expect(restored.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
    await expect.poll(() => visibleLayerIds(restored)).toEqual(order);
  });
}

function makeLargeCollabRole(decoCount: number): RoleDocument {
  const manifestPath = path.resolve(process.cwd(), 'src/generated/gafManifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { decorationGafSymbols?: string[] };
  const codes = manifest.decorationGafSymbols ?? [];
  if (codes.length === 0) throw new Error('Expected decorationGafSymbols in gafManifest.json');

  const decorations: DecorationLayer[] = Array.from({ length: decoCount }, (_, index) => {
    const code = codes[index % codes.length];
    return {
      id: `stress-deco-${index + 1}`,
      code,
      assetId: `deco-${code.replace(/[^a-z0-9_-]/gi, '-')}`,
      name: `Stress Layer ${index + 1}`,
      x: (index % 17) * 2 - 16,
      y: (index % 13) * 2 - 12,
      scaleX: 1,
      scaleY: 1,
      rotation: (index % 9) * 5,
      visible: true,
      opacity: 1
    };
  });

  return {
    schemaVersion: 1,
    name: `Stress Role ${decoCount}`,
    camp: 'royal',
    gender: 'male',
    positionRange: 60,
    parts: { head: '1', hand: '1', foot: '1', cape: '1' },
    partFrames: { head: 1, hand: 1, foot: 1, cape: 1 },
    partScales: { head: 1, hand: 1, foot: 1, cape: 1 },
    layerOrder: [...decorations.map((deco) => deco.id), 'head'],
    headLayer: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, visible: true, opacity: 1 },
    decorations,
    groups: [],
    updatedAt: '2026-01-01T00:00:00.000Z'
  };
}

test('a losing offline edit can be recovered after reload without replacing another field', async ({ page }, info) => {
  test.setTimeout(90_000);
  const { b, url } = await pair(page, info);
  const read = (p: Page) => p.evaluate(() => {
    const layer = (window as Probe).engine.committedRole().decorations[0];
    return [layer.x, layer.y];
  });
  const connected = (p: Page) => expect(p.getByTestId('collab-status-chip'))
    .toHaveClass(/collab-status-connected/, { timeout: 20_000 });
  const source = (p: Page) => p.evaluate(() => String((window as Probe).engine.doc.clientID));
  const sources = await Promise.all([source(page), source(b)]);
  await b.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  collabServer.setAcceptingWs(false);
  collabServer.dropAllSockets();
  try {
    for (const peer of [page, b]) await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
    await page.keyboard.press('ArrowRight');
    await b.keyboard.press('ArrowLeft');
    expect(await read(page)).toEqual([1, 0]);
    expect(await read(b)).toEqual([-1, 0]);
  } finally {
    collabServer.setAcceptingWs(true);
  }
  await Promise.all([connected(page), connected(b)]);
  await expect.poll(async () => (await read(page))[0] === (await read(b))[0]).toBe(true);
  const x = (await read(page))[0];
  expect([-1, 1]).toContain(x);
  const loser = x === 1 ? b : page;
  const winner = x === 1 ? page : b;
  await winner.keyboard.press('ArrowDown');
  await expect.poll(() => read(loser)).toEqual([x, 1]);
  await loser.reload();
  await connected(loser);
  await loser.bringToFront();
  await loser.getByTestId('collab-recovery').click();
  const select = loser.getByTestId('recovery-entry');
  const option = select.locator('option').filter({ hasText: sources[x === 1 ? 1 : 0] });
  await expect(option).toHaveCount(1);
  await select.selectOption({ label: await option.innerText() });
  await winner.keyboard.press('ArrowDown');
  await expect.poll(() => read(loser)).toEqual([x, 2]);
  await loser.getByTestId('recover-x-after').click();
  await expect(loser.getByText(/角色已變更|The role changed/)).toBeVisible();
  expect(await read(loser)).toEqual([x, 2]);
  await loser.getByTestId('recover-x-after').click();
  await expect.poll(() => read(winner)).toEqual([-x, 2]);
  const late = await page.context().newPage();
  await observeStage(late);
  await late.goto(url);
  await connected(late);
  await expect.poll(() => read(late)).toEqual([-x, 2]);
});

test('undo after concurrent offline nudges keeps a valid coordinate on both peers', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const read = (p: Page) => p.evaluate(() => (window as Probe).engine.committedRole().decorations[0].x);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => read(b)).toBe(2);
  await b.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  collabServer.setAcceptingWs(false);
  collabServer.dropAllSockets();
  for (const peer of [page, b]) {
    await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
  }
  await page.keyboard.press('ArrowRight');
  await b.keyboard.press('ArrowLeft');
  expect(await read(page)).toBe(3);
  expect(await read(b)).toBe(1);
  collabServer.setAcceptingWs(true);
  for (const peer of [page, b]) {
    await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 15000 });
  }
  await expect.poll(async () => (await read(page)) === (await read(b))).toBe(true);
  const winner = await read(page);
  expect([1, 3]).toContain(winner);
  await (winner === 3 ? page : b).getByTestId('undo-button').click();
  // The relay may have already garbage-collected the losing value.
  for (const peer of [page, b]) {
    await expect.poll(async () => [2, 4 - winner].includes(await read(peer))).toBe(true);
  }
  expect(await read(page)).toBe(await read(b));
});

test('redo does not skip a superseded edit after a WebSocket reconnect', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const read = (p: Page) => p.evaluate(() => {
    const [first] = (window as Probe).engine.committedRole().decorations;
    return [first.x, first.y, Number(first.visible)];
  });
  const peers = [page, b];
  const expectState = async (state: number[]) => {
    for (const peer of peers) await expect.poll(() => read(peer)).toEqual(state);
  };
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowDown');
  await page.getByTestId('layer-visibility-e2e-deco-1').click();
  await expectState([1, 1, 0]);

  collabServer.setAcceptingWs(false);
  collabServer.dropAllSockets();
  for (const peer of peers) await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
  await b.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await b.keyboard.press('ArrowDown');
  await expect.poll(() => read(b)).toEqual([1, 2, 0]);
  collabServer.setAcceptingWs(true);
  for (const peer of peers) await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expectState([1, 2, 0]);

  for (const state of [[1, 2, 1], [1, 2, 1], [0, 2, 1]]) {
    await page.getByTestId('undo-button').click();
    await expectState(state);
  }
  for (const state of [[1, 2, 1], [1, 2, 1], [1, 2, 0]]) {
    await page.getByTestId('redo-button').click();
    await expectState(state);
  }
});

test('consecutive keyboard edits reach Yjs before the next key and survive undo on both peers', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const positions = await page.evaluate(() => {
    const { engine } = window as Probe;
    return Array.from({ length: 3 }, () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true }));
      return engine.committedRole().decorations[0].x;
    });
  });
  expect(positions).toEqual([1, 2, 3]);
  const read = (p: Page) => p.evaluate(() => (window as Probe).engine.committedRole().decorations[0].x);
  await expect.poll(() => read(b)).toBe(3);
  await page.keyboard.press('Control+z');
  for (const p of [page, b]) await expect.poll(() => read(p)).toBe(2);
});

test('8. batch & compound edits: copy/paste, mirror copy, group multi-select transform, bulk delete & per-user undo', async ({
  page,
  context
}, testInfo) => {
  const monitorA = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'collab-batch-source', makeEditorSmokeRole(3));
  await importRoleFile(page, fixture, 3);
  const shareUrl = await createWsRoom(page, { nickname: 'Alice' });

  const pageB = await context.newPage();
  const monitorB = watchPageErrors(pageB);
  await pageB.goto(shareUrl);
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect.poll(() => visibleLayerIds(pageB)).toEqual(['e2e-deco-1', 'e2e-deco-2', 'e2e-deco-3', 'head']);

  // Copy/Paste (Ctrl+C / Ctrl+V) of 2 selected decorations -> syncs exact order to Page B
  await page.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await page.getByTestId('layer-row-e2e-deco-2').locator('.layer-badge').click({ modifiers: ['ControlOrMeta'] });
  await page.keyboard.press('ControlOrMeta+c');
  await page.keyboard.press('ControlOrMeta+v');
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(6);
  await expect.poll(() => visibleLayerIds(pageB)).toHaveLength(6);
  expect(await visibleLayerIds(pageB)).toEqual(await visibleLayerIds(page));

  // Horizontal Mirror Copy -> syncs new mirrored decoration to Page B
  await page.getByTestId('layer-row-e2e-deco-3').locator('.layer-badge').click();
  await page.getByTestId('toolbar-mirror-copy-horizontal-button').click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(7);
  await expect.poll(() => visibleLayerIds(pageB)).toHaveLength(7);
  expect(await visibleLayerIds(pageB)).toEqual(await visibleLayerIds(page));

  // Group multi-select transform (nudge + rotate + scale) -> syncs all transformed fields to Page B
  await page.bringToFront();
  await page.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await page.getByTestId('layer-row-e2e-deco-2').locator('.layer-badge').click({ modifiers: ['ControlOrMeta'] });
  await page.getByTestId('group-selected-button').click();
  const groupId = await firstGroupId(page);
  await page.getByTestId(`group-row-${groupId}`).locator('.group-meta').click();

  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('c');
  await page.keyboard.press('c');
  await page.keyboard.press('c');
  await page.keyboard.press('c');
  await page.keyboard.press('+');
  await page.keyboard.press('+');

  await expect.poll(async () => {
    await page.bringToFront();
    const expA = await downloadJsonExport(page, testInfo, 'collab-batch-group-a.json');
    await pageB.bringToFront();
    const expB = await downloadJsonExport(pageB, testInfo, 'collab-batch-group-b.json');
    const pA = await readLegacyPayload(expA);
    const pB = await readLegacyPayload(expB);
    return JSON.stringify(pA.data.cr.deco) === JSON.stringify(pB.data.cr.deco);
  }).toBe(true);

  const exportB = await downloadJsonExport(pageB, testInfo, 'collab-batch-group-verify-b.json');
  const payloadB = await readLegacyPayload(exportB);
  const transformedAny = payloadB.data.cr.deco.some((d) => d.sx !== 1 || d.sy !== 1);
  expect(transformedAny).toBe(true);

  // Page B adds its own decoration concurrently before Page A bulk-deletes
  await pageB.locator('.choice-block').nth(0).click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(8);
  await expect.poll(() => visibleLayerIds(pageB)).toHaveLength(8);
  const idsBeforeDelete = await visibleLayerIds(page);

  // Page A bulk-deletes the group's 2 decorations -> both disappear on Page B, then Page A Undo restores both
  await page.bringToFront();
  await page.getByTestId(`group-row-${groupId}`).locator('.group-meta').click();
  await expect(page.getByTestId('layer-row-e2e-deco-1')).toHaveClass(/selected/);
  await expect(page.getByTestId('layer-row-e2e-deco-2')).toHaveClass(/selected/);
  await page.keyboard.press('Delete');
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(6);
  await expect.poll(() => visibleLayerIds(pageB)).toHaveLength(6);
  expect(await visibleLayerIds(pageB)).not.toContain('e2e-deco-1');
  expect(await visibleLayerIds(pageB)).not.toContain('e2e-deco-2');

  await page.getByTestId('undo-button').click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(8);
  await expect.poll(() => visibleLayerIds(pageB)).toHaveLength(8);
  expect(await visibleLayerIds(pageB)).toEqual(await visibleLayerIds(page));
  for (const id of idsBeforeDelete) {
    expect(await visibleLayerIds(pageB)).toContain(id);
  }

  expectNoPageErrors(monitorA);
  expectNoPageErrors(monitorB);
});

test('9. offline same-field LWW conflict and concurrent offline drag reorder converge deterministically', async ({
  page,
  context
}, testInfo) => {
  let outage = false;
  const expectedOutage = (text: string) => outage && text ===
    `WebSocket connection to '${roomWs}' failed: Error during WebSocket handshake: Unexpected response code: 503`;
  const monitorA = watchPageErrors(page, expectedOutage);
  const fixture = await writeRoleFixture(testInfo, 'collab-conflict-source', makeEditorSmokeRole(4));
  await importRoleFile(page, fixture, 4);
  const shareUrl = await createWsRoom(page, { nickname: 'Alice' });

  const room = new URL(shareUrl);
  const roomWs = `ws://${room.host}/api/collab/rooms/${room.searchParams.get('room')}/ws?placement=${COMPACT_PLACEMENT_PROTOCOL}`;
  const pageB = await context.newPage();
  const monitorB = watchPageErrors(pageB, expectedOutage);
  await pageB.goto(shareUrl);
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect.poll(() => visibleLayerIds(pageB)).toEqual([
    'e2e-deco-1',
    'e2e-deco-2',
    'e2e-deco-3',
    'e2e-deco-4',
    'head'
  ]);

  // Drop network so both peers diverge offline
  outage = true;
  collabServer.setAcceptingWs(false);
  collabServer.dropAllSockets();
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-reconnecting/);
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-reconnecting/);

  // Same-field conflict on e2e-deco-1.x while offline
  await page.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  for (let i = 0; i < 5; i += 1) await page.keyboard.press('ArrowRight');

  await pageB.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  for (let i = 0; i < 3; i += 1) await pageB.keyboard.press('ArrowLeft');

  // Concurrent offline drag reorder on both peers
  await pointerDrag(
    page,
    page.getByTestId('layer-drag-e2e-deco-4'),
    page.getByTestId('layer-row-e2e-deco-1'),
    0.15
  );
  await pointerDrag(
    pageB,
    pageB.getByTestId('layer-drag-head'),
    pageB.getByTestId('layer-row-e2e-deco-2'),
    0.15
  );

  // A rejected handshake issued during the outage can log after reopening the server.
  // End the expected-error window once both peers have a successful connection.
  collabServer.setAcceptingWs(true);
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 15_000 });
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 15_000 });
  outage = false;

  await expect
    .poll(async () => {
      const a = await visibleLayerIds(page);
      const b = await visibleLayerIds(pageB);
      return a.length === 5 && JSON.stringify(a) === JSON.stringify(b);
    }, { timeout: 10_000 })
    .toBe(true);

  const convergedOrder = await visibleLayerIds(page);
  expect(new Set(convergedOrder).size).toBe(5);
  expect(convergedOrder).toEqual(expect.arrayContaining(['e2e-deco-1', 'e2e-deco-2', 'e2e-deco-3', 'e2e-deco-4', 'head']));

  const exportA = await downloadJsonExport(page, testInfo, 'collab-conflict-a.json');
  const exportB = await downloadJsonExport(pageB, testInfo, 'collab-conflict-b.json');
  const payloadA = await readLegacyPayload(exportA);
  const payloadB = await readLegacyPayload(exportB);
  expect(payloadA.data.cr.deco).toEqual(payloadB.data.cr.deco);

  expectNoPageErrors(monitorA);
  expectNoPageErrors(monitorB);
});

test('10. invalid room ID, non-existent room, password room reload, and revoked auth token recovery', async ({
  page,
  context
}) => {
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
  collabServer.revokeAllTokens();
  collabServer.dropAllSockets();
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
  expect(monitorA.errors.filter((msg) => !msg.includes('400'))).toEqual([]);
  expectNoPageErrors(monitorB);
});

test('11. 4-peer simultaneous collaboration, multi-peer selection badges, per-user undo & clean disconnect', async ({
  page,
  context
}) => {
  const monitorA = watchPageErrors(page);
  await page.goto('/');
  const shareUrl = await createWsRoom(page, { nickname: 'Alice' });

  const pageB = await context.newPage();
  const pageC = await context.newPage();
  const pageD = await context.newPage();
  const monitorB = watchPageErrors(pageB);
  const monitorC = watchPageErrors(pageC);
  const monitorD = watchPageErrors(pageD);

  await Promise.all([pageB.goto(shareUrl), pageC.goto(shareUrl), pageD.goto(shareUrl)]);
  for (const p of [page, pageB, pageC, pageD]) {
    await expect(p.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 10_000 });
    await expect(p.locator('[data-testid^="collab-remote-peer-"]')).toHaveCount(3, { timeout: 10_000 });
  }

  // All 4 peers concurrently add 2 decorations each -> 8 decos + 1 HEAD = 9 layers
  await Promise.all([
    (async () => {
      await page.locator('.choice-block').nth(0).click();
      await page.locator('.choice-block').nth(1).click();
    })(),
    (async () => {
      await pageB.locator('.choice-block').nth(2).click();
      await pageB.locator('.choice-block').nth(3).click();
    })(),
    (async () => {
      await pageC.locator('.choice-block').nth(4).click();
      await pageC.locator('.choice-block').nth(5).click();
    })(),
    (async () => {
      await pageD.locator('.choice-block').nth(6).click();
      await pageD.locator('.choice-block').nth(7).click();
    })()
  ]);

  for (const p of [page, pageB, pageC, pageD]) {
    await expect.poll(() => visibleLayerIds(p), { timeout: 10_000 }).toHaveLength(9);
  }
  const converged9 = await visibleLayerIds(page);
  expect(await visibleLayerIds(pageB)).toEqual(converged9);
  expect(await visibleLayerIds(pageC)).toEqual(converged9);
  expect(await visibleLayerIds(pageD)).toEqual(converged9);

  // Multi-peer selection badge: Bob and Carol both select the top deco -> Alice sees peer badge on that row
  const topDecoId = converged9.find((id) => id !== 'head')!;
  // Dave may own the top layer after concurrent inserts; pin his selection elsewhere.
  const otherId = converged9.find(id => id !== 'head' && id !== topDecoId)!;
  await pageD.getByTestId(`layer-row-${otherId}`).locator('.layer-badge').click();
  await pageB.getByTestId(`layer-row-${topDecoId}`).locator('.layer-badge').click();
  await pageC.getByTestId(`layer-row-${topDecoId}`).locator('.layer-badge').click();
  await expect(page.getByTestId(`layer-peer-badge-${topDecoId}`).locator('.layer-peer-dot')).toHaveCount(2);

  // Bob presses Undo once -> removes ONLY Bob's last decoration across all 4 peers (8 rows identical)
  await pageB.getByTestId('undo-button').click();
  for (const p of [page, pageB, pageC, pageD]) {
    await expect.poll(() => visibleLayerIds(p), { timeout: 10_000 }).toHaveLength(8);
  }
  const converged8 = await visibleLayerIds(page);
  expect(await visibleLayerIds(pageB)).toEqual(converged8);
  expect(await visibleLayerIds(pageC)).toEqual(converged8);
  expect(await visibleLayerIds(pageD)).toEqual(converged8);

  // Carol leaves explicitly and Dave hard-closes tab -> Alice and Bob cleanly drop to 1 remote peer
  await pageC.getByTestId('collab-leave-button').click();
  await pageD.close();
  await expect(page.locator('[data-testid^="collab-remote-peer-"]')).toHaveCount(1, { timeout: 10_000 });
  await expect(pageB.locator('[data-testid^="collab-remote-peer-"]')).toHaveCount(1, { timeout: 10_000 });

  expectNoPageErrors(monitorA);
  expectNoPageErrors(monitorB);
  expectNoPageErrors(monitorC);
  expectNoPageErrors(monitorD);
});

test('12. large 600-layer role sync, LIS minimal single-layer drag reorder, undo & latency bound', async ({
  page,
  context
}, testInfo) => {
  const monitorA = watchPageErrors(page);
  const largeFixture = await writeRoleFixture(testInfo, 'collab-stress-600', makeLargeCollabRole(600));
  await importRoleFile(page, largeFixture);
  await expect(page.getByTestId('layer-row-stress-deco-1')).toBeVisible({ timeout: 20_000 });

  const shareUrl = await createWsRoom(page, { nickname: 'Alice' });

  // Measure Page B join & full 600-layer sync latency
  const pageB = await context.newPage();
  const monitorB = watchPageErrors(pageB);
  const joinStart = Date.now();
  await pageB.goto(shareUrl);
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 15_000 });
  await expect(pageB.getByTestId('layer-row-stress-deco-1')).toBeVisible({ timeout: 15_000 });
  const joinElapsedMs = Date.now() - joinStart;
  expect(joinElapsedMs).toBeLessThan(15_000);

  await expect
    .poll(async () => (await visibleLayerIds(pageB)).slice(0, 5), { timeout: 10_000 })
    .toEqual(['stress-deco-1', 'stress-deco-2', 'stress-deco-3', 'stress-deco-4', 'stress-deco-5']);

  // Single-layer drag under 600 layers (exercises LIS minimal orderKey rewrite) + nudge stress-deco-2
  const beforeExport = await downloadJsonExport(pageB, testInfo, 'collab-600-before.json');
  const beforePayload = await readLegacyPayload(beforeExport);
  // Legacy export includes HEAD (index 0) + 600 decorations in bottom-first order = 601 entries
  expect(beforePayload.data.cr.deco).toHaveLength(601);
  // stress-deco-2 is the second-from-top decoration (index 599)
  const originalDeco2X = beforePayload.data.cr.deco[599].x;

  await pointerDrag(
    page,
    page.getByTestId('layer-drag-stress-deco-1'),
    page.getByTestId('layer-row-stress-deco-3'),
    0.85
  );
  await expect
    .poll(async () => (await visibleLayerIds(page)).slice(0, 5), { timeout: 10_000 })
    .toEqual(['stress-deco-2', 'stress-deco-3', 'stress-deco-1', 'stress-deco-4', 'stress-deco-5']);
  await expect
    .poll(async () => (await visibleLayerIds(pageB)).slice(0, 5), { timeout: 10_000 })
    .toEqual(['stress-deco-2', 'stress-deco-3', 'stress-deco-1', 'stress-deco-4', 'stress-deco-5']);

  await page.getByTestId('layer-row-stress-deco-2').locator('.layer-badge').click();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');

  const exportA = await downloadJsonExport(page, testInfo, 'collab-600-after-a.json');
  const exportB = await downloadJsonExport(pageB, testInfo, 'collab-600-after-b.json');
  const payloadA = await readLegacyPayload(exportA);
  const payloadB = await readLegacyPayload(exportB);
  expect(payloadA.data.cr.deco).toHaveLength(601);
  expect(payloadB.data.cr.deco).toHaveLength(601);
  expect(payloadB.data.cr.deco.map((d) => d.c)).toEqual(payloadA.data.cr.deco.map((d) => d.c));
  // Top decoration is now stress-deco-2 (index 600 in bottom-first legacy array)
  expect(payloadB.data.cr.deco[600].x).toBe(payloadA.data.cr.deco[600].x);
  expect(payloadB.data.cr.deco[600].x).toBe(originalDeco2X + 3);

  // Page A Undo reverts the 3 nudges (3 undo steps) cleanly on all 600 layers
  await page.getByTestId('undo-button').click();
  await page.getByTestId('undo-button').click();
  await page.getByTestId('undo-button').click();
  await expect
    .poll(async () => {
      const exp = await downloadJsonExport(pageB, testInfo, 'collab-600-undo-b.json');
      const p = await readLegacyPayload(exp);
      return p.data.cr.deco.length === 601 && p.data.cr.deco[600].x === originalDeco2X;
    }, { timeout: 10_000 })
    .toBe(true);

  expectNoPageErrors(monitorA);
  expectNoPageErrors(monitorB);
});

test('13. canvas pointer drag (consecutive drags + undo) and transform number edits sync exact coordinates across peers', async ({
  page,
  context
}, testInfo) => {
  const monitorA = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'collab-canvas-drag', makeEditorSmokeRole(1));
  await importRoleFile(page, fixture, 1);
  const shareUrl = await createWsRoom(page, { nickname: 'Alice' });

  const pageB = await context.newPage();
  const monitorB = watchPageErrors(pageB);
  await pageB.goto(shareUrl);
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect.poll(() => visibleLayerIds(pageB)).toEqual(['e2e-deco-1', 'head']);

  // Select e2e-deco-1 on Page A so it is ready to drag from stage center (0, 0)
  await page.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await expect(page.getByTestId('layer-row-e2e-deco-1')).toHaveClass(/selected/);

  const canvasA = page.locator('.pixi-host canvas').first();
  await expect(canvasA).toBeVisible();
  const box = (await canvasA.boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;

  const readDeco1Coords = async (targetPage: Page, label: string) => {
    const exp = await downloadJsonExport(targetPage, testInfo, `${label}.json`);
    const payload = await readLegacyPayload(exp);
    const deco1 = payload.data.cr.deco[payload.data.cr.deco.length - 1];
    return { x: deco1.x, y: deco1.y };
  };

  // Canvas Drag #1: move from center toward top-right (+45, -35 screen px)
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 45, cy - 35, { steps: 8 });
  await page.mouse.up();

  await expect
    .poll(async () => Number(await page.getByTestId('transform-pos-x-number').inputValue()))
    .toBeGreaterThan(0);
  const drag1A = await readDeco1Coords(page, 'collab-drag1-a');
  expect(drag1A.x).toBeGreaterThan(0);
  expect(drag1A.y).toBeLessThan(0);

  // Page B MUST match Drag #1 immediately (no 1-drag lag!)
  await expect
    .poll(async () => readDeco1Coords(pageB, 'collab-drag1-b'), { timeout: 10_000 })
    .toEqual(drag1A);

  // Canvas Drag #2: move from Drag #1 release point toward bottom-right
  await page.mouse.move(cx + 45, cy - 35);
  await page.mouse.down();
  await page.mouse.move(cx + 75, cy + 40, { steps: 8 });
  await page.mouse.up();

  await expect
    .poll(async () => Number(await page.getByTestId('transform-pos-y-number').inputValue()))
    .toBeGreaterThan(0);
  const drag2A = await readDeco1Coords(page, 'collab-drag2-a');
  expect(drag2A.x).toBeGreaterThan(drag1A.x);
  expect(drag2A.y).toBeGreaterThan(0);

  // Page B MUST match Drag #2 immediately (exact same coordinates, not stuck at Drag #1!)
  await expect
    .poll(async () => readDeco1Coords(pageB, 'collab-drag2-b'), { timeout: 10_000 })
    .toEqual(drag2A);

  // Undo on Page A -> both Page A and Page B revert cleanly to exact Drag #1 coordinates
  await page.getByTestId('undo-button').click();
  await expect
    .poll(async () => readDeco1Coords(page, 'collab-drag-undo-a'), { timeout: 10_000 })
    .toEqual(drag1A);
  await expect
    .poll(async () => readDeco1Coords(pageB, 'collab-drag-undo-b'), { timeout: 10_000 })
    .toEqual(drag1A);

  // Transform number input edits -> commitTransient synchronously syncs exact coordinates to Page B
  const posXInput = page.getByTestId('transform-pos-x-number');
  await posXInput.focus();
  await posXInput.fill('22.5');
  await posXInput.press('Enter');

  const posYInput = page.getByTestId('transform-pos-y-number');
  await posYInput.focus();
  await posYInput.fill('-14.25');
  await posYInput.press('Enter');

  await expect
    .poll(async () => readDeco1Coords(pageB, 'collab-slider-b'), { timeout: 10_000 })
    .toEqual({ x: 22.5, y: -14.25 });

  // Keyboard slider edit: focusing the range starts a transient history session.
  const posXRange = page.getByTestId('transform-pos-x-range');
  await posXRange.focus();
  await posXRange.press('ArrowRight');
  const keyboardEditedX = Number(await posXRange.inputValue());
  expect(keyboardEditedX).toBeGreaterThan(22.5);
  await posXRange.press('Tab'); // blur commits the transient edit

  const afterKeyboardEdit = await readDeco1Coords(page, 'collab-slider-keyboard-a');
  expect(afterKeyboardEdit.x).toBe(keyboardEditedX);
  await expect
    .poll(async () => readDeco1Coords(pageB, 'collab-slider-keyboard-b'), { timeout: 10_000 })
    .toEqual(afterKeyboardEdit);

  expectNoPageErrors(monitorA);
  expectNoPageErrors(monitorB);
});

test('14. peers see live Pixi positions before release, including multi-drag and disconnect cleanup', async ({
  page, context
}, testInfo) => {
  // Two cold pages and six file downloads share the test budget. Keep the
  // individual live-preview and synchronization deadlines unchanged.
  test.setTimeout(90_000);
  const role = makeEditorSmokeRole(2);
  role.decorations[1].x = -40;
  role.decorations[1].y = 0;
  await importRoleFile(page, await writeRoleFixture(testInfo, 'live-drag', role), 2);
  const url = await createWsRoom(page, { nickname: 'Alice' });
  const peer = await context.newPage();
  const monitors = [watchPageErrors(page), watchPageErrors(peer)];

  // Observe Pixi containers in the test browser only. Cursor motion alone must not pass.
  await instrumentModule(peer, '**/character-stage/stageSceneLifecycle.ts*', source =>
    source.replace(/sceneRef\.current\s*=\s*scene;/,
      '$& window.readDecoPositions = () => [1, 2].map(i => { const c = scene.decoDisplays.get("e2e-deco-" + i)?.container; return c && [c.x, c.y]; });'));
  await peer.goto(url);
  await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  const positions = () => peer.evaluate(() =>
    (window as Window & { readDecoPositions?: () => number[][] }).readDecoPositions?.() ?? []);
  const initial = [[0, 0], [-40, 0]];
  await expect.poll(positions).toEqual(initial);
  const exported = async (target: Page, label: string) => {
    const payload = await readLegacyPayload(await downloadJsonExport(target, testInfo, label + '.json'));
    return payload.data.cr.deco.filter(d => d.c !== 'head').reverse().map(d => [d.x, d.y]);
  };
  const badge = (id: number) => page.getByTestId('layer-row-e2e-deco-' + id).locator('.layer-badge');
  await badge(1).click();
  const box = (await page.locator('.pixi-host canvas').first().boundingBox())!;
  const move = (dx: number, dy: number) =>
    page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy, { steps: 5 });
  await move(0, 0);
  await page.mouse.down();
  await move(32, -20);
  await expect.poll(async () => (await positions())[0][0]).toBeGreaterThan(0);
  const first = await positions();
  expect(first[0][1]).toBeLessThan(0);
  expect(first[1]).toEqual(initial[1]);
  // Cross the axis in one move so a throttled intermediate sample cannot satisfy the final check.
  await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2 + 30);
  await expect.poll(async () => (await positions())[0][1]).toBeGreaterThan(0);
  const live = await positions();
  expect(live[0][0]).toBeGreaterThan(first[0][0]);
  expect(await exported(peer, 'mid-drag')).toEqual(initial);
  await page.mouse.up();
  const committed = await exported(page, 'released');
  expect(committed[0]).toEqual(live[0].map(value => Math.round(value * 100) / 100));
  await expect.poll(() => exported(peer, 'remote-release')).toEqual(committed);
  await expect.poll(positions).toEqual(committed);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(positions).toEqual(initial);
  await expect.poll(() => exported(peer, 'remote-undo')).toEqual(initial);
  // The peer already exported the undo. Verify the first local download directly,
  // without retrying a menu action or racing disk I/O against the sync poll.
  expect(await exported(page, 'local-undo')).toEqual(initial);

  await badge(1).click();
  await badge(2).click({ modifiers: ['ControlOrMeta'] });
  await move(0, 0);
  await page.mouse.down();
  await move(35, 25);
  await expect.poll(async () => (await positions())[1][1]).toBeGreaterThan(0);
  const multi = await positions();
  expect(multi[0][0] - multi[1][0]).toBeCloseTo(40);
  expect(multi[0][1]).toBeCloseTo(multi[1][1]);
  await page.close();
  await expect.poll(positions).toEqual(initial);
  expect(await exported(peer, 'disconnect')).toEqual(initial);
  for (const monitor of monitors) expectNoPageErrors(monitor);
});

test('15. colored teammate outlines follow the silhouette and keep a green local inner glow', async ({
  page, context
}, testInfo) => {
  const role = makeEditorSmokeRole(1);
  Object.assign(role.decorations[0], { rotation: 28, scaleX: -1.6, scaleY: 1.3 });
  role.headLayer!.visible = false;
  await importRoleFile(page, await writeRoleFixture(testInfo, 'peer-glow', role), 1);
  const url = await createWsRoom(page, { nickname: 'Alice' });
  const peer = await context.newPage();
  const monitors = [watchPageErrors(page), watchPageErrors(peer)];
  await peer.goto(url);
  await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  const chooseColor = async (color: string) => {
    await peer.getByTestId('collab-self-avatar').click();
    const popover = peer.getByTestId('collab-profile-popover');
    await popover.getByRole('button', { name: color, exact: true }).click();
    await popover.locator('button.primary-button').click();
  };
  const badge = (p: Page) => p.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge');
  const canvas = page.locator('.pixi-host canvas').first();
  await expect(canvas).toBeVisible();
  // Count rendered pixels, without reading presence state or adding a production test API.
  const colors = async (label: string) => {
    const png = await canvas.screenshot({ path: testInfo.outputPath(label + '.png') });
    return page.evaluate(async base64 => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + base64;
      await image.decode();
      const c = document.createElement('canvas');
      c.width = image.width;
      c.height = image.height;
      const ctx = c.getContext('2d')!;
      ctx.drawImage(image, 0, 0);
      const { data } = ctx.getImageData(0, 0, c.width, c.height);
      const pixels = { red: 0, blue: 0, green: 0 };
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i + 1], b = data[i + 2];
        if (r - g > 85 && r - b > 65) pixels.red++;
        if (b - r > 65 && b - g > 45) pixels.blue++;
        if (g - r > 45 && g - b > 45) pixels.green++;
      }
      return pixels;
    }, png.toString('base64'));
  };
  await chooseColor('#f43f5e');
  const baseline = await colors('baseline');
  await badge(peer).click();
  await expect.poll(async () => (await colors('red')).red).toBeGreaterThan(baseline.red + 10);
  await chooseColor('#3b82f6');
  await expect.poll(async () => (await colors('blue')).blue).toBeGreaterThan(baseline.blue + 10);
  await badge(page).click();
  await expect.poll(async () => {
    const both = await colors('double');
    return both.green > baseline.green + 10 && both.blue > baseline.blue + 10;
  }).toBe(true);
  await peer.getByTestId('collab-leave-button').click();
  await expect.poll(async () => {
    const local = await colors('local');
    return local.green > baseline.green + 10 && local.blue <= baseline.blue + 5;
  }).toBe(true);
  for (const monitor of monitors) expectNoPageErrors(monitor);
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

// Test-only probes in Vite modules. Observe actual Pixi containers, WebSocket
// frames and React calls without shipping debug hooks in the application.
type Probe = Window & {
  scene: import('../src/components/character-stage/types').StageSceneState;
  engine: import('../src/lib/collab/collabSession').CollabSessionEngine;
  listCalls: number;
  stageCalls: number;
  saved?: unknown;
};

async function instrumentModule(page: Page, glob: string, rewrite: (source: string) => string) {
  await page.route(glob, async route => {
    // Retry a reset from the local Vite test server, not the interaction being tested.
    const response = await route.fetch({ maxRetries: 2 });
    const source = await response.text();
    const body = rewrite(source);
    expect(body !== source, `Missing instrumentation point for ${glob}`).toBe(true);
    await route.fulfill({ response, body });
  });
}

async function observeStage(p: Page, legacy = false) {
  await instrumentModule(p, '**/character-stage/stageSceneLifecycle.ts*', source =>
    source.replace(/sceneRef\.current\s*=\s*scene;/, '$& window.scene = scene;'));
  await instrumentModule(p, '**/character-stage/stageApplicationLifecycle.ts*', source =>
    source.replace('app.render();', 'window.stageCalls=(window.stageCalls||0)+1; app.render();'));
  await instrumentModule(p, '**/layers/LayerList.tsx*', source =>
    source.replace('const [selectItemsOpen,', 'window.listCalls=(window.listCalls||0)+1; const [selectItemsOpen,'));
  await instrumentModule(p, '**/collab/collabSession.ts*', source => {
    const body = source.replace('this.awareness = this.presence.awareness;', 'window.engine = this; this.awareness = this.presence.awareness;');
    return legacy ? body.replace(/control\.live\s*===\s*1/g, 'false') : body;
  });
}
const xAt = (p: Page, id = 'e2e-deco-1') => p.evaluate(id => {
  const scene = (window as Probe).scene;
  const display = scene?.decoDisplays.get(id)?.container;
  // Read actual stage coordinates even while a contiguous run shares a parent.
  return display && scene.disguiseRoot.toLocal({ x: 0, y: 0 }, display).x;
}, id);
const preview = (p: Page, dx: number | null) => p.evaluate(dx => {
  (window as Probe).engine.setLocalDragPreview(dx === null ? null :
    { dragId: 'probe', items: [{ id: 'e2e-deco-1', x: 0, y: 0 }], dx, dy: 1 });
}, dx);
async function pair(p: Page, info: import('@playwright/test').TestInfo, large = false, legacy = false) {
  await observeStage(p);
  const role = large ? makeLargeCollabRole(600) : makeEditorSmokeRole(1);
  await importRoleFile(p, await writeRoleFixture(info, 'presence', role));
  await expect(p.getByTestId('layer-row-' + role.decorations[0].id)).toBeVisible();
  const url = await createWsRoom(p);
  await expect.poll(() => p.evaluate(() => (window as Probe).engine.committedRole().decorations.length))
    .toBe(role.decorations.length);
  const b = await p.context().newPage();
  await observeStage(b, legacy);
  await b.goto(url);
  const id = role.decorations[0].id;
  // A connected peer can still be initializing its Pixi scene under software rendering.
  await expect(b.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 15_000 });
  await expect.poll(() => xAt(b, id), { timeout: 15_000 }).toBe(role.decorations[0].x);
  await expect.poll(() => p.evaluate(() => (window as Probe).engine.awareness.getStates().size)).toBe(2);
  await p.getByTestId('layer-row-' + id).locator('.layer-badge').click();
  await expect(b.getByTestId('layer-peer-badge-' + id)).toBeVisible();
  return { b, url };
}

test('cancelled navigation leaves the collaboration session editable', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const cancelled = await page.evaluate(() => {
    window.addEventListener('beforeunload', event => event.preventDefault(), { once: true });
    return !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  });
  expect(cancelled).toBe(true);
  expect(await page.evaluate(() => (window as Probe).engine.isSynced())).toBe(true);
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => xAt(b, 'e2e-deco-1')).toBe(1);
});

test('a small unsaved local edit warns only when reload backup is unavailable', async ({ page }) => {
  await observeStage(page);
  await page.goto('/');
  await createWsRoom(page, { local: true });
  const blocked = await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('tw-collab-pending:')) {
        throw new DOMException('No space for a checkpoint', 'QuotaExceededError');
      }
      return original.call(this, key, value);
    };
    const engine = (window as Probe).engine;
    const role = engine.committedRole();
    engine.applyLocalDiff(role, { ...role, name: 'small unsaved rename' });
    return !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  });
  expect(blocked).toBe(true);
  await expect.poll(() => page.evaluate(() =>
    window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
  )).toBe(true);
  await page.reload();
  await expect.poll(() => page.evaluate(() => (window as Probe).engine?.committedRole().name))
    .toBe('small unsaved rename');
});

test('local page cache restoration immediately shows stationary peers', async ({ page, context }) => {
  await page.goto('/');
  const url = await createWsRoom(page, { local: true });
  const peer = await context.newPage();
  await peer.goto(url);
  const others = (tab: Page) => tab.locator('[data-testid^="collab-remote-peer-"]');
  await expect(others(page)).toHaveCount(1);
  await expect(others(peer)).toHaveCount(1);
  for (let i = 0; i < 2; i++) {
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await expect(others(peer)).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await expect(others(peer)).toHaveCount(1);
    await expect(others(page)).toHaveCount(1);
  }
});

for (const action of ['leave', 'new-room', 'stale-error'] as const) {
  test(`later user room selection wins (${action})`, async ({ page }) => {
    let requestStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { requestStarted = resolve; });
    const delayed = new Promise<void>(resolve => { release = resolve; });
    let first = true;
    await page.route('**/api/collab/rooms', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      if (!first) return route.continue();
      first = false;
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      requestStarted();
      await delayed;
      await route.fulfill(action === 'stale-error' ? {
        status: 503, contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ error: 'late test response' })
      } : { response });
    });
    try {
      await page.goto('/');
      await page.getByTestId('collab-open-button').click();
      await page.getByTestId('collab-create-submit').click();
      await started;
      await page.getByTestId('collab-dialog').locator('.modal-close').click();
      await expect(page.getByTestId('collab-dialog')).toBeHidden();
      if (action === 'leave') {
        await page.getByTestId('collab-leave-button').click();
        await expect(page.getByTestId('collab-open-button')).toBeVisible();
      } else {
        await page.getByTestId('collab-status-chip').click();
        await page.getByTestId('collab-local-mode-checkbox').check();
        await page.getByTestId('collab-create-submit').click();
        await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
      }
      const expectedRoom = new URL(page.url()).searchParams.get('room');
      if (action !== 'leave') expect(expectedRoom).toBeTruthy();
      const response = page.waitForResponse(r =>
        new URL(r.url()).pathname === '/api/collab/rooms' && r.request().method() === 'POST');
      release();
      await (await response).finished();
      await page.evaluate(async () => {
        // Keep this probe after the fetch promise and lazy (cached) import can settle.
        await new Promise(resolve => setTimeout(resolve, 600));
      });
      expect(new URL(page.url()).searchParams.get('room')).toBe(expectedRoom);
      if (action === 'leave') await expect(page.getByTestId('collab-open-button')).toBeVisible();
      else await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
    } finally {
      release();
    }
  });
}

test('local room creation reports a failed snapshot write and can be retried', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('collab-open-button').click();
  await page.getByTestId('collab-local-mode-checkbox').check();

  // A failed IndexedDB open means a room cannot be recovered on reload.
  await page.evaluate(() => {
    const open = indexedDB.open.bind(indexedDB);
    Object.defineProperty(window, 'restoreCollabTestDb', { value: () => { indexedDB.open = open; } });
    indexedDB.open = (name, version) => {
      if (name === 'tw-role-editor-collab-v1') throw new DOMException('Storage unavailable', 'QuotaExceededError');
      return open(name, version);
    };
  });
  await page.getByTestId('collab-create-submit').click();
  await expect(page.getByTestId('collab-error-message')).toHaveText('Cannot save local room data');
  await expect(page.getByTestId('collab-connected-summary')).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('tw-collab-local-meta:')))).toBe(false);

  await page.evaluate(() => (window as Window & { restoreCollabTestDb(): void }).restoreCollabTestDb());
  await page.getByTestId('collab-create-submit').click();
  await expect(page.getByTestId('collab-connected-summary')).toBeVisible();
});

test('local inspector previews still reach the other tab after page-cache restore', async ({ page, context }, info) => {
  await observeStage(page);
  await importRoleFile(page, await writeRoleFixture(info, 'local-page-cache-motion', makeEditorSmokeRole(1)), 1);
  const url = await createWsRoom(page, { local: true });
  const peer = await context.newPage();
  await observeStage(peer);
  await peer.goto(url);
  const id = 'e2e-deco-1';
  await expect(peer.getByTestId('layer-row-' + id)).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => xAt(peer, id), { timeout: 15_000 }).toBe(0);

  const sendPreview = (dx: number) => page.evaluate(dx => {
    const engine = (window as Probe).engine;
    engine.setLocalTransformPreview({ dragId: 'local-inspector', items: [{ id: 'e2e-deco-1', x: 0, y: 0 }], dx, dy: 0 });
  }, dx);
  await expect.poll(() => page.evaluate(() => (window as Probe).engine.awareness.getStates().size)).toBe(2);
  await sendPreview(5);
  await expect.poll(() => xAt(peer, id)).toBe(5);

  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await expect.poll(() => peer.evaluate(() => (window as Probe).engine.awareness.getStates().size)).toBe(1);
  await expect.poll(() => xAt(peer, id)).toBe(0);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect.poll(() => page.evaluate(() => (window as Probe).engine.awareness.getStates().size)).toBe(2);
  await sendPreview(9);
  await expect.poll(() => xAt(peer, id)).toBe(9);
  expect(await peer.evaluate(() => (window as Probe).engine.committedRole().decorations[0].x)).toBe(0);
});

test('page cache restoration reconnects and keeps individual undo history', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const id = 'e2e-deco-1';
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => xAt(b, id)).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await expect.poll(() => b.evaluate(() => (window as Probe).engine.awareness.getStates().size)).toBe(1);
  await b.evaluate(() => {
    const engine = (window as Probe).engine;
    const before = engine.committedRole();
    engine.applyLocalDiff(before, { ...before, name: 'while away' });
  });
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect.poll(() => page.evaluate(() => (window as Probe).engine.isSynced())).toBe(true);
  await expect.poll(() => page.evaluate(() => (window as Probe).engine.committedRole().name)).toBe('while away');
  await page.keyboard.press('Control+z');
  await expect.poll(() => xAt(b, id)).toBe(0);
  expect(await b.evaluate(() => (window as Probe).engine.committedRole().name)).toBe('while away');
});

test('19. 600-layer drag sends one origin list then compact moves', async ({ page }, info) => {
  const sizes: number[] = [];
  page.on('websocket', ws => ws.on('framesent', ({payload}) => {
    if (Buffer.isBuffer(payload) && (payload[0] === 3 || payload[0] === 5)) sizes.push(payload.length);
  }));
  const { b } = await pair(page, info, true);
  const monitors = [watchPageErrors(page), watchPageErrors(b)];
  await page.keyboard.press('Control+a');
  const box = (await page.locator('.pixi-host canvas').first().boundingBox())!;
  const move = (dx: number) => page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2);
  await move(0);
  await page.mouse.down();
  await move(20);
  const count = () => b.evaluate(() => (window as Probe).scene.remoteDragPositions?.size);
  await expect.poll(count).toBe(600);
  const first = await xAt(b, 'stress-deco-600');
  const paints = () => b.evaluate(() => (window as Probe).stageCalls);
  const initialPaints = await paints();
  const offset = sizes.length;
  await move(45);
  await expect.poll(() => xAt(b, 'stress-deco-600')).toBeGreaterThan(first!);
  expect(sizes.filter(n => n > 500)).toHaveLength(1);
  expect(sizes.length).toBeGreaterThan(offset);
  expect(Math.max(...sizes.slice(offset))).toBeLessThan(500);
  for (const dx of [50, 60, 70]) {
    const x = await xAt(b, 'stress-deco-600');
    await move(dx);
    await expect.poll(() => xAt(b, 'stress-deco-600')).toBeGreaterThan(x!);
  }
  await expect.poll(paints).toBeGreaterThanOrEqual(initialPaints + 4);
  monitors.forEach(expectNoPageErrors);
  await page.mouse.up();
  await expect.poll(count).toBe(0);
});

test('20. steady cursor motion does not rerender the layer list', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const point = (x: number) => page.evaluate(x => (window as Probe).engine.setLocalCursor({ x, y: 0 }), x);
  const received = () => b.evaluate(() => (window as Probe).engine['peers'][0]?.cursor?.x);
  await point(10);
  await expect.poll(received).toBe(10);
  const calls = () => b.evaluate(() => (window as Probe).listCalls);
  const cursor = b.locator('.peer-cursors span');
  await expect(cursor).toBeVisible();
  const first = await cursor.boundingBox();
  const renders = () => b.evaluate(() => (window as Probe).stageCalls);
  const initial = await renders();
  expect(initial).toBeGreaterThan(0);
  const before = await calls();
  expect(before).toBeGreaterThan(0);
  for (const x of [11,12,13]) {
    await point(x);
    await expect.poll(received).toBe(x);
  }
  await expect.poll(async () => (await cursor.boundingBox())?.x).toBeGreaterThan(first!.x);
  expect(await calls()).toBe(before);
  expect(await renders()).toBe(initial);
  await page.evaluate(() => (window as Probe).engine.setLocalCursor(null));
  await expect(cursor).toHaveCount(0);
});

test('21. overlapping glow reuses its filter and tracks the moving silhouette', async ({ page }, info) => {
  const { b } = await pair(page, info);
  await b.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await preview(page, 12);
  await expect.poll(() => xAt(b)).toBe(12);
  const check = () => b.evaluate(() => {
    const w = window as Probe;
    const group = [...w.scene.peerGlowLayer!.groups.values()][0];
    w.saved ??= group?.filter;
    return [group?.root.zIndex, group?.filter === w.saved, group?.visuals.get('e2e-deco-1')?.visual.x];
  });
  await expect.poll(check).toEqual([-1, true, 12]);
  await preview(page, -10);
  await expect.poll(check).toEqual([-1, true, -10]);
  await preview(page, null);
  await expect.poll(check).toEqual([-1, true, 0]);
});

test('22. congested socket keeps the last move and delivers commit and end', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const queue = (bytes: number) => page.evaluate(bytes => {
    Object.defineProperty(WebSocket.prototype, 'bufferedAmount', { configurable: true, get: () => bytes });
  }, bytes);
  const box = (await page.locator('.pixi-host canvas').first().boundingBox())!;
  const move = (dx: number) => page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2);
  await move(0);
  await page.mouse.down();
  await move(15);
  await expect.poll(() => xAt(b)).toBeGreaterThan(0);
  const first = await xAt(b);
  await queue(90000);
  await move(-15);
  await move(-35);
  await page.waitForTimeout(110);
  expect(await xAt(b)).toBe(first);
  await queue(0);
  await expect.poll(() => xAt(b)).toBeLessThan(0);
  await queue(90000);
  await move(45);
  await page.mouse.up();
  await expect.poll(() => xAt(page)).toBeGreaterThan(first!);
  await expect.poll(() => xAt(b)).toBe(await xAt(page));
  expect(await b.evaluate(() => (window as Probe).scene.remoteDragPositions?.size)).toBe(0);
});

test('23. late join gets a stationary drag and reconnect clears it', async ({ page, context }, info) => {
  const { b, url } = await pair(page, info);
  await preview(page, 19);
  await expect.poll(() => xAt(b)).toBe(19);
  const c = await context.newPage();
  await observeStage(c);
  await c.goto(url);
  await expect.poll(() => xAt(c)).toBe(19);
  await c.getByTestId('collab-leave-button').click();
  await expect.poll(() => xAt(c)).toBe(0);
  collabServer.dropAllSockets();
  await expect.poll(() => xAt(b)).toBe(0);
  await expect.poll(() => b.evaluate(() => (window as Probe).engine.awareness.getStates().size)).toBe(2);
  expect(await xAt(b)).toBe(0);
});

test('24. four peers honor latest motion and restore the remaining preview', async ({ page, context }, info) => {
  const { b, url } = await pair(page, info);
  const others = await Promise.all([context.newPage(), context.newPage()]);
  await Promise.all(others.map(async p => { await observeStage(p); await p.goto(url); }));
  const views = () => Promise.all(others.map(p => xAt(p)));
  await expect.poll(views).toEqual([0,0]);
  await preview(page, 11);
  await expect.poll(views).toEqual([11,11]);
  await preview(b, -7);
  await expect.poll(views).toEqual([-7,-7]);
  await preview(page, 22);
  await expect.poll(views).toEqual([22,22]);
  await page.close();
  await expect.poll(views).toEqual([-7,-7]);
  await preview(b, null);
  await expect.poll(views).toEqual([0,0]);
});

test('25. legacy capability fallback and no live frames before password verification', async ({ page, context }, info) => {
  const { b } = await pair(page, info, false, true);
  await preview(page, 17);
  await expect.poll(() => xAt(b)).toBe(17);
  expect(await page.evaluate(() => (window as Probe).engine.awareness.getLocalState()?.dragPreview.dx)).toBe(17);
  await preview(page, null);
  await expect.poll(() => xAt(b)).toBe(0);
  await page.getByTestId('collab-leave-button').click();
  const url = await createWsRoom(page, { password: 'secret' });
  const guest = await context.newPage();
  const frames: number[] = [];
  guest.on('websocket', ws => ws.on('framereceived', ({payload}) => {
    if (Buffer.isBuffer(payload)) frames.push(payload[0]);
  }));
  await guest.goto(url);
  await expect(guest.getByTestId('collab-password-form')).toBeVisible();
  await preview(page, 27);
  await page.waitForTimeout(120);
  expect(frames.filter(type => type !== 2)).toEqual([]);
  await expect(guest.getByTestId('layer-row-e2e-deco-1')).toHaveCount(0);
});

test('26. release and undo update a single layer without waiting for the 3000-layer idle pass', async ({ page, browser }, info) => {
  // CI spends up to 12s on room creation alone, before loading the second
  // 3000-layer scene. Keep the individual drag/commit/undo deadlines intact.
  test.setTimeout(90_000);
  const role = makeEditorSmokeRole(1);
  role.decorations = Array.from({ length: 3000 }, (_, i) => ({
    ...role.decorations[0], id: 'large-' + i, x: i ? 40 : 0, y: i ? 40 : 0
  }));
  role.headLayerIndex = role.decorations.length;
  await importRoleFile(page, await writeRoleFixture(info, 'fast-undo', role));
  // The default head can exist before the asynchronous file import finishes.
  // Wait for an imported layer before creating a room with the fixture.
  await expect(page.getByTestId('layer-row-large-0')).toBeVisible({ timeout: 20_000 });
  const url = await createWsRoom(page, { largeRoom: true });
  const peerContext = await browser.newContext();
  try {
    const b = await peerContext.newPage();
    await observeStage(b);
    const id = 'large-0';
    const joinStart = Date.now();
    await b.goto(url);
    await test.step('guest finishes initial room sync', async () => {
      await expect(b.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 20_000 });
      console.log(`Large guest initial sync after ${Date.now() - joinStart}ms`);
    });
    await test.step('guest applies all 3000 layers', async () => {
      // Chromium can be busy building the initial view even after the room chip
      // updates. Leave a startup budget for the browser to answer this probe.
      await expect.poll(() => b.evaluate(id => {
        const role = (window as Probe).engine?.committedRole();
        return role && { count: role.decorations.length, x: role.decorations.find(layer => layer.id === id)?.x };
      }, id), { timeout: 12_000 }).toEqual({ count: role.decorations.length, x: 0 });
    });
    // The initial 3000-display build is deferred; this is setup, not a drag deadline.
    await test.step('guest renders the initial target layer', async () => {
      await expect.poll(() => xAt(b, id), { timeout: 15_000 }).toBe(0);
      console.log(`Large guest target layer rendered after ${Date.now() - joinStart}ms`);
    });
    await page.getByTestId('layer-row-' + id).locator('.layer-badge').click();
    await expect(b.getByTestId('layer-peer-badge-' + id)).toBeVisible();
    // Hold the receiving idle pass before dragging so CI CPU speed never stalls drag sync.
    await b.evaluate(() => {
      const w = window as Probe;
      const original = window.requestIdleCallback;
      const cancel = window.cancelIdleCallback;
      const pending = new Map<number, IdleRequestCallback>();
      let count = 0;
      window.requestIdleCallback = fn => { pending.set(++count, fn); return count; };
      window.cancelIdleCallback = key => { pending.delete(key); };
      w.saved = {
        count: () => count,
        resume() {
          window.requestIdleCallback = original;
          window.cancelIdleCallback = cancel;
          for (const fn of pending.values()) window.requestIdleCallback(fn);
        }
      };
    });
    const box = (await page.locator('.pixi-host canvas').first().boundingBox())!;
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x,y);
    await page.mouse.down();
    await page.mouse.move(x+25,y);
    await expect.poll(() => xAt(b, id), { timeout: 10_000 }).toBeGreaterThan(0);
    const first = await xAt(b,id);
    await page.mouse.move(x+36,y);
    await expect.poll(() => xAt(b, id), { timeout: 10_000 }).toBeGreaterThan(first!);
    expect(await b.evaluate(() => Boolean((window as Probe).scene.dragBatch))).toBe(false);
    const count = () => b.evaluate(() => ((window as Probe).saved as {count(): number}).count());
    const beforeReleaseCount = await count();
    await page.mouse.up();
    const committed = () => b.evaluate(id => (window as Probe).scene.decorationsById.get(id)?.x, id);
    await expect.poll(committed, { timeout: 10_000 }).toBeGreaterThan(0);
    await expect.poll(() => b.evaluate(() => (window as Probe).scene.remoteDragPositions?.size), { timeout: 10_000 }).toBe(0);
    await expect.poll(() => xAt(b, id), { timeout: 10_000 }).toBe(await committed());
    await page.keyboard.press('Control+z');
    await expect.poll(committed, { timeout: 10_000 }).toBe(0);
    await expect.poll(() => xAt(b, id), { timeout: 10_000 }).toBe(0);
    expect(await count()).toBe(beforeReleaseCount);
    await b.evaluate(() => ((window as Probe).saved as {resume(): void}).resume());
  } finally {
    await peerContext.close();
  }
});

test('a corrupt IndexedDB journal cannot be mistaken for a new empty room', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async room => {
    const store = await import('/src/lib/collab/indexedDbStore.ts');
    const cache = await import('/src/lib/collab/roomCacheWriter.ts');
    await store.saveCollabRoomState(room, Uint8Array.of(0, 0));
    await store.appendCollabRoomUpdate(room, Uint8Array.of(255));
    try {
      return await cache.restoreCollabRoomCache(room) ? 'loaded' : 'empty';
    } catch {
      return 'damaged';
    } finally {
      await store.deleteCollabRoomState(room);
    }
  }, 'corrupt-' + crypto.randomUUID());
  expect(result).toBe('damaged');
});

test('an aborted IndexedDB read is not an empty room and a retry restores offline edits', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async ({ room, snapshot, edit }) => {
    const store = await import('/src/lib/collab/indexedDbStore.ts');
    const cache = await import('/src/lib/collab/roomCacheWriter.ts');
    const initial = await store.saveCollabRoomState(room, Uint8Array.from(snapshot));
    const count = await store.appendCollabRoomUpdate(room, Uint8Array.from(edit));
    const transaction = IDBDatabase.prototype.transaction;
    let aborted = false;
    let failed = false;
    try {
      IDBDatabase.prototype.transaction = function (...args: Parameters<typeof transaction>) {
        const tx = transaction.apply(this, args);
        if (!aborted && this.name === 'tw-role-editor-collab-v1' && args[1] === 'readonly') {
          aborted = true;
          queueMicrotask(() => tx.abort());
        }
        return tx;
      };
      try {
        await cache.restoreCollabRoomCache(room);
      } catch {
        failed = true;
      } finally {
        IDBDatabase.prototype.transaction = transaction;
      }
      const retry = await cache.restoreCollabRoomCache(room);
      return { initial, count, aborted, failed, retry: retry && Array.from(retry) };
    } finally {
      await store.deleteCollabRoomState(room);
    }
  }, (() => {
    const doc = new Y.Doc();
    try {
      doc.getMap('test').set('base', 1);
      const snapshot = Y.encodeStateAsUpdate(doc);
      const vector = Y.encodeStateVector(doc);
      doc.getMap('test').set('offline', 2);
      const edit = Y.encodeStateAsUpdate(doc, vector);
      return { room: 'aborted-' + crypto.randomUUID(), snapshot: Array.from(snapshot), edit: Array.from(edit) };
    } finally {
      doc.destroy();
    }
  })());
  expect(result).toMatchObject({ initial: true, count: 1, aborted: true, failed: true });
  expect(result.retry).not.toBeNull();
  const restored = new Y.Doc();
  try {
    Y.applyUpdate(restored, Uint8Array.from(result.retry!));
    expect(restored.getMap('test').toJSON()).toEqual({ base: 1, offline: 2 });
  } finally {
    restored.destroy();
  }
});

test('27. IndexedDB restores concurrent journal writes after snapshot compaction', async ({ page, context }) => {
  const secondTab = await context.newPage();
  await Promise.all([page.goto('/'), secondTab.goto('/')]);
  const room = 'journal-test-' + crypto.randomUUID();
  const left = new Y.Doc();
  const right = new Y.Doc();
  const reopened = new Y.Doc();
  try {
    left.getMap('base').set('legacy', true);
    const snapshot = Y.encodeStateAsUpdate(left);
    Y.applyUpdate(right, snapshot);
    const emit = (doc: Y.Doc, field: string) => {
      const result: number[][] = [];
      doc.on('update', update => result.push([...update]));
      for (let i = 0; i < 35; i++) doc.getArray(field).push([i]);
      return result;
    };
    const leftDeltas = emit(left, 'left');
    const rightDeltas = emit(right, 'right');
    await page.evaluate(async ({ room, snapshot }) => {
      const store = await import('/src/lib/collab/indexedDbStore.ts');
      await store.saveCollabRoomState(room, Uint8Array.from(snapshot));
    }, { room, snapshot: [...snapshot] });
    const write = (tab: Page, deltas: number[][]) => tab.evaluate(async ({ room, deltas }) => {
      const store = await import('/src/lib/collab/roomCacheWriter.ts');
      for (const delta of deltas) {
        if (!await store.writeCollabRoomUpdate(room, Uint8Array.from(delta))) throw new Error('Cache write failed');
      }
    }, { room, deltas });
    await Promise.all([write(page, leftDeltas), write(secondTab, rightDeltas)]);
    await secondTab.reload();
    const recovered = await secondTab.evaluate(async room => {
      const store = await import('/src/lib/collab/indexedDbStore.ts');
      const update = await store.loadCollabRoomState(room);
      return update && [...update];
    }, room);
    expect(recovered).not.toBeNull();
    Y.applyUpdate(reopened, Uint8Array.from(recovered!));
    expect(reopened.getMap('base').get('legacy')).toBe(true);
    expect(reopened.getArray('left').toArray()).toEqual(Array.from({ length: 35 }, (_, i) => i));
    expect(reopened.getArray('right').toArray()).toEqual(Array.from({ length: 35 }, (_, i) => i));
    const journalCount = await secondTab.evaluate(room => new Promise<number>((resolve, reject) => {
      const request = indexedDB.open('tw-role-editor-collab-v1', 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('rooms', 'readonly');
        const count = tx.objectStore('rooms').count(IDBKeyRange.bound([room], [room, []], true, true));
        tx.oncomplete = () => { db.close(); resolve(count.result); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
    }), room);
    expect(journalCount).toBeLessThanOrEqual(5);
  } finally {
    left.destroy();
    right.destroy();
    reopened.destroy();
  }
});

test('28. coalesces simultaneous canvas and inspector motion before a single Pixi render', async ({ page, context }, info) => {
  await importRoleFile(page, await writeRoleFixture(info, 'receiver-coalescing', makeEditorSmokeRole(1)), 1);
  const url = await createWsRoom(page);
  const extra = await Promise.all([context.newPage(), context.newPage()]);
  await Promise.all(extra.map(peer => peer.goto(url)));
  const observer = await context.newPage();
  await observeStage(observer);
  // Count actual stage updates and exercise the original immediate path in
  // the same browser, using an identical burst of decoded live frames.
  await instrumentModule(observer, '**/character-stage/stageDisplaySync.ts*', source =>
    source.replace('syncRemoteDrags(queuedScene,', 'window.dragUpdates++; syncRemoteDrags(queuedScene,')
      .replace('requestStageRender(appRef.current, applyDrag);',
        'if (window.immediateDrag) applyDrag(); requestStageRender(appRef.current, applyDrag);'));
  await observer.goto(url);
  await expect.poll(() => observer.evaluate(() => (window as Probe).engine?.awareness.getStates().size)).toBe(4);
  await expect.poll(() => xAt(observer)).toBe(0);
  const result = await observer.evaluate(async () => {
    const w = window as Probe & { dragUpdates: number; immediateDrag: boolean };
    const { encodeMotion } = await import('/src/lib/collab/livePresence.ts');
    const ids = [...w.engine.awareness.getStates().keys()].filter(id => id !== w.engine.doc.clientID);
    const items = [{ id: 'e2e-deco-1', x: 0, y: 0 }];
    const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const emit = (client: number, sequence: number, dx: number | null, start = false, inspector = false) => {
      const dragPreview = dx === null ? null : inspector
        ? { dragId: 'coalescing', transform: true as const, items: [{ ...items[0], x: dx, rotation: 0, scaleX: 1, scaleY: 1 }], dx: 0, dy: 0 }
        : { dragId: 'coalescing', items, dx, dy: 0 };
      w.engine['handleIncomingFrame'](encodeMotion(client, {
        sequence, cursor: null, dragPreview
      }, start));
    };
    w.dragUpdates = 0;
    for (const id of ids) emit(id, 10_000, 1, true);
    await nextFrame();
    await nextFrame();

    const results = [];
    for (const immediate of [true, false]) {
      w.immediateDrag = immediate;
      w.dragUpdates = 0;
      const offset = immediate ? 100 : 200;
      for (let i = 1; i <= 24; i++) emit(ids[i % ids.length], 10_000 + offset + i, offset + i);
      const beforePaint = w.dragUpdates;
      await nextFrame();
      results.push({ beforePaint, updates: w.dragUpdates, x: w.scene.decoDisplays.get('e2e-deco-1')!.container.x });
    }

    w.dragUpdates = 0;
    for (let i = 1; i <= 24; i++) emit(ids[i % ids.length], 10_500 + i, 500 + i, false, true);
    const beforePaint = w.dragUpdates;
    await nextFrame();
    results.push({ beforePaint, updates: w.dragUpdates, x: w.scene.decoDisplays.get('e2e-deco-1')!.container.x });

    for (const id of ids) emit(id, 12_000, null);
    return results;
  });
  expect(result).toEqual([
    { beforePaint: 24, updates: 24, x: 124 },
    { beforePaint: 0, updates: 1, x: 224 },
    { beforePaint: 0, updates: 1, x: 524 }
  ]);
  await expect.poll(() => xAt(observer)).toBe(0);
});

test('29. restores a large cached room through the Worker and falls back if Workers are unavailable', async ({ page }, info) => {
  const role = makeLargeCollabRole(3000);
  await importRoleFile(page, await writeRoleFixture(info, 'large-worker-restore', role));
  await expect(page.getByTestId('layer-row-' + role.decorations[0].id)).toBeVisible({ timeout: 20_000 });
  const url = await createWsRoom(page, { local: true });
  const roomId = new URL(url).searchParams.get('room');
  expect(roomId).toBeTruthy();

  const source = await page.evaluate(async room => {
    const cache = await import('/src/lib/collab/indexedDbStore.ts');
    const original = await cache.loadCollabRoomState(room!);
    return original && [...original];
  }, roomId);
  expect(source!.length).toBeGreaterThan(256 * 1024);
  const edited = new Y.Doc();
  let update: Uint8Array | undefined;
  try {
    Y.applyUpdate(edited, Uint8Array.from(source!));
    edited.on('update', bytes => { update = bytes; });
    edited.getMap('meta').set('name', 'Restored from large cache');
    await page.evaluate(async ({ room, delta }) => {
      const cache = await import('/src/lib/collab/indexedDbStore.ts');
      await cache.appendCollabRoomUpdate(room!, Uint8Array.from(delta));
    }, { room: roomId, delta: [...update!] });
  } finally {
    edited.destroy();
  }

  const restore = (disableWorker: boolean) => page.evaluate(async ({ room, disableWorker }) => {
    const cache = await import('/src/lib/collab/roomCacheWriter.ts');
    const WorkerConstructor = window.Worker;
    let launches = 0;
    let completed = 0;
    window.Worker = class extends WorkerConstructor {
      constructor(...args: ConstructorParameters<typeof Worker>) {
        if (disableWorker) throw new Error('Worker disabled by test');
        super(...args);
        launches++;
        this.addEventListener('message', event => { if (event.data instanceof Uint8Array) completed++; });
      }
    };
    try {
      const bytes = await cache.restoreCollabRoomCache(room!);
      return { launches, completed, bytes: Array.from(bytes ?? []) };
    } finally {
      window.Worker = WorkerConstructor;
    }
  }, { room: roomId, disableWorker });

  for (const blocked of [false, true]) {
    const result = await restore(blocked);
    expect(result.launches).toBe(blocked ? 0 : 1);
    expect(result.completed).toBe(blocked ? 0 : 1);
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, Uint8Array.from(result.bytes));
      expect(doc.getMap('meta').get('name')).toBe('Restored from large cache');
      expect(doc.getMap('decorations').size).toBe(3000);
    } finally {
      doc.destroy();
    }
  }
});

const decorationTransforms = (p: Page, ids = ['e2e-deco-1'], committed = false) =>
  p.evaluate(({ ids, committed }) => {
    const scene = (window as Probe).scene;
    return ids.map(id => {
      const deco = scene?.decorationsById.get(id);
      if (committed) return deco && [deco.x, deco.y, deco.rotation, deco.scaleX, deco.scaleY];
      const display = scene?.decoDisplays.get(id)?.container;
      return display ? [display.x, display.y, display.rotation * 180 / Math.PI, display.scale.x, display.scale.y]
        .map(value => Math.round(value * 1e8) / 1e8) : null;
    });
  }, { ids, committed });

test('30. held transform and X/Y sliders preview in Pixi and each commit exactly one Undo', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const readExport = async (target: Page, label: string) =>
    findDecoEntry(await readLegacyPayload(await downloadJsonExport(target, info, label + '.json')),
      makeEditorSmokeRole(1).decorations[0].code);
  const original = await readExport(b, 'before-transform');
  for (const control of ['rotate', 'scale', 'ratio', 'pos-x', 'pos-y']) {
    const slider = page.getByTestId('transform-' + control + '-range');
    await slider.scrollIntoViewIfNeeded();
    const box = (await slider.boundingBox())!;
    const move = (amount: number) => page.mouse.move(box.x + box.width * amount, box.y + box.height / 2);
    const initial = await decorationTransforms(b);
    await move(0.62);
    await page.mouse.down();
    await move(0.72);
    const first = await decorationTransforms(page);
    expect(first).not.toEqual(initial);
    await expect.poll(() => decorationTransforms(b)).toEqual(first);
    await move(0.82);
    const latest = await decorationTransforms(page);
    expect(latest).not.toEqual(first);
    await expect.poll(() => decorationTransforms(b)).toEqual(latest);
    await expect.poll(() => b.evaluate(() => {
      const mask = (window as Probe).scene.peerGlowLayer?.byId.get('e2e-deco-1')?.[0];
      return mask && [mask.rotation * 180 / Math.PI, mask.scale.x, mask.scale.y]
        .map(value => Math.round(value * 1e8) / 1e8);
    })).toEqual(latest[0]?.slice(2));
    await expect.poll(() => decorationTransforms(b, undefined, true)).toEqual(initial);
    expect(await readExport(b, control + '-preview-viewer')).toEqual(original);
    if (control === 'rotate' || control === 'pos-x') {
      const download = page.waitForEvent('download');
      // Dispatch the export command without moving focus away from the active slider.
      await page.getByTestId('menu-file').dispatchEvent('click');
      await page.getByTestId('export-json-button').dispatchEvent('click');
      const file = info.outputPath(control + '-preview-editor.json');
      await (await download).saveAs(file);
      expect(findDecoEntry(await readLegacyPayload(file), original.c)).toEqual(original);
    }
    await page.mouse.up();
    await expect.poll(() => decorationTransforms(b, undefined, true))
      .toEqual(await decorationTransforms(page, undefined, true));
    await expect.poll(() => decorationTransforms(b)).toEqual(latest);
    expect(await readExport(b, control + '-committed')).not.toEqual(original);
    await page.keyboard.press('Control+z');
    await expect.poll(() => decorationTransforms(b)).toEqual(initial);
    await expect.poll(() => decorationTransforms(page)).toEqual(initial);
  }
});

test('31. grouped and multi-selected keyboard and number changes preview before blur and pointer cancellation clears', async ({ page, context }, info) => {
  await observeStage(page);
  const role = makeEditorSmokeRole(2, { grouped: true });
  const ids = role.decorations.map(deco => deco.id);
  await importRoleFile(page, await writeRoleFixture(info, 'group-transform', role), ids.length);
  const url = await createWsRoom(page);
  const b = await context.newPage();
  await observeStage(b);
  await b.goto(url);
  const initial = role.decorations.map(deco => [deco.x, deco.y || 0, deco.rotation, deco.scaleX, deco.scaleY]);
  await expect.poll(() => decorationTransforms(b, ids)).toEqual(initial);
  const groupId = await firstGroupId(page);
  await page.getByTestId('group-row-' + groupId).locator('.group-meta').click();
  const rotation = page.getByTestId('transform-rotate-range');
  await rotation.focus();
  await rotation.press('ArrowRight');
  const rotated = await decorationTransforms(page, ids);
  expect(rotated.map(deco => deco?.[2])).toEqual([0.25, 7.25]);
  expect(rotated.map(deco => deco?.slice(0, 2))).not.toEqual(initial.map(deco => deco.slice(0, 2)));
  await expect.poll(() => decorationTransforms(b, ids)).toEqual(rotated);
  await expect.poll(() => decorationTransforms(b, ids, true)).toEqual(initial);
  await rotation.press('Tab');
  await expect.poll(() => decorationTransforms(b, ids, true))
    .toEqual(await decorationTransforms(page, ids, true));
  await page.getByTestId('transform-rotate-number').blur();
  await page.keyboard.press('Control+z');
  await expect.poll(() => decorationTransforms(b, ids)).toEqual(initial);

  await page.getByTestId('group-ungroup-' + groupId).click();
  await expect(b.getByTestId('group-row-' + groupId)).toHaveCount(0);
  await page.keyboard.press('Escape');
  const scale = page.getByTestId('transform-scale-number');
  await expect(scale).toBeDisabled();
  const badge = (id: string) => page.getByTestId('layer-row-' + id).locator('.layer-badge');
  await badge(ids[0]).click();
  await badge(ids[1]).click({ modifiers: ['ControlOrMeta'] });
  await scale.fill('1.5');
  const scaled = await decorationTransforms(page, ids);
  expect(scaled.map(deco => deco?.[3])).toEqual([1.5, 1.5]);
  await expect.poll(() => decorationTransforms(b, ids)).toEqual(scaled);
  await expect.poll(() => decorationTransforms(b, ids, true)).toEqual(initial);
  await scale.press('Tab');
  await expect.poll(() => decorationTransforms(b, ids, true))
    .toEqual(await decorationTransforms(page, ids, true));

  const ratio = page.getByTestId('transform-ratio-range');
  const box = (await ratio.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.75, box.y + box.height / 2);
  await page.mouse.down();
  await expect.poll(() => decorationTransforms(b, ids)).not.toEqual(scaled);
  await ratio.dispatchEvent('pointercancel', { pointerType: 'mouse', pointerId: 1 });
  await page.mouse.up();
  await expect.poll(() => decorationTransforms(b, ids)).toEqual(scaled);
  await expect.poll(() => decorationTransforms(page, ids)).toEqual(scaled);

  await scale.fill('2');
  await expect.poll(() => decorationTransforms(b, ids)).not.toEqual(scaled);
  await scale.press('Escape');
  await expect.poll(() => decorationTransforms(b, ids)).toEqual(scaled);
  await expect.poll(() => decorationTransforms(page, ids)).toEqual(scaled);
  await page.keyboard.press('Control+z');
  await expect.poll(() => decorationTransforms(b, ids)).toEqual(initial);
});

test('a pending inspector edit never applies to a replacement layer with the same id', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const rotation = page.getByTestId('transform-rotate-number');
  const committed = (p: Page) => p.evaluate(() => (window as Probe).engine.committedRole().decorations[0].rotation);
  await rotation.fill('25');
  await expect.poll(() => decorationTransforms(page)).toEqual([[0, 0, 25, 1, 1]]);
  expect(await committed(page)).toBe(0);
  // A single update can contain both a deletion and recreation, so there is
  // no intermediate render in which the old layer ID is absent.
  await b.evaluate(() => {
    const { engine } = window as Probe;
    const layers = engine.doc.getMap<import('yjs').Map<unknown>>('decorations');
    const id = 'e2e-deco-1';
    const replacement = layers.get(id)!.clone();
    replacement.set('rotation', 70);
    engine.doc.transact(() => {
      layers.delete(id);
      layers.set(id, replacement);
    });
  });
  await expect.poll(() => committed(page)).toBe(70);
  await rotation.press('Tab');
  for (const p of [page, b]) {
    await expect.poll(() => committed(p)).toBe(70);
  }
  await expect.poll(() => decorationTransforms(page)).toEqual([[0, 0, 70, 1, 1]]);
});

test('32. concurrent transforms prioritize local input, merge changed fields and clear on disconnect', async ({ page, context }, info) => {
  const { b, url } = await pair(page, info);
  const observer = await context.newPage();
  await observeStage(observer);
  await observer.goto(url);
  await expect.poll(() => decorationTransforms(observer)).toEqual([[0, 0, 0, 1, 1]]);
  await b.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  const rotation = page.getByTestId('transform-rotate-number');
  const scale = b.getByTestId('transform-scale-number');
  await rotation.fill('30');
  await expect.poll(() => decorationTransforms(observer)).toEqual([[0, 0, 30, 1, 1]]);
  await scale.fill('1.5');
  await expect.poll(() => decorationTransforms(observer)).toEqual([[0, 0, 0, 1.5, 1.5]]);
  await expect.poll(() => decorationTransforms(page)).toEqual([[0, 0, 30, 1, 1]]);
  await expect.poll(() => decorationTransforms(b)).toEqual([[0, 0, 0, 1.5, 1.5]]);
  await scale.press('Tab');
  await expect.poll(() => decorationTransforms(page)).toEqual([[0, 0, 30, 1.5, 1.5]]);
  await rotation.press('Tab');
  for (const viewer of [page, b, observer]) {
    await expect.poll(() => decorationTransforms(viewer, undefined, true)).toEqual([[0, 0, 30, 1.5, 1.5]]);
  }
  await rotation.fill('60');
  await expect.poll(() => decorationTransforms(observer)).toEqual([[0, 0, 60, 1.5, 1.5]]);
  await expect.poll(() => decorationTransforms(observer, undefined, true)).toEqual([[0, 0, 30, 1.5, 1.5]]);
  await page.close();
  await expect.poll(() => decorationTransforms(observer)).toEqual([[0, 0, 30, 1.5, 1.5]]);

  await scale.fill('2');
  await expect.poll(() => decorationTransforms(observer)).toEqual([[0, 0, 30, 2, 2]]);
  await observer.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await observer.keyboard.press('Delete');
  await expect.poll(() => decorationTransforms(b)).toEqual([null]);
  await observer.keyboard.press('Control+z');
  await expect.poll(() => decorationTransforms(b)).toEqual([[0, 0, 30, 1.5, 1.5]]);
  await expect.poll(() => decorationTransforms(observer)).toEqual([[0, 0, 30, 1.5, 1.5]]);
});

test('33. a legacy client still receives the final transform and its Undo', async ({ page }, info) => {
  const { b } = await pair(page, info, false, true);
  const rotation = page.getByTestId('transform-rotate-number');
  await rotation.fill('40');
  await expect.poll(() => decorationTransforms(page)).toEqual([[0, 0, 40, 1, 1]]);
  await expect.poll(() => decorationTransforms(b)).toEqual([[0, 0, 0, 1, 1]]);
  await rotation.press('Tab');
  await expect.poll(() => decorationTransforms(b)).toEqual([[0, 0, 40, 1, 1]]);
  await page.keyboard.press('Control+z');
  await expect.poll(() => decorationTransforms(b)).toEqual([[0, 0, 0, 1, 1]]);
});

test('34. group and multi-selection X/Y previews preserve the hit index and clear on cancel or disconnect', async ({ page, context }, info) => {
  await observeStage(page);
  const role = makeEditorSmokeRole(2, { grouped: true });
  const ids = role.decorations.map(deco => deco.id);
  await importRoleFile(page, await writeRoleFixture(info, 'group-position-preview', role), ids.length);
  const url = await createWsRoom(page);
  const b = await context.newPage();
  await observeStage(b);
  await b.goto(url);
  const initial = role.decorations.map(deco => [deco.x, deco.y || 0, deco.rotation, deco.scaleX, deco.scaleY]);
  await expect.poll(() => decorationTransforms(b, ids)).toEqual(initial);
  const groupId = await firstGroupId(page);
  await page.getByTestId('group-row-' + groupId).locator('.group-meta').click();
  const x = page.getByTestId('transform-pos-x-range');
  const canvas = b.locator('.pixi-host canvas').first();
  await x.focus();
  await x.press('ArrowRight');
  const first = initial.map(([px, py, ...rest]) => [px + 0.1, py, ...rest]);
  await expect.poll(() => decorationTransforms(b, ids)).toEqual(first);
  await canvas.hover();
  await expect.poll(() => b.evaluate(() => !!(window as Probe).scene.decorationHitIndex)).toBe(true);
  await b.evaluate(() => {
    const probe = window as Probe;
    probe.saved = probe.scene.decorationHitIndex;
  });
  await x.press('ArrowRight');
  const moved = initial.map(([px, py, ...rest]) => [px + 0.2, py, ...rest]);
  const rounded = async (viewer: Page, committed = false) =>
    (await decorationTransforms(viewer, ids, committed)).map(deco => deco?.map(value => Math.round(value * 1e8) / 1e8));
  await expect.poll(() => decorationTransforms(b, ids)).toEqual(moved);
  await expect.poll(() => decorationTransforms(b, ids, true)).toEqual(initial);
  await expect.poll(() => b.evaluate(() => {
    const probe = window as Probe;
    const index = probe.scene.decorationHitIndex;
    const coordinate = index?.pending?.get('e2e-deco-1')?.x ?? index?.entriesById.get('e2e-deco-1')?.tx;
    return {
      reused: index === probe.saved,
      moved: coordinate !== undefined && Math.abs(coordinate - 0.2) < 1e-8
    };
  })).toEqual({ reused: true, moved: true });
  await x.blur();
  await expect.poll(() => rounded(page, true)).toEqual(moved);
  await expect.poll(() => decorationTransforms(b, ids, true)).toEqual(await decorationTransforms(page, ids, true));
  await page.keyboard.press('Control+z');
  await expect.poll(() => decorationTransforms(b, ids)).toEqual(initial);

  await page.getByTestId('group-ungroup-' + groupId).click();
  await expect(b.getByTestId('group-row-' + groupId)).toHaveCount(0);
  const y = page.getByTestId('transform-pos-y-number');
  await page.keyboard.press('Escape');
  await expect(y).toBeDisabled();
  const badge = (id: string) => page.getByTestId('layer-row-' + id).locator('.layer-badge');
  await badge(ids[0]).click();
  await badge(ids[1]).click({ modifiers: ['ControlOrMeta'] });
  await y.fill('30');
  await expect.poll(() => decorationTransforms(b, ids)).not.toEqual(initial);
  const previewed = await decorationTransforms(b, ids);
  expect(previewed.map((deco, i) => deco?.[1] === initial[i][1])).toEqual([false, false]);
  await expect.poll(() => decorationTransforms(b, ids, true)).toEqual(initial);
  await y.press('Enter');
  await expect.poll(() => rounded(page, true)).toEqual(previewed);
  await expect.poll(() => decorationTransforms(b, ids, true)).toEqual(await decorationTransforms(page, ids, true));
  await page.keyboard.press('Control+z');
  await expect.poll(() => decorationTransforms(b, ids)).toEqual(initial);
  await y.fill('40');
  await expect.poll(() => decorationTransforms(b, ids)).not.toEqual(initial);
  await y.press('Escape');
  await expect.poll(() => decorationTransforms(b, ids)).toEqual(initial);
  await y.fill('50');
  await expect.poll(() => decorationTransforms(b, ids)).not.toEqual(initial);
  await page.close();
  await expect.poll(() => decorationTransforms(b, ids)).toEqual(initial);
});

test('35. large inspector X moves use one origin list, support late join and clear while congested', async ({ page, context }, info) => {
  await page.addInitScript(() => {
    const probe = window as Window & { inspectorBuffered?: number };
    const actual = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'bufferedAmount')!.get!;
    Object.defineProperty(WebSocket.prototype, 'bufferedAmount', {
      configurable: true,
      get() { return probe.inspectorBuffered ?? actual.call(this); }
    });
  });
  const frames: { bytes: number; items: unknown; id: string }[] = [];
  const decoded = new Map<number, Motion>();
  page.on('websocket', ws => ws.on('framesent', ({ payload }) => {
    if (!Buffer.isBuffer(payload) || (payload[0] !== 3 && payload[0] !== 5)) return;
    const packet = decodeMotion(payload.subarray(1), decoded);
    if (!packet) return;
    decoded.set(packet.client, packet);
    const drag = packet.dragPreview;
    if (drag?.dragId.startsWith('transform:')) frames.push({ bytes: payload.length, items: drag.items, id: drag.dragId });
  }));
  const { b, url } = await pair(page, info, true);
  const origins = makeLargeCollabRole(600).decorations;
  const first = origins[0], last = origins[599];
  const lastAt = (x: number) => last.x + x - first.x;
  const committed = (p: Page) => p.evaluate(id =>
    (window as Probe).engine.committedRole().decorations.find(deco => deco.id === id)?.x, last.id);
  await page.keyboard.press('Control+a');
  const x = page.getByTestId('transform-pos-x-number');
  await x.fill('-10.1');
  await expect.poll(() => xAt(b, last.id)).toBeCloseTo(lastAt(-10.1));
  await x.fill('-8.2');
  await expect.poll(() => xAt(b, last.id)).toBeCloseTo(lastAt(-8.2));
  await x.fill('-6.3');
  await expect.poll(() => xAt(b, last.id)).toBeCloseTo(lastAt(-6.3));
  // The other page may paint the move before Playwright delivers the
  // originating page's WebSocket event to this process.
  await expect.poll(() => frames.length, { timeout: 5_000 }).toBe(3);
  expect(frames[0].items).toHaveLength(600);
  expect(frames[0].bytes).toBeGreaterThan(1_000);
  for (const move of frames.slice(1)) {
    expect(move.id).toBe(frames[0].id);
    expect(move.items).toBe(frames[0].items);
    expect(move.bytes).toBeLessThan(128);
  }
  expect(await committed(b)).toBe(last.x);

  const late = await context.newPage();
  await observeStage(late);
  await late.goto(url);
  await expect.poll(() => xAt(late, last.id)).toBeCloseTo(lastAt(-6.3));
  expect(await committed(late)).toBe(last.x);
  await x.press('Enter');
  await expect.poll(() => committed(page)).toBeCloseTo(lastAt(-6.3));
  await expect.poll(() => committed(b)).toBeCloseTo(lastAt(-6.3));
  await expect.poll(() => committed(late)).toBeCloseTo(lastAt(-6.3));
  await page.keyboard.press('Control+z');
  await expect.poll(() => committed(b)).toBe(last.x);
  await expect.poll(() => xAt(late, last.id)).toBe(last.x);

  await x.fill('-3');
  await expect.poll(() => xAt(b, last.id)).toBeCloseTo(lastAt(-3));
  await page.evaluate(() => { (window as Window & { inspectorBuffered?: number }).inspectorBuffered = 70_000; });
  await x.fill('0');
  const beforeCancel = frames.length;
  await x.press('Escape');
  await expect.poll(() => xAt(b, last.id)).toBe(last.x);
  await page.evaluate(async () => {
    (window as Window & { inspectorBuffered?: number }).inspectorBuffered = 0;
    await new Promise(resolve => setTimeout(resolve, 100));
  });
  expect(frames).toHaveLength(beforeCancel);
  expect(await committed(b)).toBe(last.x);
});

test('36. inspector previews fall back to exact per-layer coordinates for non-uniform moves', async ({ page, context }, info) => {
  await observeStage(page);
  const role = makeEditorSmokeRole(2);
  const ids = role.decorations.map(deco => deco.id);
  await importRoleFile(page, await writeRoleFixture(info, 'non-uniform-inspector', role), ids.length);
  const url = await createWsRoom(page);
  const b = await context.newPage();
  await observeStage(b);
  await b.goto(url);
  await expect.poll(() => xAt(b, ids[1])).toBe(8);
  await expect.poll(() => page.evaluate(() => (window as Probe).engine.awareness.getStates().size)).toBe(2);
  await page.evaluate(async () => {
    const { nextTransformPreview } = await import('/src/lib/editor/transformPreviewDraft.ts');
    const engine = (window as Probe).engine;
    const baseline = engine.committedRole().decorations;
    const compact = nextTransformPreview(null, baseline.map(d => ({ ...d, x: d.x + 5 })), baseline, () => 'transform:compact-e2e');
    engine.setLocalTransformPreview(compact);
  });
  await expect.poll(() => xAt(b, ids[1])).toBe(13);
  await page.evaluate(async () => {
    const { nextTransformPreview } = await import('/src/lib/editor/transformPreviewDraft.ts');
    const engine = (window as Probe).engine;
    const baseline = engine.committedRole().decorations;
    const compact = nextTransformPreview(null, baseline.map(d => ({ ...d, x: d.x + 5 })), baseline, () => 'transform:compact-e2e');
    const uneven = baseline.map((d, i) => ({ ...d, x: d.x + 6 + i * 0.125 }));
    engine.setLocalTransformPreview(nextTransformPreview(compact, uneven, baseline, () => 'transform:snapshot-e2e'));
  });
  await expect.poll(() => decorationTransforms(b, ids))
    .toEqual([[6, 0, 0, 1, 1], [14.125, -6, 7, 1, 1]]);
  await expect.poll(() => b.evaluate(() => (window as Probe).scene.remoteTransformPositions?.size)).toBe(2);
  await page.close();
  await expect.poll(() => decorationTransforms(b, ids)).toEqual([[0, 0, 0, 1, 1], [8, -6, 7, 1, 1]]);
});

test('37. older cursor motion cannot overwrite a newer overlapping preview in the same frame', async ({ page, context }, info) => {
  await importRoleFile(page, await writeRoleFixture(info, 'same-frame-overlap', makeEditorSmokeRole(2)), 2);
  const url = await createWsRoom(page);
  const editors = await Promise.all([context.newPage(), context.newPage()]);
  await Promise.all(editors.map(editor => editor.goto(url)));
  const observer = await context.newPage();
  await observeStage(observer);
  await observer.goto(url);
  await expect(observer.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 15_000 });
  await expect.poll(() => observer.evaluate(() => (window as Probe).engine?.awareness.getStates().size), { timeout: 15_000 }).toBe(4);
  await expect.poll(() => xAt(observer, 'e2e-deco-2'), { timeout: 15_000 }).toBe(8);

  const samples = await observer.evaluate(async () => {
    const { encodeMotion } = await import('/src/lib/collab/livePresence.ts');
    const { engine, scene } = window as Probe;
    const peers = [...engine.awareness.getStates().keys()].filter(id => id !== engine.doc.clientID);
    const [a, b, c] = peers;
    const [shared, separate] = ['e2e-deco-1', 'e2e-deco-2'];
    const emit = (client: number, sequence: number, id: string, x: number, dx: number | null, start = false, cursorX = 0) => {
      engine['handleIncomingFrame'](encodeMotion(client, {
        sequence, cursor: { x: cursorX, y: 0 },
        dragPreview: dx === null ? null : { dragId: String(client), items: [{ id, x, y: 0 }], dx, dy: 0 }
      }, start));
    };
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const read = () => ({
      positions: [shared, separate].map(id => scene.decoDisplays.get(id)?.container.x),
      committed: [shared, separate].map(id => scene.decorationsById.get(id)?.x)
    });
    emit(a, 10_000, shared, 0, 10, true);
    emit(b, 10_000, shared, 0, 20, true);
    emit(c, 10_000, separate, 8, 30, true);
    await frame();
    await frame();
    const before = read();

    // The two packets arrive before the observer renders its next frame.
    emit(a, 10_001, shared, 0, 10, false, 1);
    emit(c, 10_001, separate, 8, 40);
    await frame();
    return { before, after: read() };
  });
  expect(samples).toEqual({
    before: { positions: [20, 38], committed: [0, 8] },
    after: { positions: [20, 48], committed: [0, 8] }
  });

  await observer.evaluate(async () => {
    const { encodeMotion } = await import('/src/lib/collab/livePresence.ts');
    const { engine } = window as Probe;
    const [, b] = [...engine.awareness.getStates().keys()].filter(id => id !== engine.doc.clientID);
    engine['handleIncomingFrame'](encodeMotion(b, {
      sequence: 10_002, cursor: { x: 0, y: 0 }, dragPreview: null
    }, false));
  });
  await expect.poll(() => xAt(observer)).toBe(10);
  await expect.poll(() => decorationTransforms(observer, ['e2e-deco-1', 'e2e-deco-2'], true))
    .toEqual([[0, 0, 0, 1, 1], [8, -6, 7, 1, 1]]);
});

test('38. escaping a held slider stops that gesture until the next input', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const range = page.getByTestId('transform-rotate-range');
  const number = page.getByTestId('transform-rotate-number');
  const angles = async (target: Page, committed = false) =>
    (await decorationTransforms(target, undefined, committed))[0]?.[2];
  await number.fill('10');
  await number.press('Enter');
  await expect.poll(() => angles(b, true)).toBe(10);

  await range.scrollIntoViewIfNeeded();
  const box = (await range.boundingBox())!;
  const move = (position: number) => page.mouse.move(box.x + box.width * position, box.y + box.height / 2);
  await move(0.65);
  await page.mouse.down();
  await move(0.75);
  await expect.poll(() => angles(b)).toBeGreaterThan(10);
  await page.keyboard.press('Escape');
  await expect.poll(() => angles(b)).toBe(10);
  await move(0.85);
  await expect(number).toHaveValue('10');
  await page.mouse.up();
  await expect.poll(() => angles(page)).toBe(10);
  await expect.poll(() => angles(b, true)).toBe(10);

  await range.focus();
  await range.press('ArrowRight');
  await expect.poll(() => angles(b)).toBe(10.25);
  await range.press('Escape');
  await expect.poll(() => angles(b)).toBe(10);
  await page.keyboard.press('Control+z');
  await expect.poll(() => angles(b, true)).toBe(0);
});

test('39. number inputs preserve typed negatives and cancel an unfinished draft on blur', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const number = page.getByTestId('transform-rotate-number');
  const angle = async (committed = false) => (await decorationTransforms(b, undefined, committed))[0]?.[2];
  await number.focus();
  await number.press('ControlOrMeta+a');
  await number.press('Backspace');
  await expect(number).toHaveValue('');
  await number.pressSequentially('-25.5');
  await expect(number).toHaveValue('-25.5');
  await expect.poll(() => angle()).toBe(-25.5);
  await expect.poll(() => angle(true)).toBe(0);
  await number.press('Enter');
  await expect.poll(() => angle(true)).toBe(-25.5);
  await page.keyboard.press('Control+z');
  await expect.poll(() => angle(true)).toBe(0);

  await number.fill('30');
  await expect.poll(() => angle()).toBe(30);
  await number.press('ControlOrMeta+a');
  await number.press('Backspace');
  await expect(number).toHaveValue('');
  await number.blur();
  await expect(number).toHaveValue('0');
  await expect.poll(() => angle()).toBe(0);
  await expect.poll(() => angle(true)).toBe(0);
});

for (const startsHidden of [false, true]) {
  test(`nested HEAD ungroup Undo and Redo preserve a peer visibility edit (initially hidden: ${startsHidden})`, async ({ page, context }, info) => {
    test.setTimeout(90_000);
    const role = makeEditorSmokeRole(3);
    role.headLayer.visible = !startsHidden;
    role.groups = [
      { id: 'head-parent', name: 'Head parent', visible: true, members: [
        { type: 'group', id: 'head-child' }, { type: 'layer', id: 'e2e-deco-2' }
      ] },
      { id: 'head-child', name: 'Head child', visible: true, members: [
        { type: 'layer', id: HEAD_LAYER_ID }, { type: 'layer', id: 'e2e-deco-1' }
      ] }
    ];
    await importRoleFile(page, await writeRoleFixture(info, 'nested-head-ungroup', role), 3);
    const room = await createWsRoom(page);
    const guest = await context.newPage();
    await guest.goto(room);
    const peers = [page, guest];
    const connected = async (p: Page) => {
      await expect(p.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 20_000 });
    };
    const expectState = async (p: Page, nested: boolean, hidden: boolean) => {
      await expect(p.getByTestId('group-row-head-parent')).toHaveAttribute('data-depth', '0');
      const child = p.getByTestId('group-row-head-child');
      if (nested) await expect(child).toHaveAttribute('data-depth', '1');
      else await expect(child).toHaveCount(0);
      const head = p.getByTestId('layer-row-head');
      await expect(head).toHaveClass(/group-child/);
      if (hidden) await expect(head).toHaveClass(/muted/);
      else await expect(head).not.toHaveClass(/muted/);
      await expect.poll(async () => [...await visibleLayerIds(p)].sort()).toEqual([
        'e2e-deco-1', 'e2e-deco-2', 'e2e-deco-3', 'head'
      ]);
    };
    for (const p of peers) {
      await connected(p);
      await expectState(p, true, startsHidden);
    }
    await page.getByTestId('group-ungroup-head-child').click();
    for (const p of peers) await expectState(p, false, false);

    await guest.getByTestId('layer-visibility-head').click();
    for (const p of peers) await expectState(p, false, true);
    await page.getByTestId('undo-button').click();
    for (const p of peers) await expectState(p, true, true);
    await page.getByTestId('redo-button').click();
    for (const p of peers) await expectState(p, false, true);

    await guest.getByTestId('layer-visibility-head').click();
    for (const p of peers) await expectState(p, false, false);
    const fresh = await context.browser()!.newPage();
    try {
      await fresh.goto(room);
      await connected(fresh);
      await expectState(fresh, false, false);
    } finally {
      await fresh.close();
    }
  });
}

test('leaving a room releases stage listeners even when the decoration atlas failed', async ({ page, browser }, info) => {
  const role = makeEditorSmokeRole(2);
  // A different body scale makes join and leave replace the Pixi scene.
  role.partScales = { head: 1.15, hand: 1, foot: 1, cape: 1 };
  await importRoleFile(page, await writeRoleFixture(info, 'unavailable-atlas', role), 2);
  const room = await createWsRoom(page, { password: 'atlas-teardown-test' });
  const guest = await browser.newPage();
  try {
    await guest.route('**/assets/gaf/decorations.png', route => route.fulfill({ status: 503, body: '' }));
    await instrumentModule(guest, '**/character-stage/stageApplicationLifecycle.ts*', source =>
      source.replace(
        'const baseTexture = Texture.from(url).baseTexture;',
        '$& if (url.endsWith("/decorations.png")) window.testAtlas = new WeakRef(baseTexture);'
      ));
    const listenerCounts = () => guest.evaluate(() => {
      const atlas = (window as Window & { testAtlas?: WeakRef<import('pixi.js').BaseTexture> }).testAtlas?.deref();
      if (!atlas) return undefined;
      return { valid: atlas.valid, loaded: atlas.listenerCount('loaded'), update: atlas.listenerCount('update') };
    });
    await guest.goto('/');
    let firstLeave: Awaited<ReturnType<typeof listenerCounts>>;
    for (let cycle = 0; cycle < 3; cycle++) {
      await guest.getByTestId('collab-open-button').click();
      await guest.getByTestId('collab-tab-join').click();
      await guest.getByTestId('collab-join-input').fill(room);
      await guest.getByTestId('collab-join-password-input').fill('atlas-teardown-test');
      await guest.getByTestId('collab-join-submit').click();
      await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
      await expect(guest.getByTestId('layer-row-e2e-deco-1')).toBeVisible();
      // No instrumented application state is needed beyond the atlas listener counts.
      await expect.poll(listenerCounts, { timeout: 15_000 }).toMatchObject({ valid: false });
      const dialog = guest.getByTestId('collab-dialog');
      if (await dialog.isVisible()) await dialog.locator('.modal-close').click();
      await guest.getByTestId('collab-leave-button').click();
      await expect(guest.getByTestId('layer-row-e2e-deco-1')).toHaveCount(0);
      await guest.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      if (cycle === 0) {
        firstLeave = await listenerCounts();
        expect(firstLeave).toMatchObject({ valid: false });
      } else {
        await expect.poll(listenerCounts).toEqual(firstLeave);
      }
    }
  } finally {
    await guest.close();
  }
});

test('a room rebuild recovers decorations after a temporary atlas outage without reloading the tab', async ({ page, browser }, info) => {
  const role = makeEditorSmokeRole(2);
  // Use a different body scale so joining rebuilds the actor scene.
  role.partScales = { head: 1.15, hand: 1, foot: 1, cape: 1 };
  await importRoleFile(page, await writeRoleFixture(info, 'atlas-recovery', role), 2);
  const room = await createWsRoom(page, { password: 'atlas-recovery-test' });
  const guest = await browser.newPage();
  let outage = true;
  try {
    await guest.route('**/assets/gaf/decorations.png', route =>
      outage ? route.fulfill({ status: 503, body: '' }) : route.continue());
    await instrumentModule(guest, '**/character-stage/stageSceneLifecycle.ts*', source =>
      source.replace(/sceneRef\.current\s*=\s*scene;/, '$& window.scene = scene;'));
    const visibleSprites = () => guest.evaluate(() => {
      let count = 0;
      for (const display of (window as Probe).scene?.decoDisplays.values() ?? []) {
        if (display.container.children.some(child => 'texture' in child && (child as import('pixi.js').Sprite).texture.valid)) count++;
      }
      return count;
    });
    const join = async () => {
      await guest.getByTestId('collab-open-button').click();
      await guest.getByTestId('collab-tab-join').click();
      await guest.getByTestId('collab-join-input').fill(room);
      await guest.getByTestId('collab-join-password-input').fill('atlas-recovery-test');
      await guest.getByTestId('collab-join-submit').click();
      await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
      await expect(guest.getByTestId('layer-row-e2e-deco-1')).toBeVisible();
      const dialog = guest.getByTestId('collab-dialog');
      if (await dialog.isVisible()) await dialog.locator('.modal-close').click();
      await expect.poll(() => guest.evaluate(() => (window as Probe).scene?.decoDisplays.size)).toBe(2);
    };
    await guest.goto('/');
    await join();
    expect(await visibleSprites()).toBe(0);
    outage = false;
    await guest.getByTestId('collab-leave-button').click();
    await expect(guest.getByTestId('layer-row-e2e-deco-1')).toHaveCount(0);
    await join();
    await expect.poll(visibleSprites).toBe(2);
  } finally {
    await guest.close();
  }
});

test('an unchanged room scene recovers existing decoration textures on reconnect or rejoin', async ({page,browser},info) => {
  test.setTimeout(120_000);
  const role=makeEditorSmokeRole(2);
  role.partScales={head:1.15,hand:1,foot:1,cape:1};
  await importRoleFile(page,await writeRoleFixture(info,'atlas-live',role),2);
  const room=await createWsRoom(page,{password:'atlas-live'});
  const local=await writeRoleFixture(info,'atlas-live-local',{...role,decorations:[],headLayerIndex:0});
  for (const mode of ['online', 'rejoin']) {
    const guest=await browser.newPage();
    let deny=true;
    const requests:number[]=[];
    try {
      await guest.route('**/assets/gaf/decorations.png',async route=>{
        if(deny){
          requests.push(503);
          await route.fulfill({status:503,body:''});
        }else{
          const response=await route.fetch();
          requests.push(response.status());
          await route.fulfill({response});
        }
      });
      await instrumentModule(guest,'**/character-stage/stageSceneLifecycle.ts*',source=>source.replace(
        /sceneRef\.current\s*=\s*scene;/,'$& window.scene = scene; window.sceneBuilds = (window.sceneBuilds||0)+1; window.sceneHeadScale = buildRole.partScales?.head;'));
      const state=()=>guest.evaluate(()=>{
        const w=window as Probe & {sceneBuilds:number; sceneHeadScale?:number};
        const scene=w.scene;
        let valid=0;
        for(const display of scene?.decoDisplays.values()??[]){
          if(display.container.children.some(child=>'texture' in child && (child as import('pixi.js').Sprite).texture.valid)) valid++;
        }
        return {builds:w.sceneBuilds,headScale:w.sceneHeadScale,count:scene?.decoDisplays.size,valid,failed:scene?.failedTextures.has('/assets/gaf/decorations.png')};
      });
      const join=async()=>{
        await guest.getByTestId('collab-open-button').click();
        await guest.getByTestId('collab-tab-join').click();
        await guest.getByTestId('collab-join-input').fill(room);
        await guest.getByTestId('collab-join-password-input').fill('atlas-live');
        await guest.getByTestId('collab-join-submit').click();
        await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
        const dialog=guest.getByTestId('collab-dialog');
        if(await dialog.isVisible()) await dialog.locator('.modal-close').click();
        await expect.poll(async()=> (await state()).count).toBe(2);
      };
      await importRoleFile(guest,local,0);
      await expect.poll(state).toMatchObject({ count: 0, headScale: 1.15 });
      const beforeBuilds=(await state()).builds;
      await join();
      expect(await state()).toMatchObject({count:2,valid:0});
      const initial=await state();
      expect(initial.builds).toBe(beforeBuilds);
      expect(requests).toContain(503);
      deny=false;
      if(mode==='online'){
        await guest.context().setOffline(true);
        collabServer.dropAllSockets();
        await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-reconnecting/);
        await guest.context().setOffline(false);
        await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/,{timeout:12000});
      } else {
        await guest.getByTestId('collab-leave-button').click();
        await expect.poll(async()=> (await state()).count).toBe(0);
        await join();
      }
      await expect.poll(async()=> (await state()).valid).toBe(2);
      expect((await state()).builds).toBe(initial.builds);
      expect(requests.filter(status => status === 200)).toHaveLength(1);
    } finally { await guest.close(); }
  }
});

test('focused fill slider adjusts coverage without moving a selected layer on either peer', async ({ page }, info) => {
  const { b } = await pair(page, info);
  await page.locator('[data-tab-mode="extra"]').click();
  await page.getByTestId('extra-entry-black-area-fill-button').click();
  const layer = page.getByTestId('layer-row-e2e-deco-1');
  await expect(layer).toHaveClass(/selected/);
  const coverage = page.getByTestId('black-fill-target-coverage');
  const preferred = page.getByTestId('black-fill-preferred-layers');
  const unlimited = page.getByTestId('black-fill-unlimited-budget');
  await expect(unlimited).toBeChecked();
  await preferred.fill('40');
  await expect(unlimited).not.toBeChecked();
  const x = await xAt(page);
  expect(x).toBe(0);
  await coverage.press('End');
  await expect(coverage).toHaveValue('100');
  await expect(preferred).toBeEnabled();
  await expect(preferred).toHaveValue('40');
  await coverage.press('ArrowLeft');
  await expect.poll(async () => ({
    coverage: Number(await coverage.inputValue()),
    localX: await xAt(page),
    peerX: await xAt(b)
  })).toEqual({ coverage: 99, localX: x, peerX: x });
  await expect(preferred).toHaveValue('40');
  await coverage.blur();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => xAt(b)).toBe(1);
});

for (const selectionSize of [1, 2]) {
  test(`same-gap offline reorders remain undoable after a peer splits the tied keys (${selectionSize} layers)`, async ({ page, context }, info) => {
    const [second, third, splitter] = await Promise.all(Array.from({ length: 3 }, () => context.newPage()));
    const peers = [page, second, third, splitter];
    await Promise.all(peers.map(p => p.setViewportSize({ width: 1440, height: 1500 })));
    const id = (n: number) => 'e2e-deco-' + n;
    const order = (...ids: number[]) => [...ids.map(id), 'head'];
    const joined = (p: Page) => expect(p.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
    const hasOrder = (p: Page, expected: string[]) => expect.poll(() => visibleLayerIds(p)).toEqual(expected);
    const sortBefore = async (p: Page, moving: number, anchor: number) => {
      await p.bringToFront();
      const handle = p.getByTestId('layer-drag-' + id(moving));
      const target = p.getByTestId('layer-row-' + id(anchor));
      await expect(handle).toBeInViewport();
      await expect(target).toBeInViewport();
      await pointerDrag(p, handle, target, 0.15);
    };
    const multi = selectionSize === 2;
    const start = Array.from({ length: multi ? 11 : 8 }, (_, i) => i + 1);
    const selections = multi ? [[5, 6], [7, 8], [9, 10]] : [[5], [6], [7]];
    await importRoleFile(page, await writeRoleFixture(info, 'offline-same-gap', makeEditorSmokeRole(start.length)), start.length);
    const url = await createWsRoom(page);
    await Promise.all(peers.slice(1).map(p => p.goto(url)));
    await Promise.all(peers.map(async p => {
      await joined(p);
      await hasOrder(p, order(...start));
    }));

    collabServer.setAcceptingWs(false);
    collabServer.dropAllSockets();
    await Promise.all(peers.map(p => expect(p.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/)));
    for (const [index, p] of peers.slice(0, 3).entries()) {
      const moved = selections[index];
      if (multi) {
        await p.getByTestId('layer-row-' + id(moved[0])).locator('.layer-badge').click();
        await p.getByTestId('layer-row-' + id(moved[1])).locator('.layer-badge').click({ modifiers: ['ControlOrMeta'] });
      }
      await sortBefore(p, moved[0], 2);
      await hasOrder(p, order(1, ...moved, ...start.slice(1).filter(n => !moved.includes(n))));
    }
    collabServer.setAcceptingWs(true);
    const tied = multi ? order(1, 5, 7, 9, 10, 6, 8, 2, 3, 4, 11) : order(1, 5, 6, 7, 2, 3, 4, 8);
    // Reconnect backoff can reach 15s. Check ordering only once every peer is online.
    await Promise.all(peers.map(p =>
      expect(p.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 20_000 })
    ));
    await Promise.all(peers.map(p => hasOrder(p, tied)));

    await sortBefore(splitter, multi ? 11 : 8, multi ? 7 : 6);
    const split = multi ? order(1, 5, 11, 7, 9, 10, 6, 8, 2, 3, 4) : order(1, 5, 8, 6, 7, 2, 3, 4);
    await Promise.all(peers.map(p => hasOrder(p, split)));
    await second.getByTestId('undo-button').click();
    const undone = multi ? order(1, 5, 11, 9, 10, 6, 2, 3, 4, 7, 8) : order(1, 5, 8, 7, 2, 3, 4, 6);
    await Promise.all(peers.map(p => hasOrder(p, undone)));
    await second.getByTestId('redo-button').click();
    await Promise.all(peers.map(p => hasOrder(p, split)));

    const late = await context.newPage();
    await late.goto(url);
    await joined(late);
    await hasOrder(late, split);
  });
}

test('offline layer transfer can redo after a peer dissolves the source subgroup', async ({ page, context }, info) => {
  test.setTimeout(120_000);
  const role = makeEditorSmokeRole(5);
  const id = 'e2e-deco-1';
  const layer = (id: string) => ({ type: 'layer' as const, id });
  const group = (id: string) => ({ type: 'group' as const, id });
  role.groups = [
    { id: 'parent', name: 'Parent', visible: true, members: [group('source'), group('destination')] },
    { id: 'source', name: 'Source', visible: true, members: [layer(id), layer('e2e-deco-2'), layer('e2e-deco-5')] },
    { id: 'destination', name: 'Destination', visible: true, members: [layer('e2e-deco-3'), layer('e2e-deco-4')] }
  ];

  const guest = await context.newPage();
  const peers = [page, guest];
  for (const p of peers) {
    await p.setViewportSize({ width: 1280, height: 1120 });
    await observeStage(p);
  }
  await importRoleFile(page, await writeRoleFixture(info, 'nested-source-ungroup-redo', role), 5);
  const room = await createWsRoom(page);
  await guest.goto(room);

  const expectOwner = async (p: Page, owner: string) => {
    await expect.poll(() => p.evaluate(layerId => (window as Probe).engine?.committedRole().groups
      .filter(group => group.members.some(member => member.type === 'layer' && member.id === layerId))
      .map(group => group.id), id)).toEqual([owner]);
    await expect(p.getByTestId('layer-row-' + id)).toHaveCount(1);
  };
  for (const p of peers) {
    await expect(p.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
    await expectOwner(p, 'source');
  }

  collabServer.setAcceptingWs(false);
  collabServer.dropAllSockets();
  for (const p of peers) await expect(p.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
  await pointerDrag(page, page.getByTestId('layer-drag-' + id), page.getByTestId('group-row-destination'), 0.5);
  await expectOwner(page, 'destination');
  await expect(page.getByTestId('group-row-source')).toBeVisible();
  await guest.getByTestId('group-ungroup-source').click();
  await expectOwner(guest, 'parent');

  collabServer.setAcceptingWs(true);
  for (const p of peers) {
    await expect(p.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 30_000 });
    await expect(p.getByTestId('group-row-source')).toHaveCount(0, { timeout: 20_000 });
    await expectOwner(p, 'destination');
  }
  for (let repeat = 0; repeat < 2; repeat++) {
    await page.getByTestId('undo-button').click();
    for (const p of peers) await expectOwner(p, 'parent');
    await page.getByTestId('redo-button').click();
    for (const p of peers) await expectOwner(p, 'destination');
  }
  await guest.reload();
  await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect(guest.getByTestId('group-row-source')).toHaveCount(0);
  await expectOwner(guest, 'destination');
});

for (const nested of [false, true]) {
  test(`offline Undo before a peer dissolves the same two-layer group (nested: ${nested})`, async ({ page, context }, info) => {
    test.setTimeout(120_000);
    const role = makeEditorSmokeRole(5);
    const id = 'e2e-deco-1';
    const layer = (id: string) => ({ type: 'layer' as const, id });
    const group = (id: string) => ({ type: 'group' as const, id });
    role.groups = [
      ...(nested ? [{ id: 'parent', name: 'Parent', visible: true, members: [group('source'), group('destination')] }] : []),
      { id: 'source', name: 'Source', visible: true, members: [layer(id), layer('e2e-deco-2')] },
      { id: 'destination', name: 'Destination', visible: true, members: [layer('e2e-deco-3'), layer('e2e-deco-4')] }
    ];

    const guest = await context.newPage();
    const peers = [page, guest];
    const expectOwner = async (p: Page, owner: string | null) => {
      await expect.poll(() => p.evaluate(layerId => (window as Probe).engine?.committedRole().groups
        .filter(group => group.members.some(member => member.type === 'layer' && member.id === layerId))
        .map(group => group.id), id)).toEqual(owner ? [owner] : []);
      await expect(p.getByTestId('layer-row-' + id)).toHaveCount(1);
    };
    for (const p of peers) {
      await p.setViewportSize({ width: 1280, height: 1120 });
      await observeStage(p);
    }
    await importRoleFile(page, await writeRoleFixture(info, 'double-ungroup-early-undo', role), 5);
    const room = await createWsRoom(page);
    await guest.goto(room);
    for (const p of peers) {
      await expect(p.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
      await expectOwner(p, 'source');
    }

    collabServer.setAcceptingWs(false);
    collabServer.dropAllSockets();
    for (const p of peers) await expect(p.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
    await pointerDrag(page, page.getByTestId('layer-drag-' + id), page.getByTestId('group-row-destination'), 0.5);
    await expectOwner(page, 'destination');
    await expect(page.getByTestId('group-row-source')).toHaveCount(0);
    await page.getByTestId('undo-button').click();
    await expectOwner(page, 'source');

    const fallback = nested ? 'parent' : null;
    await guest.getByTestId('group-ungroup-source').click();
    await expectOwner(guest, fallback);
    collabServer.setAcceptingWs(true);
    for (const p of peers) {
      await expect(p.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 30_000 });
      await expect(p.getByTestId('group-row-source')).toHaveCount(0, { timeout: 20_000 });
      await expectOwner(p, fallback);
    }

    await guest.getByTestId('undo-button').click();
    for (const p of peers) await expectOwner(p, 'source');
    await guest.getByTestId('redo-button').click();
    for (const p of peers) {
      await expectOwner(p, fallback);
      await expect(p.getByTestId('group-row-source')).toHaveCount(0);
    }

    for (let cycle = 0; cycle < 2; cycle++) {
      await page.getByTestId('redo-button').click();
      for (const p of peers) await expectOwner(p, 'destination');
      await page.getByTestId('undo-button').click();
      for (const p of peers) await expectOwner(p, fallback);
    }
    await guest.reload();
    await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
    await expectOwner(guest, fallback);
    await expect(guest.getByTestId('group-row-source')).toHaveCount(0);
  });
}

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
      await guest.routeWebSocket(isCollabSocketUrl, (socket) => {
        if (++sockets > 1) socket.connectToServer();
      });
    } else {
      await guest.route(
        (url) => /^\/api\/collab\/rooms\/[^/]+\/info$/.test(url.pathname),
        () => { requests++; }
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

for (const { failure, local } of [
  { failure: 'stalled', local: true },
  { failure: 'error event', local: true },
  { failure: 'exception', local: true },
  { failure: 'error event', local: false },
  { failure: 'exception', local: false }
] as const) {
  const title = failure === 'stalled' ? 'a stalled IndexedDB open reports a cache error and later restores the saved role'
    : `a failed IndexedDB open (${failure}, ${local ? 'local' : 'online'}) reports a cache error and later restores the saved role`;
  test(title, async ({ page, context }) => {
    await page.goto('/');
    const url = await createWsRoom(page, { local });
    if (!local) {
      collabServer.setAcceptingWs(false);
      collabServer.dropAllSockets();
      await expect(page.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
    }
    const room = new URL(url).searchParams.get('room')!;
    const cacheBytes = () => page.evaluate(async (id) => {
      const { loadCollabRoomState } = await import('/src/lib/collab/indexedDbStore.ts');
      return Array.from((await loadCollabRoomState(id)) ?? []);
    }, room);
    await expect.poll(async () => (await cacheBytes()).length).toBeGreaterThan(0);
    const before = await cacheBytes();
    await page.locator('.choice-block').nth(0).click();
    await expect.poll(() => visibleLayerIds(page)).toHaveLength(2);
    const expected = await visibleLayerIds(page);
    await expect.poll(cacheBytes).not.toEqual(before);
    const guest = await context.newPage();
    await guest.addInitScript(failure => {
      const open = indexedDB.open.bind(indexedDB);
      indexedDB.open = (name, version) => {
        if (name === 'tw-role-editor-collab-v1' && !sessionStorage.getItem('fixture-idb-open-failed')) {
          sessionStorage.setItem('fixture-idb-open-failed', '1');
          if (failure === 'exception') throw new DOMException('Temporary storage error', 'UnknownError');
          const request = {} as IDBOpenDBRequest;
          if (failure === 'error event') {
            setTimeout(() => request.onerror?.call(request, new Event('error')), 0);
          }
          return request;
        }
        return open(name, version);
      };
    }, failure);
    await page.close();
    if (!local) collabServer.setAcceptingWs(true);
    await guest.goto(url);
    await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-error/, { timeout: 15_000 });
    await expect.poll(() => visibleLayerIds(guest)).toEqual(['head']);
    await guest.reload();
    await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
    await expect.poll(() => visibleLayerIds(guest)).toEqual(expected);
    if (!local) {
      const fresh = await context.browser()!.newPage();
      try {
        await fresh.goto(url);
        await expect(fresh.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
        await expect.poll(() => visibleLayerIds(fresh)).toEqual(expected);
      } finally {
        await fresh.close();
      }
    }
  });
}

for (const nested of [false, true]) for (const peerMovesRoot of [false, true]) {
  test(`older transfer after a three-member Ungroup (nested: ${nested}, explicit root: ${peerMovesRoot})`, async ({ page, context }, info) => {
    const id = 'e2e-deco-1';
    const layer = (n: number) => ({ type: 'layer' as const, id: 'e2e-deco-' + n });
    const group = (id: string) => ({ type: 'group' as const, id });
    const role = makeEditorSmokeRole(7);
    role.groups = [
      ...(nested ? [{ id: 'parent', name: 'Parent', visible: true, members: [group('source'), group('destination'), layer(7)] }] : []),
      { id: 'source', name: 'Source', visible: true, members: [layer(1), layer(2), layer(3)] },
      { id: 'destination', name: 'Destination', visible: true, members: [layer(4), layer(5)] }
    ];
    const guest = await context.newPage();
    for (const p of [page, guest]) {
      await p.setViewportSize({ width: 1280, height: 1120 });
      await observeStage(p);
    }
    type Frame = string | Buffer;
    const outbound: Frame[] = [];
    const inbound: Frame[] = [];
    let sendToPeer: (data: Frame) => void = () => { throw new Error('Room socket not attached'); };
    let sendToPage: (data: Frame) => void = () => { throw new Error('Room socket not attached'); };
    let buffered = false;
    const isSync = (data: Frame) => typeof data !== 'string' && data[0] === 0;
    await page.routeWebSocket(isCollabSocketUrl, (local) => {
      const relay = local.connectToServer();
      sendToPeer = data => relay.send(data);
      sendToPage = data => local.send(data);
      local.onMessage(data => {
        if (buffered && isSync(data)) outbound.push(data);
        else relay.send(data);
      });
      relay.onMessage(data => {
        if (buffered && isSync(data)) inbound.push(data);
        else local.send(data);
      });
    });
    await importRoleFile(page, await writeRoleFixture(info, 'three-member-ungroup-root', role), 7);
    const room = await createWsRoom(page);
    await guest.goto(room);
    const expectOwner = async (p: Page, expected: string | null) => {
      await expect.poll(() => p.evaluate(layer => (window as Probe).engine?.committedRole().groups
        .filter(g => g.members.some(m => m.type === 'layer' && m.id === layer))
        .map(g => g.id), id)).toEqual(expected ? [expected] : []);
      await expect(p.getByTestId('layer-row-' + id)).toHaveCount(1);
    };
    for (const p of [page, guest]) {
      await expect(p.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
      await expectOwner(p, 'source');
    }
    buffered = true;
    await page.bringToFront();
    await pointerDrag(page, page.getByTestId('layer-drag-' + id), page.getByTestId('group-row-destination'), 0.5);
    await expectOwner(page, 'destination');
    await expect.poll(() => outbound.length).toBe(1);
    await page.getByTestId('undo-button').click();
    await expectOwner(page, 'source');
    await expect.poll(() => outbound.length).toBe(2);

    await guest.bringToFront();
    await guest.getByTestId('group-ungroup-source').click();
    const fallback = nested ? 'parent' : null;
    await expectOwner(guest, fallback);
    // The peer receives the original move, not the queued Undo.
    sendToPeer(outbound.shift()!);
    await expectOwner(guest, 'destination');
    if (peerMovesRoot) {
      await pointerDrag(guest, guest.getByTestId('layer-drag-' + id), guest.getByTestId('layer-row-e2e-deco-6'), 0.15);
      await expectOwner(guest, null);
    }

    buffered = false;
    for (const data of inbound) sendToPage(data);
    for (const data of outbound) sendToPeer(data);
    const beforeRedo = peerMovesRoot ? null : fallback;
    for (const p of [page, guest]) {
      await expect(p.getByTestId('group-row-source')).toHaveCount(0);
      await expectOwner(p, beforeRedo);
    }
    await page.getByTestId('redo-button').click();
    for (const p of [page, guest]) await expectOwner(p, peerMovesRoot ? null : 'destination');
    if (!peerMovesRoot) {
      await page.getByTestId('undo-button').click();
      for (const p of [page, guest]) await expectOwner(p, fallback);
    }
    await guest.reload();
    await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
    await expect(guest.getByTestId('group-row-source')).toHaveCount(0);
    await expectOwner(guest, beforeRedo);
  });
}

for (const { nested, hidden } of [
  { nested: false, hidden: false }, { nested: true, hidden: false }, { nested: true, hidden: true }
]) {
  test(`two offline restores coalesce after double Ungroup (nested: ${nested}, hidden: ${hidden})`, async ({ page, context }, info) => {
    test.setTimeout(120_000);
    const role = makeEditorSmokeRole(4);
    if (hidden) role.decorations = role.decorations.map((item, index) => index === 0 ? { ...item, visible: false } : item);
    const layer = (id: number) => ({ type: 'layer' as const, id: `e2e-deco-${id}` });
    role.groups = [
      ...(nested ? [{
        id: 'parent', name: 'Parent', visible: true, members: [{ type: 'group' as const, id: 'source' }, layer(4)]
      }] : []),
      { id: 'source', name: 'Source', visible: true, members: [layer(1), layer(2), layer(3)] }
    ];

    const guest = await context.newPage();
    const peers = [page, guest];
    const panel = (p: Page) => p.getByTestId('collab-status-chip');
    const expectConnection = (state: RegExp) => Promise.all(peers.map(p => expect(panel(p)).toHaveClass(state, { timeout: 30_000 })));
    const expectSource = (count: number) =>
      Promise.all(peers.map(p => expect(p.getByTestId('group-row-source')).toHaveCount(count, { timeout: 20_000 })));
    const goOffline = async () => {
      collabServer.setAcceptingWs(false);
      collabServer.dropAllSockets();
      await expectConnection(/reconnecting/);
    };
    const expectVisibility = async (visible: boolean) => {
      if (!hidden) return;
      for (const p of peers) await expect.poll(() => p.evaluate(() =>
        (window as Probe).engine?.committedRole().decorations.find(item => item.id === 'e2e-deco-1')?.visible), { timeout: 20_000 }).toBe(visible);
    };
    const reconnect = async () => {
      collabServer.setAcceptingWs(true);
      await expectConnection(/collab-status-connected/);
    };
    for (const p of peers) {
      await p.setViewportSize({ width: 1280, height: 1120 });
      await observeStage(p);
    }
    await importRoleFile(page, await writeRoleFixture(info, 'double-ungroup-undo', role), 4);
    const room = await createWsRoom(page);
    await guest.goto(room);
    await expectConnection(/collab-status-connected/);
    await expectSource(1);
    await expectVisibility(false);

    await goOffline();
    for (const p of peers) await p.getByTestId('group-ungroup-source').click();
    await expectSource(0);
    await expectVisibility(true);
    await reconnect();
    await expectSource(0);

    await goOffline();
    for (const p of peers) await p.getByTestId('undo-button').click();
    await reconnect();
    await expectSource(1);
    await expectVisibility(false);
    if (nested) for (const p of peers) await expect(p.getByTestId('group-row-parent')).toHaveCount(1);
    await page.getByTestId('redo-button').click();
    await expectSource(0);
    await expectVisibility(true);
    if (nested) for (const p of peers) await expect(p.getByTestId('group-row-parent')).toHaveCount(1);
    for (const p of peers) {
      for (const i of [1, 2, 3, 4]) await expect(p.getByTestId(`layer-row-e2e-deco-${i}`)).toHaveCount(1);
    }
  });
}


test('a recovered same-tab local room checkpoint survives closing without a new edit', async ({ page, context }, info) => {
  await observeStage(page);
  await importRoleFile(page, await writeRoleFixture(info, 'checkpoint-before-close', makeEditorSmokeRole(2)), 2);
  const url = await createWsRoom(page, { local: true });
  const room = new URL(url).searchParams.get('room');
  if (!room) throw new Error('local room URL missing room ID');
  const recoveredName = 'Recovered checkpoint survives a second close';
  await expect.poll(() => page.evaluate(async roomId => {
    const cache = await import('/src/lib/collab/roomCacheWriter.ts');
    return Boolean((await cache.restoreCollabRoomCache(roomId))?.length);
  }, room)).toBe(true);
  const blockDatabaseWrites = () => {
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args: Parameters<typeof transaction>) {
      if (this.name === 'tw-role-editor-collab-v1' && args[1] === 'readwrite') throw new Error('Fixture denies disk writes');
      return transaction.apply(this, args);
    };
  };

  await page.evaluate(blockDatabaseWrites);
  // The initial reload only has the same-tab checkpoint, for example when
  // shared storage had no space during the first pagehide.
  await page.evaluate(name => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && key.startsWith('tw-collab-closing:')) {
        throw new DOMException('Fixture denies the first shared backup', 'QuotaExceededError');
      }
      return original.call(this, key, value);
    };
    const engine = (window as Probe).engine;
    const role = engine.committedRole();
    engine.applyLocalDiff(role, { ...role, name });
  }, recoveredName);
  await page.addInitScript(blockDatabaseWrites);
  await page.reload();
  await expect.poll(() => page.evaluate(() => (window as Probe).engine?.committedRole().name)).toBe(recoveredName);

  // No second edit and disk writes are still unavailable. Simulate the
  // actual pagehide hook and discard this tab, including its sessionStorage.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
  await page.close();
  const fresh = await context.newPage();
  await observeStage(fresh);
  await fresh.goto(url);
  await expect.poll(() => fresh.evaluate(() => (window as Probe).engine?.committedRole().name)).toBe(recoveredName);
});

for (const mode of ['idle', 'recovered-leave', 'ordinary-leave'] as const) {
  const recovered = mode !== 'ordinary-leave';
  const leaveRoom = mode !== 'idle';
  const title = mode === 'idle' ? 'a recovered large checkpoint retries a transient disk failure while idle'
    : recovered ? 'a recovered large checkpoint retries after leaving a room' : 'a large ordinary import retries after leaving a room';
  test(title, async ({ page, context }, info) => {
    await observeStage(page);
    await importRoleFile(page, await writeRoleFixture(info, 'recovery-initial', makeEditorSmokeRole(2)), 2);
    const url = await createWsRoom(page, { local: true });
    const room = new URL(url).searchParams.get('room')!;
    const readDiskBytes = (tab: Page) => tab.evaluate(async roomId => {
      const { loadCollabRoomState } = await import('/src/lib/collab/indexedDbStore.ts');
      return Array.from(await loadCollabRoomState(roomId) ?? []);
    }, room);
    const before = await readDiskBytes(page);
    expect(before.length).toBeGreaterThan(0);
    const installFault = ({ roomId, leaveRoom }: { roomId: string; leaveRoom: boolean }) => {
      const original = IDBDatabase.prototype.transaction;
      let blocked = true;
      let failures = 0;
      Object.defineProperty(window, 'restoreRecoveryDiskWrites', { value: () => { blocked = false; } });
      IDBDatabase.prototype.transaction = function (...args) {
        if (this.name === 'tw-role-editor-collab-v1' && args[1] === 'readwrite' && blocked) {
          if (!leaveRoom) blocked = false;
          failures += 1;
          if (failures === 1) {
            sessionStorage.setItem('fixture-recovery-write-failed', JSON.stringify({
              encodedLength: sessionStorage.getItem('tw-collab-pending:' + roomId)?.length ?? 0,
              closing: Object.keys(localStorage).filter(key => key.startsWith('tw-collab-closing:' + roomId + ':')).length
            }));
          }
          sessionStorage.setItem('fixture-recovery-failures', String(failures));
          throw new Error('temporary recovery write failure');
        }
        return original.apply(this, args);
      };
    };
    if (recovered) await page.evaluate(() => {
      const original = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (...args) {
        if (this.name === 'tw-role-editor-collab-v1' && args[1] === 'readwrite') throw new Error('disk writes initially denied');
        return original.apply(this, args);
      };
    });
    else await page.evaluate(installFault, { roomId: room, leaveRoom });
    await page.getByTestId('import-file-input').setInputFiles(await writeRoleFixture(info, 'recovery-large', makeLargeCollabRole(500)));
    await expect.poll(() => page.evaluate(() => (window as Probe).engine?.committedRole().decorations.length)).toBe(500);
    const checkBackup = (backup: { encodedLength: number; closing: number }) => {
      console.log('RECOVERY proof initial backup', backup);
      expect(backup.encodedLength).toBeGreaterThan(4 * Math.ceil(65536 / 3));
      expect(backup.closing).toBe(0);
    };
    if (recovered) {
      await page.addInitScript(installFault, { roomId: room, leaveRoom });
      await page.reload();
      await expect.poll(() => page.evaluate(() => (window as Probe).engine?.committedRole().decorations.length)).toBe(500);
      const marker = () => page.evaluate(() => sessionStorage.getItem('fixture-recovery-write-failed'));
      await expect.poll(marker).not.toBeNull();
      checkBackup(JSON.parse((await marker())!));
    }
    const canClose = () => page.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true });
      Object.defineProperty(event, 'returnValue', { value: false, writable: true });
      return window.dispatchEvent(event);
    });
    if (leaveRoom) {
      if (recovered) expect(await canClose()).toBe(false);
      await page.getByTestId('collab-leave-button').click();
      await expect(page.getByTestId('collab-open-button')).toBeVisible();
      // Storage stays unavailable during the normal two attempts and before the
      // old implementation would abandon the captured update.
      await expect.poll(() => page.evaluate(() => Number(sessionStorage.getItem('fixture-recovery-failures')))).toBeGreaterThanOrEqual(2);
      await page.waitForTimeout(1800);
      if (!recovered) checkBackup(await page.evaluate(roomId => ({
        encodedLength: sessionStorage.getItem('tw-collab-pending:' + roomId)?.length ?? 0,
        closing: Object.keys(localStorage).filter(key => key.startsWith('tw-collab-closing:' + roomId + ':')).length
      }), room));
      expect(await canClose()).toBe(false);
      await page.evaluate(() => (window as Window & { restoreRecoveryDiskWrites(): void }).restoreRecoveryDiskWrites());
    }
    // No new edits, refresh or rejoin to trigger another save.
    await expect.poll(() => readDiskBytes(page), { timeout: 10_000 }).not.toEqual(before);
    await expect.poll(() => page.evaluate(roomId => sessionStorage.getItem('tw-collab-pending:' + roomId), room)).toBeNull();
    if (leaveRoom) expect(await canClose()).toBe(true);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
    await page.close();
    const fresh = await context.newPage();
    await observeStage(fresh);
    await fresh.goto(url);
    await expect(fresh.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
    await expect.poll(() => fresh.evaluate(() => (window as Probe).engine?.committedRole().decorations.length)).toBe(500);
  });
}

test('keyboard reorder and cancellation do not nudge or clear the selected layer in a shared room', async ({ page, context }, info) => {
  const role = makeEditorSmokeRole(3);
  const file = await writeRoleFixture(info, 'keyboard-reorder-source', role);
  await importRoleFile(page, file, 3);
  const url = await createWsRoom(page);
  const peer = await context.newPage();
  await peer.goto(url);
  await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  const initial = await visibleLayerIds(page);
  await expect.poll(() => visibleLayerIds(peer)).toEqual(initial);
  const selected = page.getByTestId('layer-row-e2e-deco-1');
  await selected.locator('.layer-badge').click();
  const handle = page.getByTestId('layer-drag-e2e-deco-1');
  const read = async (p: Page, label: string) => findDecoEntry(
    await readLegacyPayload(await downloadJsonExport(p, info, label + '.json')), role.decorations[0].code);
  const original = await read(peer, 'keyboard-original');
  await handle.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  expect(await read(page, 'keyboard-cancel-local')).toEqual(original);
  expect(await read(peer, 'keyboard-cancel-peer')).toEqual(original);
  await expect(selected).toHaveClass(/selected/);
  expect(await visibleLayerIds(page)).toEqual(initial);
  await handle.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  const reordered = [initial[1], initial[0], ...initial.slice(2)];
  await expect.poll(() => visibleLayerIds(peer)).toEqual(reordered);
  expect(await read(page, 'keyboard-reorder-local')).toEqual(original);
  expect(await read(peer, 'keyboard-reorder-peer')).toEqual(original);
  await page.getByTestId('undo-button').click();
  await expect.poll(() => visibleLayerIds(peer)).toEqual(initial);
  expect(await read(peer, 'keyboard-undo-peer')).toEqual(original);
  await page.getByTestId('redo-button').click();
  await expect.poll(() => visibleLayerIds(peer)).toEqual(reordered);
  expect(await read(peer, 'keyboard-redo-peer')).toEqual(original);
  // Ordinary unhandled canvas keys still move the selected layer.
  await selected.locator('.layer-badge').click();
  await page.keyboard.press('ArrowDown');
  expect((await read(page, 'keyboard-nudge-local')).y).toBe(original.y + 1);
  await expect.poll(async () => (await read(peer, 'keyboard-nudge-peer')).y).toBe(original.y + 1);
});

test('a peer-selected hidden decoration gains its outline when another editor shows it', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const id = 'e2e-deco-1';
  const glow = () => b.evaluate(id => {
    const visual = (window as Probe).scene.peerGlowLayer?.byId.get(id)?.[0];
    return !!visual && visual.visible && visual.alpha > 0;
  }, id);
  await expect.poll(glow).toBe(true);
  await b.getByTestId('layer-visibility-' + id).click();
  await expect(page.getByTestId('layer-row-' + id)).toHaveClass(/muted/);
  await page.getByTestId('layer-row-head').locator('.layer-badge').click();
  await expect(b.getByTestId('layer-peer-badge-' + id)).toHaveCount(0);
  await expect.poll(glow).toBe(false);
  await page.getByTestId('layer-row-' + id).locator('.layer-badge').click();
  await expect(b.getByTestId('layer-peer-badge-' + id)).toBeVisible();
  await expect.poll(glow).toBe(false);
  await b.getByTestId('layer-visibility-' + id).click();
  await expect(page.getByTestId('layer-row-' + id)).not.toHaveClass(/muted/);
  await expect.poll(glow, { timeout: 5_000 }).toBe(true);
  await b.getByTestId('undo-button').click();
  await expect(page.getByTestId('layer-row-' + id)).toHaveClass(/muted/);
  await expect.poll(glow).toBe(false);
  await b.getByTestId('redo-button').click();
  await expect(page.getByTestId('layer-row-' + id)).not.toHaveClass(/muted/);
  await expect.poll(glow).toBe(true);
});

test('stage click-select preference stays local while selected decorations remain collaboratively draggable', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const id = 'e2e-deco-1';
  const toggle = (p: Page) => p.getByTestId('toolbar-stage-select-toggle-button');
  const row = page.getByTestId('layer-row-' + id);
  const badge = b.getByTestId('layer-peer-badge-' + id);
  await page.keyboard.press('Escape');
  await expect(row).not.toHaveClass(/selected/);
  await expect(badge).toHaveCount(0);
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');
  await expect(toggle(b)).toHaveAttribute('aria-pressed', 'true');

  const canvas = page.locator('.pixi-host canvas').first();
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Expected stage canvas to be visible');
  const x = box.x + box.width / 2 - 20;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 15, y + 10, { steps: 4 });
  await page.mouse.up();
  await expect(row).not.toHaveClass(/selected/);
  await expect(badge).toHaveCount(0);
  expect(await xAt(page)).toBe(0);
  expect(await xAt(b)).toBe(0);

  await row.locator('.layer-badge').click();
  await expect(row).toHaveClass(/selected/);
  await expect(badge).toBeVisible();
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 20, y + 10, { steps: 4 });
  await page.mouse.up();
  // A peer may still show an intermediate drag preview after pointerup.
  // Compare both displays to the sender's final committed Yjs coordinate.
  const committedX = (p: Page) => p.evaluate(() => (window as Probe).engine.committedRole().decorations[0].x);
  await expect.poll(() => committedX(page)).toBeGreaterThan(5);
  const moved = await committedX(page);
  await expect.poll(() => committedX(b)).toBe(moved);
  await expect.poll(() => xAt(b)).toBe(moved);
  await expect.poll(() => xAt(page)).toBe(moved);
  await page.getByTestId('undo-button').click();
  await expect.poll(() => committedX(page)).toBe(0);
  await expect.poll(() => committedX(b)).toBe(0);
  await expect.poll(() => xAt(b)).toBe(0);
  await expect.poll(() => xAt(page)).toBe(0);
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'false');

  await toggle(page).click();
  await page.keyboard.press('Escape');
  await expect(badge).toHaveCount(0);
  await page.mouse.click(x, y);
  await expect(row).toHaveClass(/selected/);
  await expect(badge).toBeVisible();
  await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(toggle(b)).toHaveAttribute('aria-pressed', 'true');
});

test('keyboard stage click-select toggle clears a stationary pointer hover without changing peer selection', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const id = 'e2e-deco-1';
  const toggle = page.getByTestId('toolbar-stage-select-toggle-button');
  await page.keyboard.press('Escape');
  await expect(b.getByTestId('layer-peer-badge-' + id)).toHaveCount(0);
  const canvas = page.locator('.pixi-host canvas').first();
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Expected stage canvas to be visible');
  const x = box.x + box.width / 2 - 20;
  const y = box.y + box.height / 2;
  const hovered = () => page.evaluate(() => (window as Probe).scene?.hoverHighlightDecoId ?? null);
  await page.mouse.move(x, y);
  await expect.poll(hovered).toBe(id);
  // Keyboard focus does not move the physical mouse off the stage.
  await toggle.focus();
  await page.keyboard.press('Space');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(hovered, { timeout: 5_000 }).toBe(null);
  await expect.poll(() => canvas.evaluate(el => el.style.cursor)).not.toBe('pointer');
  await expect(b.getByTestId('toolbar-stage-select-toggle-button')).toHaveAttribute('aria-pressed', 'true');
  await expect(b.getByTestId('layer-peer-badge-' + id)).toHaveCount(0);
  await page.mouse.move(x + 1, y);
  await expect.poll(hovered).toBe(null);
  await toggle.focus();
  await page.keyboard.press('Space');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await page.mouse.move(x, y);
  await expect.poll(hovered).toBe(id);
});

test('one returning WebSocket editor immediately sees an unchanged stationary peer', async ({ page }, info) => {
  await page.addInitScript(() => {
    window.WebSocket = class extends WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        if (new URL(String(url), location.href).pathname.endsWith('/ws')) {
          (window as Window & { collabSocket?: WebSocket }).collabSocket = this;
        }
      }
    };
  });
  const { b } = await pair(page, info);
  const badge = (p: Page) => p.locator('[data-testid^="collab-remote-peer-"]');
  await expect(badge(page)).toHaveCount(1);
  await expect(badge(b)).toHaveCount(1);
  await b.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await b.evaluate(() => (window as Probe).engine.setLocalCursor({ x: 15, y: 23 }));
  await expect.poll(() => page.evaluate(() => (window as Probe).engine.peers[0]?.cursor)).toEqual({ x: 15, y: 23 });
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await expect(badge(b)).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect(badge(b)).toHaveCount(1);
  const restoredPresence = async () => {
    await expect(badge(page)).toHaveCount(1, { timeout: 2500 });
    await expect(page.getByTestId('layer-peer-badge-e2e-deco-1')).toBeVisible({ timeout: 2500 });
    await expect.poll(() => page.evaluate(() => (window as Probe).engine.peers[0]?.cursor), { timeout: 2500 }).toEqual({ x: 15, y: 23 });
  };
  await restoredPresence();

  // Also exercise an unexpected disconnect without suspending the page.
  await preview(b, 17);
  await expect.poll(() => xAt(page)).toBe(17);
  await page.evaluate(() => (window as Window & { collabSocket: WebSocket }).collabSocket.close());
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
  await expect.poll(() => xAt(page)).toBe(0);
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await restoredPresence();
  await expect.poll(() => xAt(page), { timeout: 2500 }).toBe(17);
  await preview(b, null);
  await expect.poll(() => xAt(page)).toBe(0);
});

// Parsing a file is asynchronous. The selected file belongs to the session in
// which it was chosen, not whichever room happens to be open when parsing ends.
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
        if (this.name.includes('slow-file')) await new Promise<void>(resolve => {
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

test('reference image Undo and Redo retain its reconciled slot when a peer moves and deletes its anchor', async ({ page, context }, info) => {
  test.setTimeout(60_000);
  await observeStage(page);
  await importRoleFile(page, await writeRoleFixture(info, 'reference-history-peer-order', makeEditorSmokeRole(3)), 3);
  const url = await createWsRoom(page);
  const peer = await context.newPage();
  await peer.goto(url);
  await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  const initial = ['e2e-deco-1', 'e2e-deco-2', 'e2e-deco-3', 'head'];
  const settleStage = () => page.evaluate(() => new Promise<void>(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  ));
  const pixiOrder = () => page.evaluate(() => {
    const scene = (window as Probe).scene;
    if (!scene) return [];
    const ids = new Map<import('pixi.js').DisplayObject, string>([...scene.decoDisplays].map(([id, record]) => [record.container, id]));
    ids.set(scene.headLayerClip, 'head');
    for (const record of scene.referenceImageDisplays.values()) ids.set(record.container, 'ref');
    return scene.disguiseRoot.children.map(child => ids.get(child)).filter(Boolean).reverse();
  });
  await expect.poll(() => visibleLayerIds(peer)).toEqual(initial);
  await expect.poll(pixiOrder).toEqual(initial);
  await page.locator('[data-tab-mode="extra"]').click();
  await page.getByTestId('extra-entry-reference-image-button').click();
  await page.locator('#extra-panel-reference-image input[type="file"]').setInputFiles({
    name: 'reference-order.png', mimeType: 'image/png', buffer: ONE_PIXEL_PNG
  });
  await page.getByTestId('extra-add-reference-image-button').click();
  const refRow = page.locator('[data-testid^="reference-image-row-"]');
  await expect(refRow).toHaveCount(1);
  await pointerDrag(page, refRow.locator('[data-testid^="reference-image-drag-"]'), page.getByTestId('layer-row-e2e-deco-2'), 0.15);
  const imageSlot = ['e2e-deco-1', 'ref', 'e2e-deco-2', 'e2e-deco-3', 'head'];
  await expect.poll(pixiOrder).toEqual(imageSlot);
  // A deliberate image reorder still has its own Undo/Redo.
  await page.getByTestId('undo-button').click();
  await settleStage();
  await expect.poll(pixiOrder).toEqual(['ref', ...initial]);
  await page.getByTestId('redo-button').click();
  await settleStage();
  await expect.poll(pixiOrder).toEqual(imageSlot);
  await refRow.locator('[data-testid^="reference-image-visibility-"]').click();
  await expect(refRow).toHaveClass(/muted/);
  await pointerDrag(peer, peer.getByTestId('layer-drag-e2e-deco-2'), peer.getByTestId('layer-row-head'), 0.85);
  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-1', 'e2e-deco-3', 'head', 'e2e-deco-2']);
  await expect.poll(pixiOrder).toEqual(['e2e-deco-1', 'e2e-deco-3', 'head', 'ref', 'e2e-deco-2']);
  await peer.getByTestId('layer-delete-e2e-deco-2').click();
  await expect.poll(() => visibleLayerIds(page)).toEqual(['e2e-deco-1', 'e2e-deco-3', 'head']);
  const settled = ['e2e-deco-1', 'e2e-deco-3', 'head', 'ref'];
  await expect.poll(pixiOrder).toEqual(settled);
  await page.getByTestId('undo-button').click();
  await expect(refRow).not.toHaveClass(/muted/);
  await settleStage();
  await expect.poll(pixiOrder, { timeout: 5000 }).toEqual(settled);
  await page.getByTestId('redo-button').click();
  await expect(refRow).toHaveClass(/muted/);
  await settleStage();
  await expect.poll(pixiOrder).toEqual(settled);
  await expect.poll(() => visibleLayerIds(peer)).toEqual(['e2e-deco-1', 'e2e-deco-3', 'head']);
  await expect(peer.locator('[data-testid^="reference-image-row-"]')).toHaveCount(0);
});

test("stationary absolute transform cursor updates do not steal a newer overlapping translation", async ({
	page,
	context,
}, info) => {
	await observeStage(page);
	await importRoleFile(
		page,
		await writeRoleFixture(
			info,
			"stationary-absolute-overlap",
			makeEditorSmokeRole(2),
		),
		2,
	);
	const url = await createWsRoom(page, { nickname: "Older transform" });
	const mover = await context.newPage();
	const observer = await context.newPage();
	await observeStage(mover);
	await observeStage(observer);
	await mover.goto(url);
	await observer.goto(url);
	await expect
		.poll(() =>
			observer.evaluate(
				() => (window as Probe).engine?.awareness.getStates().size,
			),
		)
		.toBe(3);
	await expect
		.poll(() => decorationTransforms(observer, ["e2e-deco-1", "e2e-deco-2"]))
		.toEqual([
			[0, 0, 0, 1, 1],
			[8, -6, 7, 1, 1],
		]);

	const firstId = await page.evaluate(
		() => (window as Probe).engine.doc.clientID,
	);
	const setTransform = (rotation: number) =>
		page.evaluate((rotation) => {
			const engine = (window as Probe).engine;
			engine.setLocalTransformPreview({
				dragId: "older-absolute",
				dx: 0,
				dy: 0,
				transform: true,
				items: engine
					.committedRole()
					.decorations.map((d) => ({
						id: d.id,
						x: d.x + 10,
						y: d.y,
						rotation,
						scaleX: 2,
						scaleY: 3,
					})),
			});
		}, rotation);
	await setTransform(30);
	await expect
		.poll(() => decorationTransforms(observer, ["e2e-deco-1", "e2e-deco-2"]))
		.toEqual([
			[10, 0, 30, 2, 3],
			[18, -6, 30, 2, 3],
		]);
	await mover.evaluate(() => {
		(window as Probe).engine.setLocalDragPreview({
			dragId: "newer-translate",
			dx: 20,
			dy: 0,
			items: [{ id: "e2e-deco-1", x: 0, y: 0 }],
		});
	});
	const newer = [
		[20, 0, 0, 1, 1],
		[18, -6, 30, 2, 3],
	];
	await expect
		.poll(() => decorationTransforms(observer, ["e2e-deco-1", "e2e-deco-2"]))
		.toEqual(newer);

	// Real sender moves its cursor without changing the held transform. Its
	// full transform snapshot is carried again in that live-motion packet.
	await page.evaluate(() =>
		(window as Probe).engine.setLocalCursor({ x: 101, y: 202 }),
	);
	await expect
		.poll(() =>
			observer.evaluate(
				(id) =>
					(window as Probe).engine.peers.find((p) => p.clientId === id)?.cursor,
				firstId,
			),
		)
		.toEqual({ x: 101, y: 202 });
	await observer.evaluate(
		() =>
			new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
			),
	);
	expect(
		await decorationTransforms(observer, ["e2e-deco-1", "e2e-deco-2"]),
	).toEqual(newer);

	// An actual new transform must still take ownership.
	await setTransform(45);
	await expect
		.poll(() => decorationTransforms(observer, ["e2e-deco-1", "e2e-deco-2"]))
		.toEqual([
			[10, 0, 45, 2, 3],
			[18, -6, 45, 2, 3],
		]);
	await page.evaluate(() =>
		(window as Probe).engine.setLocalTransformPreview(null),
	);
	await expect
		.poll(() => decorationTransforms(observer, ["e2e-deco-1", "e2e-deco-2"]))
		.toEqual([
			[20, 0, 0, 1, 1],
			[8, -6, 7, 1, 1],
		]);
	await mover.evaluate(() =>
		(window as Probe).engine.setLocalDragPreview(null),
	);
	await expect
		.poll(() => decorationTransforms(observer, ["e2e-deco-1", "e2e-deco-2"]))
		.toEqual([
			[0, 0, 0, 1, 1],
			[8, -6, 7, 1, 1],
		]);
	expect(
		await decorationTransforms(observer, ["e2e-deco-1", "e2e-deco-2"], true),
	).toEqual([
		[0, 0, 0, 1, 1],
		[8, -6, 7, 1, 1],
	]);
	await observer.close();
	await mover.close();
});

for (const absolute of [false, true]) {
  test(`stationary remote ${absolute ? 'absolute' : 'relative'} preview returns after a no-op local canvas drag`, async ({ page }, info) => {
    const { b } = await pair(page, info);
    const id = 'e2e-deco-1';
    await b.getByTestId('layer-row-' + id).locator('.layer-badge').click();
    await b.getByTestId('toolbar-stage-select-toggle-button').click();
    await expect(b.getByTestId('toolbar-stage-select-toggle-button')).toHaveAttribute('aria-pressed', 'false');
    const publish = (active: boolean) => absolute
      ? page.evaluate(active => (window as Probe).engine.setLocalTransformPreview(active ? {
          dragId: 'held-absolute', transform: true, dx: 0, dy: 0,
          items: [{ id: 'e2e-deco-1', x: 13, y: 0, rotation: 30, scaleX: 2, scaleY: 3 }]
        } : null), active)
      : preview(page, active ? 13 : null);
    const display = () => decorationTransforms(b, [id]);
    const held = absolute ? [[13, 0, 30, 2, 3]] : [[13, 1, 0, 1, 1]];
    await publish(true);
    await expect.poll(display).toEqual(held);
    const canvas = b.locator('.pixi-host canvas').first();
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Expected stage canvas');
    const x = box.x + box.width / 2 - 20;
    const y = box.y + box.height / 2;
    await b.mouse.move(x, y);
    await b.mouse.down();
    // Starting the local drag releases the remote preview from this layer.
    await expect.poll(display).toEqual([[0, 0, 0, 1, 1]]);
    await b.mouse.up();
    await expect.poll(() => b.evaluate(() => (window as Probe).engine.committedRole().decorations[0].x)).toBe(0);
    await expect.poll(display).toEqual(held);
    await publish(false);
    await expect.poll(display).toEqual([[0, 0, 0, 1, 1]]);
  });
}

test('native canvas pointer cancellation releases local drag without committing over stationary peer', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const id = 'e2e-deco-1';
  await b.getByTestId('layer-row-' + id).locator('.layer-badge').click();
  await b.getByTestId('toolbar-stage-select-toggle-button').click();
  await expect(b.getByTestId('toolbar-stage-select-toggle-button')).toHaveAttribute('aria-pressed', 'false');
  await preview(page, 13);
  await expect.poll(() => xAt(b, id)).toBe(13);
  const canvas = b.locator('.pixi-host canvas').first();
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Expected stage canvas');
  const x = box.x + box.width / 2 - 20;
  const y = box.y + box.height / 2;
  await b.mouse.move(x, y);
  await b.mouse.down();
  await expect.poll(() => xAt(b, id)).toBe(0);
  await b.mouse.move(x + 25, y);
  await expect.poll(() => xAt(b, id)).toBeGreaterThan(5);
  const moving = await xAt(b, id);
  const cancel = (pointerId: number) => canvas.dispatchEvent('pointercancel', {
    pointerId, pointerType: 'mouse', isPrimary: pointerId === 1, clientX: x + 25, clientY: y,
    bubbles: true, cancelable: false
  });
  // A different pointer cannot cancel this drag.
  await cancel(2);
  expect(await xAt(b, id)).toBe(moving);
  // A native browser cancellation must not be treated as a committed drop.
  await cancel(1);
  await expect.poll(() => xAt(b, id), { timeout: 5_000 }).toBe(13);
  await b.mouse.up();
  await expect.poll(() => b.evaluate(() => (window as Probe).engine.committedRole().decorations[0].x)).toBe(0);
  await expect.poll(() => page.evaluate(() => (window as Probe).engine.committedRole().decorations[0].x)).toBe(0);
  await expect.poll(() => page.evaluate(() => (window as Probe).engine.peers.some(peer => peer.dragPreview))).toBe(false);
  await expect.poll(() => xAt(b, id)).toBe(13);
  await preview(page, null);
  await expect.poll(() => xAt(b, id)).toBe(0);

  // The following ordinary drag must still work, including Undo and Redo.
  await b.mouse.move(x, y);
  await b.mouse.down();
  await b.mouse.move(x + 18, y);
  await b.mouse.up();
  const committed = (p: Page) => p.evaluate(() => (window as Probe).engine.committedRole().decorations[0].x);
  await expect.poll(() => committed(b)).toBeGreaterThan(5);
  const moved = await committed(b);
  await expect.poll(() => committed(page)).toBe(moved);
  await b.getByTestId('undo-button').click();
  await expect.poll(() => committed(page)).toBe(0);
  await expect.poll(() => committed(b)).toBe(0);
  await b.getByTestId('redo-button').click();
  await expect.poll(() => committed(page)).toBe(moved);
  await expect.poll(() => committed(b)).toBe(moved);
});

test('a second touch must not move the active decoration drag or its remote preview', async ({page},info)=>{
  const {b}=await pair(page,info);
  const id='e2e-deco-1';
  await b.getByTestId('layer-row-'+id).locator('.layer-badge').click();
  await b.getByTestId('toolbar-stage-select-toggle-button').click();
  await preview(page,13);
  await expect.poll(()=>xAt(b,id)).toBe(13);
  const session=await b.context().newCDPSession(b);
  await session.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:2});
  const box=await b.locator('.pixi-host canvas').first().boundingBox();
  if(!box)throw Error('no canvas');
  const x=box.x+box.width/2-20,y=box.y+box.height/2;
  await session.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y,id:0}]});
  await expect.poll(()=>xAt(b,id)).toBe(0);
  await session.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x+30,y,id:0}]});
  await expect.poll(()=>xAt(b,id)).toBe(30);
  await expect.poll(()=>xAt(page,id)).toBe(30);
  await session.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:x+30,y,id:0},{x:x+80,y:y+35,id:1}]});
  await session.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x+30,y,id:0},{x:x+115,y:y+40,id:1}]});
  await b.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  expect(await xAt(b,id)).toBe(30);
  expect(await xAt(page,id)).toBe(30);
  // The initiating finger continues moving even while the second stays down.
  await session.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x+42,y,id:0},{x:x+115,y:y+40,id:1}]});
  await expect.poll(()=>xAt(b,id)).toBe(42);
  await expect.poll(()=>xAt(page,id)).toBe(42);
  await session.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});
  await expect.poll(()=>xAt(b,id)).toBe(13);
  await expect.poll(()=>page.evaluate(()=> (window as Probe).engine.peers.some(p=>p.dragPreview))).toBe(false);
  for (const p of [page,b]) expect(await p.evaluate(()=> (window as Probe).engine.committedRole().decorations[0].x)).toBe(0);
  await preview(page,null);
  await expect.poll(()=>xAt(b,id)).toBe(0);
  await session.detach();
});
