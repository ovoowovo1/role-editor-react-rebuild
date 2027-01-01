import * as Y from 'yjs';
import {
  COMPACT_PLACEMENT_PROTOCOL,
  isPlacementRoomId,
  PLACEMENT_UPGRADE_MESSAGE,
  placementRoomId,
  supportsPlacementRoom
} from '../../src/lib/collab/placementRoomProtocol';
import { base64ToBytes, generateRoomId, MAX_ROOM_PASSWORD_LENGTH } from '../../src/lib/collab/collabFrameProtocol';
import { validateCreateRoomPassword } from './collabProtocol';
import { listColorBlockPresets } from './colorBlockPresets';
import { CollabRoomDurableObject } from './collabRoom';
import { getCorsHeaders, jsonResponseWithCors, readJsonObject, type CorsHeaders } from './http';

export { CollabRoomDurableObject };

export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  HYPERDRIVE: Hyperdrive;
  COLLAB_ROOMS?: DurableObjectNamespace<CollabRoomDurableObject<Env>>;
  ALLOWED_ORIGINS?: string;
  ROOM_CREATE_LIMITER?: RateLimitBinding;
  ROOM_AUTH_LIMITER?: RateLimitBinding;
}

export const MAX_INITIAL_STATE_BYTES = 4 * 1024 * 1024;
const MAX_INITIAL_STATE_BASE64_LENGTH = Math.ceil((MAX_INITIAL_STATE_BYTES * 4) / 3) + 4;
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

function getClientIpKey(request: Request): string {
  const cfIp = request.headers.get('CF-Connecting-IP')?.trim();
  if (cfIp) return cfIp;
  const xff = request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim();
  if (xff) return xff;
  return 'unknown';
}

function decodeInitialStateBase64(value: string): Uint8Array | null {
  if (value.length > MAX_INITIAL_STATE_BASE64_LENGTH) return null;
  if (value.length % 4 === 1 || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(value)) return null;
  if (!value) return new Uint8Array(0);
  try {
    const bytes = base64ToBytes(value);
    if (bytes.byteLength > MAX_INITIAL_STATE_BYTES) return null;
    if (bytes.byteLength > 0) Y.decodeUpdate(bytes);
    return bytes;
  } catch {
    return null;
  }
}

