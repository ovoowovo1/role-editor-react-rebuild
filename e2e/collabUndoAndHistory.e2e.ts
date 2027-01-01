import { expect, type Page, test } from '@playwright/test';
import { createWsRoom, ONE_PIXEL_PNG, observeStage, type Probe, pair, pointerDrag, restoreRoomOnline, takeRoomOffline, xAt } from './collab.helpers';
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

test('5. per-user Undo & Redo isolation interleaved with local Reference Image history', async ({ page, context }) => {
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
  const decoA = (await visibleLayerIds(page)).find(id => id !== 'head')!;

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
  const decoB = (await visibleLayerIds(page)).find(id => id !== 'head' && id !== decoA)!;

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

  const isExpectedWsOutage = (msg: string) => msg.includes('Unexpected response code: 503') && msg.includes('/api/collab/rooms/');
  expect(monitorA.errors.filter(msg => !isExpectedWsOutage(msg))).toEqual([]);
  // Page B intentionally triggered one 401 when testing wrong password rejection.
  expect(monitorB.errors.filter(msg => !msg.includes('401') && !isExpectedWsOutage(msg))).toEqual([]);
});

test('a losing offline edit can be recovered after reload without replacing another field', async ({ page }, info) => {
  test.setTimeout(90_000);
  const { b, url } = await pair(page, info);
  const read = (p: Page) =>
    p.evaluate(() => {
      const layer = (window as Probe).engine?.committedRole().decorations[0];
      if (!layer) throw new Error('Missing collaboration layer');
      return [layer.x, layer.y];
    });
  const connected = (p: Page) => expect(p.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 20_000 });
  const source = (p: Page) => p.evaluate(() => String((window as Probe).engine?.doc.clientID));
  const sources = await Promise.all([source(page), source(b)]);
  await b.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await takeRoomOffline(url);
  try {
    for (const peer of [page, b]) await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
    await page.keyboard.press('ArrowRight');
    await b.keyboard.press('ArrowLeft');
    expect(await read(page)).toEqual([1, 0]);
    expect(await read(b)).toEqual([-1, 0]);
  } finally {
    await restoreRoomOnline(url);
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
  const { b, url } = await pair(page, info);
  const read = (p: Page) =>
    p.evaluate(() => {
      const { engine } = window as Probe;
      if (!engine) throw new Error('Missing collaboration engine');
      return engine.committedRole().decorations[0].x;
    });
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => read(b)).toBe(2);
  await b.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await takeRoomOffline(url);
  for (const peer of [page, b]) {
    await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
  }
  await page.keyboard.press('ArrowRight');
  await b.keyboard.press('ArrowLeft');
  expect(await read(page)).toBe(3);
  expect(await read(b)).toBe(1);
  await restoreRoomOnline(url);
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
  const { b, url } = await pair(page, info);
  const read = (p: Page) =>
    p.evaluate(() => {
      const first = (window as Probe).engine?.committedRole().decorations[0];
      if (!first) throw new Error('Missing collaboration layer');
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

  await takeRoomOffline(url);
  for (const peer of peers) await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
  await b.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await b.keyboard.press('ArrowDown');
  await expect.poll(() => read(b)).toEqual([1, 2, 0]);
  await restoreRoomOnline(url);
  for (const peer of peers) await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expectState([1, 2, 0]);

  for (const state of [
    [1, 2, 1],
    [1, 2, 1],
    [0, 2, 1]
  ]) {
    await page.getByTestId('undo-button').click();
    await expectState(state);
  }
  for (const state of [
    [1, 2, 1],
    [1, 2, 1],
    [1, 2, 0]
  ]) {
    await page.getByTestId('redo-button').click();
    await expectState(state);
  }
});

test('consecutive keyboard edits reach Yjs before the next key and survive undo on both peers', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const positions = await page.evaluate(() => {
    const { engine } = window as Probe;
    if (!engine) throw new Error('Missing collaboration engine');
    return Array.from({ length: 3 }, () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true }));
      return engine.committedRole().decorations[0].x;
    });
  });
  expect(positions).toEqual([1, 2, 3]);
  const read = (p: Page) =>
    p.evaluate(() => {
      const { engine } = window as Probe;
      if (!engine) throw new Error('Missing collaboration engine');
      return engine.committedRole().decorations[0].x;
    });
  await expect.poll(() => read(b)).toBe(3);
  await page.keyboard.press('Control+z');
  for (const p of [page, b]) await expect.poll(() => read(p)).toBe(2);
});

