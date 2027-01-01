import { afterEach, expect, it, vi } from 'vitest';
import { getCachedAtlasTextureStatus, partitionAtlasTextureUrls, probeAtlasTextureUrl } from './atlasTextureAvailability';

afterEach(() => vi.unstubAllGlobals());

it('shares pending probes, retries a failed atlas and caches the next success', async () => {
  const images: ProbeImage[] = [];
  class ProbeImage {
    onload?: () => void;
    onerror?: () => void;
    constructor() {
      images.push(this);
    }
  }
  vi.stubGlobal('Image', ProbeImage);
  const url = '/fake-503-then-200.png';
  const initial = probeAtlasTextureUrl(url);
  expect(probeAtlasTextureUrl(url)).toBe(initial);
  images[0].onerror?.();
  expect(await initial).toBe(false);
  expect(getCachedAtlasTextureStatus(url)).toBe(false);
  const partition = partitionAtlasTextureUrls([url, url]);
  const retry = probeAtlasTextureUrl(url);
  expect(images).toHaveLength(2);
  images[1].onload?.();
  expect(await partition).toEqual({ ok: new Set([url]), failed: new Set() });
  expect(getCachedAtlasTextureStatus(url)).toBe(true);
  expect(probeAtlasTextureUrl(url)).toBe(retry);
  expect(images).toHaveLength(2);
});
