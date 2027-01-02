import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, type Page, type TestInfo } from '@playwright/test';
import { buildLayerOrder } from '../src/lib/editor/layerOrdering';
import type { DecorationLayer, RoleDocument } from '../src/types/role';
import { importRoleFile, makeEditorSmokeRole, pointerDrag, writeRoleFixture } from './editorSmoke.helpers';

export { pointerDrag };

export const COLLAB_TEST_SERVER_URL = `http://127.0.0.1:${process.env.COLLAB_TEST_PORT ?? 8787}`;

export const ONE_PIXEL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZckcAAAAASUVORK5CYII=', 'base64');

export type Probe = Window & {
  scene?: import('../src/components/character-stage/types').StageSceneState;
  engine?: import('../src/lib/collab/collabSession').CollabSessionEngine;
  listCalls?: number;
  stageCalls?: number;
  dragUpdates?: number;
  immediateDrag?: boolean;
  sceneBuilds?: number;
  sceneHeadScale?: number;
  testAtlas?: WeakRef<import('pixi.js').BaseTexture>;
  readDecoPositions?: () => Array<[number, number] | undefined>;
  saved?: unknown;
};

export function isCollabSocketUrl(url: URL): boolean {
  return /^\/api\/collab\/rooms\/[^/]+\/ws$/.test(url.pathname);
}

export function extractRoomId(roomIdOrUrl: string): string {
  if (roomIdOrUrl.startsWith('http://') || roomIdOrUrl.startsWith('https://')) {
    const id = new URL(roomIdOrUrl).searchParams.get('room');
    if (!id) throw new Error(`Missing room query parameter in URL: ${roomIdOrUrl}`);
    return id;
  }
  return roomIdOrUrl;
}

