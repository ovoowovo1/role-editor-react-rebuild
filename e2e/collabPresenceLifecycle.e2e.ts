import { expect, type Page, test } from '@playwright/test';
import { createWsRoom, type Probe, pair, preview, xAt } from './collab.helpers';
import { expectNoPageErrors, importRoleFile, makeEditorSmokeRole, watchPageErrors, writeRoleFixture } from './editorSmoke.helpers';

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
