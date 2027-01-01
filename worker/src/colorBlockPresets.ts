import { asc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';
import { COLOR_BLOCK_ALL_CAMPS, COLOR_BLOCK_SPECIFIC_CAMPS } from '../../src/constants/colorBlocks';
import { colorBlockPresets } from './db/schema';
import { jsonResponseWithCors, type CorsHeaders } from './http';

const PRESETS_CACHE_CONTROL = 'public, max-age=300, stale-while-revalidate=3600';

export async function listColorBlockPresets(
  request: Request,
  env: { HYPERDRIVE: Hyperdrive },
  corsHeaders: CorsHeaders
): Promise<Response> {
  const url = new URL(request.url);
  const camp = url.searchParams.get('camp')?.trim();
  const allCamps = !camp || COLOR_BLOCK_ALL_CAMPS.has(camp);
  const cacheHeaders = { 'Cache-Control': PRESETS_CACHE_CONTROL };
  if (!allCamps && !COLOR_BLOCK_SPECIFIC_CAMPS.has(camp)) {
    return jsonResponseWithCors(corsHeaders, [], { headers: cacheHeaders });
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
      const rows = await db
        .select(columns)
        .from(colorBlockPresets)
        .orderBy(asc(colorBlockPresets.sortOrder), asc(colorBlockPresets.id));
      return jsonResponseWithCors(corsHeaders, rows, { headers: cacheHeaders });
    }

    const rows = await db
      .select(columns)
      .from(colorBlockPresets)
      .where(eq(colorBlockPresets.camp, camp))
      .orderBy(asc(colorBlockPresets.sortOrder), asc(colorBlockPresets.id));
    return jsonResponseWithCors(corsHeaders, rows, { headers: cacheHeaders });
  } finally {
    await client.end().catch(() => undefined);
  }
}
