import {
  COMPACT_PLACEMENT_PROTOCOL, isPlacementRoomId, PLACEMENT_UPGRADE_MESSAGE,
  placementRoomId, supportsPlacementRoom
} from '../../src/lib/collab/placementRoomProtocol';
import { asc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';
import { colorBlockPresets } from './db/schema';
import { getCorsHeaders, jsonResponse } from './http';
import { COLOR_BLOCK_ALL_CAMPS, COLOR_BLOCK_SPECIFIC_CAMPS } from '../../src/constants/colorBlocks';
import * as Y from 'yjs';
import { base64ToBytes } from '../../src/lib/collab/collabFrameProtocol';
import { CollabRoomDurableObject } from './collabRoom';
import { generateRoomId } from './collabProtocol';

export { CollabRoomDurableObject };

export interface Env {
  HYPERDRIVE: Hyperdrive;
  COLLAB_ROOMS?: DurableObjectNamespace<CollabRoomDurableObject<Env>>;
  ALLOWED_ORIGINS?: string;
}

const MAX_INITIAL_STATE_BASE64_LENGTH = 16 * 1024 * 1024;
const MAX_ROOM_PASSWORD_LENGTH = 256;
const PRESETS_CACHE_CONTROL = 'public, max-age=300, stale-while-revalidate=3600';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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

async function listColorBlockPresets(request: Request, env: Env) {
  const url = new URL(request.url);
  const camp = url.searchParams.get('camp')?.trim();
  const allCamps = !camp || COLOR_BLOCK_ALL_CAMPS.has(camp);
  const cacheHeaders = { 'Cache-Control': PRESETS_CACHE_CONTROL };
  if (!allCamps && !COLOR_BLOCK_SPECIFIC_CAMPS.has(camp)) {
    return jsonResponse(request, env, [], { headers: cacheHeaders });
  }
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });

  try {
    await client.connect();
    const db = drizzle(client);
    const columns = {
      id: colorBlockPresets.id,
      camp: colorBlockPresets.camp,
      name: colorBlockPresets.name,
      label: colorBlockPresets.label,
      color: colorBlockPresets.color,
      deco: colorBlockPresets.deco
    };

    if (allCamps) {
      const rows = await db.select(columns).from(colorBlockPresets).orderBy(asc(colorBlockPresets.sortOrder), asc(colorBlockPresets.id));
      return jsonResponse(request, env, rows, { headers: cacheHeaders });
    }

    const rows = await db
      .select(columns)
      .from(colorBlockPresets)
      .where(eq(colorBlockPresets.camp, camp))
      .orderBy(asc(colorBlockPresets.sortOrder), asc(colorBlockPresets.id));
    return jsonResponse(request, env, rows, { headers: cacheHeaders });
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function handleCollabRoute(request: Request, env: Env, url: URL): Promise<Response | null> {
  const path = url.pathname;
  if (!path.startsWith('/api/collab/rooms')) return null;

  if (!env.COLLAB_ROOMS) {
    return jsonResponse(request, env, { error: 'Collaboration service unavailable' }, { status: 503 });
  }

  // POST /api/collab/rooms -> create room (compact-placement-v1 only)
  if (path === '/api/collab/rooms' && request.method === 'POST') {
    let body: Record<string, unknown> = {};
    try {
      const text = await request.text();
      if (text.trim()) {
        const parsed: unknown = JSON.parse(text);
        if (!isPlainObject(parsed)) {
          return jsonResponse(request, env, { error: 'Request body must be a JSON object' }, { status: 400 });
        }
        body = parsed;
      }
    } catch {
      return jsonResponse(request, env, { error: 'Invalid JSON body' }, { status: 400 });
    }
    const password = typeof body.password === 'string' ? body.password : undefined;
    if (password !== undefined && password.length > MAX_ROOM_PASSWORD_LENGTH) {
      return jsonResponse(request, env, { error: `Password cannot exceed ${MAX_ROOM_PASSWORD_LENGTH} characters` }, { status: 400 });
    }
    const initialStateBase64 = typeof body.initialStateBase64 === 'string' ? body.initialStateBase64 : undefined;
    const initialState = initialStateBase64 !== undefined ? decodeInitialStateBase64(initialStateBase64) : undefined;
    if (initialStateBase64 !== undefined && initialState === null) {
      return jsonResponse(request, env, { error: 'Invalid initial state payload' }, { status: 400 });
    }
    const roomId = placementRoomId(generateRoomId());
    const stub = env.COLLAB_ROOMS.getByName(roomId);
    const created = await stub.initRoom({
      password,
      ...(initialState && initialState.byteLength > 0 ? { initialState } : {})
    });
    return jsonResponse(
      request,
      env,
      { roomId, hasPassword: created.hasPassword, authToken: created.authToken,
        placementProtocol: COMPACT_PLACEMENT_PROTOCOL },
      { status: 201 }
    );
  }

  const match = /^\/api\/collab\/rooms\/([^/]+)\/(info|auth|ws)$/.exec(path);
  if (!match) {
    return jsonResponse(request, env, { error: 'Not found' }, { status: 404 });
  }

  const [, roomId, action] = match;
  if (!isPlacementRoomId(roomId)) {
    return jsonResponse(request, env, { error: 'Invalid room ID' }, { status: 400 });
  }

  if (!supportsPlacementRoom(url, roomId)) {
    return jsonResponse(request, env, { error: PLACEMENT_UPGRADE_MESSAGE }, { status: 426 });
  }
  const stub = env.COLLAB_ROOMS.getByName(roomId);

  if (action === 'info' && request.method === 'GET') {
    const info = await stub.getRoomInfo();
    return jsonResponse(request, env, info);
  }

  if (action === 'auth' && request.method === 'POST') {
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = await request.json();
      if (!isPlainObject(parsed)) {
        return jsonResponse(request, env, { error: 'Request body must be a JSON object' }, { status: 400 });
      }
      body = parsed;
    } catch {
      return jsonResponse(request, env, { error: 'Invalid JSON body' }, { status: 400 });
    }
    const password = typeof body.password === 'string' ? body.password : '';
    if (password.length > MAX_ROOM_PASSWORD_LENGTH) {
      return jsonResponse(request, env, { error: 'Invalid room password' }, { status: 401 });
    }
    const auth = await stub.authenticate(password);
    if (!auth.ok) {
      return jsonResponse(request, env, { error: 'Invalid room password' }, { status: 401 });
    }
    return jsonResponse(request, env, { authToken: auth.authToken });
  }

  if (action === 'ws' && request.method === 'GET') {
    return stub.fetch(request);
  }

  return jsonResponse(request, env, { error: 'Method not allowed' }, { status: 405 });
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      const corsHeaders = getCorsHeaders(request, env);
      return corsHeaders ? new Response(null, { status: 204, headers: corsHeaders }) : new Response(null, { status: 403 });
    }

    if (!getCorsHeaders(request, env)) {
      return Response.json({ error: 'Origin not allowed' }, { status: 403 });
    }

    try {
      const collabResponse = await handleCollabRoute(request, env, url);
      if (collabResponse) return collabResponse;

      if (request.method !== 'GET') {
        return jsonResponse(request, env, { error: 'Method not allowed' }, { status: 405 });
      }

      if (url.pathname === '/api/color-block-presets' || url.pathname === '/color-block-presets') {
        return await listColorBlockPresets(request, env);
      }

      return jsonResponse(request, env, { error: 'Not found' }, { status: 404 });
    } catch (error) {
      console.error('Worker request failed', error);
      return jsonResponse(request, env, { error: 'Internal server error' }, { status: 500 });
    }
  }
} satisfies ExportedHandler<Env>;