async function handleCollabRoute(request: Request, env: Env, url: URL, corsHeaders: CorsHeaders): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith('/api/collab/rooms')) return null;

  if (!env.COLLAB_ROOMS) {
    return jsonResponseWithCors(corsHeaders, { error: 'Collaboration service unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }

  // POST /api/collab/rooms -> create room (compact-placement-v1 only)
  if (path === '/api/collab/rooms' && request.method === 'POST') {
    if (env.ROOM_CREATE_LIMITER) {
      const { success } = await env.ROOM_CREATE_LIMITER.limit({ key: `create:${getClientIpKey(request)}` });
      if (!success) {
        return jsonResponseWithCors(
          corsHeaders,
          { error: 'Too many room creation requests. Please try again later.' },
          { status: 429, headers: { ...NO_STORE_HEADERS, 'Retry-After': '60' } }
        );
      }
    }

    const parsed = await readJsonObject(request, { allowEmpty: true });
    if (!parsed.ok) {
      return jsonResponseWithCors(corsHeaders, { error: parsed.error }, { status: 400, headers: NO_STORE_HEADERS });
    }
    const body = parsed.value;
    const passwordCheck = validateCreateRoomPassword(body.password);
    if (!passwordCheck.ok) {
      return jsonResponseWithCors(corsHeaders, { error: passwordCheck.error }, { status: 400, headers: NO_STORE_HEADERS });
    }
    if (body.initialStateBase64 !== undefined && typeof body.initialStateBase64 !== 'string') {
      return jsonResponseWithCors(corsHeaders, { error: 'Invalid initial state payload' }, { status: 400, headers: NO_STORE_HEADERS });
    }
    const initialStateBase64 = typeof body.initialStateBase64 === 'string' ? body.initialStateBase64 : undefined;
    const initialState = initialStateBase64 !== undefined ? decodeInitialStateBase64(initialStateBase64) : undefined;
    if (initialStateBase64 !== undefined && initialState === null) {
      return jsonResponseWithCors(corsHeaders, { error: 'Invalid initial state payload' }, { status: 400, headers: NO_STORE_HEADERS });
    }
    const roomId = placementRoomId(generateRoomId());
    const stub = env.COLLAB_ROOMS.getByName(roomId);
    const created = await stub.initRoom({
      password: passwordCheck.value,
      ...(initialState && initialState.byteLength > 0 ? { initialState } : {})
    });
    return jsonResponseWithCors(
      corsHeaders,
      {
        roomId,
        hasPassword: created.hasPassword,
        authToken: created.authToken,
        placementProtocol: COMPACT_PLACEMENT_PROTOCOL
      },
      { status: 201, headers: NO_STORE_HEADERS }
    );
  }

  const match = /^\/api\/collab\/rooms\/([^/]+)\/(info|auth|ws)$/.exec(path);
  if (!match) {
    return jsonResponseWithCors(corsHeaders, { error: 'Not found' }, { status: 404, headers: NO_STORE_HEADERS });
  }

  const [, roomId, action] = match;
  if (!isPlacementRoomId(roomId)) {
    return jsonResponseWithCors(corsHeaders, { error: 'Invalid room ID' }, { status: 400, headers: NO_STORE_HEADERS });
  }

  if (!supportsPlacementRoom(url, roomId)) {
    return jsonResponseWithCors(corsHeaders, { error: PLACEMENT_UPGRADE_MESSAGE }, { status: 426, headers: NO_STORE_HEADERS });
  }
  const stub = env.COLLAB_ROOMS.getByName(roomId);

  if (action === 'info' && request.method === 'GET') {
    const info = await stub.getRoomInfo();
    return jsonResponseWithCors(corsHeaders, info, { headers: NO_STORE_HEADERS });
  }

  if (action === 'auth' && request.method === 'POST') {
    const clientKey = getClientIpKey(request);
    if (env.ROOM_AUTH_LIMITER) {
      const { success } = await env.ROOM_AUTH_LIMITER.limit({ key: `auth:${roomId}:${clientKey}` });
      if (!success) {
        return jsonResponseWithCors(
          corsHeaders,
          { error: 'Too many authentication attempts. Please try again later.' },
          { status: 429, headers: { ...NO_STORE_HEADERS, 'Retry-After': '60' } }
        );
      }
    }

    const parsed = await readJsonObject(request);
    if (!parsed.ok) {
      return jsonResponseWithCors(corsHeaders, { error: parsed.error }, { status: 400, headers: NO_STORE_HEADERS });
    }
    const password = typeof parsed.value.password === 'string' ? parsed.value.password : '';
    if (password.length > MAX_ROOM_PASSWORD_LENGTH) {
      return jsonResponseWithCors(corsHeaders, { error: 'Invalid room password' }, { status: 401, headers: NO_STORE_HEADERS });
    }
    const auth = await stub.authenticate(password, clientKey);
    if (!auth.ok) {
      if (auth.retryAfterSeconds) {
        return jsonResponseWithCors(
          corsHeaders,
          { error: 'Too many failed authentication attempts. Please try again later.' },
          { status: 429, headers: { ...NO_STORE_HEADERS, 'Retry-After': String(auth.retryAfterSeconds) } }
        );
      }
      return jsonResponseWithCors(corsHeaders, { error: 'Invalid room password' }, { status: 401, headers: NO_STORE_HEADERS });
    }
    return jsonResponseWithCors(corsHeaders, { authToken: auth.authToken }, { headers: NO_STORE_HEADERS });
  }

  if (action === 'ws' && request.method === 'GET') {
    return stub.fetch(request);
  }

  return jsonResponseWithCors(corsHeaders, { error: 'Method not allowed' }, { status: 405, headers: NO_STORE_HEADERS });
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const corsHeaders = getCorsHeaders(request, env);

    if (request.method === 'OPTIONS') {
      return corsHeaders ? new Response(null, { status: 204, headers: corsHeaders }) : new Response(null, { status: 403 });
    }

    if (!corsHeaders) {
      return Response.json({ error: 'Origin not allowed' }, { status: 403 });
    }

    try {
      const collabResponse = await handleCollabRoute(request, env, url, corsHeaders);
      if (collabResponse) return collabResponse;

      if (request.method !== 'GET') {
        return jsonResponseWithCors(corsHeaders, { error: 'Method not allowed' }, { status: 405 });
      }

      if (url.pathname === '/api/color-block-presets' || url.pathname === '/color-block-presets') {
        return await listColorBlockPresets(request, env, corsHeaders);
      }

      return jsonResponseWithCors(corsHeaders, { error: 'Not found' }, { status: 404 });
    } catch (error) {
      console.error('Worker request failed', error);
      return jsonResponseWithCors(corsHeaders, { error: 'Internal server error' }, { status: 500 });
    }
  }
} satisfies ExportedHandler<Env>;
