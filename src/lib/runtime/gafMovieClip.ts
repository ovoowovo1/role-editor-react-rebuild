import { ColorMatrixFilter, Container, type IDestroyOptions, Matrix, Rectangle, Sprite, Texture } from 'pixi.js';
import type { GafElementSerialized, GafFrameInstanceSerialized, GafRuntimeManifest, GafSequenceSerialized, GafTimeline } from '../../types/gafRuntime';
import type { GafAtlasFrame } from '../../types/role';
import { clamp01 } from '../math';
import { applyGafAtlasToSprite } from './gafAtlasSprite';
import { gafFrameInstances } from './gafFrameInstances';
import { resolveGafFrameOneGeometry } from './gafFrameOneGeometry';
import { elementPivotMatrix, resolveGafTimelineId, timelineRenderOrder } from './gafTimelineUtils';

export { resolveGafTimelineId };

const TYPE_TEXTURE = 'texture';
const TYPE_TIMELINE = 'timeline';
type NestedTimelineFrameMode = 'current' | 'first' | 'sequence-relative';

const EMPTY_HIDDEN_NAMED_PARTS: ReadonlySet<string> = new Set();
const scratchInstMatrix = new Matrix();
const scratchPivotMatrix = new Matrix();
const scratchWorldMatrix = new Matrix();

export type GafMovieClipSpec =
  | { kind: 'atlas'; frames: readonly GafAtlasFrame[]; initialFrame?: number }
  | {
      kind: 'timeline';
      manifest: GafRuntimeManifest;
      timelineId: string;
      textureUrl: string;
      alphaMask?: boolean;
      hiddenNamedParts?: readonly string[];
      hideUnnamedTextureInstances?: boolean;
      dedupeNamedParts?: boolean;
      nestedTimelineFrame?: NestedTimelineFrameMode;
      timelineScale?: number;
      /** Render frame 1 through the renderer-neutral flattened display list. */
      frameOneDisplayList?: boolean;
      initialFrame?: number;
    };

export interface CreateGafClipOptions {
  alphaMask?: boolean;
  hiddenNamedParts?: readonly string[];
  hideUnnamedTextureInstances?: boolean;
  dedupeNamedParts?: boolean;
  nestedTimelineFrame?: NestedTimelineFrameMode;
  timelineScale?: number;
  frameOneDisplayList?: boolean;
  initialFrame?: number;
}

