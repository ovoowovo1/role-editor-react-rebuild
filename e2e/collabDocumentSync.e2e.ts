import { expect, type Page, test } from '@playwright/test';
import { COMPACT_PLACEMENT_PROTOCOL } from '../src/lib/collab/placementRoomProtocol';
import { buildLayerOrder } from '../src/lib/editor/layerOrdering';
import { createWsRoom, expectNoUnexpectedCollabErrors, pair, pointerDrag, restoreRoomOnline, takeRoomOffline } from './collab.helpers';
import {
  downloadJsonExport,
  expectNoPageErrors,
  importRoleFile,
  makeEditorSmokeRole,
  readLegacyPayload,
  visibleLayerIds,
  watchPageErrors,
  writeRoleFixture
} from './editorSmoke.helpers';

test('2. HEAD & layer drag reorder sync, concurrent field-level merge, and delete-while-selected safety', async ({ page, context }, testInfo) => {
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
  await pointerDrag(page, page.getByTestId('layer-drag-head'), page.getByTestId('layer-row-e2e-deco-2'), 0.15);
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

  expectNoUnexpectedCollabErrors(monitorA, { allowWsOutage: true });
  expectNoUnexpectedCollabErrors(monitorB, { allowWsOutage: true });
});

test('offline imports select a single complete role through undo, redo and a fresh join', async ({ page, context }, info) => {
  const { b, url } = await pair(page, info);
  const peers = [page, b];
  const ids = ['left-import', 'right-import'];
  const files = await Promise.all(
    ids.map(id => {
      const role = makeEditorSmokeRole(1);
      role.decorations[0].id = id;
      role.layerOrder = buildLayerOrder(role.decorations);
      return writeRoleFixture(info, id, role);
    })
  );
  await takeRoomOffline(url);
  await Promise.all(
    peers.map(async (peer, index) => {
      await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
      await peer.getByTestId('import-file-input').setInputFiles(files[index]);
      await expect.poll(() => visibleLayerIds(peer)).toEqual([ids[index], 'head']);
    })
  );
  await restoreRoomOnline(url);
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
  imported.layerOrder = buildLayerOrder(imported.decorations);
  imported.groups = [
    {
      id: 'offline-import-group',
      name: 'Recovered group',
      visible: true,
      members: imported.decorations.map(layer => ({ type: 'layer', id: layer.id }))
    }
  ];
  const file = await writeRoleFixture(info, 'offline-import-before-reload', imported);
  const recovered = ['recovered-a', 'recovered-b', 'head'];
  const expectImported = async (p: Page) => {
    await expect.poll(() => visibleLayerIds(p)).toEqual(recovered);
    await expect(p.getByTestId('group-row-offline-import-group').locator('strong')).toHaveText('Recovered group');
  };

  await takeRoomOffline(url);
  for (const p of [page, b]) await expect(p.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
  // Keep the IndexedDB write pending so this reload must use the same-tab checkpoint.
  await page.evaluate(() => {
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (name, version) => (name === 'tw-role-editor-collab-v1' ? ({} as IDBOpenDBRequest) : open(name, version));
  });
  await page.getByTestId('import-file-input').setInputFiles(file);
  await expectImported(page);
  await expect.poll(() => visibleLayerIds(b)).toEqual(previous);

  await page.reload();
  await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).some(key => key.startsWith('tw-collab-pending:')))).toBe(true);
  // A WebSocket room must reauthenticate before displaying its cached role.
  await expect(page.getByTestId('group-row-offline-import-group')).toHaveCount(0);
  await restoreRoomOnline(url);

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
  await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).some(key => key.startsWith('tw-collab-pending:')))).toBe(false);
});

test('4. camp, gender, body parts, and in-room role file import sync atomically across peers', async ({ page, context }, testInfo) => {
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
  if (!payloadA.data.cr.head || !payloadB.data.cr.head) throw new Error('Missing exported head');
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

  expectNoUnexpectedCollabErrors(monitorA, { allowWsOutage: true });
  expectNoUnexpectedCollabErrors(monitorB, { allowWsOutage: true });
});

test('9. offline same-field LWW conflict and concurrent offline drag reorder converge deterministically', async ({ page, context }, testInfo) => {
  let outage = false;
  const expectedOutage = (text: string) =>
    outage && text === `WebSocket connection to '${roomWs}' failed: Error during WebSocket handshake: Unexpected response code: 503`;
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
  await expect.poll(() => visibleLayerIds(pageB)).toEqual(['e2e-deco-1', 'e2e-deco-2', 'e2e-deco-3', 'e2e-deco-4', 'head']);

  // Drop network so both peers diverge offline
  outage = true;
  await takeRoomOffline(shareUrl);
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-reconnecting/);
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-reconnecting/);

  // Same-field conflict on e2e-deco-1.x while offline
  await page.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  for (let i = 0; i < 5; i += 1) await page.keyboard.press('ArrowRight');

  await pageB.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  for (let i = 0; i < 3; i += 1) await pageB.keyboard.press('ArrowLeft');

  // Concurrent offline drag reorder on both peers
  await pointerDrag(page, page.getByTestId('layer-drag-e2e-deco-4'), page.getByTestId('layer-row-e2e-deco-1'), 0.15);
  await pointerDrag(pageB, pageB.getByTestId('layer-drag-head'), pageB.getByTestId('layer-row-e2e-deco-2'), 0.15);

  // A rejected handshake issued during the outage can log after reopening the server.
  // End the expected-error window once both peers have a successful connection.
  await restoreRoomOnline(shareUrl);
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 15_000 });
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 15_000 });
  outage = false;

  await expect
    .poll(
      async () => {
        const a = await visibleLayerIds(page);
        const b = await visibleLayerIds(pageB);
        return a.length === 5 && JSON.stringify(a) === JSON.stringify(b);
      },
      { timeout: 10_000 }
    )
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

test('11. 4-peer simultaneous collaboration, multi-peer selection badges, per-user undo & clean disconnect', async ({ page, context }) => {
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
  const topDecoId = converged9.find(id => id !== 'head')!;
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
