import { Application, Assets, Container, Graphics, Sprite } from 'pixi.js';
import { HEAD_LAYER_ID } from '../../constants/layers';
import type { BodyPartTab, RoleDocument } from '../../types/role';
import { layerIdsForRole } from '../editor/layerOrdering';
import { DEFAULT_ACTOR_BODY_ANIMATION_LABEL } from '../runtime/actorBodyAnimation';
import type { ActorClip } from '../runtime/actorClip';
import { collectAtlasTextureUrlsForRole, partitionAtlasTextureUrls } from '../runtime/atlasTextureAvailability';
import { prepareWeaponAtlasForAnimation, recordWeaponAtlasResult } from '../runtime/weaponAtlasAvailability';
import { normalizeImportedRole } from '../serialization/roleSerializationImport';
import { ACTOR_BODY_SCALE, buildActorClipForRole as buildBaseActorClipForRole, prepareDisguiseRoot as prepareBaseDisguiseRoot } from './actorVisuals';
import { addContainerChildrenChunked, quarterTurnRotationRadians } from './characterStageHelpers';
import { createDecorationVisual } from './decorationVisual';
import { scanAlphaCoverage } from './renderMetrics';

export type RenderBackground = 'transparent' | string;
export type RenderPart = BodyPartTab;

export interface FullRoleRenderDebugOptions {
  hideParts?: RenderPart[];
  hideDecorations?: boolean;
  hideHeadLayer?: boolean;
  onlyDecorations?: boolean;
  onlyHead?: boolean;
}

export interface FullRoleRenderOptions {
  imageSize?: number;
  width?: number;
  height?: number;
  background?: RenderBackground;
  debug?: FullRoleRenderDebugOptions;
  includeImageData?: boolean;
  bodyAnimationLabel?: string;
  facingQuarterTurns?: number;
  stageScale?: number;
}

export interface FullRoleRenderResult {
  dataUrl: string;
  imageData?: ImageData;
  width: number;
  height: number;
  alphaPixels: number;
  nonTransparentBounds: { minX: number; minY: number; maxX: number; maxY: number } | null;
  warnings: string[];
  missingTextureCount: number;
}

interface NormalizedRenderOptions {
  width: number;
  height: number;
  background: RenderBackground;
  debug: Required<FullRoleRenderDebugOptions>;
  includeImageData: boolean;
  bodyAnimationLabel: string;
  facingQuarterTurns: number;
  stageScale: number;
}

interface BackgroundSpec {
  color: number;
  alpha: number;
}

function waitForNextFrame(): Promise<void> {
  return new Promise(resolve => requestAnimationFrame(() => resolve()));
}

export function normalizeRenderDimensions(options: FullRoleRenderOptions = {}): { width: number; height: number } {
  const fallbackSize = Math.max(1, Math.round(options.imageSize ?? 256));
  return {
    width: Math.max(1, Math.round(options.width ?? fallbackSize)),
    height: Math.max(1, Math.round(options.height ?? options.width ?? fallbackSize))
  };
}

export function normalizeRenderOptions(renderOptions: FullRoleRenderOptions = {}): NormalizedRenderOptions {
  const { width, height } = normalizeRenderDimensions(renderOptions);
  return {
    width,
    height,
    background: renderOptions.background ?? 'transparent',
    debug: {
      hideParts: renderOptions.debug?.hideParts ?? [],
      hideDecorations: renderOptions.debug?.hideDecorations ?? false,
      hideHeadLayer: renderOptions.debug?.hideHeadLayer ?? false,
      onlyDecorations: renderOptions.debug?.onlyDecorations ?? false,
      onlyHead: renderOptions.debug?.onlyHead ?? false
    },
    includeImageData: renderOptions.includeImageData ?? false,
    bodyAnimationLabel: renderOptions.bodyAnimationLabel ?? DEFAULT_ACTOR_BODY_ANIMATION_LABEL,
    facingQuarterTurns: Math.round(renderOptions.facingQuarterTurns ?? 0),
    stageScale: Number.isFinite(renderOptions.stageScale) ? Math.max(0.01, renderOptions.stageScale ?? 1) : 1
  };
}

