import { MEMORY_VERSION, type AutoCreateTwroleSnapshot } from './contracts';
import type { MemoryStat, SourceTile, TileRecord } from './internalTypes';
import type { ExperienceMemory } from './experienceMemory';
import type { AutoCreateWasmExports } from './wasmCollageEngine';

export type RestoredExperienceState = NonNullable<ReturnType<ExperienceMemory['prepareSnapshotState']>>;

export function readWasmExportedTiles<T>(
  wasm: AutoCreateWasmExports,
  ptr: number,
  count: number,
  mapTiles: (ids: Uint32Array, params: Float64Array) => T
): T {
  const idsPtr = wasm.wasm_alloc(count * 4);
  const paramsPtr = wasm.wasm_alloc(count * 6 * 8);
  try {
    wasm.engine_export_tiles(ptr, idsPtr, paramsPtr);
    const ids = new Uint32Array(wasm.memory.buffer, idsPtr, count);
    const params = new Float64Array(wasm.memory.buffer, paramsPtr, count * 6);
    return mapTiles(ids, params);
  } finally {
    wasm.wasm_dealloc(idsPtr, count * 4);
    wasm.wasm_dealloc(paramsPtr, count * 6 * 8);
  }
}

export function exportWasmExperienceState(
  wasm: AutoCreateWasmExports,
  ptr: number,
  sources: readonly SourceTile[]
): string {
  const nSources = sources.length;
  const sourceStats: Record<string, MemoryStat> = {};
  if (nSources > 0) {
    const countsPtr = wasm.wasm_alloc(nSources * 2 * 4);
    const floatsPtr = wasm.wasm_alloc(nSources * 2 * 8);
    try {
      wasm.engine_export_source_stats(ptr, countsPtr, floatsPtr);
      const counts = new Int32Array(wasm.memory.buffer, countsPtr, nSources * 2);
      const floats = new Float64Array(wasm.memory.buffer, floatsPtr, nSources * 2);
      for (let i = 0; i < nSources; i += 1) {
        sourceStats[sources[i].code] = {
          trials: counts[i * 2],
          accepted: counts[i * 2 + 1],
          gain_sum: floats[i * 2],
          ema_gain: floats[i * 2 + 1]
        };
      }
    } finally {
      wasm.wasm_dealloc(countsPtr, nSources * 2 * 4);
      wasm.wasm_dealloc(floatsPtr, nSources * 2 * 8);
    }
  }

  const colorCount = wasm.engine_color_stat_count(ptr);
  const colorStats: Record<string, MemoryStat> = {};
  if (colorCount > 0) {
    const keysPtr = wasm.wasm_alloc(colorCount * 8);
    const countsPtr = wasm.wasm_alloc(colorCount * 2 * 4);
    const floatsPtr = wasm.wasm_alloc(colorCount * 2 * 8);
    try {
      wasm.engine_export_color_stats(ptr, keysPtr, countsPtr, floatsPtr);
      const keyWords = new Uint32Array(wasm.memory.buffer, keysPtr, colorCount * 2);
      const counts = new Int32Array(wasm.memory.buffer, countsPtr, colorCount * 2);
      const floats = new Float64Array(wasm.memory.buffer, floatsPtr, colorCount * 2);
      for (let i = 0; i < colorCount; i += 1) {
        const lo = keyWords[i * 2];
        const sourceIdx = lo >>> 16;
        const source = sources[sourceIdx];
        if (!source) continue;
        const r = (lo >>> 8) & 0xf;
        const g = (lo >>> 4) & 0xf;
        const b = lo & 0xf;
        colorStats[`${source.code}|${r},${g},${b}`] = {
          trials: counts[i * 2],
          accepted: counts[i * 2 + 1],
          gain_sum: floats[i * 2],
          ema_gain: floats[i * 2 + 1]
        };
      }
    } finally {
      wasm.wasm_dealloc(keysPtr, colorCount * 8);
      wasm.wasm_dealloc(countsPtr, colorCount * 2 * 4);
      wasm.wasm_dealloc(floatsPtr, colorCount * 2 * 8);
    }
  }

  const sortStats = (stats: Record<string, MemoryStat>): Record<string, MemoryStat> =>
    Object.fromEntries(Object.keys(stats).sort().map((key) => [key, stats[key]]));

  return JSON.stringify({
    version: MEMORY_VERSION,
    source_stats: sortStats(sourceStats),
    color_stats: sortStats(colorStats)
  });
}

