import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { DecorationLayer, RoleDocument } from '../src/types/role';
import { startCollabTestServer, type CollabTestServerHandle } from './collabTestServer';
import {
  downloadJsonExport,
  expectNoPageErrors,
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
  options: { nickname?: string; password?: string; local?: boolean } = {}
): Promise<string> {
  await expect(page.getByTestId('collab-open-button')).toBeVisible();
  await page.getByTestId('collab-open-button').click();
  await expect(page.locator('dialog.collab-dialog:modal')).toBeVisible();
  if (options.nickname) {
    await page.getByTestId('collab-dialog-nickname').fill(options.nickname);
  }
  if (options.password) {
    await page.getByTestId('collab-create-password-input').fill(options.password);
  }
  if (options.local) {
    await page.getByTestId('collab-local-mode-checkbox').check();
  }
  await page.getByTestId('collab-create-submit').click();
  await expect(page.getByTestId('collab-connected-summary')).toBeVisible();
  const shareUrl = await page.getByTestId('collab-share-url-input').inputValue();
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
  const monitorA = watchPageErrors(page);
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
  const monitorB = watchPageErrors(pageB);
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
  await expect.poll(() => visibleLayerIds(page), { timeout: 10_000 }).toHaveLength(5);
  await expect.poll(() => visibleLayerIds(pageB), { timeout: 10_000 }).toHaveLength(5);

  const mergedA = await visibleLayerIds(page);
  const mergedB = await visibleLayerIds(pageB);
  expect(mergedA).toEqual(mergedB);
  expect(mergedA).toContain(offlineAddedByA);
  expect(mergedA).toContain(offlineAddedByB);

  expectNoPageErrors(monitorA);
  // Page B intentionally triggered one 401 when testing wrong password rejection.
  expect(monitorB.errors.filter((msg) => !msg.includes('401'))).toEqual([]);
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

  expectNoPageErrors(monitorA);
  // Page B intentionally triggered one 401 when testing wrong password rejection.
  expect(monitorB.errors.filter((msg) => !msg.includes('401'))).toEqual([]);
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

  expectNoPageErrors(monitorA);
  // Page B intentionally triggered one 401 when testing wrong password rejection.
  expect(monitorB.errors.filter((msg) => !msg.includes('401'))).toEqual([]);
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

  expectNoPageErrors(monitorA);
  // Page B intentionally triggered one 401 when testing wrong password rejection.
  expect(monitorB.errors.filter((msg) => !msg.includes('401'))).toEqual([]);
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

  expectNoPageErrors(monitorA);
  // Page B intentionally triggered one 401 when testing wrong password rejection.
  expect(monitorB.errors.filter((msg) => !msg.includes('401'))).toEqual([]);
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
    const expA = await downloadJsonExport(page, testInfo, 'collab-batch-group-a.json');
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
  const monitorA = watchPageErrors(page);
  const fixture = await writeRoleFixture(testInfo, 'collab-conflict-source', makeEditorSmokeRole(4));
  await importRoleFile(page, fixture, 4);
  const shareUrl = await createWsRoom(page, { nickname: 'Alice' });

  const pageB = await context.newPage();
  const monitorB = watchPageErrors(pageB);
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

  // Reconnect and verify exact deterministic convergence of both order and fields
  collabServer.setAcceptingWs(true);
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 15_000 });
  await expect(pageB.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 15_000 });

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
  await expect(page.getByTestId('collab-error-message')).toContainText('Invalid room ID');
  await page.getByTestId('collab-dialog').locator('.modal-close').click();
  await page.getByTestId('collab-leave-button').click();
  await expect(page.getByTestId('collab-open-button')).toBeVisible();
  expect(page.url()).not.toContain('room=');

  // 2. Valid-format non-existent room -> immediate Room not found error, clean leave
  await page.goto('/?room=NoSuchRoom1234');
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-error/, { timeout: 10_000 });
  await page.getByTestId('collab-status-chip').click();
  await expect(page.getByTestId('collab-error-message')).toContainText('Room not found');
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
  const role = makeEditorSmokeRole(2);
  role.decorations[1].x = -40;
  role.decorations[1].y = 0;
  await importRoleFile(page, await writeRoleFixture(testInfo, 'live-drag', role), 2);
  const url = await createWsRoom(page, { nickname: 'Alice' });
  const peer = await context.newPage();
  const monitors = [watchPageErrors(page), watchPageErrors(peer)];

  // Observe Pixi containers in the test browser only. Cursor motion alone must not pass.
  await peer.route('**/character-stage/stageSceneLifecycle.ts*', async route => {
    const response = await route.fetch();
    const source = await response.text();
    const body = source.replace(/sceneRef\.current\s*=\s*scene;/,
      '$& window.readDecoPositions = () => [1, 2].map(i => { const c = scene.decoDisplays.get("e2e-deco-" + i)?.container; return c && [c.x, c.y]; });');
    expect(body).not.toEqual(source);
    await route.fulfill({ response, body });
  });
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
  await expect.poll(() => exported(page, 'local-undo')).toEqual(initial);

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
  monitors.forEach(monitor => expectNoPageErrors(monitor));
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
  monitors.forEach(monitor => expectNoPageErrors(monitor));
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
  saved?: unknown;
};

