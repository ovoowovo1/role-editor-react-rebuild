import { expect, type Page, test } from '@playwright/test';
import * as Y from 'yjs';
import { getRoleYRoots } from '../src/lib/collab/role-yjs/roots';
import { createWsRoom, extractRoomId, observeStage, type Probe, pair, xAt } from './collab.helpers';
import { expectNoPageErrors, importRoleFile, makeEditorSmokeRole, visibleLayerIds, watchPageErrors, writeRoleFixture } from './editorSmoke.helpers';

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
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { readRecovery } = await import('/src/lib/collab/recoveryStore.ts');
        return (await readRecovery('local:' + new URL(location.href).searchParams.get('room'))).length;
      })
    )
    .toBe(1);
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
    indexedDB.open = (name, version) => (name === 'tw-role-editor-collab-v1' ? ({} as IDBOpenDBRequest) : open(name, version));
  });
  await page.locator('.choice-block').nth(0).click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(2);
  const order = await visibleLayerIds(page);
  await page.reload();
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect.poll(() => visibleLayerIds(page)).toEqual(order);
  await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).some(key => key.startsWith('tw-collab-pending:')))).toBe(false);
  await page.reload();
  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect.poll(() => visibleLayerIds(page)).toEqual(order);
  expectNoPageErrors(monitor);
});

test('7. full page reload restores room state from IndexedDB offline cache with zero peers online', async ({ page }) => {
  const monitor = watchPageErrors(page);
  await page.goto('/');

  // Local multi-tab room with NO second tab open: only IndexedDB persists across reload!
  const room = extractRoomId(await createWsRoom(page, { nickname: 'SoloCache', local: true }));
  await page.locator('.choice-block').nth(0).click();
  await page.locator('.choice-block').nth(1).click();
  await expect.poll(() => visibleLayerIds(page)).toHaveLength(3);
  const expectedOrder = await visibleLayerIds(page);

  // Wait for both edits, not just the initial empty-room snapshot.
  await expect
    .poll(async () => {
      const bytes = await page.evaluate(async roomId => {
        const { restoreCollabRoomCache } = await import('/src/lib/collab/roomCacheWriter.ts');
        return Array.from((await restoreCollabRoomCache(roomId)) ?? []);
      }, room);
      if (!bytes.length) return 0;
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, Uint8Array.from(bytes));
        return getRoleYRoots(doc).decorations.size;
      } finally {
        doc.destroy();
      }
    })
    .toBe(2);
  await page.reload();

  await expect(page.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
  await expect.poll(() => visibleLayerIds(page)).toEqual(expectedOrder);

  expectNoPageErrors(monitor);
});

test('cancelled navigation leaves the collaboration session editable', async ({ page }, info) => {
  const { b } = await pair(page, info);
  const cancelled = await page.evaluate(() => {
    window.addEventListener('beforeunload', event => event.preventDefault(), { once: true });
    return !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  });
  expect(cancelled).toBe(true);
  expect(await page.evaluate(() => (window as Probe).engine?.isSynced())).toBe(true);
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
    if (!engine) throw new Error('Missing collaboration engine');
    const role = engine.committedRole();
    engine.applyLocalDiff(role, { ...role, name: 'small unsaved rename' });
    return !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  });
  expect(blocked).toBe(true);
  await expect.poll(() => page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })))).toBe(true);
  await page.reload();
  await expect.poll(() => page.evaluate(() => (window as Probe).engine?.committedRole().name)).toBe('small unsaved rename');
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
    const started = new Promise<void>(resolve => {
      requestStarted = resolve;
    });
    const delayed = new Promise<void>(resolve => {
      release = resolve;
    });
    let first = true;
    await page.route('**/api/collab/rooms', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      if (!first) return route.continue();
      first = false;
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      requestStarted();
      await delayed;
      await route.fulfill(
        action === 'stale-error'
          ? {
              status: 503,
              contentType: 'application/json',
              headers: { 'Access-Control-Allow-Origin': '*' },
              body: JSON.stringify({ error: 'late test response' })
            }
          : { response }
      );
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
      const response = page.waitForResponse(r => new URL(r.url()).pathname === '/api/collab/rooms' && r.request().method() === 'POST');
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

test('a recovered same-tab local room checkpoint survives closing without a new edit', async ({ page, context }, info) => {
  await observeStage(page);
  await importRoleFile(page, await writeRoleFixture(info, 'checkpoint-before-close', makeEditorSmokeRole(2)), 2);
  const url = await createWsRoom(page, { local: true });
  const room = new URL(url).searchParams.get('room');
  if (!room) throw new Error('local room URL missing room ID');
  const recoveredName = 'Recovered checkpoint survives a second close';
  await expect
    .poll(() =>
      page.evaluate(async roomId => {
        const cache = await import('/src/lib/collab/roomCacheWriter.ts');
        return Boolean((await cache.restoreCollabRoomCache(roomId))?.length);
      }, room)
    )
    .toBe(true);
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
    if (!engine) throw new Error('Missing collaboration engine');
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
