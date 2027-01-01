import { expect, test, type Page } from '@playwright/test';
import { decodeControlFrame, MSG_CONTROL, MSG_LIVE } from '../src/lib/collab/collabFrameProtocol';
import { isCompactTransformFlags } from '../src/lib/collab/compactTransformProtocol';
import { createDecoder, readUint8, readVarUint } from 'lib0/decoding';
import { decodeMotion, type Motion } from '../src/lib/collab/livePresence';
import { createWsRoom, decorationTransforms, isCollabSocketUrl, makeLargeCollabRole, observeStage, pair, xAt, type Probe } from './collab.helpers';
import {
  downloadJsonExport,
  findDecoEntry,
  firstGroupId,
  importRoleFile,
  makeEditorSmokeRole,
  readLegacyPayload,
  writeRoleFixture
} from './editorSmoke.helpers';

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

  const sendPreview = (dx: number) =>
    page.evaluate(dx => {
      const engine = (window as Probe).engine;
      if (!engine) throw new Error('Missing collaboration engine');
      engine.setLocalTransformPreview({
        dragId: 'local-inspector',
        items: [{ id: 'e2e-deco-1', x: 0, y: 0 }],
        dx,
        dy: 0
      });
    }, dx);
  await expect.poll(() => page.evaluate(() => (window as Probe).engine?.awareness.getStates().size)).toBe(2);
  await sendPreview(5);
  await expect.poll(() => xAt(peer, id)).toBe(5);

  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await expect.poll(() => peer.evaluate(() => (window as Probe).engine?.awareness.getStates().size)).toBe(1);
  await expect.poll(() => xAt(peer, id)).toBe(0);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect.poll(() => page.evaluate(() => (window as Probe).engine?.awareness.getStates().size)).toBe(2);
  await sendPreview(9);
  await expect.poll(() => xAt(peer, id)).toBe(9);
  expect(await peer.evaluate(() => (window as Probe).engine?.committedRole().decorations[0].x)).toBe(0);
});