function parseBackground(background: RenderBackground): BackgroundSpec {
  if (background === 'transparent') return { color: 0x000000, alpha: 0 };
  const trimmed = String(background).trim();
  const hex = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed.startsWith('0x') ? trimmed.slice(2) : trimmed;
  if (/^[0-9a-f]{3}$/i.test(hex)) {
    const r = hex[0] + hex[0];
    const g = hex[1] + hex[1];
    const b = hex[2] + hex[2];
    return { color: Number.parseInt(`${r}${g}${b}`, 16), alpha: 1 };
  }
  if (/^[0-9a-f]{6}$/i.test(hex)) return { color: Number.parseInt(hex, 16), alpha: 1 };
  return { color: 0x000000, alpha: 0 };
}

function applyDebugActorVisibility(actorClip: ActorClip, debug: Required<FullRoleRenderDebugOptions>): ActorClip {
  if (debug.hideParts.includes('foot') || debug.onlyHead || debug.onlyDecorations) {
    actorClip.rightFoot.clip.visible = false;
    actorClip.leftFoot.clip.visible = false;
  }
  if (debug.hideParts.includes('hand') || debug.onlyHead || debug.onlyDecorations) {
    actorClip.rightHand.clip.visible = false;
    actorClip.leftHand.clip.visible = false;
  }
  if (debug.hideParts.includes('cape') || debug.onlyHead || debug.onlyDecorations) {
    actorClip.capeClip.clip.visible = false;
  }
  if (debug.hideParts.includes('head') || debug.onlyDecorations) {
    actorClip.headClip.clip.visible = false;
  }
  if (debug.onlyDecorations || debug.onlyHead) {
    hideRenderableLeaves(actorClip.body);
  }
  return actorClip;
}

function hideRenderableLeaves(container: Container): void {
  for (const child of container.children) {
    if (child instanceof Sprite || child instanceof Graphics) {
      child.visible = false;
    }
    if (child instanceof Container) {
      hideRenderableLeaves(child);
    }
  }
}

export function addRoleDisplay(app: Application, role: RoleDocument, failedTextures: Set<string>, options: NormalizedRenderOptions): Container {
  const actorStage = new Container();
  actorStage.position.set(options.width / 2, options.height / 2);
  actorStage.scale.set(options.stageScale);
  actorStage.rotation = quarterTurnRotationRadians(options.facingQuarterTurns);
  app.stage.addChild(actorStage);

  const actorClipRoot = new Container();
  actorClipRoot.scale.set(ACTOR_BODY_SCALE);
  actorStage.addChild(actorClipRoot);

  const actorClip = applyDebugActorVisibility(buildBaseActorClipForRole(role, failedTextures, options.bodyAnimationLabel), options.debug);
  actorClipRoot.addChild(actorClip);

  const { disguiseRoot, headLayerClip } = prepareBaseDisguiseRoot(role, failedTextures);
  headLayerClip.visible = headLayerClip.visible && !options.debug.hideHeadLayer && !options.debug.hideParts.includes('head') && !options.debug.onlyDecorations;
  actorClip.headClip.setDisguise(disguiseRoot);

  const topFirstChildren: Container[] = [];
  const hideDecorations = options.debug.hideDecorations || options.debug.onlyHead;
  const decosById = new Map<string, typeof role.decorations>();
  if (!hideDecorations) {
    for (const deco of role.decorations) {
      const bucket = decosById.get(deco.id);
      if (bucket) bucket.push(deco);
      else decosById.set(deco.id, [deco]);
    }
  }
  for (const id of layerIdsForRole(role)) {
    if (id === HEAD_LAYER_ID) {
      topFirstChildren.push(headLayerClip);
      continue;
    }
    if (hideDecorations) continue;
    const deco = decosById.get(id)?.shift();
    if (!deco) continue;
    const visual = createDecorationVisual(deco, failedTextures);
    if (visual) topFirstChildren.push(visual);
  }
  topFirstChildren.reverse();
  addContainerChildrenChunked(disguiseRoot, topFirstChildren);
  return actorStage;
}

function readCanvasImageData(canvas: HTMLCanvasElement): ImageData | null {
  const copy = document.createElement('canvas');
  copy.width = canvas.width;
  copy.height = canvas.height;
  try {
    const context = copy.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(canvas, 0, 0);
    return context.getImageData(0, 0, canvas.width, canvas.height);
  } finally {
    copy.width = 0;
    copy.height = 0;
  }
}