async function observeStage(p: Page, legacy = false) {
  await p.route('**/character-stage/stageSceneLifecycle.ts*', async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/sceneRef\.current\s*=\s*scene;/, '$& window.scene = scene;');
    await route.fulfill({ response, body });
  });
  await p.route('**/layers/LayerListFixed.tsx*', async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace('const [selectItemsOpen,', 'window.listCalls=(window.listCalls||0)+1; const [selectItemsOpen,');
    await route.fulfill({ response, body });
  });
  await p.route('**/collab/collabSession.ts*', async route => {
    const response = await route.fetch();
    let body = (await response.text()).replace('this.publishLocalAwareness();', 'window.engine = this; this.publishLocalAwareness();');
    if (legacy) body = body.replace(/control\.live\s*===\s*1/g, 'false');
    await route.fulfill({ response, body });
  });
}
const xAt = (p: Page, id = 'e2e-deco-1') => p.evaluate(id =>
  (window as Probe).scene?.decoDisplays.get(id)?.container.x, id);
const preview = (p: Page, dx: number | null) => p.evaluate(dx => {
  (window as Probe).engine.setLocalDragPreview(dx === null ? null :
    { dragId: 'probe', items: [{ id: 'e2e-deco-1', x: 0, y: 0 }], dx, dy: 1 });
}, dx);
async function pair(p: Page, info: import('@playwright/test').TestInfo, large = false, legacy = false) {
  await observeStage(p);
  const role = large ? makeLargeCollabRole(600) : makeEditorSmokeRole(1);
  await importRoleFile(p, await writeRoleFixture(info, 'presence', role));
  const url = await createWsRoom(p);
  const b = await p.context().newPage();
  await observeStage(b, legacy);
  await b.goto(url);
  const id = role.decorations[0].id;
  await expect.poll(() => xAt(b, id)).toBe(role.decorations[0].x);
  await expect.poll(() => p.evaluate(() => (window as Probe).engine.awareness.getStates().size)).toBe(2);
  await p.getByTestId('layer-row-' + id).locator('.layer-badge').click();
  await expect(b.getByTestId('layer-peer-badge-' + id)).toBeVisible();
  return { b, url };
}

test('19. 600-layer drag sends one origin list then compact moves', async ({ page }, info) => {
  const sizes: number[] = [];
  page.on('websocket', ws => ws.on('framesent', ({payload}) => {
    if (Buffer.isBuffer(payload) && payload[0] === 3) sizes.push(payload.length);
  }));
  const { b } = await pair(page, info, true);
  await page.keyboard.press('Control+a');
  const box = (await page.locator('.pixi-host canvas').first().boundingBox())!;
  const move = (dx: number) => page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2);
  await move(0);
  await page.mouse.down();
  await move(20);
  const count = () => b.evaluate(() => (window as Probe).scene.remoteDragPositions?.size);
  await expect.poll(count).toBe(600);
  const first = await xAt(b, 'stress-deco-600');
  const offset = sizes.length;
  await move(45);
  await expect.poll(() => xAt(b, 'stress-deco-600')).toBeGreaterThan(first!);
  expect(sizes.filter(n => n > 500)).toHaveLength(1);
  expect(sizes.length).toBeGreaterThan(offset);
  expect(Math.max(...sizes.slice(offset))).toBeLessThan(500);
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
  const before = await calls();
  expect(before).toBeGreaterThan(0);
  for (const x of [11,12,13]) {
    await point(x);
    await expect.poll(received).toBe(x);
  }
  expect(await calls()).toBe(before);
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

test('26. undo supersedes a released preview before the 3000-layer idle pass', async ({ page, context }, info) => {
  const role = makeEditorSmokeRole(1);
  role.decorations = Array.from({ length: 3000 }, (_, i) => ({
    ...role.decorations[0], id: 'large-' + i, x: i ? 40 : 0, y: i ? 40 : 0
  }));
  role.headLayerIndex = role.decorations.length;
  await importRoleFile(page, await writeRoleFixture(info, 'fast-undo', role));
  const url = await createWsRoom(page);
  const b = await context.newPage();
  await observeStage(b);
  await b.goto(url);
  const id = 'large-0';
  await expect.poll(() => xAt(b,id)).toBe(0);
  await page.getByTestId('layer-row-' + id).locator('.layer-badge').click();
  await expect(b.getByTestId('layer-peer-badge-' + id)).toBeVisible();
  const box = (await page.locator('.pixi-host canvas').first().boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x,y);
  await page.mouse.down();
  await page.mouse.move(x+25,y);
  await expect.poll(() => xAt(b,id)).toBeGreaterThan(0);
  // Hold the receiving idle pass so the test does not depend on CPU speed.
  await b.evaluate(() => {
    const w = window as Probe;
    const original = window.requestIdleCallback;
    const cancel = window.cancelIdleCallback;
    const pending = new Map<number, IdleRequestCallback>();
    let count = 0;
    window.requestIdleCallback = fn => { pending.set(++count,fn); return count; };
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
  await page.mouse.up();
  const count = () => b.evaluate(() => ((window as Probe).saved as {count(): number}).count());
  await expect.poll(count).toBeGreaterThan(0);
  await expect.poll(() => b.evaluate(() => (window as Probe).scene.remoteDragPositions?.size)).toBe(0);
  const released = await count();
  expect(await xAt(b,id)).toBeGreaterThan(0);
  await page.keyboard.press('Control+z');
  await expect.poll(count).toBeGreaterThan(released);
  await b.evaluate(() => ((window as Probe).saved as {resume(): void}).resume());
  await expect.poll(() => xAt(b,id)).toBe(0);
});
