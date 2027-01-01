import { buildLayerOrder } from '../src/lib/editor/layerOrdering';
import { expect, test } from '@playwright/test';
import { createWsRoom, dropRoomSockets, makeLargeCollabRole, observeStage, pair, pointerDrag, xAt, type Probe } from './collab.helpers';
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

test('12. large 600-layer role sync, LIS minimal single-layer drag reorder, undo & latency bound', async ({ page, context }, testInfo) => {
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

  await pointerDrag(page, page.getByTestId('layer-drag-stress-deco-1'), page.getByTestId('layer-row-stress-deco-3'), 0.85);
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
  expect(payloadB.data.cr.deco.map(d => d.c)).toEqual(payloadA.data.cr.deco.map(d => d.c));
  // Top decoration is now stress-deco-2 (index 600 in bottom-first legacy array)
  expect(payloadB.data.cr.deco[600].x).toBe(payloadA.data.cr.deco[600].x);
  expect(payloadB.data.cr.deco[600].x).toBe(originalDeco2X + 3);

  // Page A Undo reverts the 3 nudges (3 undo steps) cleanly on all 600 layers
  await page.getByTestId('undo-button').click();
  await page.getByTestId('undo-button').click();
  await page.getByTestId('undo-button').click();
  await expect
    .poll(
      async () => {
        const exp = await downloadJsonExport(pageB, testInfo, 'collab-600-undo-b.json');
        const p = await readLegacyPayload(exp);
        return p.data.cr.deco.length === 601 && p.data.cr.deco[600].x === originalDeco2X;
      },
      { timeout: 10_000 }
    )
    .toBe(true);

  expectNoPageErrors(monitorA);
  expectNoPageErrors(monitorB);
});

test('19. 600-layer drag sends one origin list then compact moves', async ({ page }, info) => {
  const sizes: number[] = [];
  page.on('websocket', ws =>
    ws.on('framesent', ({ payload }) => {
      if (Buffer.isBuffer(payload) && (payload[0] === 3 || payload[0] === 5)) sizes.push(payload.length);
    })
  );
  const { b } = await pair(page, info, true);
  const monitors = [watchPageErrors(page), watchPageErrors(b)];
  await page.keyboard.press('Control+a');
  const box = (await page.locator('.pixi-host canvas').first().boundingBox())!;
  const move = (dx: number) => page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2);
  await move(0);
  await page.mouse.down();
  await move(20);
  const count = () => b.evaluate(() => (window as Probe).scene?.remoteDragPositions?.size);
  await expect.poll(count).toBe(600);
  const first = await xAt(b, 'stress-deco-600');
  const paints = () => b.evaluate(() => (window as Probe).stageCalls ?? 0);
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

test('26. release and undo update a single layer without waiting for the 3000-layer idle pass', async ({ page, browser }, info) => {
  // CI spends up to 12s on room creation alone, before loading the second
  // 3000-layer scene. Keep the individual drag/commit/undo deadlines intact.
  test.setTimeout(90_000);
  const role = makeEditorSmokeRole(1);
  role.decorations = Array.from({ length: 3000 }, (_, i) => ({
    ...role.decorations[0],
    id: 'large-' + i,
    x: i ? 40 : 0,
    y: i ? 40 : 0
  }));
  role.layerOrder = buildLayerOrder(role.decorations);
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
      await expect
        .poll(
          () =>
            b.evaluate(id => {
              const role = (window as Probe).engine?.committedRole();
              return role && { count: role.decorations.length, x: role.decorations.find(layer => layer.id === id)?.x };
            }, id),
          { timeout: 12_000 }
        )
        .toEqual({ count: role.decorations.length, x: 0 });
    });
    // The initial 3000-display build is deferred; this is setup, not a drag deadline.
    await test.step('guest renders the initial target layer', async () => {
      await expect.poll(() => xAt(b, id), { timeout: 15_000 }).toBe(0);
      console.log(`Large guest target layer rendered after ${Date.now() - joinStart}ms`);
    });
    await page
      .getByTestId('layer-row-' + id)
      .locator('.layer-badge')
      .click();
    await expect(b.getByTestId('layer-peer-badge-' + id)).toBeVisible();
    // Hold the receiving idle pass before dragging so CI CPU speed never stalls drag sync.
    await b.evaluate(() => {
      const w = window as Probe;
      const original = window.requestIdleCallback;
      const cancel = window.cancelIdleCallback;
      const pending = new Map<number, IdleRequestCallback>();
      let count = 0;
      window.requestIdleCallback = fn => {
        pending.set(++count, fn);
        return count;
      };
      window.cancelIdleCallback = key => {
        pending.delete(key);
      };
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
    const x = box.x + box.width / 2,
      y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 25, y);
    await expect.poll(() => xAt(b, id), { timeout: 10_000 }).toBeGreaterThan(0);
    const first = await xAt(b, id);
    await page.mouse.move(x + 36, y);
    await expect.poll(() => xAt(b, id), { timeout: 10_000 }).toBeGreaterThan(first!);
    expect(await b.evaluate(() => Boolean((window as Probe).scene?.dragBatch))).toBe(false);
    const count = () => b.evaluate(() => ((window as Probe).saved as { count(): number }).count());
    const beforeReleaseCount = await count();
    await page.mouse.up();
    const committed = () => b.evaluate(id => (window as Probe).scene?.decorationsById.get(id)?.x, id);
    await expect.poll(committed, { timeout: 10_000 }).toBeGreaterThan(0);
    await expect.poll(() => b.evaluate(() => (window as Probe).scene?.remoteDragPositions?.size), { timeout: 10_000 }).toBe(0);
    await expect.poll(() => xAt(b, id), { timeout: 10_000 }).toBe(await committed());
    await page.keyboard.press('Control+z');
    await expect.poll(committed, { timeout: 10_000 }).toBe(0);
    await expect.poll(() => xAt(b, id), { timeout: 10_000 }).toBe(0);
    expect(await count()).toBe(beforeReleaseCount);
    await b.evaluate(() => ((window as Probe).saved as { resume(): void }).resume());
  } finally {
    await peerContext.close();
  }
});