function alphaStats(canvas: HTMLCanvasElement, imageData?: ImageData | null): Pick<FullRoleRenderResult, 'alphaPixels' | 'nonTransparentBounds'> {
  const data = (imageData ?? readCanvasImageData(canvas))?.data;
  if (!data) return { alphaPixels: 0, nonTransparentBounds: null };
  return scanAlphaCoverage({ width: canvas.width, height: canvas.height, data });
}

interface RoleCaptureInput {
  role: RoleDocument;
  warnings: string[];
  urls: string[];
}

function describeRoleForCapture(rawRole: unknown): RoleCaptureInput {
  const { role, warnings } = normalizeImportedRole(rawRole);
  return { role, warnings, urls: collectAtlasTextureUrlsForRole(role) };
}

async function prepareRoleAssets({ urls }: RoleCaptureInput, bodyAnimationLabel: string): Promise<Set<string>> {
  const weaponAtlas = prepareWeaponAtlasForAnimation(bodyAnimationLabel);
  const { failed } = await partitionAtlasTextureUrls(urls);
  const okUrls = [...new Set(urls.filter(url => url && !failed.has(url)))];
  if (okUrls.length) {
    await Assets.load(okUrls);
  }
  if (weaponAtlas) recordWeaponAtlasResult(failed, await weaponAtlas);
  return failed;
}

interface RenderedRoleCanvas {
  canvas: HTMLCanvasElement;
  warnings: string[];
  missingTextureCount: number;
}

function createOffscreenRoleApp(options: NormalizedRenderOptions): Application {
  const background = parseBackground(options.background);
  return new Application({
    antialias: true,
    autoStart: false,
    background: background.color,
    backgroundAlpha: background.alpha,
    width: options.width,
    height: options.height,
    resolution: 1,
    autoDensity: false,
    preserveDrawingBuffer: true
  });
}

async function withOffscreenRoleApp<T>(
  describeRole: () => RoleCaptureInput,
  options: NormalizedRenderOptions,
  run: (ctx: { app: Application; actorStage: Container; canvas: HTMLCanvasElement; warnings: string[]; missingTextureCount: number }) => Promise<T> | T
): Promise<T> {
  const input = describeRole();
  const failedTextures = await prepareRoleAssets(input, options.bodyAnimationLabel);
  const app = createOffscreenRoleApp(options);

  try {
    const actorStage = addRoleDisplay(app, input.role, failedTextures, options);
    app.renderer.render(app.stage);
    await waitForNextFrame();
    return await run({
      app,
      actorStage,
      canvas: app.view as HTMLCanvasElement,
      warnings: input.warnings,
      missingTextureCount: failedTextures.size
    });
  } finally {
    app.destroy(true, { children: true, texture: false });
  }
}

async function withRenderedRoleCanvas<T>(
  describeRole: () => RoleCaptureInput,
  options: NormalizedRenderOptions,
  capture: (rendered: RenderedRoleCanvas) => T
): Promise<T> {
  return withOffscreenRoleApp(describeRole, options, ({ app, canvas, warnings, missingTextureCount }) => {
    app.renderer.render(app.stage);
    return capture({ canvas, warnings, missingTextureCount });
  });
}

export interface RenderedDirectionFrame {
  canvas: HTMLCanvasElement;
  imageData: ImageData | null;
  facingQuarterTurns: number;
  width: number;
  height: number;
  nonTransparentBounds: FullRoleRenderResult['nonTransparentBounds'];
}

/**
 * Render one or more quarter-turn angles using a single offscreen Pixi
 * Application and a single asset/display preparation pass. The callback runs
 * synchronously for each rendered frame while the WebGL canvas is valid.
 */
export async function renderRoleDirectionsWithSingleApp(
  rawRole: unknown,
  renderOptions: FullRoleRenderOptions & {
    directions: readonly number[];
    computeAlphaBounds?: boolean;
  },
  onFrame: (frame: RenderedDirectionFrame) => void | Promise<void>
): Promise<void> {
  const { directions, computeAlphaBounds = false, ...baseOptions } = renderOptions;
  if (!directions.length) return;
  const options = normalizeRenderOptions({ ...baseOptions, facingQuarterTurns: directions[0] });

  await withOffscreenRoleApp(
    () => describeRoleForCapture(rawRole),
    options,
    async ({ app, actorStage, canvas }) => {
      for (const dir of directions) {
        actorStage.rotation = quarterTurnRotationRadians(Math.round(dir));
        app.renderer.render(app.stage);
        const imageData = computeAlphaBounds ? readCanvasImageData(canvas) : null;
        const nonTransparentBounds = computeAlphaBounds ? alphaStats(canvas, imageData).nonTransparentBounds : null;
        await onFrame({
          canvas,
          imageData,
          facingQuarterTurns: dir,
          width: canvas.width,
          height: canvas.height,
          nonTransparentBounds
        });
      }
    }
  );
}

