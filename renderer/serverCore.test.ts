import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type express from 'express';
import {
  assertRendererAuthConfig,
  createRendererApp,
  createTaskQueue,
  isLoopbackHost,
  MAX_ABLATION_MODES,
  MAX_BATCH_ITEMS,
  MAX_RENDER_DIMENSION,
  QueueFullError,
  verifyBearerToken,
  type EvaluateMethod,
  type RendererClient
} from './serverCore';

import { RENDERER_BROWSER_MODE, RENDERER_NAME, RENDERER_VERSION, type RendererInfo } from './protocol';

interface RendererCall {
  method: EvaluateMethod;
  payload: unknown;
}

function fakeRenderer(calls: RendererCall[] = []): RendererClient {
  function call(method: 'getRendererInfo'): Promise<RendererInfo>;
  function call(method: EvaluateMethod, payload?: unknown): Promise<unknown>;
  async function call(method: EvaluateMethod, payload?: unknown): Promise<RendererInfo | (RendererCall & { ok: true })> {
    calls.push({ method, payload });
    if (method === 'getRendererInfo') {
      return {
        ok: true,
        renderer: RENDERER_NAME,
        version: RENDERER_VERSION,
        pixiReady: true,
        assetsReady: true,
        assetManifestHash: 'hash',
        canvasSize: { width: 128, height: 128 },
        renderMode: RENDERER_BROWSER_MODE
      } satisfies RendererInfo;
    }
    return { ok: true, method, payload };
  }
  return { call };
}

async function withServer<T>(app: express.Express, run: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = app.listen(0);
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address() as AddressInfo;
  try {
    return await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close(error => (error ? reject(error) : resolve()));
    });
  }
}

