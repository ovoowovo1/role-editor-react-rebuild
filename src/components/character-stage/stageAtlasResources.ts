import { ImageResource, utils } from 'pixi.js';

/** Distinguish a completed failure from an upload already in flight. */
export function failedStageAtlasImage(url: string): HTMLImageElement | undefined {
  const base = utils.TextureCache[url]?.baseTexture;
  if (!base || base.valid || !(base.resource instanceof ImageResource)) return undefined;
  const image = base.resource.source;
  return image instanceof HTMLImageElement && image.complete && !image.naturalWidth && image.src
    ? image
    : undefined;
}