export async function renderFullRoleToDataUrl(rawRole: unknown, renderOptions: FullRoleRenderOptions = {}): Promise<FullRoleRenderResult> {
  const options = normalizeRenderOptions(renderOptions);
  return withRenderedRoleCanvas(
    () => describeRoleForCapture(rawRole),
    options,
    ({ canvas, warnings, missingTextureCount }) => {
      const imageData = readCanvasImageData(canvas);
      const stats = alphaStats(canvas, imageData);
      return {
        dataUrl: canvas.toDataURL('image/png'),
        imageData: options.includeImageData ? (imageData ?? undefined) : undefined,
        width: canvas.width,
        height: canvas.height,
        alphaPixels: stats.alphaPixels,
        nonTransparentBounds: stats.nonTransparentBounds,
        warnings,
        missingTextureCount
      };
    }
  );
}

export interface RoleThumbnailCapture {
  imageData: ImageData | null;
  width: number;
  height: number;
  nonTransparentBounds: FullRoleRenderResult['nonTransparentBounds'];
  encodeSourcePng(): string;
}

/** Finish capture synchronously while the underlying WebGL canvas is alive.
 * On the normal cropped path, the encoder for the discarded source is never called.
 */
export async function captureRoleThumbnail<T>(rawRole: unknown, capture: (rendered: RoleThumbnailCapture) => T): Promise<T> {
  const options = normalizeRenderOptions({ imageSize: 256, background: 'transparent' });
  return withRenderedRoleCanvas(
    () => describeRoleForCapture(rawRole),
    options,
    ({ canvas }) => {
      const imageData = readCanvasImageData(canvas);
      return capture({
        imageData,
        width: canvas.width,
        height: canvas.height,
        nonTransparentBounds: alphaStats(canvas, imageData).nonTransparentBounds,
        encodeSourcePng: () => canvas.toDataURL('image/png')
      });
    }
  );
}

type BatchCaptureMode = 'png' | 'pixels' | 'both';

export type FullRoleBatchCapture = Omit<FullRoleRenderResult, 'alphaPixels' | 'nonTransparentBounds'>;

/**
 * Internal batch endpoints either return a PNG or score raw pixels. Use the
 * identical render lifecycle but omit captures/statistics no caller consumes.
 */
export async function captureFullRoleForBatch(rawRole: unknown, renderOptions: FullRoleRenderOptions, mode: BatchCaptureMode): Promise<FullRoleBatchCapture> {
  return captureDescribedRoleForBatch(() => describeRoleForCapture(rawRole), renderOptions, mode);
}

/** Reuse static role inputs only. Each capture prepares textures and owns
 * its own Pixi app, including the existing retry behavior of missing atlases.
 */
export function createBatchRoleCapture(rawRole: unknown): BatchRoleCapture {
  let input: RoleCaptureInput | undefined;
  return (options, mode) => captureDescribedRoleForBatch(() => (input ??= describeRoleForCapture(rawRole)), options, mode);
}

type BatchRoleCapture = (options: FullRoleRenderOptions, mode: BatchCaptureMode) => Promise<FullRoleBatchCapture>;

async function captureDescribedRoleForBatch(
  describeRole: () => RoleCaptureInput,
  renderOptions: FullRoleRenderOptions,
  mode: BatchCaptureMode
): Promise<FullRoleBatchCapture> {
  const options = normalizeRenderOptions(renderOptions);
  return withRenderedRoleCanvas(describeRole, options, ({ canvas, warnings, missingTextureCount }) => {
    const imageData = mode === 'png' ? undefined : (readCanvasImageData(canvas) ?? undefined);
    return {
      dataUrl: mode === 'pixels' ? '' : canvas.toDataURL('image/png'),
      imageData,
      width: canvas.width,
      height: canvas.height,
      warnings,
      missingTextureCount
    };
  });
}