function createAlphaMaskColorFilter(): ColorMatrixFilter {
  const filter = new ColorMatrixFilter();
  filter.matrix = [0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
  return filter;
}

let alphaMaskColorFilter: ColorMatrixFilter | null = null;

function getAlphaMaskColorFilter(): ColorMatrixFilter {
  alphaMaskColorFilter ??= createAlphaMaskColorFilter();
  return alphaMaskColorFilter;
}

function writeElementPivotMatrix(out: Matrix, el: GafElementSerialized): Matrix {
  const pivot = elementPivotMatrix(el);
  return out.set(pivot.a, pivot.b, pivot.c, pivot.d, pivot.tx, pivot.ty);
}

function writeInstanceMatrix(out: Matrix, m: GafFrameInstanceSerialized['matrix']): Matrix {
  return out.set(m.a, m.b, m.c, m.d, m.tx, m.ty);
}

function composeWorldMatrixInto(out: Matrix, instance: Matrix, pivot: Matrix): Matrix {
  out.copyFrom(pivot);
  out.prepend(instance);
  return out;
}

export function applyMatrixToDisplayObject(target: Container, m: Matrix): void {
  const tf = target.transform as typeof target.transform & { setFromMatrix?: (matrix: Matrix) => void };
  if (tf.setFromMatrix) {
    tf.setFromMatrix(m);
  } else {
    target.position.set(m.tx, m.ty);
    target.rotation = Math.atan2(m.b, m.a);
    target.scale.set(Math.hypot(m.a, m.b), Math.hypot(m.c, m.d));
  }
}

export function resolveOwnedSubTextureDestroyOptions(options?: boolean | IDestroyOptions): IDestroyOptions {
  const destroyChildren = options === undefined ? true : typeof options === 'boolean' ? options : Boolean(options.children);
  return options === undefined
    ? { children: true, texture: true, baseTexture: false }
    : typeof options === 'boolean'
      ? { children: options, texture: options, baseTexture: false }
      : {
          ...options,
          texture: destroyChildren ? true : options.texture,
          baseTexture: options.baseTexture ?? false
        };
}

/** Prefer serialized GAF runtime; fall back to single-atlas sprites (CI / missing binaries). */
export function createGafClip(
  failedTextures: Set<string>,
  linkage: string,
  manifest: GafRuntimeManifest | undefined,
  textureUrl: string,
  atlasFallback: readonly GafAtlasFrame[],
  options: CreateGafClipOptions = {}
): GafMovieClip {
  if (manifest) {
    const id = resolveGafTimelineId(manifest, linkage);
    if (id) {
      return new GafMovieClip(failedTextures, {
        kind: 'timeline',
        manifest,
        timelineId: id,
        textureUrl,
        alphaMask: options.alphaMask,
        hiddenNamedParts: options.hiddenNamedParts,
        hideUnnamedTextureInstances: options.hideUnnamedTextureInstances,
        dedupeNamedParts: options.dedupeNamedParts,
        nestedTimelineFrame: options.nestedTimelineFrame,
        timelineScale: options.timelineScale ?? manifest.timelineScale,
        frameOneDisplayList: options.frameOneDisplayList,
        initialFrame: options.initialFrame
      });
    }
  }
  return new GafMovieClip(failedTextures, {
    kind: 'atlas',
    frames: atlasFallback,
    initialFrame: options.initialFrame
  });
}

/**
 * Mirrors TWLibLib GAFMovieClip usage (gotoAndStop / scale / visibility).
 *
 * When `timelines/manifest.json` exposes `actorRuntime`, actor parts route through the
 * `timeline` spec; older manifests only carry `kind: atlas` fallback frames.
 */
export class GafMovieClip extends Container {
  private readonly _failedTextures: Set<string>;
  private readonly _spec: GafMovieClipSpec;

  private _atlasFrames: readonly GafAtlasFrame[] = [];
  private _sprite: Sprite | null = null;

  private _manifest: GafRuntimeManifest | null = null;
  private _timeline: GafTimeline | null = null;
  private _textureUrl = '';
  private _alphaMask = false;
  private _hiddenNamedParts: ReadonlySet<string> = EMPTY_HIDDEN_NAMED_PARTS;
  private _hideUnnamedTextureInstances = false;
  private _dedupeNamedParts = false;
  private _nestedTimelineFrame: NestedTimelineFrameMode = 'current';
  private _timelineScale = 1;
  private _frameOneDisplayList = false;

  private _currentFrame = 1;
  private _activeSequenceRange: GafSequenceSerialized | null = null;
  private _namedChildren = new Map<string, Container>();
  private _reusableTimelineChildren = new Map<string, Container[]>();
  loop = true;

  constructor(failedTextures: Set<string>, spec: GafMovieClipSpec) {
    super();
    this._failedTextures = failedTextures;
    this._spec = spec;
    if (spec.kind === 'atlas') {
      this._atlasFrames = spec.frames;
      if (spec.frames.length > 0) this.gotoAndStop(spec.initialFrame ?? 1);
      return;
    }
    this._manifest = spec.manifest;
    this._textureUrl = spec.textureUrl;
    this._alphaMask = !!spec.alphaMask;
    this._hiddenNamedParts = spec.hiddenNamedParts?.length ? new Set(spec.hiddenNamedParts) : EMPTY_HIDDEN_NAMED_PARTS;
    this._hideUnnamedTextureInstances = !!spec.hideUnnamedTextureInstances;
    this._dedupeNamedParts = !!spec.dedupeNamedParts;
    this._nestedTimelineFrame = spec.nestedTimelineFrame ?? 'current';
    this._timelineScale = spec.timelineScale ?? 1;
    this._frameOneDisplayList = !!spec.frameOneDisplayList;
    this._timeline = spec.manifest.timelinesById[spec.timelineId] ?? null;
    if (!this._timeline) {
      console.warn(`[GafMovieClip] Unknown timeline "${spec.timelineId}"`);
      return;
    }
    if (this._timeline.framesCount > 0) this.gotoAndStop(spec.initialFrame ?? 1);
  }

  get currentFrame(): number {
    return this._currentFrame;
  }

  get frame(): number {
    return this._currentFrame;
  }

  get totalFrames(): number {
    if (this._spec.kind === 'atlas') return this._atlasFrames.length;
    return this._timeline?.framesCount ?? 0;
  }

  gotoAndStop(frame: number | string): void {
    const resolved = this._resolveFrame(frame);
    if (typeof frame === 'string') {
      this._activeSequenceRange = resolved.sequence;
    }
    this._currentFrame = this._clampNumericFrame(resolved.frame);
    if (this._spec.kind === 'atlas') {
      this._renderAtlasFrame();
      return;
    }
    this._renderTimelineFrame();
  }

  gotoAndPlay(frame: number | string): void {
    this.gotoAndStop(frame);
  }

  stop(): void {}

  play(): void {}

  getActiveSequenceRange(): GafSequenceSerialized | null {
    return this._activeSequenceRange;
  }

  getSequenceRange(label: string): GafSequenceSerialized | null {
    return this._timeline?.sequences?.[label] ?? null;
  }

  getNamedChild(name: string): Container | undefined {
    return this._namedChildren.get(name);
  }

  private _clampNumericFrame(frame: number): number {
    const numeric = frame;
    if (!Number.isFinite(numeric) || numeric <= 0) return 1;
    const rounded = Math.round(numeric);
    if (this._spec.kind === 'atlas') {
      if (this._atlasFrames.length === 0) return rounded;
      return Math.max(1, Math.min(this._atlasFrames.length, rounded));
    }
    const fc = this._timeline?.framesCount ?? 0;
    if (fc <= 0) return Math.max(1, rounded);
    return Math.max(1, Math.min(fc, rounded));
  }

  private _resolveFrame(frame: number | string): { frame: number; sequence: GafSequenceSerialized | null } {
    if (typeof frame !== 'string') return { frame, sequence: null };
    const sequence = this._timeline?.sequences?.[frame];
    if (sequence) return { frame: sequence.startFrame, sequence };
    return { frame: Number(frame), sequence: null };
  }

  private _nestedFrameForChild(): number {
    if (this._nestedTimelineFrame === 'first') return 1;
    if (this._nestedTimelineFrame === 'sequence-relative' && this._activeSequenceRange) {
      return this._currentFrame - this._activeSequenceRange.startFrame + 1;
    }
    return this._currentFrame;
  }

  override destroy(options?: boolean | IDestroyOptions): void {
    const resolved = resolveOwnedSubTextureDestroyOptions(options);
    this._clearNamedChildProps();
    this._reusableTimelineChildren.clear();
    this._sprite = null;
    super.destroy(resolved);
  }

  private _destroyLayerChildren(): void {
    this._clearNamedChildProps();
    this._reusableTimelineChildren.clear();
    while (this.children.length > 0) {
      const child = this.removeChild(this.children[0]);
      if (!child.destroyed) {
        child.destroy({ children: true, texture: true, baseTexture: false });
      }
    }
    this._sprite = null;
  }

  private _clearNamedChildProps(): void {
    const self = this as unknown as Record<string, unknown>;
    for (const prop of this._namedChildren.keys()) {
      delete self[prop];
    }
    this._namedChildren.clear();
  }

  private _assignNamedChild(objectId: string, child: Container): void {
    const name = this._timeline?.namedParts?.[objectId];
    if (!name) return;
    child.name = name;
    (this as unknown as Record<string, Container>)[name] = child;
    this._namedChildren.set(name, child);
  }

  private _isHiddenNamedPart(objectId: string): boolean {
    const name = this._timeline?.namedParts?.[objectId];
    return !!name && this._hiddenNamedParts.has(name);
  }

  private _isUnnamedTextureInstance(objectId: string): boolean {
    return !this._timeline?.namedParts?.[objectId];
  }

  private _namedPartName(objectId: string): string | null {
    return this._timeline?.namedParts?.[objectId] ?? null;
  }

  private _renderAtlasFrame(): void {
    if (this._sprite) {
      this.removeChild(this._sprite);
      if (!this._sprite.destroyed) {
        this._sprite.destroy({ children: false, texture: true, baseTexture: false });
      }
      this._sprite = null;
    }

    const atlas = this._atlasFrames[this._currentFrame - 1];
    if (!atlas) return;
    if (this._failedTextures.has(atlas.texture)) return;

    const baseTexture = Texture.from(atlas.texture).baseTexture;
    const texture = new Texture(baseTexture, new Rectangle(atlas.x, atlas.y, atlas.width, atlas.height));
    const sprite = new Sprite(texture);
    applyGafAtlasToSprite(sprite, atlas);
    this.addChild(sprite);
    this._sprite = sprite;
  }

  private _takeReusableChild(previousReusable: Map<string, Container[]>, key: string): Container | undefined {
    const bucket = previousReusable.get(key);
    if (!bucket || bucket.length === 0) return undefined;
    while (bucket.length > 0) {
      const candidate = bucket.shift();
      if (candidate && !candidate.destroyed) return candidate;
    }
    return undefined;
  }

  private _recordReusableChild(nextReusable: Map<string, Container[]>, key: string, child: Container): void {
    const bucket = nextReusable.get(key);
    if (bucket) bucket.push(child);
    else nextReusable.set(key, [child]);
  }

  private _renderTextureInstance(
    manifest: GafRuntimeManifest,
    inst: ReturnType<typeof gafFrameInstances>[number],
    regionId: string,
    previousReusable: Map<string, Container[]>,
    nextReusable: Map<string, Container[]>
  ): void {
    if (this._hideUnnamedTextureInstances && this._isUnnamedTextureInstance(inst.objectId)) return;
    const el = manifest.elements[regionId];
    if (!el || this._failedTextures.has(this._textureUrl)) return;

    const reuseKey = `${inst.objectId}\0${TYPE_TEXTURE}\0${regionId}`;
    const existing = this._takeReusableChild(previousReusable, reuseKey);
    const sprite = existing instanceof Sprite ? existing : makeTextureSprite(this._textureUrl, el);
    if (!sprite) return;
    sprite.alpha = clamp01(inst.alpha, 1);
    if (this._alphaMask) {
      sprite.filters = [getAlphaMaskColorFilter()];
    }

    writeInstanceMatrix(scratchInstMatrix, inst.matrix);
    if (this._timelineScale !== 1) {
      scratchInstMatrix.tx *= this._timelineScale;
      scratchInstMatrix.ty *= this._timelineScale;
    }
    writeElementPivotMatrix(scratchPivotMatrix, el);
    composeWorldMatrixInto(scratchWorldMatrix, scratchInstMatrix, scratchPivotMatrix);
    applyMatrixToDisplayObject(sprite, scratchWorldMatrix);
    this.addChild(sprite);
    this._assignNamedChild(inst.objectId, sprite);
    this._recordReusableChild(nextReusable, reuseKey, sprite);
  }

  private _renderNestedTimelineInstance(
    manifest: GafRuntimeManifest,
    inst: ReturnType<typeof gafFrameInstances>[number],
    nestedId: string,
    nestedFrame: number,
    previousReusable: Map<string, Container[]>,
    nextReusable: Map<string, Container[]>
  ): void {
    if (!manifest.timelinesById[nestedId]) return;

    const reuseKey = `${inst.objectId}\0${TYPE_TIMELINE}\0${nestedId}`;
    const existing = this._takeReusableChild(previousReusable, reuseKey);
    let nested: GafMovieClip;
    if (existing instanceof GafMovieClip) {
      nested = existing;
      nested.gotoAndStop(nestedFrame);
    } else {
      nested = new GafMovieClip(this._failedTextures, {
        kind: 'timeline',
        manifest,
        timelineId: nestedId,
        textureUrl: this._textureUrl,
        alphaMask: this._alphaMask,
        hiddenNamedParts: this._hiddenNamedParts.size ? [...this._hiddenNamedParts] : undefined,
        hideUnnamedTextureInstances: this._hideUnnamedTextureInstances,
        dedupeNamedParts: this._dedupeNamedParts,
        nestedTimelineFrame: this._nestedTimelineFrame,
        timelineScale: this._timelineScale,
        initialFrame: nestedFrame
      });
    }
    nested.alpha = clamp01(inst.alpha, 1);
    applyMatrixToDisplayObject(nested, writeInstanceMatrix(scratchInstMatrix, inst.matrix));
    this.addChild(nested);
    this._assignNamedChild(inst.objectId, nested);
    this._recordReusableChild(nextReusable, reuseKey, nested);
  }

  private _destroyStaleReusableChildren(previousReusable: Map<string, Container[]>): void {
    for (const bucket of previousReusable.values()) {
      for (const stale of bucket) {
        if (stale.parent === this) {
          this.removeChild(stale);
        }
        if (!stale.destroyed) {
          stale.destroy({ children: true, texture: true, baseTexture: false });
        }
      }
    }
  }

  private _renderTimelineFrame(): void {
    const tl = this._timeline;
    const manifest = this._manifest;
    if (!tl || !manifest) {
      this._destroyLayerChildren();
      return;
    }

    if (this._frameOneDisplayList && this._currentFrame === 1) {
      this._destroyLayerChildren();
      this._renderResolvedFrameOne(manifest, tl.id);
      return;
    }

    const previousReusable = this._reusableTimelineChildren;
    const nextReusable = new Map<string, Container[]>();
    this._reusableTimelineChildren = nextReusable;
    this._clearNamedChildProps();

    if (previousReusable.size === 0 && this.children.length > 0) {
      this._destroyLayerChildren();
      this._reusableTimelineChildren = nextReusable;
    }

    const key = String(this._currentFrame);
    const insts = timelineRenderOrder(gafFrameInstances(manifest, tl, key));
    const renderedNamedParts = this._dedupeNamedParts ? new Set<string>() : null;
    const nestedFrame = this._nestedFrameForChild();

    for (const inst of insts) {
      const ao = tl.animationObjects[inst.objectId];
      if (!ao || ao.mask || this._isHiddenNamedPart(inst.objectId)) continue;
      const namedPartName = renderedNamedParts ? this._namedPartName(inst.objectId) : null;
      if (renderedNamedParts && namedPartName) {
        if (renderedNamedParts.has(namedPartName)) continue;
        renderedNamedParts.add(namedPartName);
      }

      if (ao.type === TYPE_TEXTURE) {
        this._renderTextureInstance(manifest, inst, ao.regionId, previousReusable, nextReusable);
      } else if (ao.type === TYPE_TIMELINE) {
        this._renderNestedTimelineInstance(manifest, inst, ao.regionId, nestedFrame, previousReusable, nextReusable);
      }
    }

    this._destroyStaleReusableChildren(previousReusable);
  }

  private _renderResolvedFrameOne(manifest: GafRuntimeManifest, timelineId: string): void {
    drawGafFrameOne(this, this._failedTextures, manifest, timelineId, this._timelineScale, this._textureUrl, this._alphaMask);
  }
}

// Draw flattened frame-one sprites into an existing parent. Each clip still owns
// its sprites and subtextures; sharing decoded geometry does not share disposal.
export function drawGafFrameOne(
  target: Container,
  failedTextures: Set<string>,
  manifest: GafRuntimeManifest,
  timelineId: string,
  timelineScale: number,
  textureUrl: string,
  alphaMask = false
): void {
  if (failedTextures.has(textureUrl)) return;
  const items = resolveGafFrameOneGeometry(manifest, timelineId, timelineScale);

  for (const item of items) {
    const element = manifest.elements[item.elementId];
    if (!element) continue;
    const sprite = makeTextureSprite(textureUrl, element);
    if (!sprite) continue;
    sprite.alpha = item.alpha;
    if (alphaMask) sprite.filters = [getAlphaMaskColorFilter()];
    scratchWorldMatrix.set(item.matrix.a, item.matrix.b, item.matrix.c, item.matrix.d, item.matrix.tx, item.matrix.ty);
    applyMatrixToDisplayObject(sprite, scratchWorldMatrix);
    target.addChild(sprite);
  }
}

function makeTextureSprite(textureUrl: string, el: GafElementSerialized): Sprite | null {
  try {
    const baseTexture = Texture.from(textureUrl).baseTexture;
    const tex = new Texture(baseTexture, new Rectangle(el.region.x, el.region.y, el.region.width, el.region.height));
    const sprite = new Sprite(tex);
    sprite.anchor.set(0, 0);
    return sprite;
  } catch {
    return null;
  }
}
