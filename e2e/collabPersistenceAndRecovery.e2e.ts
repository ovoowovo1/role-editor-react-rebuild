import { expect, type Page, test } from '@playwright/test';
import * as Y from 'yjs';
import { getRoleYRoots } from '../src/lib/collab/role-yjs/roots';
import { createWsRoom, extractRoomId, makeLargeCollabRole, observeStage, type Probe, pair, restoreRoomOnline, takeRoomOffline, xAt } from './collab.helpers';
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

for (const stalled of [false, true]) {
  test(`an idle local room persists a pending edit after ${stalled ? 'one stalled IndexedDB write open' : 'two IndexedDB write failures'}`, async ({
    page,
    context
  }) => {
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
    await expect
      .poll(
        () =>
          page.evaluate(
            roomId =>
              new Promise<number>((resolve, reject) => {
                const request = indexedDB.open('tw-role-editor-collab-v1', 1);
                request.onerror = () => reject(request.error);
                request.onsuccess = () => {
                  const db = request.result;
                  const tx = db.transaction('rooms', 'readonly');
                  const count = tx.objectStore('rooms').count(IDBKeyRange.bound([roomId], [roomId, []], true, true));
                  tx.oncomplete = () => {
                    db.close();
                    resolve(count.result);
                  };
                  tx.onabort = () => {
                    db.close();
                    reject(tx.error);
                  };
                };
              }),
            room
          ),
        { timeout: stalled ? 14_000 : 7000 }
      )
      .toBeGreaterThan(0);

    await page.close();
    const restored = await context.newPage();
    await restored.goto(url);
    await expect(restored.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/);
    await expect.poll(() => visibleLayerIds(restored)).toEqual(order);
  });
}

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

test('local room creation reports a failed snapshot write and can be retried', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('collab-open-button').click();
  await page.getByTestId('collab-local-mode-checkbox').check();

  // A failed IndexedDB open means a room cannot be recovered on reload.
  await page.evaluate(() => {
    const open = indexedDB.open.bind(indexedDB);
    Object.defineProperty(window, 'restoreCollabTestDb', {
      value: () => {
        indexedDB.open = open;
      }
    });
    indexedDB.open = (name, version) => {
      if (name === 'tw-role-editor-collab-v1') throw new DOMException('Storage unavailable', 'QuotaExceededError');
      return open(name, version);
    };
  });
  await page.getByTestId('collab-create-submit').click();
  await expect(page.getByTestId('collab-error-message')).toHaveText('Cannot save local room data');
  await expect(page.getByTestId('collab-connected-summary')).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('tw-collab-local-meta:')))).toBe(false);

  await page.evaluate(() => {
    const { restoreCollabTestDb } = window as Window & { restoreCollabTestDb?: () => void };
    if (!restoreCollabTestDb) throw new Error('Missing restoreCollabTestDb');
    restoreCollabTestDb();
  });
  await page.getByTestId('collab-create-submit').click();
  await expect(page.getByTestId('collab-connected-summary')).toBeVisible();
});

test('a corrupt IndexedDB journal cannot be mistaken for a new empty room', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async room => {
    const store = await import('/src/lib/collab/indexedDbStore.ts');
    const cache = await import('/src/lib/collab/roomCacheWriter.ts');
    await store.saveCollabRoomState(room, Uint8Array.of(0, 0));
    await store.appendCollabRoomUpdate(room, Uint8Array.of(255));
    try {
      return (await cache.restoreCollabRoomCache(room)) ? 'loaded' : 'empty';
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
  const result = await page.evaluate(
    async ({ room, snapshot, edit }) => {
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
    },
    (() => {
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
    })()
  );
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
    await page.evaluate(
      async ({ room, snapshot }) => {
        const store = await import('/src/lib/collab/indexedDbStore.ts');
        await store.saveCollabRoomState(room, Uint8Array.from(snapshot));
      },
      { room, snapshot: [...snapshot] }
    );
    const write = (tab: Page, deltas: number[][]) =>
      tab.evaluate(
        async ({ room, deltas }) => {
          const store = await import('/src/lib/collab/roomCacheWriter.ts');
          for (const delta of deltas) {
            if (!(await store.writeCollabRoomUpdate(room, Uint8Array.from(delta)))) throw new Error('Cache write failed');
          }
        },
        { room, deltas }
      );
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
    const journalCount = await secondTab.evaluate(
      room =>
        new Promise<number>((resolve, reject) => {
          const request = indexedDB.open('tw-role-editor-collab-v1', 1);
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const db = request.result;
            const tx = db.transaction('rooms', 'readonly');
            const count = tx.objectStore('rooms').count(IDBKeyRange.bound([room], [room, []], true, true));
            tx.oncomplete = () => {
              db.close();
              resolve(count.result);
            };
            tx.onerror = () => {
              db.close();
              reject(tx.error);
            };
          };
        }),
      room
    );
    expect(journalCount).toBeLessThanOrEqual(5);
  } finally {
    left.destroy();
    right.destroy();
    reopened.destroy();
  }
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
    edited.on('update', bytes => {
      update = bytes;
    });
    edited.getMap('meta').set('name', 'Restored from large cache');
    await page.evaluate(
      async ({ room, delta }) => {
        const cache = await import('/src/lib/collab/indexedDbStore.ts');
        await cache.appendCollabRoomUpdate(room!, Uint8Array.from(delta));
      },
      { room: roomId, delta: [...update!] }
    );
  } finally {
    edited.destroy();
  }

  const restore = (disableWorker: boolean) =>
    page.evaluate(
      async ({ room, disableWorker }) => {
        const cache = await import('/src/lib/collab/roomCacheWriter.ts');
        const WorkerConstructor = window.Worker;
        let launches = 0;
        let completed = 0;
        window.Worker = class extends WorkerConstructor {
          constructor(...args: ConstructorParameters<typeof Worker>) {
            if (disableWorker) throw new Error('Worker disabled by test');
            super(...args);
            launches++;
            this.addEventListener('message', event => {
              if (event.data instanceof Uint8Array) completed++;
            });
          }
        };
        try {
          const bytes = await cache.restoreCollabRoomCache(room!);
          return { launches, completed, bytes: Array.from(bytes ?? []) };
        } finally {
          window.Worker = WorkerConstructor;
        }
      },
      { room: roomId, disableWorker }
    );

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

