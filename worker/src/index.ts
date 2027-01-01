import * as Y from 'yjs';
import {
  COMPACT_PLACEMENT_PROTOCOL, isPlacementRoomId, PLACEMENT_UPGRADE_MESSAGE,
  placementRoomId, supportsPlacementRoom
} from '../../src/lib/collab/placementRoomProtocol';
import {
  base64ToBytes,
  generateRoomId,
  MAX_ROOM_PASSWORD_LENGTH
} from '../../src/lib/collab/collabFrameProtocol';
import { listColorBlockPresets } from './colorBlockPresets';
import { CollabRoomDurableObject } from './collabRoom';
import {
  getCorsHeaders,
  jsonResponseWithCors,
  readJsonObject,
  type CorsHeaders
} from './http';

export { CollabRoomDurableObject };

export interface Env {
  HYPERDRIVE: Hyperdrive;
  COLLAB_ROOMS?: DurableObjectNamespace<CollabRoomDurableObject<Env>>;
  ALLOWED_ORIGINS?: string;
}

const MAX_INITIAL_STATE_BASE64_LENGTH = 16 * 1024 * 1024;

function decodeInitialStateBase64(value: string): Uint8Array | null {
  if (value.length > MAX_INITIAL_STATE_BASE64_LENGTH) return null;
  if (value.length % 4 === 1 || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(value)) return null;
  if (!value) return new Uint8Array(0);
  try {
    const bytes = base64ToBytes(value);
    if (bytes.byteLength > 0) Y.decodeUpdate(bytes);
    return bytes;
  } catch {
    return null;
  }
}

async function handleCollabRoute(
  request: Request,
  env: Env,
  url: URL,
  corsHeaders: CorsHeaders
): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith('/api/collab/rooms')) return null;

  if (!env.COLLAB_ROOMS) {
    return jsonResponseWithCors(corsHeaders, { error: 'Collaboration service unavailable' }, { status: 503 });
  }

  // POST /api/collab/rooms -> create room (compact-placement-v1 only)
  if (path === '/api/collab/rooms' && request.method === 'POST') {
    const parsed = await readJsonObject(request, { allowEmpty: true });
    if (!parsed.ok) {
      return jsonResponseWithCors(corsHeaders, { error: parsed.error }, { status: 400 });
    }
    const body = parsed.value;
    const password = typeof body.password === 'string' ? body.password : undefined;
    if (password !== undefined && password.length > MAX_ROOM_PASSWORD_LENGTH) {
      return jsonResponseWithCors(
        corsHeaders,
        { error: `Password cannot exceed ${MAX_ROOM_PASSWORD_LENGTH} characters` },
        { status: 400 }
      );
    }
    const initialStateBase64 = typeof body.initialStateBase64 === 'string' ? body.initialStateBase64 : undefined;
    const initialState = initialStateBase64 !== undefined ? decodeInitialStateBase64(initialStateBase64) : undefined;
    if (initialStateBase64 !== undefined && initialState === null) {
      return jsonResponseWithCors(corsHeaders, { error: 'Invalid initial state payload' }, { status: 400 });
    }
    const roomId = placementRoomId(generateRoomId());
    const stub = env.COLLAB_ROOMS.getByName(roomId);
    const created = await stub.initRoom({
      password,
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
      { status: 201 }
    );
  }

  const match = /^\/api\/collab\/rooms\/([^/]+)\/(info|auth|ws)$/.exec(path);
  if (!match) {
    return jsonResponseWithCors(corsHeaders, { error: 'Not found' }, { status: 404 });
  }

  const [, roomId, action] = match;
  if (!isPlacementRoomId(roomId)) {
    return jsonResponseWithCors(corsHeaders, { error: 'Invalid room ID' }, { status: 400 });
  }

  if (!supportsPlacementRoom(url, roomId)) {
    return jsonResponseWithCors(corsHeaders, { error: PLACEMENT_UPGRADE_MESSAGE }, { status: 426 });
  }
  const stub = env.COLLAB_ROOMS.getByName(roomId);

  if (action === 'info' && request.method === 'GET') {
    const info = await stub.getRoomInfo();
    return jsonResponseWithCors(corsHeaders, info);
  }

  if (action === 'auth' && request.method === 'POST') {
    const parsed = await readJsonObject(request);
    if (!parsed.ok) {
      return jsonResponseWithCors(corsHeaders, { error: parsed.error }, { status: 400 });
    }
    const password = typeof parsed.value.password === 'string' ? parsed.value.password : '';
    if (password.length > MAX_ROOM_PASSWORD_LENGTH) {
      return jsonResponseWithCors(corsHeaders, { error: 'Invalid room password' }, { status: 401 });
    }
    const auth = await stub.authenticate(password);
    if (!auth.ok) {
      return jsonResponseWithCors(corsHeaders, { error: 'Invalid room password' }, { status: 401 });
    }
    return jsonResponseWithCors(corsHeaders, { authToken: auth.authToken });
  }

  if (action === 'ws' && request.method === 'GET') {
    return stub.fetch(request);
  }

  return jsonResponseWithCors(corsHeaders, { error: 'Method not allowed' }, { status: 405 });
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
