import { gafSources } from '../../data/gafManifest';
import { getBodyPartOption, optionById } from '../../data/options';
import type { PartOption, RoleDocument } from '../../types/role';

/**
 * Probes whether an atlas PNG URL can be loaded (same-origin / public asset).
 * Share in-flight probes and cache successes. A later scene may retry a
 * failed download after connectivity returns.
 */
const probeCache = new Map<string, Promise<boolean>>();
const probeStatusCache = new Map<string, boolean>();

export function getCachedAtlasTextureStatus(url: string | undefined): boolean | null {
  if (!url) return null;
  return probeStatusCache.get(url) ?? null;
}

export function probeAtlasTextureUrl(url: string): Promise<boolean> {
  const existing = probeCache.get(url);
  if (existing) return existing;

  const promise = new Promise<boolean>(resolve => {
    const img = new Image();
    img.onload = () => {
      probeStatusCache.set(url, true);
      resolve(true);
    };
    img.onerror = () => {
      probeCache.delete(url);
      probeStatusCache.set(url, false);
      resolve(false);
    };
    img.src = url;
  });
  probeCache.set(url, promise);
  return promise;
}

export async function partitionAtlasTextureUrls(urls: string[]): Promise<{ ok: Set<string>; failed: Set<string> }> {
  const unique = [...new Set(urls.filter(Boolean))];
  const results = await Promise.all(unique.map(u => probeAtlasTextureUrl(u)));
  const ok = new Set<string>();
  const failed = new Set<string>();
  unique.forEach((u, i) => {
    if (results[i]) ok.add(u);
    else failed.add(u);
  });
  return { ok, failed };
}

/** All atlas texture URLs needed to draw the current role in the stage (body parts + decorations). */
export function collectAtlasTextureUrlsForRole(role: RoleDocument): string[] {
  const urls = new Set<string>();
  if (gafSources.actorTexture) urls.add(gafSources.actorTexture);
  const add = (opt?: PartOption) => {
    if (opt?.atlas?.texture) urls.add(opt.atlas.texture);
  };
  add(getBodyPartOption('head', role.parts.head));
  add(getBodyPartOption('hand', role.parts.hand));
  add(getBodyPartOption('foot', role.parts.foot));
  add(getBodyPartOption('cape', role.parts.cape));
  if (role.decorations.length > 0 && gafSources.decorationsTexture) {
    urls.add(gafSources.decorationsTexture);
  }
  for (const deco of role.decorations) {
    add(optionById[deco.assetId]);
  }
  return [...urls];
}
