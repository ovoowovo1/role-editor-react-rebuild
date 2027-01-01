import { expect, test, type Page } from '@playwright/test';
import { createWsRoom, decorationTransforms, dropRoomSockets, observeStage, pair, preview, xAt, type Probe } from './collab.helpers';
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

  await expect.poll(async () => Number(await page.getByTestId('transform-pos-x-number').inputValue())).toBeGreaterThan(0);
  const drag1A = await readDeco1Coords(page, 'collab-drag1-a');
  expect(drag1A.x).toBeGreaterThan(0);
  expect(drag1A.y).toBeLessThan(0);

  // Page B MUST match Drag #1 immediately (no 1-drag lag!)
  await expect.poll(async () => readDeco1Coords(pageB, 'collab-drag1-b'), { timeout: 10_000 }).toEqual(drag1A);

  // Canvas Drag #2: move from Drag #1 release point toward bottom-right
  await page.mouse.move(cx + 45, cy - 35);
  await page.mouse.down();
  await page.mouse.move(cx + 75, cy + 40, { steps: 8 });
  await page.mouse.up();

  await expect.poll(async () => Number(await page.getByTestId('transform-pos-y-number').inputValue())).toBeGreaterThan(0);
  const drag2A = await readDeco1Coords(page, 'collab-drag2-a');
  expect(drag2A.x).toBeGreaterThan(drag1A.x);
  expect(drag2A.y).toBeGreaterThan(0);

  // Page B MUST match Drag #2 immediately (exact same coordinates, not stuck at Drag #1!)
  await expect.poll(async () => readDeco1Coords(pageB, 'collab-drag2-b'), { timeout: 10_000 }).toEqual(drag2A);

  // Undo on Page A -> both Page A and Page B revert cleanly to exact Drag #1 coordinates
  await page.getByTestId('undo-button').click();
  await expect.poll(async () => readDeco1Coords(page, 'collab-drag-undo-a'), { timeout: 10_000 }).toEqual(drag1A);
  await expect.poll(async () => readDeco1Coords(pageB, 'collab-drag-undo-b'), { timeout: 10_000 }).toEqual(drag1A);

  // Transform number input edits -> commitTransient synchronously syncs exact coordinates to Page B
  const posXInput = page.getByTestId('transform-pos-x-number');
  await posXInput.focus();
  await posXInput.fill('22.5');
  await posXInput.press('Enter');

  const posYInput = page.getByTestId('transform-pos-y-number');
  await posYInput.focus();
  await posYInput.fill('-14.25');
  await posYInput.press('Enter');

  await expect.poll(async () => readDeco1Coords(pageB, 'collab-slider-b'), { timeout: 10_000 }).toEqual({ x: 22.5, y: -14.25 });

  // Keyboard slider edit: focusing the range starts a transient history session.
  const posXRange = page.getByTestId('transform-pos-x-range');
  await posXRange.focus();
  await posXRange.press('ArrowRight');
  const keyboardEditedX = Number(await posXRange.inputValue());
  expect(keyboardEditedX).toBeGreaterThan(22.5);
  await posXRange.press('Tab'); // blur commits the transient edit

  const afterKeyboardEdit = await readDeco1Coords(page, 'collab-slider-keyboard-a');
  expect(afterKeyboardEdit.x).toBe(keyboardEditedX);
  await expect.poll(async () => readDeco1Coords(pageB, 'collab-slider-keyboard-b'), { timeout: 10_000 }).toEqual(afterKeyboardEdit);

  expectNoPageErrors(monitorA);
  expectNoPageErrors(monitorB);
});