test('30. held transform and X/Y sliders preview in Pixi and each commit exactly one Undo', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const readExport = async (target: Page, label: string) =>
    findDecoEntry(await readLegacyPayload(await downloadJsonExport(target, info, label + '.json')), makeEditorSmokeRole(1).decorations[0].code);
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
    await expect
      .poll(() =>
        b.evaluate(() => {
          const mask = (window as Probe).scene?.peerGlowLayer?.byId.get('e2e-deco-1')?.[0];
          return mask && [(mask.rotation * 180) / Math.PI, mask.scale.x, mask.scale.y].map(value => Math.round(value * 1e8) / 1e8);
        })
      )
      .toEqual(latest[0]?.slice(2));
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
    await expect.poll(() => decorationTransforms(b, undefined, true)).toEqual(await decorationTransforms(page, undefined, true));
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
  await page
    .getByTestId('group-row-' + groupId)
    .locator('.group-meta')
    .click();
  const rotation = page.getByTestId('transform-rotate-range');
  await rotation.focus();
  await rotation.press('ArrowRight');
  const rotated = await decorationTransforms(page, ids);
  expect(rotated.map(deco => deco?.[2])).toEqual([0.25, 7.25]);
  expect(rotated.map(deco => deco?.slice(0, 2))).not.toEqual(initial.map(deco => deco.slice(0, 2)));
  await expect.poll(() => decorationTransforms(b, ids)).toEqual(rotated);
  await expect.poll(() => decorationTransforms(b, ids, true)).toEqual(initial);
  await rotation.press('Tab');
  await expect.poll(() => decorationTransforms(b, ids, true)).toEqual(await decorationTransforms(page, ids, true));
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
  await expect.poll(() => decorationTransforms(b, ids, true)).toEqual(await decorationTransforms(page, ids, true));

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
  const committed = (p: Page) => p.evaluate(() => (window as Probe).engine?.committedRole().decorations[0].rotation);
  await rotation.fill('25');
  await expect.poll(() => decorationTransforms(page)).toEqual([[0, 0, 25, 1, 1]]);
  expect(await committed(page)).toBe(0);
  // A single update can contain both a deletion and recreation, so there is
  // no intermediate render in which the old layer ID is absent.
  await b.evaluate(() => {
    const { engine } = window as Probe;
    if (!engine) throw new Error('Missing collaboration engine');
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
  await page
    .getByTestId('group-row-' + groupId)
    .locator('.group-meta')
    .click();
  const x = page.getByTestId('transform-pos-x-range');
  const canvas = b.locator('.pixi-host canvas').first();
  await x.focus();
  await x.press('ArrowRight');
  const first = initial.map(([px, py, ...rest]) => [px + 0.1, py, ...rest]);
  await expect.poll(() => decorationTransforms(b, ids)).toEqual(first);
  await canvas.hover();
  await expect.poll(() => b.evaluate(() => !!(window as Probe).scene?.decorationHitIndex)).toBe(true);
  await b.evaluate(() => {
    const probe = window as Probe;
    probe.saved = probe.scene?.decorationHitIndex;
  });
  await x.press('ArrowRight');
  const moved = initial.map(([px, py, ...rest]) => [px + 0.2, py, ...rest]);
  const rounded = async (viewer: Page, committed = false) =>
    (await decorationTransforms(viewer, ids, committed)).map(deco => deco?.map(value => Math.round(value * 1e8) / 1e8));
  await expect.poll(() => decorationTransforms(b, ids)).toEqual(moved);
  await expect.poll(() => decorationTransforms(b, ids, true)).toEqual(initial);
  await expect
    .poll(() =>
      b.evaluate(() => {
        const probe = window as Probe;
        const index = probe.scene?.decorationHitIndex;
        const coordinate = index?.pending?.get('e2e-deco-1')?.x ?? index?.entriesById.get('e2e-deco-1')?.tx;
        return {
          reused: index === probe.saved,
          moved: coordinate !== undefined && Math.abs(coordinate - 0.2) < 1e-8
        };
      })
    )
    .toEqual({ reused: true, moved: true });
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

test('compact transform handshake relays exact live geometry without committing the preview', async ({ page, context }, info) => {
  function observeWire(target: Page) {
    const state = { advertised: false, ready: false, sent: '', received: '' };
    target.on('websocket', socket => {
      if (!isCollabSocketUrl(new URL(socket.url()))) return;
      const inspect = (direction: 'sent' | 'received', payload: string | Buffer) => {
        if (typeof payload === 'string') return;
        if (payload[0] === MSG_CONTROL) {
          const control = decodeControlFrame(payload.subarray(1));
          if (direction === 'received' && control?.type === 'auth-ok') state.advertised = control.compactTransform === true;
          if (direction === 'sent' && control?.type === 'compact-transform-ready') state.ready = true;
        }
        if (payload[0] !== MSG_LIVE) return;
        const decoder = createDecoder(payload.subarray(1));
        readVarUint(decoder); // client
        readVarUint(decoder); // sequence
        if (isCompactTransformFlags(readUint8(decoder))) state[direction] = payload.toString('hex');
      };
      socket.on('framesent', ({ payload }) => inspect('sent', payload));
      socket.on('framereceived', ({ payload }) => inspect('received', payload));
    });
    return state;
  }

  const guest = await context.newPage();
  const sender = observeWire(page),
    receiver = observeWire(guest);
  await observeStage(page);
  await observeStage(guest);
  const role = makeLargeCollabRole(40);
  await importRoleFile(page, await writeRoleFixture(info, 'compact-preview', role));
  await expect(page.getByTestId('layer-row-' + role.decorations[0].id)).toBeVisible();
  const url = await createWsRoom(page);
  await guest.goto(url);
  const last = role.decorations[role.decorations.length - 1];
  await expect.poll(() => xAt(guest, last.id)).toBe(last.x);
  for (const wire of [sender, receiver]) {
    await expect.poll(() => wire.advertised && wire.ready).toBe(true);
  }
  await expect.poll(() => page.evaluate(() => (window as Probe).engine?.awareness.getStates().size)).toBe(2);
  await page.evaluate(() => {
    const { engine } = window as Probe;
    if (!engine) throw new Error('Missing collaboration engine');
    const items = engine.committedRole().decorations.map(({ id, x, y, scaleX, scaleY }) => ({ id, x: x + 7, y, scaleX, scaleY, rotation: 45 }));
    engine.setLocalTransformPreview({ dragId: 'transform:compact-wire', transform: true, items, dx: 0, dy: 0 });
  });
  await expect.poll(() => sender.sent).not.toBe('');
  await expect.poll(() => receiver.received === sender.sent).toBe(true);
  await expect.poll(() => decorationTransforms(guest, [last.id])).toEqual([[last.x + 7, last.y, 45, 1, 1]]);
  expect(await decorationTransforms(guest, [last.id], true)).toEqual([[last.x, last.y, last.rotation, 1, 1]]);
});

test('35. large inspector X moves use one origin list, support late join and clear while congested', async ({ page, context }, info) => {
  await page.addInitScript(() => {
    const probe = window as Window & { inspectorBuffered?: number };
    const actual = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'bufferedAmount')!.get!;
    Object.defineProperty(WebSocket.prototype, 'bufferedAmount', {
      configurable: true,
      get() {
        return probe.inspectorBuffered ?? actual.call(this);
      }
    });
  });
  const frames: { bytes: number; items: unknown; id: string }[] = [];
  const decoded = new Map<number, Motion>();
  page.on('websocket', ws =>
    ws.on('framesent', ({ payload }) => {
      if (!Buffer.isBuffer(payload) || (payload[0] !== 3 && payload[0] !== 5)) return;
      const packet = decodeMotion(payload.subarray(1), decoded);
      if (!packet) return;
      decoded.set(packet.client, packet);
      const drag = packet.dragPreview;
      if (drag?.dragId.startsWith('transform:')) frames.push({ bytes: payload.length, items: drag.items, id: drag.dragId });
    })
  );
  const { b, url } = await pair(page, info, true);
  const origins = makeLargeCollabRole(600).decorations;
  const first = origins[0],
    last = origins[599];
  const lastAt = (x: number) => last.x + x - first.x;
  const committed = (p: Page) => p.evaluate(id => (window as Probe).engine?.committedRole().decorations.find(deco => deco.id === id)?.x, last.id);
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
  await page.evaluate(() => {
    (window as Window & { inspectorBuffered?: number }).inspectorBuffered = 70_000;
  });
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
  await expect.poll(() => page.evaluate(() => (window as Probe).engine?.awareness.getStates().size)).toBe(2);
  await page.evaluate(async () => {
    const { nextTransformPreview } = await import('/src/lib/editor/transformPreviewDraft.ts');
    const engine = (window as Probe).engine;
    if (!engine) throw new Error('Missing collaboration engine');
    const baseline = engine.committedRole().decorations;
    const compact = nextTransformPreview(
      null,
      baseline.map(d => ({ ...d, x: d.x + 5 })),
      baseline,
      () => 'transform:compact-e2e'
    );
    engine.setLocalTransformPreview(compact);
  });
  await expect.poll(() => xAt(b, ids[1])).toBe(13);
  await page.evaluate(async () => {
    const { nextTransformPreview } = await import('/src/lib/editor/transformPreviewDraft.ts');
    const engine = (window as Probe).engine;
    if (!engine) throw new Error('Missing collaboration engine');
    const baseline = engine.committedRole().decorations;
    const compact = nextTransformPreview(
      null,
      baseline.map(d => ({ ...d, x: d.x + 5 })),
      baseline,
      () => 'transform:compact-e2e'
    );
    const uneven = baseline.map((d, i) => ({ ...d, x: d.x + 6 + i * 0.125 }));
    engine.setLocalTransformPreview(nextTransformPreview(compact, uneven, baseline, () => 'transform:snapshot-e2e'));
  });
  await expect
    .poll(() => decorationTransforms(b, ids))
    .toEqual([
      [6, 0, 0, 1, 1],
      [14.125, -6, 7, 1, 1]
    ]);
  await expect.poll(() => b.evaluate(() => (window as Probe).scene?.remoteTransformPositions?.size)).toBe(2);
  await page.close();
  await expect
    .poll(() => decorationTransforms(b, ids))
    .toEqual([
      [0, 0, 0, 1, 1],
      [8, -6, 7, 1, 1]
    ]);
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
    if (!engine || !scene) throw new Error('Missing collaboration engine or stage');
    const peers = [...engine.awareness.getStates().keys()].filter(id => id !== engine.doc.clientID);
    const [a, b, c] = peers;
    const [shared, separate] = ['e2e-deco-1', 'e2e-deco-2'];
    const emit = (client: number, sequence: number, id: string, x: number, dx: number | null, start = false, cursorX = 0) => {
      engine['handleIncomingFrame'](
        encodeMotion(
          client,
          {
            sequence,
            cursor: { x: cursorX, y: 0 },
            dragPreview: dx === null ? null : { dragId: String(client), items: [{ id, x, y: 0 }], dx, dy: 0 }
          },
          start
        )
      );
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
    if (!engine) throw new Error('Missing collaboration engine');
    const [, b] = [...engine.awareness.getStates().keys()].filter(id => id !== engine.doc.clientID);
    engine['handleIncomingFrame'](
      encodeMotion(
        b,
        {
          sequence: 10_002,
          cursor: { x: 0, y: 0 },
          dragPreview: null
        },
        false
      )
    );
  });
  await expect.poll(() => xAt(observer)).toBe(10);
  await expect
    .poll(() => decorationTransforms(observer, ['e2e-deco-1', 'e2e-deco-2'], true))
    .toEqual([
      [0, 0, 0, 1, 1],
      [8, -6, 7, 1, 1]
    ]);
});

test('38. escaping a held slider stops that gesture until the next input', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const range = page.getByTestId('transform-rotate-range');
  const number = page.getByTestId('transform-rotate-number');
  const angles = async (target: Page, committed = false) => (await decorationTransforms(target, undefined, committed))[0]?.[2];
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
  await expect
    .poll(async () => ({
      coverage: Number(await coverage.inputValue()),
      localX: await xAt(page),
      peerX: await xAt(b)
    }))
    .toEqual({ coverage: 99, localX: x, peerX: x });
  await expect(preferred).toHaveValue('40');
  await coverage.blur();
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => xAt(b)).toBe(1);
});