async function postServerControl(endpoint: string, body?: Record<string, unknown>): Promise<void> {
  const response = await fetch(`${COLLAB_TEST_SERVER_URL}${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : '{}'
  });
  if (!response.ok) {
    throw new Error(`Collab test server control failed (${response.status}) at ${endpoint}`);
  }
}

export async function setRoomAcceptingWs(roomIdOrUrl: string, accept: boolean): Promise<void> {
  const roomId = extractRoomId(roomIdOrUrl);
  await postServerControl(`/__test__/rooms/${encodeURIComponent(roomId)}/accepting`, { accept });
}

export async function dropRoomSockets(roomIdOrUrl: string): Promise<void> {
  const roomId = extractRoomId(roomIdOrUrl);
  await postServerControl(`/__test__/rooms/${encodeURIComponent(roomId)}/drop-sockets`);
}

export async function revokeRoomTokens(roomIdOrUrl: string): Promise<void> {
  const roomId = extractRoomId(roomIdOrUrl);
  await postServerControl(`/__test__/rooms/${encodeURIComponent(roomId)}/revoke-tokens`);
}

export async function takeRoomOffline(roomIdOrUrl: string): Promise<void> {
  await setRoomAcceptingWs(roomIdOrUrl, false);
  await dropRoomSockets(roomIdOrUrl);
}

export async function restoreRoomOnline(roomIdOrUrl: string): Promise<void> {
  await setRoomAcceptingWs(roomIdOrUrl, true);
}

export async function createWsRoom(page: Page, options: { nickname?: string; password?: string; local?: boolean; largeRoom?: boolean } = {}): Promise<string> {
  await expect(page.getByTestId('collab-open-button')).toBeVisible();
  await page.getByTestId('collab-open-button').click();
  await expect(page.locator('dialog.collab-dialog:modal')).toBeVisible({ timeout: 20_000 });
  if (options.nickname) {
    await page.getByTestId('collab-dialog-nickname').fill(options.nickname);
  }
  if (options.password) {
    await page.getByTestId('collab-create-password-input').fill(options.password);
  }
  if (options.local) {
    await page.getByTestId('collab-local-mode-checkbox').check();
  }
  const start = Date.now();
  let syncRequests = 0;
  if (options.largeRoom) {
    const mark = (phase: string) => console.log(`Room setup +${Date.now() - start}ms ${phase}`);
    page.on('response', response => {
      if (response.url().endsWith('/collab/rooms')) mark(`HTTP ${response.status()}`);
    });
    page.on('websocket', socket => {
      if (!isCollabSocketUrl(new URL(socket.url()))) return;
      mark('WebSocket');
      socket.on('framesent', ({ payload }) => {
        if (typeof payload !== 'string' && payload[0] === 0 && payload[1] === 0) syncRequests++;
      });
      socket.on('framereceived', function receive({ payload }: { payload: string | Buffer }) {
        if (typeof payload === 'string') return;
        if (payload[0] === 2 && payload.subarray(1).toString().includes('"auth-ok"')) mark('auth-ok');
        if (payload[0] === 0 && payload[1] === 1) {
          mark('sync step 2 received');
          socket.off('framereceived', receive);
        }
      });
    });
  }
  await page.getByTestId('collab-create-submit').click();
  await expect(page.getByTestId('collab-connected-summary')).toBeVisible(options.largeRoom ? { timeout: 15_000 } : {});
  const shareUrl = await page.getByTestId('collab-share-url-input').inputValue();
  if (options.largeRoom) {
    await expect.poll(() => syncRequests).toBe(1);
    console.log(`Room setup +${Date.now() - start}ms share URL available`);
  }
  await page.getByTestId('collab-dialog').locator('.modal-close').click();
  await expect(page.getByTestId('collab-dialog')).toBeHidden();
  return shareUrl;
}

export function makeLargeCollabRole(decoCount: number): RoleDocument {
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
    layerOrder: buildLayerOrder(decorations),
    headLayer: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, visible: true, opacity: 1 },
    decorations,
    groups: [],
    updatedAt: '2026-01-01T00:00:00.000Z'
  };
}

export async function observeStage(p: Page, legacy = false): Promise<void> {
  await p.addInitScript((forceLegacy: boolean) => {
    const w = window as unknown as Record<string, unknown>;
    w.__TWROLE_TEST_HOOKS__ = {
      onStageSceneBuilt(scene: unknown, buildRole: { partScales?: { head?: number } }) {
        w.scene = scene;
        w.sceneBuilds = ((w.sceneBuilds as number) || 0) + 1;
        w.sceneHeadScale = buildRole?.partScales?.head;
        w.readDecoPositions = () =>
          [1, 2].map(i => {
            const s = scene as { decoDisplays: Map<string, { container: { x: number; y: number } }> };
            const c = s.decoDisplays.get('e2e-deco-' + i)?.container;
            return c && [c.x, c.y];
          });
      },
      onStageRender() {
        w.stageCalls = ((w.stageCalls as number) || 0) + 1;
      },
      onStageTextureObserved(url: string, baseTexture: object) {
        if (url.endsWith('/decorations.png')) {
          w.testAtlas = new WeakRef(baseTexture);
        }
      },
      onLayerListRender() {
        w.listCalls = ((w.listCalls as number) || 0) + 1;
      },
      onCollabEngineCreated(engine: unknown) {
        w.engine = engine;
      },
      forceLegacyCollab: forceLegacy,
      onRemoteDragApplied() {
        w.dragUpdates = ((w.dragUpdates as number) || 0) + 1;
      },
      get immediateRemoteDrag() {
        return Boolean(w.immediateDrag);
      }
    };
  }, legacy);
}

export const xAt = (p: Page, id = 'e2e-deco-1') =>
  p.evaluate(id => {
    const scene = (window as Probe).scene;
    const display = scene?.decoDisplays.get(id)?.container;
    // Read actual stage coordinates even while a contiguous run shares a parent.
    return display && scene.disguiseRoot.toLocal({ x: 0, y: 0 }, display).x;
  }, id);

export const preview = (p: Page, dx: number | null) =>
  p.evaluate(dx => {
    (window as Probe).engine?.setLocalDragPreview(dx === null ? null : { dragId: 'probe', items: [{ id: 'e2e-deco-1', x: 0, y: 0 }], dx, dy: 1 });
  }, dx);

export const decorationTransforms = (p: Page, ids = ['e2e-deco-1'], committed = false) =>
  p.evaluate(
    ({ ids, committed }) => {
      const scene = (window as Probe).scene;
      return ids.map(id => {
        const deco = scene?.decorationsById.get(id);
        if (committed) return deco && [deco.x, deco.y, deco.rotation, deco.scaleX, deco.scaleY];
        const display = scene?.decoDisplays.get(id)?.container;
        return display
          ? [display.x, display.y, (display.rotation * 180) / Math.PI, display.scale.x, display.scale.y].map(value => Math.round(value * 1e8) / 1e8)
          : null;
      });
    },
    { ids, committed }
  );

export async function pair(p: Page, info: TestInfo, large = false, legacy = false) {
  await observeStage(p);
  const role = large ? makeLargeCollabRole(600) : makeEditorSmokeRole(1);
  await importRoleFile(p, await writeRoleFixture(info, 'presence', role));
  await expect(p.getByTestId('layer-row-' + role.decorations[0].id)).toBeVisible();
  const url = await createWsRoom(p);
  await expect.poll(() => p.evaluate(() => (window as Probe).engine?.committedRole().decorations.length)).toBe(role.decorations.length);
  const b = await p.context().newPage();
  await observeStage(b, legacy);
  await b.goto(url);
  const id = role.decorations[0].id;
  // A connected peer can still be initializing its Pixi scene under software rendering.
  await expect(b.getByTestId('collab-status-chip')).toHaveClass(/collab-status-connected/, { timeout: 15_000 });
  await expect.poll(() => xAt(b, id), { timeout: 15_000 }).toBe(role.decorations[0].x);
  await expect.poll(() => p.evaluate(() => (window as Probe).engine?.awareness.getStates().size)).toBe(2);
  await p
    .getByTestId('layer-row-' + id)
    .locator('.layer-badge')
    .click();
  await expect(b.getByTestId('layer-peer-badge-' + id)).toBeVisible();
  return { b, url };
}

export function expectNoUnexpectedCollabErrors(monitor: { errors: readonly string[] }, options: { allowWsOutage?: boolean; allow401?: boolean } = {}): void {
  const { allowWsOutage = false, allow401 = false } = options;
  const isExpectedWsOutage = (msg: string) => msg.includes('Unexpected response code: 503') && msg.includes('/api/collab/rooms/');
  const unexpected = monitor.errors.filter(msg => {
    if (allowWsOutage && isExpectedWsOutage(msg)) return false;
    if (allow401 && msg.includes('401')) return false;
    return true;
  });
  expect(unexpected).toEqual([]);
}
