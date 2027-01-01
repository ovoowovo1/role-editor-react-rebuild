import { expect, type Page, test } from '@playwright/test';
import { HEAD_LAYER_ID } from '../src/constants/layers';
import { createWsRoom, isCollabSocketUrl, observeStage, type Probe, pointerDrag, restoreRoomOnline, takeRoomOffline } from './collab.helpers';
import { firstGroupId, importRoleFile, makeEditorSmokeRole, visibleLayerIds, watchPageErrors, writeRoleFixture } from './editorSmoke.helpers';

test('3. groups create/rename/ungroup sync while collapsedGroupIds stays strictly local', async ({ page, context }, testInfo) => {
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
  await page
    .getByTestId('layer-row-e2e-deco-2')
    .locator('.layer-badge')
    .click({ modifiers: ['ControlOrMeta'] });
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

  const isExpectedWsOutage = (msg: string) => msg.includes('Unexpected response code: 503') && msg.includes('/api/collab/rooms/');
  expect(monitorA.errors.filter(msg => !isExpectedWsOutage(msg))).toEqual([]);
  // Page B intentionally triggered one 401 when testing wrong password rejection.
  expect(monitorB.errors.filter(msg => !msg.includes('401') && !isExpectedWsOutage(msg))).toEqual([]);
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

  await takeRoomOffline(url);
  for (const p of peers) await expect(p.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);

  await page.getByTestId('group-ungroup-' + groupId).click();
  await expect(page.getByTestId('group-row-' + groupId)).toHaveCount(0);
  await pointerDrag(guest, guest.getByTestId('layer-drag-e2e-deco-3'), guest.getByTestId('group-row-' + groupId), 0.5);
  await expect(guest.getByTestId('layer-row-e2e-deco-3')).toHaveClass(/group-child/);

  await restoreRoomOnline(url);
  const assertLayers = async (p: Page) => {
    await expect(p.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
    await expect(p.locator('[data-testid^="group-row-"]')).toHaveCount(0);
    await expect.poll(async () => [...(await visibleLayerIds(p))].sort()).toEqual(['e2e-deco-1', 'e2e-deco-2', 'e2e-deco-3', 'head']);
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
  const owners = (p: Page) =>
    p.evaluate(() =>
      (window as Probe).engine
        ?.committedRole()
        .groups.filter(group => group.members.some(member => member.id === 'e2e-deco-5'))
        .map(group => group.id)
    );
  const createGroup = async (p: Page, ids: number[]) => {
    for (const [i, id] of ids.entries()) {
      await p
        .getByTestId('layer-row-e2e-deco-' + id)
        .locator('.layer-badge')
        .click({ modifiers: i ? ['ControlOrMeta'] : [] });
    }
    await p.getByTestId('group-selected-button').click();
    return firstGroupId(p);
  };
  await takeRoomOffline(url);
  for (const p of peers) await expect(p.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
  const ids = await Promise.all([createGroup(page, [1, 2, 5]), createGroup(guest, [3, 4, 5])]);
  const winner = ids.sort()[0];
  await restoreRoomOnline(url);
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
  [false, false, false],
  [true, false, false],
  [false, true, false],
  [false, true, true]
]) {
  test(`undoing an older group move does not take a layer back from a peer (source dissolved: ${dissolved}, recreated: ${recreate}, destination deleted: ${dropDestination})`, async ({
    page,
    context
  }, info) => {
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
      await expect(p.getByTestId('collab-status-chip')).toHaveClass(online ? /collab-status-connected/ : /reconnecting/, { timeout: 15_000 });
      await expect
        .poll(() =>
          p.evaluate(
            id =>
              (window as Probe).engine
                ?.committedRole()
                .groups.filter(group => group.members.some(member => member.type === 'layer' && member.id === id))
                .map(group => group.id),
            id
          )
        )
        .toEqual(owner ? [owner] : []);
      await expect(p.getByTestId('layer-row-' + id)).toHaveCount(1);
    };
    for (const p of pages) await expectOwner(p, 'a');

    await pointerDrag(page, page.getByTestId('layer-drag-' + id), page.getByTestId('group-row-b'), 0.5);
    for (const p of pages) {
      await expectOwner(p, 'b');
      await expect(p.getByTestId('group-row-a')).toHaveCount(dissolved ? 0 : 1);
    }
    await takeRoomOffline(room);
    for (const p of pages) await expectOwner(p, 'b', false);
    if (recreate) {
      // Reuse an imported ID through the production editor session, while
      // both browsers still have independent offline histories.
      expect(
        await peer.evaluate(layerId => {
          const { engine } = window as Probe;
          if (!engine) throw new Error('Missing collaboration engine');
          const before = engine.committedRole();
          const groups = before.groups.map(group => ({
            ...group,
            members: group.members.filter(member => member.type !== 'layer' || member.id !== layerId)
          }));
          engine.applyLocalDiff(before, {
            ...before,
            groups,
            decorations: before.decorations.filter(layer => layer.id !== layerId),
            layerOrder: before.layerOrder.filter(current => current !== layerId)
          });
          const removed = engine.committedRole();
          engine.applyLocalDiff(removed, {
            ...before,
            decorations: before.decorations.map(layer => (layer.id === layerId ? { ...layer, x: 99 } : layer)),
            groups: groups.map(group => (group.id === 'c' ? { ...group, members: [...group.members, { type: 'layer', id: layerId }] } : group))
          });
          return engine.committedRole().decorations.find(layer => layer.id === layerId)?.x;
        }, id)
      ).toBe(99);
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
    await restoreRoomOnline(room);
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
          await expect
            .poll(() => p.evaluate(layerId => (window as Probe).engine?.committedRole().decorations.find(layer => layer.id === layerId)?.x, id))
            .toBe(99);
          if (dropDestination) await expect(p.getByTestId('group-row-c')).toHaveCount(0);
        }
      }
    } finally {
      await fresh.close();
    }
  });
}