test('14. peers see live Pixi positions before release, including multi-drag and disconnect cleanup', async ({ page, context }, testInfo) => {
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
  await observeStage(peer);
  await peer.goto(url);
  await expect(peer.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  const positions = () => peer.evaluate(() => (window as Window & { readDecoPositions?: () => number[][] }).readDecoPositions?.() ?? []);
  const initial = [
    [0, 0],
    [-40, 0]
  ];
  await expect.poll(positions).toEqual(initial);
  const exported = async (target: Page, label: string) => {
    const payload = await readLegacyPayload(await downloadJsonExport(target, testInfo, label + '.json'));
    return payload.data.cr.deco
      .filter(d => d.c !== 'head')
      .reverse()
      .map(d => [d.x, d.y]);
  };
  const badge = (id: number) => page.getByTestId('layer-row-e2e-deco-' + id).locator('.layer-badge');
  await badge(1).click();
  const box = (await page.locator('.pixi-host canvas').first().boundingBox())!;
  const move = (dx: number, dy: number) => page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy, { steps: 5 });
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

test('15. colored teammate outlines follow the silhouette and keep a green local inner glow', async ({ page, context }, testInfo) => {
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
        const r = data[i],
          g = data[i + 1],
          b = data[i + 2];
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
  await expect
    .poll(async () => {
      const both = await colors('double');
      return both.green > baseline.green + 10 && both.blue > baseline.blue + 10;
    })
    .toBe(true);
  await peer.getByTestId('collab-leave-button').click();
  await expect
    .poll(async () => {
      const local = await colors('local');
      return local.green > baseline.green + 10 && local.blue <= baseline.blue + 5;
    })
    .toBe(true);
  for (const monitor of monitors) expectNoPageErrors(monitor);
});

test('20. steady cursor motion does not rerender the layer list', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const point = (x: number) => page.evaluate(x => (window as Probe).engine?.setLocalCursor({ x, y: 0 }), x);
  const received = () => b.evaluate(() => (window as Probe).engine?.peers[0]?.cursor?.x);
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
  for (const x of [11, 12, 13]) {
    await point(x);
    await expect.poll(received).toBe(x);
  }
  await expect.poll(async () => (await cursor.boundingBox())?.x).toBeGreaterThan(first!.x);
  expect(await calls()).toBe(before);
  expect(await renders()).toBe(initial);
  await page.evaluate(() => (window as Probe).engine?.setLocalCursor(null));
  await expect(cursor).toHaveCount(0);
});

test('21. overlapping glow reuses its filter and tracks the moving silhouette', async ({ page }, info) => {
  const { b } = await pair(page, info);
  await b.getByTestId('layer-row-e2e-deco-1').locator('.layer-badge').click();
  await preview(page, 12);
  await expect.poll(() => xAt(b)).toBe(12);
  const check = () =>
    b.evaluate(() => {
      const w = window as Probe;
      const group = w.scene?.peerGlowLayer?.groups.values().next().value;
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
  const queue = (bytes: number) =>
    page.evaluate(bytes => {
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
  expect(await b.evaluate(() => (window as Probe).scene?.remoteDragPositions?.size)).toBe(0);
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
  await dropRoomSockets(url);
  await expect.poll(() => xAt(b)).toBe(0);
  await expect.poll(() => b.evaluate(() => (window as Probe).engine?.awareness.getStates().size)).toBe(2);
  expect(await xAt(b)).toBe(0);
});

test('24. four peers honor latest motion and restore the remaining preview', async ({ page, context }, info) => {
  const { b, url } = await pair(page, info);
  const others = await Promise.all([context.newPage(), context.newPage()]);
  await Promise.all(
    others.map(async p => {
      await observeStage(p);
      await p.goto(url);
    })
  );
  const views = () => Promise.all(others.map(p => xAt(p)));
  await expect.poll(views).toEqual([0, 0]);
  await preview(page, 11);
  await expect.poll(views).toEqual([11, 11]);
  await preview(b, -7);
  await expect.poll(views).toEqual([-7, -7]);
  await preview(page, 22);
  await expect.poll(views).toEqual([22, 22]);
  await page.close();
  await expect.poll(views).toEqual([-7, -7]);
  await preview(b, null);
  await expect.poll(views).toEqual([0, 0]);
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
  await observer.goto(url);
  await expect.poll(() => observer.evaluate(() => (window as Probe).engine?.awareness.getStates().size)).toBe(4);
  await expect.poll(() => xAt(observer)).toBe(0);
  const result = await observer.evaluate(async () => {
    const w = window as Probe;
    const { engine, scene } = w;
    if (!engine || !scene) throw new Error('Missing collaboration engine or stage');
    const { encodeMotion } = await import('/src/lib/collab/livePresence.ts');
    const ids = [...engine.awareness.getStates().keys()].filter(id => id !== engine.doc.clientID);
    const items = [{ id: 'e2e-deco-1', x: 0, y: 0 }];
    const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const emit = (client: number, sequence: number, dx: number | null, start = false, inspector = false) => {
      const dragPreview =
        dx === null
          ? null
          : inspector
            ? {
                dragId: 'coalescing',
                transform: true as const,
                items: [{ ...items[0], x: dx, rotation: 0, scaleX: 1, scaleY: 1 }],
                dx: 0,
                dy: 0
              }
            : { dragId: 'coalescing', items, dx, dy: 0 };
      engine['handleIncomingFrame'](
        encodeMotion(
          client,
          {
            sequence,
            cursor: null,
            dragPreview
          },
          start
        )
      );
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
      results.push({ beforePaint, updates: w.dragUpdates, x: scene.decoDisplays.get('e2e-deco-1')!.container.x });
    }

    w.dragUpdates = 0;
    for (let i = 1; i <= 24; i++) emit(ids[i % ids.length], 10_500 + i, 500 + i, false, true);
    const beforePaint = w.dragUpdates;
    await nextFrame();
    results.push({ beforePaint, updates: w.dragUpdates, x: scene.decoDisplays.get('e2e-deco-1')!.container.x });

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

test('a peer-selected hidden decoration gains its outline when another editor shows it', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const id = 'e2e-deco-1';
  const glow = () =>
    b.evaluate(id => {
      const visual = (window as Probe).scene?.peerGlowLayer?.byId.get(id)?.[0];
      return !!visual && visual.visible && visual.alpha > 0;
    }, id);
  await expect.poll(glow).toBe(true);
  await b.getByTestId('layer-visibility-' + id).click();
  await expect(page.getByTestId('layer-row-' + id)).toHaveClass(/muted/);
  await page.getByTestId('layer-row-head').locator('.layer-badge').click();
  await expect(b.getByTestId('layer-peer-badge-' + id)).toHaveCount(0);
  await expect.poll(glow).toBe(false);
  await page
    .getByTestId('layer-row-' + id)
    .locator('.layer-badge')
    .click();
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
  const committedX = (p: Page) => p.evaluate(() => (window as Probe).engine?.committedRole().decorations[0].x);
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
  await b.evaluate(() => (window as Probe).engine?.setLocalCursor({ x: 15, y: 23 }));
  await expect.poll(() => page.evaluate(() => (window as Probe).engine?.peers[0]?.cursor)).toEqual({ x: 15, y: 23 });
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await expect(badge(b)).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect(badge(b)).toHaveCount(1);
  const restoredPresence = async () => {
    await expect(badge(page)).toHaveCount(1, { timeout: 2500 });
    await expect(page.getByTestId('layer-peer-badge-e2e-deco-1')).toBeVisible({ timeout: 2500 });
    await expect.poll(() => page.evaluate(() => (window as Probe).engine?.peers[0]?.cursor), { timeout: 2500 }).toEqual({ x: 15, y: 23 });
  };
  await restoredPresence();

  // Also exercise an unexpected disconnect without suspending the page.
  await preview(b, 17);
  await expect.poll(() => xAt(page)).toBe(17);
  await page.evaluate(() => {
    const { collabSocket } = window as Window & { collabSocket?: WebSocket };
    if (!collabSocket) throw new Error('Missing collabSocket');
    collabSocket.close();
  });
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

test('stationary absolute transform cursor updates do not steal a newer overlapping translation', async ({ page, context }, info) => {
  await observeStage(page);
  await importRoleFile(page, await writeRoleFixture(info, 'stationary-absolute-overlap', makeEditorSmokeRole(2)), 2);
  const url = await createWsRoom(page, { nickname: 'Older transform' });
  const mover = await context.newPage();
  const observer = await context.newPage();
  await observeStage(mover);
  await observeStage(observer);
  await mover.goto(url);
  await observer.goto(url);
  await expect.poll(() => observer.evaluate(() => (window as Probe).engine?.awareness.getStates().size)).toBe(3);
  await expect
    .poll(() => decorationTransforms(observer, ['e2e-deco-1', 'e2e-deco-2']))
    .toEqual([
      [0, 0, 0, 1, 1],
      [8, -6, 7, 1, 1]
    ]);

  const firstId = await page.evaluate(() => (window as Probe).engine?.doc.clientID);
  const setTransform = (rotation: number) =>
    page.evaluate(rotation => {
      const engine = (window as Probe).engine;
      if (!engine) throw new Error('Missing collaboration engine');
      engine.setLocalTransformPreview({
        dragId: 'older-absolute',
        dx: 0,
        dy: 0,
        transform: true,
        items: engine.committedRole().decorations.map(d => ({
          id: d.id,
          x: d.x + 10,
          y: d.y,
          rotation,
          scaleX: 2,
          scaleY: 3
        }))
      });
    }, rotation);
  await setTransform(30);
  await expect
    .poll(() => decorationTransforms(observer, ['e2e-deco-1', 'e2e-deco-2']))
    .toEqual([
      [10, 0, 30, 2, 3],
      [18, -6, 30, 2, 3]
    ]);
  await mover.evaluate(() => {
    (window as Probe).engine?.setLocalDragPreview({
      dragId: 'newer-translate',
      dx: 20,
      dy: 0,
      items: [{ id: 'e2e-deco-1', x: 0, y: 0 }]
    });
  });
  const newer = [
    [20, 0, 0, 1, 1],
    [18, -6, 30, 2, 3]
  ];
  await expect.poll(() => decorationTransforms(observer, ['e2e-deco-1', 'e2e-deco-2'])).toEqual(newer);

  // Real sender moves its cursor without changing the held transform. Its
  // full transform snapshot is carried again in that live-motion packet.
  await page.evaluate(() => (window as Probe).engine?.setLocalCursor({ x: 101, y: 202 }));
  await expect.poll(() => observer.evaluate(id => (window as Probe).engine?.peers.find(p => p.clientId === id)?.cursor, firstId)).toEqual({ x: 101, y: 202 });
  await observer.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(await decorationTransforms(observer, ['e2e-deco-1', 'e2e-deco-2'])).toEqual(newer);

  // An actual new transform must still take ownership.
  await setTransform(45);
  await expect
    .poll(() => decorationTransforms(observer, ['e2e-deco-1', 'e2e-deco-2']))
    .toEqual([
      [10, 0, 45, 2, 3],
      [18, -6, 45, 2, 3]
    ]);
  await page.evaluate(() => (window as Probe).engine?.setLocalTransformPreview(null));
  await expect
    .poll(() => decorationTransforms(observer, ['e2e-deco-1', 'e2e-deco-2']))
    .toEqual([
      [20, 0, 0, 1, 1],
      [8, -6, 7, 1, 1]
    ]);
  await mover.evaluate(() => (window as Probe).engine?.setLocalDragPreview(null));
  await expect
    .poll(() => decorationTransforms(observer, ['e2e-deco-1', 'e2e-deco-2']))
    .toEqual([
      [0, 0, 0, 1, 1],
      [8, -6, 7, 1, 1]
    ]);
  expect(await decorationTransforms(observer, ['e2e-deco-1', 'e2e-deco-2'], true)).toEqual([
    [0, 0, 0, 1, 1],
    [8, -6, 7, 1, 1]
  ]);
  await observer.close();
  await mover.close();
});

for (const absolute of [false, true]) {
  test(`stationary remote ${absolute ? 'absolute' : 'relative'} preview returns after a no-op local canvas drag`, async ({ page }, info) => {
    const { b } = await pair(page, info);
    const id = 'e2e-deco-1';
    await b
      .getByTestId('layer-row-' + id)
      .locator('.layer-badge')
      .click();
    await b.getByTestId('toolbar-stage-select-toggle-button').click();
    await expect(b.getByTestId('toolbar-stage-select-toggle-button')).toHaveAttribute('aria-pressed', 'false');
    const publish = (active: boolean) =>
      absolute
        ? page.evaluate(
            active =>
              (window as Probe).engine?.setLocalTransformPreview(
                active
                  ? {
                      dragId: 'held-absolute',
                      transform: true,
                      dx: 0,
                      dy: 0,
                      items: [{ id: 'e2e-deco-1', x: 13, y: 0, rotation: 30, scaleX: 2, scaleY: 3 }]
                    }
                  : null
              ),
            active
          )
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
    await expect.poll(() => b.evaluate(() => (window as Probe).engine?.committedRole().decorations[0].x)).toBe(0);
    await expect.poll(display).toEqual(held);
    await publish(false);
    await expect.poll(display).toEqual([[0, 0, 0, 1, 1]]);
  });
}

test('native canvas pointer cancellation releases local drag without committing over stationary peer', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const id = 'e2e-deco-1';
  await b
    .getByTestId('layer-row-' + id)
    .locator('.layer-badge')
    .click();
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
  const cancel = (pointerId: number) =>
    canvas.dispatchEvent('pointercancel', {
      pointerId,
      pointerType: 'mouse',
      isPrimary: pointerId === 1,
      clientX: x + 25,
      clientY: y,
      bubbles: true,
      cancelable: false
    });
  // A different pointer cannot cancel this drag.
  await cancel(2);
  expect(await xAt(b, id)).toBe(moving);
  // A native browser cancellation must not be treated as a committed drop.
  await cancel(1);
  await expect.poll(() => xAt(b, id), { timeout: 5_000 }).toBe(13);
  await b.mouse.up();
  await expect.poll(() => b.evaluate(() => (window as Probe).engine?.committedRole().decorations[0].x)).toBe(0);
  await expect.poll(() => page.evaluate(() => (window as Probe).engine?.committedRole().decorations[0].x)).toBe(0);
  await expect.poll(() => page.evaluate(() => (window as Probe).engine?.peers.some(peer => peer.dragPreview))).toBe(false);
  await expect.poll(() => xAt(b, id)).toBe(13);
  await preview(page, null);
  await expect.poll(() => xAt(b, id)).toBe(0);

  // The following ordinary drag must still work, including Undo and Redo.
  await b.mouse.move(x, y);
  await b.mouse.down();
  await b.mouse.move(x + 18, y);
  await b.mouse.up();
  const committed = (p: Page) => p.evaluate(() => (window as Probe).engine?.committedRole().decorations[0].x);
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

test('a second touch must not move the active decoration drag or its remote preview', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const id = 'e2e-deco-1';
  await b
    .getByTestId('layer-row-' + id)
    .locator('.layer-badge')
    .click();
  await b.getByTestId('toolbar-stage-select-toggle-button').click();
  await preview(page, 13);
  await expect.poll(() => xAt(b, id)).toBe(13);
  const session = await b.context().newCDPSession(b);
  await session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
  const box = await b.locator('.pixi-host canvas').first().boundingBox();
  if (!box) throw Error('no canvas');
  const x = box.x + box.width / 2 - 20,
    y = box.y + box.height / 2;
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 0 }] });
  await expect.poll(() => xAt(b, id)).toBe(0);
  await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + 30, y, id: 0 }] });
  await expect.poll(() => xAt(b, id)).toBe(30);
  await expect.poll(() => xAt(page, id)).toBe(30);
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [
      { x: x + 30, y, id: 0 },
      { x: x + 80, y: y + 35, id: 1 }
    ]
  });
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [
      { x: x + 30, y, id: 0 },
      { x: x + 115, y: y + 40, id: 1 }
    ]
  });
  await b.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(await xAt(b, id)).toBe(30);
  expect(await xAt(page, id)).toBe(30);
  // The initiating finger continues moving even while the second stays down.
  await session.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [
      { x: x + 42, y, id: 0 },
      { x: x + 115, y: y + 40, id: 1 }
    ]
  });
  await expect.poll(() => xAt(b, id)).toBe(42);
  await expect.poll(() => xAt(page, id)).toBe(42);
  await session.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
  await expect.poll(() => xAt(b, id)).toBe(13);
  await expect.poll(() => page.evaluate(() => (window as Probe).engine?.peers.some(p => p.dragPreview))).toBe(false);
  for (const p of [page, b]) expect(await p.evaluate(() => (window as Probe).engine?.committedRole().decorations[0].x)).toBe(0);
  await preview(page, null);
  await expect.poll(() => xAt(b, id)).toBe(0);
  await session.detach();
});