test('leaving a room releases stage listeners even when the decoration atlas failed', async ({ page, browser }, info) => {
  const role = makeEditorSmokeRole(2);
  // A different body scale makes join and leave replace the Pixi scene.
  role.partScales = { head: 1.15, hand: 1, foot: 1, cape: 1 };
  await importRoleFile(page, await writeRoleFixture(info, 'unavailable-atlas', role), 2);
  const room = await createWsRoom(page, { password: 'atlas-teardown-test' });
  const guest = await browser.newPage();
  try {
    await guest.route('**/assets/gaf/decorations.png', route => route.fulfill({ status: 503, body: '' }));
    await observeStage(guest);
    const listenerCounts = () =>
      guest.evaluate(() => {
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
    await guest.route('**/assets/gaf/decorations.png', route => (outage ? route.fulfill({ status: 503, body: '' }) : route.continue()));
    await observeStage(guest);
    const visibleSprites = () =>
      guest.evaluate(() => {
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

test('an unchanged room scene recovers existing decoration textures on reconnect or rejoin', async ({ page, browser }, info) => {
  test.setTimeout(120_000);
  const role = makeEditorSmokeRole(2);
  role.partScales = { head: 1.15, hand: 1, foot: 1, cape: 1 };
  await importRoleFile(page, await writeRoleFixture(info, 'atlas-live', role), 2);
  const room = await createWsRoom(page, { password: 'atlas-live' });
  const local = await writeRoleFixture(info, 'atlas-live-local', {
    ...role,
    decorations: [],
    layerOrder: buildLayerOrder([])
  });
  for (const mode of ['online', 'rejoin']) {
    const guest = await browser.newPage();
    let deny = true;
    const requests: number[] = [];
    try {
      await guest.route('**/assets/gaf/decorations.png', async route => {
        if (deny) {
          requests.push(503);
          await route.fulfill({ status: 503, body: '' });
        } else {
          const response = await route.fetch();
          requests.push(response.status());
          await route.fulfill({ response });
        }
      });
      await observeStage(guest);
      const state = () =>
        guest.evaluate(() => {
          const w = window as Probe;
          const scene = w.scene;
          let valid = 0;
          for (const display of scene?.decoDisplays.values() ?? []) {
            if (display.container.children.some(child => 'texture' in child && (child as import('pixi.js').Sprite).texture.valid)) valid++;
          }
          return {
            builds: w.sceneBuilds ?? 0,
            headScale: w.sceneHeadScale,
            count: scene?.decoDisplays.size,
            valid,
            failed: scene?.failedTextures.has('/assets/gaf/decorations.png')
          };
        });
      const join = async () => {
        await guest.getByTestId('collab-open-button').click();
        await guest.getByTestId('collab-tab-join').click();
        await guest.getByTestId('collab-join-input').fill(room);
        await guest.getByTestId('collab-join-password-input').fill('atlas-live');
        await guest.getByTestId('collab-join-submit').click();
        await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
        const dialog = guest.getByTestId('collab-dialog');
        if (await dialog.isVisible()) await dialog.locator('.modal-close').click();
        await expect.poll(async () => (await state()).count).toBe(2);
      };
      await importRoleFile(guest, local, 0);
      await expect.poll(state).toMatchObject({ count: 0, headScale: 1.15 });
      const beforeBuilds = (await state()).builds;
      await join();
      expect(await state()).toMatchObject({ count: 2, valid: 0 });
      const initial = await state();
      expect(initial.builds).toBe(beforeBuilds);
      expect(requests).toContain(503);
      deny = false;
      if (mode === 'online') {
        await guest.context().setOffline(true);
        await dropRoomSockets(room);
        await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-reconnecting/);
        await guest.context().setOffline(false);
        await expect(guest.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, {
          timeout: 12000
        });
      } else {
        await guest.getByTestId('collab-leave-button').click();
        await expect.poll(async () => (await state()).count).toBe(0);
        await join();
      }
      await expect.poll(async () => (await state()).valid).toBe(2);
      expect((await state()).builds).toBe(initial.builds);
      expect(requests.filter(status => status === 200)).toHaveLength(1);
    } finally {
      await guest.close();
    }
  }
});
