import type { ColorBlockPreset } from '../../mock/colorBlocks';
import {
  COLOR_BLOCK_ALL_CAMPS,
  COLOR_BLOCK_API_BASE,
  COLOR_BLOCK_SPECIFIC_CAMPS,
  type ColorBlockPresetCacheKey
} from '../../constants/colorBlocks';

const presetCache = new Map<ColorBlockPresetCacheKey, ColorBlockPreset[]>();
const pendingPresetRequests = new Map<ColorBlockPresetCacheKey, Promise<ColorBlockPreset[]>>();
let cacheGeneration = 0;

export function getColorBlockApiBase(): string {
  const configured = import.meta.env.VITE_COLOR_BLOCK_API_BASE;
  return (configured?.trim() || COLOR_BLOCK_API_BASE).replace(/\/+$/, '');
}

export function isColorBlockPreset(value: unknown): value is ColorBlockPreset {
  if (!value || typeof value !== 'object') return false;
  const preset = value as Partial<ColorBlockPreset>;
  return (
    typeof preset.id === 'string' &&
    typeof preset.camp === 'string' &&
    typeof preset.name === 'string' &&
    typeof preset.label === 'string' &&
    typeof preset.color === 'string' &&
    Array.isArray(preset.deco)
  );
}

export function getColorBlockPresetCacheKey(camp: string): ColorBlockPresetCacheKey | null {
  const normalizedCamp = camp.trim();
  if (COLOR_BLOCK_SPECIFIC_CAMPS.has(normalizedCamp)) return normalizedCamp as ColorBlockPresetCacheKey;
  if (!normalizedCamp || COLOR_BLOCK_ALL_CAMPS.has(normalizedCamp)) return 'all';
  return null;
}

function getRequestOrigin(): string {
  return globalThis.location?.origin ?? 'http://localhost';
}

async function requestColorBlockPresets(cacheKey: ColorBlockPresetCacheKey): Promise<ColorBlockPreset[]> {
  const base = getColorBlockApiBase();
  const url = new URL(`${base}/color-block-presets`, getRequestOrigin());
  if (cacheKey !== 'all') url.searchParams.set('camp', cacheKey);

  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(15_000)
    : undefined;

  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    ...(signal ? { signal } : {})
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(text || `Color block API failed with ${response.status}`);
  }

  const data: unknown = await response.json();
  if (!Array.isArray(data) || !data.every(isColorBlockPreset)) {
    throw new Error('Color block API returned an invalid preset list.');
  }

  return data;
}

export function clearColorBlockPresetCache(): void {
  cacheGeneration += 1;
  presetCache.clear();
  pendingPresetRequests.clear();
}

export async function fetchColorBlockPresets(camp: string): Promise<ColorBlockPreset[]> {
  const cacheKey = getColorBlockPresetCacheKey(camp);
  if (!cacheKey) return [];

  const cachedPresets = presetCache.get(cacheKey);
  if (cachedPresets) return cachedPresets;

  const pendingRequest = pendingPresetRequests.get(cacheKey);
  if (pendingRequest) return pendingRequest;

  const generation = cacheGeneration;
  const request = requestColorBlockPresets(cacheKey)
    .then((presets) => {
      if (generation === cacheGeneration) {
        presetCache.set(cacheKey, presets);
      }
      return presets;
    })
    .finally(() => {
      if (pendingPresetRequests.get(cacheKey) === request) {
        pendingPresetRequests.delete(cacheKey);
      }
    });

  pendingPresetRequests.set(cacheKey, request);
  return request;
}