for (const { failure, local } of [
  { failure: 'stalled', local: true },
  { failure: 'error event', local: true },
  { failure: 'exception', local: true },
  { failure: 'error event', local: false },
  { failure: 'exception', local: false }
] as const) {
  const title =
    failure === 'stalled'
      ? 'a stalled IndexedDB open reports a cache error and later restores the saved role'
      : `a failed IndexedDB open (${failure}, ${local ? 'local' : 'online'}) reports a cache error and later restores the saved role`;
  test(title, async ({ page, context }) => {
    await page.goto('/');
    const url = await createWsRoom(page, { local });
    if (!local) {
      await takeRoomOffline(url);
      await expect(page.getByTestId('collab-status-chip')).toHaveClass(/reconnecting/);
    }
    const room = new URL(url).searchParams.get('room')!;
    const cacheBytes = () =>
      page.evaluate(async id => {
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
    if (!local) await restoreRoomOnline(url);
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

for (const mode of ['idle', 'recovered-leave', 'ordinary-leave'] as const) {
  const recovered = mode !== 'ordinary-leave';
  const leaveRoom = mode !== 'idle';
  const title =
    mode === 'idle'
      ? 'a recovered large checkpoint retries a transient disk failure while idle'
      : recovered
        ? 'a recovered large checkpoint retries after leaving a room'
        : 'a large ordinary import retries after leaving a room';
  test(title, async ({ page, context }, info) => {
    await observeStage(page);
    await importRoleFile(page, await writeRoleFixture(info, 'recovery-initial', makeEditorSmokeRole(2)), 2);
    const url = await createWsRoom(page, { local: true });
    const room = new URL(url).searchParams.get('room')!;
    const readDiskBytes = (tab: Page) =>
      tab.evaluate(async roomId => {
        const { loadCollabRoomState } = await import('/src/lib/collab/indexedDbStore.ts');
        return Array.from((await loadCollabRoomState(roomId)) ?? []);
      }, room);
    const before = await readDiskBytes(page);
    expect(before.length).toBeGreaterThan(0);
    const installFault = ({ roomId, leaveRoom }: { roomId: string; leaveRoom: boolean }) => {
      const original = IDBDatabase.prototype.transaction;
      let blocked = true;
      let failures = 0;
      Object.defineProperty(window, 'restoreRecoveryDiskWrites', {
        value: () => {
          blocked = false;
        }
      });
      IDBDatabase.prototype.transaction = function (...args) {
        if (this.name === 'tw-role-editor-collab-v1' && args[1] === 'readwrite' && blocked) {
          if (!leaveRoom) blocked = false;
          failures += 1;
          if (failures === 1) {
            sessionStorage.setItem(
              'fixture-recovery-write-failed',
              JSON.stringify({
                encodedLength: sessionStorage.getItem('tw-collab-pending:' + roomId)?.length ?? 0,
                closing: Object.keys(localStorage).filter(key => key.startsWith('tw-collab-closing:' + roomId + ':')).length
              })
            );
          }
          sessionStorage.setItem('fixture-recovery-failures', String(failures));
          throw new Error('temporary recovery write failure');
        }
        return original.apply(this, args);
      };
    };
    if (recovered)
      await page.evaluate(() => {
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
    const canClose = () =>
      page.evaluate(() => {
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
      if (!recovered)
        checkBackup(
          await page.evaluate(
            roomId => ({
              encodedLength: sessionStorage.getItem('tw-collab-pending:' + roomId)?.length ?? 0,
              closing: Object.keys(localStorage).filter(key => key.startsWith('tw-collab-closing:' + roomId + ':')).length
            }),
            room
          )
        );
      expect(await canClose()).toBe(false);
      await page.evaluate(() => {
        const { restoreRecoveryDiskWrites } = window as Window & { restoreRecoveryDiskWrites?: () => void };
        if (!restoreRecoveryDiskWrites) throw new Error('Missing restoreRecoveryDiskWrites');
        restoreRecoveryDiskWrites();
      });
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