async function postJson(baseUrl: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

describe('renderer server core', () => {
  it('rejects invalid render endpoint bodies before calling the renderer', async () => {
    const calls: RendererCall[] = [];
    const app = createRendererApp({ renderer: fakeRenderer(calls), commit: 'test' });

    await withServer(app, async baseUrl => {
      const cases = [
        ['/render-role', {}, 'payload is required.'],
        ['/render-role-batch', {}, 'items must be an array.'],
        ['/score-role', { candidate: {}, metrics: [] }, 'targetPngBase64 is required.'],
        ['/render-ablation', { payload: {} }, 'modes must be an array.']
      ] as const;

      for (const [path, body, expectedError] of cases) {
        const response = await postJson(baseUrl, path, body);
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({ ok: false, error: expectedError });
      }
    });

    expect(calls).toEqual([]);
  });

  it('normalizes valid render endpoint payload defaults', async () => {
    const calls: RendererCall[] = [];
    const app = createRendererApp({ renderer: fakeRenderer(calls), commit: 'test' });

    await withServer(app, async baseUrl => {
      await expect((await postJson(baseUrl, '/render-role', { payload: { id: 'role' }, width: '64' })).json()).resolves.toMatchObject({
        ok: true,
        method: 'renderRole'
      });
      await expect((await postJson(baseUrl, '/render-role-batch', { items: [], height: '32' })).json()).resolves.toMatchObject({
        ok: true,
        method: 'renderRoleBatch'
      });
      await expect(
        (
          await postJson(baseUrl, '/score-role', {
            targetPngBase64: 'abc',
            candidate: { id: 'role' },
            metrics: []
          })
        ).json()
      ).resolves.toMatchObject({ ok: true, method: 'scoreRole' });
      await expect(
        (
          await postJson(baseUrl, '/render-ablation', {
            payload: { id: 'role' },
            modes: ['base'],
            width: 12,
            height: 'bad',
            background: '#fff'
          })
        ).json()
      ).resolves.toMatchObject({ ok: true, method: 'renderAblation' });
    });

    expect(calls).toEqual([
      {
        method: 'renderRole',
        payload: { payload: { id: 'role' }, width: 64, height: 64, background: 'transparent' }
      },
      {
        method: 'renderRoleBatch',
        payload: { items: [], width: 128, height: 32, background: 'transparent' }
      },
      {
        method: 'scoreRole',
        payload: { targetPngBase64: 'abc', candidate: { id: 'role' }, metrics: [], background: 'transparent' }
      },
      {
        method: 'renderAblation',
        payload: { payload: { id: 'role' }, modes: ['base'], width: 12, height: 12, background: '#fff' }
      }
    ]);
  });

  it('serves the separate batch page at the existing clean route and keeps the editor fallback', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'twrole-renderer-pages-'));
    try {
      await writeFile(join(directory, 'index.html'), '<title>Editor</title>');
      await writeFile(join(directory, 'batch-render.html'), '<title>Batch</title>');
      const app = createRendererApp({ renderer: fakeRenderer(), commit: 'test', staticDir: directory });
      await withServer(app, async baseUrl => {
        const batch = await fetch(`${baseUrl}/batch-render?preview=1`, { redirect: 'manual' });
        expect(batch.status).toBe(200);
        await expect(batch.text()).resolves.toContain('<title>Batch</title>');
        await expect((await fetch(`${baseUrl}/`)).text()).resolves.toContain('<title>Editor</title>');
        await expect((await fetch(`${baseUrl}/batch-render/`)).text()).resolves.toContain('<title>Editor</title>');
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('continues queued tasks after a task fails', async () => {
    const queue = createTaskQueue();
    const failed = queue.enqueue({
      run: async () => {
        throw new Error('first failed');
      }
    });
    const passed = queue.enqueue({ run: async () => 'second passed' });

    await expect(failed).rejects.toThrow('first failed');
    await expect(passed).resolves.toBe('second passed');
  });

  it('returns JSON 400 on malformed JSON bodies and caps render dimensions', async () => {
    const calls: RendererCall[] = [];
    const app = createRendererApp({ renderer: fakeRenderer(calls), commit: 'test' });

    await withServer(app, async baseUrl => {
      const badJson = await fetch(`${baseUrl}/render-role`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid-json'
      });
      expect(badJson.status).toBe(400);
      expect(badJson.headers.get('content-type')).toContain('application/json');
      await expect(badJson.json()).resolves.toMatchObject({ ok: false });

      const capped = await postJson(baseUrl, '/render-role', {
        payload: { id: 'big' },
        width: 999_999,
        height: 50_000
      });
      expect(capped.status).toBe(200);
    });

    expect(calls).toEqual([
      {
        method: 'renderRole',
        payload: {
          payload: { id: 'big' },
          width: MAX_RENDER_DIMENSION,
          height: MAX_RENDER_DIMENSION,
          background: 'transparent'
        }
      }
    ]);
  });

  it('rejects oversized batch requests with 400 and enforces queue depth backpressure with 503', async () => {
    const calls: RendererCall[] = [];
    const queue = createTaskQueue(1);
    const app = createRendererApp({ renderer: fakeRenderer(calls), commit: 'test', queue });

    await withServer(app, async baseUrl => {
      const oversized = await postJson(baseUrl, '/render-role-batch', {
        items: Array.from({ length: MAX_BATCH_ITEMS + 1 }, () => ({ payload: {} }))
      });
      expect(oversized.status).toBe(400);

      let release!: () => void;
      const blocker = new Promise<void>(resolve => {
        release = resolve;
      });
      const held = queue.enqueue({ run: () => blocker });
      const rejected = await postJson(baseUrl, '/render-role', { payload: { id: 'queued' } });
      expect(rejected.status).toBe(503);
      release();
      await held;
    });

    await expect(createTaskQueue(0).enqueue({ run: async () => 'x' })).rejects.toBeInstanceOf(QueueFullError);
  });

  it('caps /score-role dimensions and rejects invalid or oversized /render-ablation modes', async () => {
    const calls: RendererCall[] = [];
    const app = createRendererApp({ renderer: fakeRenderer(calls), commit: 'test' });

    await withServer(app, async baseUrl => {
      const scored = await postJson(baseUrl, '/score-role', {
        targetPngBase64: 'abc',
        candidate: { id: 'role' },
        metrics: [],
        width: 99_999,
        height: 99_999
      });
      expect(scored.status).toBe(200);

      const oversizedModes = await postJson(baseUrl, '/render-ablation', {
        payload: { id: 'role' },
        modes: Array.from({ length: MAX_ABLATION_MODES + 1 }, (_, i) => `m${i}`)
      });
      expect(oversizedModes.status).toBe(400);

      const protoMode = await postJson(baseUrl, '/render-ablation', {
        payload: { id: 'role' },
        modes: ['__proto__']
      });
      expect(protoMode.status).toBe(400);

      const unknownMetric = await postJson(baseUrl, '/score-role', {
        targetPngBase64: 'abc',
        candidate: { id: 'role' },
        metrics: ['unknown_metric']
      });
      expect(unknownMetric.status).toBe(400);

      const dedupedMetrics = await postJson(baseUrl, '/score-role', {
        targetPngBase64: 'abc',
        candidate: { id: 'role' },
        metrics: ['full_role_alpha_iou', 'full_role_alpha_iou']
      });
      expect(dedupedMetrics.status).toBe(200);
    });

    expect(calls).toEqual([
      {
        method: 'scoreRole',
        payload: {
          targetPngBase64: 'abc',
          candidate: { id: 'role' },
          metrics: [],
          width: MAX_RENDER_DIMENSION,
          height: MAX_RENDER_DIMENSION,
          background: 'transparent'
        }
      },
      {
        method: 'scoreRole',
        payload: {
          targetPngBase64: 'abc',
          candidate: { id: 'role' },
          metrics: ['full_role_alpha_iou'],
          background: 'transparent'
        }
      }
    ]);
  });

  it('enforces fail-closed auth config for non-loopback hosts and Bearer auth on render endpoints', async () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);

    expect(() => assertRendererAuthConfig('127.0.0.1', undefined)).not.toThrow();
    expect(() => assertRendererAuthConfig('0.0.0.0', undefined)).toThrow(/RENDERER_AUTH_TOKEN/);
    expect(() => assertRendererAuthConfig('0.0.0.0', '   ')).toThrow(/RENDERER_AUTH_TOKEN/);
    expect(() => assertRendererAuthConfig('0.0.0.0', 'super-secret-token')).not.toThrow();

    expect(verifyBearerToken('Bearer super-secret-token', 'super-secret-token')).toBe(true);
    expect(verifyBearerToken('Bearer wrong-token', 'super-secret-token')).toBe(false);
    expect(verifyBearerToken(undefined, 'super-secret-token')).toBe(false);

    const calls: RendererCall[] = [];
    const app = createRendererApp({ renderer: fakeRenderer(calls), commit: 'test', authToken: 'super-secret-token' });

    await withServer(app, async baseUrl => {
      const healthRes = await fetch(`${baseUrl}/health`);
      expect(healthRes.status).toBe(200);

      const unauthRes = await postJson(baseUrl, '/render-role', { payload: { id: 'role' } });
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.headers.get('www-authenticate')).toBe('Bearer');

      const badTokenRes = await fetch(`${baseUrl}/render-role`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer nope' },
        body: JSON.stringify({ payload: { id: 'role' } })
      });
      expect(badTokenRes.status).toBe(401);

      const okRes = await fetch(`${baseUrl}/render-role`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer super-secret-token' },
        body: JSON.stringify({ payload: { id: 'role' } })
      });
      expect(okRes.status).toBe(200);
      await expect(okRes.json()).resolves.toMatchObject({ ok: true, method: 'renderRole' });
    });
  });
});