for (const startsHidden of [false, true]) {
  test(`nested HEAD ungroup Undo and Redo preserve a peer visibility edit (initially hidden: ${startsHidden})`, async ({ page, context }, info) => {
    test.setTimeout(90_000);
    const role = makeEditorSmokeRole(3);
    role.headLayer.visible = !startsHidden;
    role.groups = [
      {
        id: 'head-parent',
        name: 'Head parent',
        visible: true,
        members: [
          { type: 'group', id: 'head-child' },
          { type: 'layer', id: 'e2e-deco-2' }
        ]
      },
      {
        id: 'head-child',
        name: 'Head child',
        visible: true,
        members: [
          { type: 'layer', id: HEAD_LAYER_ID },
          { type: 'layer', id: 'e2e-deco-1' }
        ]
      }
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
      await expect.poll(async () => [...(await visibleLayerIds(p))].sort()).toEqual(['e2e-deco-1', 'e2e-deco-2', 'e2e-deco-3', 'head']);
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
    await expect
      .poll(() =>
        p.evaluate(
          layerId =>
            (window as Probe).engine
              ?.committedRole()
              .groups.filter(group => group.members.some(member => member.type === 'layer' && member.id === layerId))
              .map(group => group.id),
          id
        )
      )
      .toEqual([owner]);
    await expect(p.getByTestId('layer-row-' + id)).toHaveCount(1);
  };
  for (const p of peers) {
    await expect(p.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
    await expectOwner(p, 'source');
  }

  await takeRoomOffline(room);
  for (const p of peers) await expect(p.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
  await pointerDrag(page, page.getByTestId('layer-drag-' + id), page.getByTestId('group-row-destination'), 0.5);
  await expectOwner(page, 'destination');
  await expect(page.getByTestId('group-row-source')).toBeVisible();
  await guest.getByTestId('group-ungroup-source').click();
  await expectOwner(guest, 'parent');

  await restoreRoomOnline(room);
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
      await expect
        .poll(() =>
          p.evaluate(
            layerId =>
              (window as Probe).engine
                ?.committedRole()
                .groups.filter(group => group.members.some(member => member.type === 'layer' && member.id === layerId))
                .map(group => group.id),
            id
          )
        )
        .toEqual(owner ? [owner] : []);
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

    await takeRoomOffline(room);
    for (const p of peers) await expect(p.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
    await pointerDrag(page, page.getByTestId('layer-drag-' + id), page.getByTestId('group-row-destination'), 0.5);
    await expectOwner(page, 'destination');
    await expect(page.getByTestId('group-row-source')).toHaveCount(0);
    await page.getByTestId('undo-button').click();
    await expectOwner(page, 'source');

    const fallback = nested ? 'parent' : null;
    await guest.getByTestId('group-ungroup-source').click();
    await expectOwner(guest, fallback);
    await restoreRoomOnline(room);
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

for (const nested of [false, true])
  for (const peerMovesRoot of [false, true]) {
    test(`older transfer after a three-member Ungroup (nested: ${nested}, explicit root: ${peerMovesRoot})`, async ({ page, context }, info) => {
      const id = 'e2e-deco-1';
      const layer = (n: number) => ({ type: 'layer' as const, id: 'e2e-deco-' + n });
      const group = (id: string) => ({ type: 'group' as const, id });
      const role = makeEditorSmokeRole(7);
      role.groups = [
        ...(nested
          ? [
              {
                id: 'parent',
                name: 'Parent',
                visible: true,
                members: [group('source'), group('destination'), layer(7)]
              }
            ]
          : []),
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
      let sendToPeer: (data: Frame) => void = () => {
        throw new Error('Room socket not attached');
      };
      let sendToPage: (data: Frame) => void = () => {
        throw new Error('Room socket not attached');
      };
      let buffered = false;
      const isSync = (data: Frame) => typeof data !== 'string' && data[0] === 0;
      await page.routeWebSocket(isCollabSocketUrl, local => {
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
        await expect
          .poll(() =>
            p.evaluate(
              layer =>
                (window as Probe).engine
                  ?.committedRole()
                  .groups.filter(g => g.members.some(m => m.type === 'layer' && m.id === layer))
                  .map(g => g.id),
              id
            )
          )
          .toEqual(expected ? [expected] : []);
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
  { nested: false, hidden: false },
  { nested: true, hidden: false },
  { nested: true, hidden: true }
]) {
  test(`two offline restores coalesce after double Ungroup (nested: ${nested}, hidden: ${hidden})`, async ({ page, context }, info) => {
    test.setTimeout(120_000);
    const role = makeEditorSmokeRole(4);
    if (hidden) role.decorations = role.decorations.map((item, index) => (index === 0 ? { ...item, visible: false } : item));
    const layer = (id: number) => ({ type: 'layer' as const, id: `e2e-deco-${id}` });
    role.groups = [
      ...(nested
        ? [
            {
              id: 'parent',
              name: 'Parent',
              visible: true,
              members: [{ type: 'group' as const, id: 'source' }, layer(4)]
            }
          ]
        : []),
      { id: 'source', name: 'Source', visible: true, members: [layer(1), layer(2), layer(3)] }
    ];

    const guest = await context.newPage();
    const peers = [page, guest];
    const panel = (p: Page) => p.getByTestId('collab-status-chip');
    const expectConnection = (state: RegExp) => Promise.all(peers.map(p => expect(panel(p)).toHaveClass(state, { timeout: 30_000 })));
    const expectSource = (count: number) => Promise.all(peers.map(p => expect(p.getByTestId('group-row-source')).toHaveCount(count, { timeout: 20_000 })));
    const goOffline = async () => {
      await takeRoomOffline(room);
      await expectConnection(/reconnecting/);
    };
    const expectVisibility = async (visible: boolean) => {
      if (!hidden) return;
      for (const p of peers)
        await expect
          .poll(() => p.evaluate(() => (window as Probe).engine?.committedRole().decorations.find(item => item.id === 'e2e-deco-1')?.visible), {
            timeout: 20_000
          })
          .toBe(visible);
    };
    const reconnect = async () => {
      await restoreRoomOnline(room);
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