test('8. batch & compound edits: copy/paste, mirror copy, group multi-select transform, bulk delete & per-user undo', async ({ page, context }, testInfo) => {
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
  await page
    .getByTestId('layer-row-e2e-deco-2')
    .locator('.layer-badge')
    .click({ modifiers: ['ControlOrMeta'] });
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
  await page
    .getByTestId('layer-row-e2e-deco-2')
    .locator('.layer-badge')
    .click({ modifiers: ['ControlOrMeta'] });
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

  await expect
    .poll(async () => {
      await page.bringToFront();
      const expA = await downloadJsonExport(page, testInfo, 'collab-batch-group-a.json');
      await pageB.bringToFront();
      const expB = await downloadJsonExport(pageB, testInfo, 'collab-batch-group-b.json');
      const pA = await readLegacyPayload(expA);
      const pB = await readLegacyPayload(expB);
      return JSON.stringify(pA.data.cr.deco) === JSON.stringify(pB.data.cr.deco);
    })
    .toBe(true);

  const exportB = await downloadJsonExport(pageB, testInfo, 'collab-batch-group-verify-b.json');
  const payloadB = await readLegacyPayload(exportB);
  const transformedAny = payloadB.data.cr.deco.some(d => d.sx !== 1 || d.sy !== 1);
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

test('page cache restoration reconnects and keeps individual undo history', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const id = 'e2e-deco-1';
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => xAt(b, id)).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await expect.poll(() => b.evaluate(() => (window as Probe).engine?.awareness.getStates().size)).toBe(1);
  await b.evaluate(() => {
    const engine = (window as Probe).engine;
    if (!engine) throw new Error('Missing collaboration engine');
    const before = engine.committedRole();
    engine.applyLocalDiff(before, { ...before, name: 'while away' });
  });
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect.poll(() => page.evaluate(() => (window as Probe).engine?.isSynced())).toBe(true);
  await expect.poll(() => page.evaluate(() => (window as Probe).engine?.committedRole().name)).toBe('while away');
  await page.keyboard.press('Control+z');
  await expect.poll(() => xAt(b, id)).toBe(0);
  expect(await b.evaluate(() => (window as Probe).engine?.committedRole().name)).toBe('while away');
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
    const selections = multi
      ? [
          [5, 6],
          [7, 8],
          [9, 10]
        ]
      : [[5], [6], [7]];
    await importRoleFile(page, await writeRoleFixture(info, 'offline-same-gap', makeEditorSmokeRole(start.length)), start.length);
    const url = await createWsRoom(page);
    await Promise.all(peers.slice(1).map(p => p.goto(url)));
    await Promise.all(
      peers.map(async p => {
        await joined(p);
        await hasOrder(p, order(...start));
      })
    );

    await takeRoomOffline(url);
    await Promise.all(peers.map(p => expect(p.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/)));
    for (const [index, p] of peers.slice(0, 3).entries()) {
      const moved = selections[index];
      if (multi) {
        await p
          .getByTestId('layer-row-' + id(moved[0]))
          .locator('.layer-badge')
          .click();
        await p
          .getByTestId('layer-row-' + id(moved[1]))
          .locator('.layer-badge')
          .click({ modifiers: ['ControlOrMeta'] });
      }
      await sortBefore(p, moved[0], 2);
      await hasOrder(p, order(1, ...moved, ...start.slice(1).filter(n => !moved.includes(n))));
    }
    await restoreRoomOnline(url);
    const tied = multi ? order(1, 5, 7, 9, 10, 6, 8, 2, 3, 4, 11) : order(1, 5, 6, 7, 2, 3, 4, 8);
    // Reconnect backoff can reach 15s. Check ordering only once every peer is online.
    await Promise.all(peers.map(p => expect(p.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 20_000 })));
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
  const read = async (p: Page, label: string) =>
    findDecoEntry(await readLegacyPayload(await downloadJsonExport(p, info, label + '.json')), role.decorations[0].code);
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

test('reference image Undo and Redo retain its reconciled slot when a peer moves and deletes its anchor', async ({ page, context }, info) => {
  test.setTimeout(60_000);
  await observeStage(page);
  await importRoleFile(page, await writeRoleFixture(info, 'reference-history-peer-order', makeEditorSmokeRole(3)), 3);
  const url = await createWsRoom(page);
  const peer = await context.newPage();
  await peer.goto(url);
  await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  const initial = ['e2e-deco-1', 'e2e-deco-2', 'e2e-deco-3', 'head'];
  const settleStage = () =>
    page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))));
  const pixiOrder = () =>
    page.evaluate(() => {
      const scene = (window as Probe).scene;
      if (!scene) return [];
      const ids = new Map<import('pixi.js').DisplayObject, string>([...scene.decoDisplays].map(([id, record]) => [record.container, id]));
      ids.set(scene.headLayerClip, 'head');
      for (const record of scene.referenceImageDisplays.values()) ids.set(record.container, 'ref');
      return scene.disguiseRoot.children
        .map(child => ids.get(child))
        .filter(Boolean)
        .reverse();
    });
  await expect.poll(() => visibleLayerIds(peer)).toEqual(initial);
  await expect.poll(pixiOrder).toEqual(initial);
  await page.locator('[data-tab-mode="extra"]').click();
  await page.getByTestId('extra-entry-reference-image-button').click();
  await page.locator('#extra-panel-reference-image input[type="file"]').setInputFiles({
    name: 'reference-order.png',
    mimeType: 'image/png',
    buffer: ONE_PIXEL_PNG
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
