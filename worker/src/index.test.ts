import { expect, it, vi } from 'vitest';
import { placementRoomId } from '../../src/lib/collab/placementRoomProtocol';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject<E = unknown> {
    ctx: unknown;
    env: E;
    constructor(ctx: unknown, env: E) {
      this.ctx = ctx;
      this.env = env;
    }
  }
}));

import handler, { type Env } from './index';

it('returns an empty list with Cache-Control for unknown camps without opening Hyperdrive', async () => {
  const getHyperdrive = vi.fn(() => {
    throw new Error('Unexpected Hyperdrive access');
  });
  const env = {
    ALLOWED_ORIGINS: 'https://editor.test',
    get HYPERDRIVE() {
      return getHyperdrive();
    }
  };
  for (const pathname of ['/color-block-presets', '/api/color-block-presets']) {
    const response = await handler.fetch(
      new Request(`https://api.test${pathname}?camp=%20unknown%20`, {
        headers: { Origin: 'https://editor.test' }
      }),
      env
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://editor.test');
    expect(response.headers.get('Cache-Control')).toContain('max-age=300');
    await expect(response.json()).resolves.toEqual([]);
  }
  expect(getHyperdrive).not.toHaveBeenCalled();
});

it('rejects non-object JSON bodies and invalid initialStateBase64 with 400 and hides internal 500 details', async () => {
  const stub = {
    initRoom: vi.fn(async () => {
      throw new Error('SQLITE_SECRET_DETAILS');
    }),
    authenticate: vi.fn(async () => ({ ok: false }))
  };
  const env = {
    ALLOWED_ORIGINS: 'https://editor.test',
    COLLAB_ROOMS: { getByName: () => stub }
  } as unknown as Env;

  for (const rawBody of ['null', '[]', '"text"']) {
    const createRes = await handler.fetch(
      new Request('https://api.test/api/collab/rooms', {
        method: 'POST',
        headers: { Origin: 'https://editor.test', 'Content-Type': 'application/json' },
        body: rawBody
      }),
      env
    );
    expect(createRes.status).toBe(400);

    const roomId = placementRoomId('ABCDEFGHIJKL');
    const authRes = await handler.fetch(
      new Request(`https://api.test/api/collab/rooms/${roomId}/auth?placement=compact-placement-v1`, {
        method: 'POST',
        headers: { Origin: 'https://editor.test', 'Content-Type': 'application/json' },
        body: rawBody
      }),
      env
    );
    expect(authRes.status).toBe(400);
  }

  const badBase64Res = await handler.fetch(
    new Request('https://api.test/api/collab/rooms', {
      method: 'POST',
      headers: { Origin: 'https://editor.test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ initialStateBase64: '!!!not-base64!!!' })
    }),
    env
  );
  expect(badBase64Res.status).toBe(400);

  const nonYjsBase64Res = await handler.fetch(
    new Request('https://api.test/api/collab/rooms', {
      method: 'POST',
      headers: { Origin: 'https://editor.test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ initialStateBase64: btoa('not-a-valid-yjs-update') })
    }),
    env
  );
  expect(nonYjsBase64Res.status).toBe(400);
  expect(stub.initRoom).not.toHaveBeenCalled();

  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const errRes = await handler.fetch(
      new Request('https://api.test/api/collab/rooms', {
        method: 'POST',
        headers: { Origin: 'https://editor.test', 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      }),
      env
    );
    expect(errRes.status).toBe(500);
    await expect(errRes.json()).resolves.toEqual({ error: 'Internal server error' });
  } finally {
    errorSpy.mockRestore();
  }
});

it('enforces rate limits, strict password validation, and 429 lockout propagation', async () => {
  const stub = {
    initRoom: vi.fn(async () => ({ hasPassword: true, authToken: 'tok' })),
    authenticate: vi.fn(async () => ({ ok: false, retryAfterSeconds: 30 }))
  };
  const createLimiter = { limit: vi.fn(async () => ({ success: false })) };
  const authLimiter = { limit: vi.fn(async () => ({ success: true })) };
  const env = {
    ALLOWED_ORIGINS: 'https://editor.test',
    COLLAB_ROOMS: { getByName: () => stub },
    ROOM_CREATE_LIMITER: createLimiter,
    ROOM_AUTH_LIMITER: authLimiter
  } as unknown as Env;

  const limitedRes = await handler.fetch(
    new Request('https://api.test/api/collab/rooms', {
      method: 'POST',
      headers: { Origin: 'https://editor.test', 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.10' },
      body: JSON.stringify({})
    }),
    env
  );
  expect(limitedRes.status).toBe(429);
  expect(limitedRes.headers.get('Retry-After')).toBe('60');

  createLimiter.limit.mockResolvedValueOnce({ success: true });
  const blankPwdRes = await handler.fetch(
    new Request('https://api.test/api/collab/rooms', {
      method: 'POST',
      headers: { Origin: 'https://editor.test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: '   ' })
    }),
    env
  );
  expect(blankPwdRes.status).toBe(400);

  createLimiter.limit.mockResolvedValueOnce({ success: true });
  const shortPwdRes = await handler.fetch(
    new Request('https://api.test/api/collab/rooms', {
      method: 'POST',
      headers: { Origin: 'https://editor.test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: '12345' })
    }),
    env
  );
  expect(shortPwdRes.status).toBe(400);

  createLimiter.limit.mockResolvedValueOnce({ success: true });
  const nonStringPwdRes = await handler.fetch(
    new Request('https://api.test/api/collab/rooms', {
      method: 'POST',
      headers: { Origin: 'https://editor.test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 123456 })
    }),
    env
  );
  expect(nonStringPwdRes.status).toBe(400);

  const roomId = placementRoomId('ABCDEFGHIJKL');
  const lockoutRes = await handler.fetch(
    new Request(`https://api.test/api/collab/rooms/${roomId}/auth?placement=compact-placement-v1`, {
      method: 'POST',
      headers: { Origin: 'https://editor.test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrongpassword' })
    }),
    env
  );
  expect(lockoutRes.status).toBe(429);
  expect(lockoutRes.headers.get('Retry-After')).toBe('30');
});
