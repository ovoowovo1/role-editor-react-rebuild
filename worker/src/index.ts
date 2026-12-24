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
import { CollabRoomDurableObject } from './collabRoom';
import { generateRoomId } from './collabProtocol';

export { CollabRoomDurableObject };

export interface Env {
  HYPERDRIVE: Hyperdrive;
  COLLAB_ROOMS?: DurableObjectNamespace<CollabRoomDurableObject<Env>>;
  ALLOWED_ORIGINS?: string;
}

async function listColorBlockPresets(request: Request, env: Env) {
  const url = new URL(request.url);
  const camp = url.searchParams.get('camp')?.trim();
  const allCamps = !camp || COLOR_BLOCK_ALL_CAMPS.has(camp);
  if (!allCamps && !COLOR_BLOCK_SPECIFIC_CAMPS.has(camp)) {
    return jsonResponse(request, env, []);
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
      return jsonResponse(request, env, rows);
    }

    const rows = await db
      .select(columns)
      .from(colorBlockPresets)
      .where(eq(colorBlockPresets.camp, camp))
      .orderBy(asc(colorBlockPresets.sortOrder), asc(colorBlockPresets.id));
    return jsonResponse(request, env, rows);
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
    let body: { password?: unknown; initialStateBase64?: unknown } = {};
    try {
      const text = await request.text();
      if (text.trim()) body = JSON.parse(text) as typeof body;
    } catch {
      return jsonResponse(request, env, { error: 'Invalid JSON body' }, { status: 400 });
    }
    const password = typeof body.password === 'string' ? body.password : undefined;
    const initialStateBase64 = typeof body.initialStateBase64 === 'string' ? body.initialStateBase64 : undefined;
    const roomId = placementRoomId(generateRoomId());
    const stub = env.COLLAB_ROOMS.getByName(roomId);
    const created = await stub.initRoom({ password, initialStateBase64 });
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
    let body: { password?: unknown } = {};
    try {
      body = (await request.json()) as { password?: unknown };
    } catch {
      return jsonResponse(request, env, { error: 'Invalid JSON body' }, { status: 400 });
    }
    const password = typeof body.password === 'string' ? body.password : '';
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
      const message = error instanceof Error ? error.message : String(error);
      return jsonResponse(request, env, { error: message }, { status: 500 });
    }
  }
} satisfies ExportedHandler<Env>;