export function restoreWasmEngineState(
  wasm: AutoCreateWasmExports,
  ptr: number,
  sources: readonly SourceTile[],
  restoredExperience: RestoredExperienceState,
  restoredTiles: readonly TileRecord[],
  snapshot: AutoCreateTwroleSnapshot
): boolean {
  const count = restoredTiles.length;
  const sourceIds = new Uint32Array(count);
  const params = new Float64Array(count * 6);
  for (let i = 0; i < count; i += 1) {
    const tile = restoredTiles[i];
    sourceIds[i] = tile.sourceId >>> 0;
    const p = i * 6;
    params[p] = tile.centerX;
    params[p + 1] = tile.centerY;
    params[p + 2] = tile.sxInternal;
    params[p + 3] = tile.syInternal;
    params[p + 4] = tile.rDeg;
    params[p + 5] = tile.gainMse;
  }

  const codeToIndex = new Map<string, number>();
  for (let i = 0; i < sources.length; i += 1) {
    codeToIndex.set(sources[i].code, i);
  }

  const nSources = sources.length;
  const srcCountsPtr = nSources > 0 ? wasm.wasm_alloc(nSources * 2 * 4) : 0;
  const srcFloatsPtr = nSources > 0 ? wasm.wasm_alloc(nSources * 2 * 8) : 0;
  const colorEntries: Array<{ lo: number; stat: MemoryStat }> = [];
  for (const [key, stat] of Object.entries(restoredExperience.color_stats)) {
    const sep = key.lastIndexOf('|');
    if (sep <= 0) continue;
    const sourceIdx = codeToIndex.get(key.slice(0, sep));
    if (sourceIdx === undefined) continue;
    const parts = key.slice(sep + 1).split(',');
    if (parts.length !== 3) continue;
    const r = Number(parts[0]);
    const g = Number(parts[1]);
    const b = Number(parts[2]);
    if (
      !Number.isInteger(r) || r < 0 || r > 15 ||
      !Number.isInteger(g) || g < 0 || g > 15 ||
      !Number.isInteger(b) || b < 0 || b > 15
    ) continue;
    colorEntries.push({
      lo: ((sourceIdx << 16) | (r << 8) | (g << 4) | b) >>> 0,
      stat
    });
  }

  const nColor = colorEntries.length;
  const colorKeysPtr = nColor > 0 ? wasm.wasm_alloc(nColor * 8) : 0;
  const colorCountsPtr = nColor > 0 ? wasm.wasm_alloc(nColor * 2 * 4) : 0;
  const colorFloatsPtr = nColor > 0 ? wasm.wasm_alloc(nColor * 2 * 8) : 0;
  const tileIdsPtr = count > 0 ? wasm.wasm_alloc(count * 4) : 0;
  const tileParamsPtr = count > 0 ? wasm.wasm_alloc(count * 6 * 8) : 0;

  try {
    if (nSources > 0) {
      const sc = new Int32Array(wasm.memory.buffer, srcCountsPtr, nSources * 2);
      const sf = new Float64Array(wasm.memory.buffer, srcFloatsPtr, nSources * 2);
      for (let i = 0; i < nSources; i += 1) {
        const st = restoredExperience.source_stats[sources[i].code];
        if (st) {
          sc[i * 2] = st.trials;
          sc[i * 2 + 1] = st.accepted;
          sf[i * 2] = st.gain_sum;
          sf[i * 2 + 1] = st.ema_gain;
        }
      }
    }

    if (nColor > 0) {
      const ck = new Uint32Array(wasm.memory.buffer, colorKeysPtr, nColor * 2);
      const cc = new Int32Array(wasm.memory.buffer, colorCountsPtr, nColor * 2);
      const cf = new Float64Array(wasm.memory.buffer, colorFloatsPtr, nColor * 2);
      for (let i = 0; i < nColor; i += 1) {
        const entry = colorEntries[i];
        ck[i * 2] = entry.lo;
        ck[i * 2 + 1] = 0;
        cc[i * 2] = entry.stat.trials;
        cc[i * 2 + 1] = entry.stat.accepted;
        cf[i * 2] = entry.stat.gain_sum;
        cf[i * 2 + 1] = entry.stat.ema_gain;
      }
    }

    if (count > 0) {
      new Uint32Array(wasm.memory.buffer, tileIdsPtr, count).set(sourceIds);
      new Float64Array(wasm.memory.buffer, tileParamsPtr, count * 6).set(params);
    }

    wasm.engine_restore_memory(
      ptr,
      nSources,
      srcCountsPtr,
      srcFloatsPtr,
      nColor,
      colorKeysPtr,
      colorCountsPtr,
      colorFloatsPtr
    );
    const restored = wasm.engine_restore_tiles(
      ptr,
      count,
      tileIdsPtr,
      tileParamsPtr,
      snapshot.accepted >>> 0,
      snapshot.rejected >>> 0,
      snapshot.pruned >>> 0,
      snapshot.replaced >>> 0
    ) !== 0;
    if (!restored) return false;
    wasm.engine_set_rng(
      ptr,
      snapshot.rngState >>> 0,
      snapshot.rngSpareNormal !== null ? 1 : 0,
      snapshot.rngSpareNormal ?? 0
    );
    return true;
  } finally {
    if (srcCountsPtr) wasm.wasm_dealloc(srcCountsPtr, nSources * 2 * 4);
    if (srcFloatsPtr) wasm.wasm_dealloc(srcFloatsPtr, nSources * 2 * 8);
    if (colorKeysPtr) wasm.wasm_dealloc(colorKeysPtr, nColor * 8);
    if (colorCountsPtr) wasm.wasm_dealloc(colorCountsPtr, nColor * 2 * 4);
    if (colorFloatsPtr) wasm.wasm_dealloc(colorFloatsPtr, nColor * 2 * 8);
    if (tileIdsPtr) wasm.wasm_dealloc(tileIdsPtr, count * 4);
    if (tileParamsPtr) wasm.wasm_dealloc(tileParamsPtr, count * 6 * 8);
  }
}
