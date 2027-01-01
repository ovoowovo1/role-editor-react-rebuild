import { Assets } from 'pixi.js';
import {
  captureFullRoleForBatch,
  createBatchRoleCapture,
  renderFullRoleToDataUrl,
  type FullRoleBatchCapture,
  type FullRoleRenderOptions,
  type FullRoleRenderResult
} from './lib/stage/fullRoleRenderer';
import {
  computeRenderMetrics,
  compositeScore,
  contributionFromAblations,
  imageDeltaMagnitude,
  stripPngDataUrlPrefix,
  type MetricMap,
  type PartContribution,
  type RenderMetricName
} from './lib/stage/renderMetrics';
import { defaultGafAssetManifest, gafSources } from './mock/gafManifest';
import {
  errorMessage,
  MAX_RENDER_DIMENSION,
  RENDERER_BROWSER_MODE,
  RENDERER_NAME,
  RENDERER_VERSION,
  type RenderMode,
  type RendererInfo,
  type TwroleBrowserRenderer as SharedBrowserRenderer
} from '../renderer/protocol';

interface RenderRoleRequest {
  payload: unknown;
  width?: number;
  height?: number;
  background?: FullRoleRenderOptions['background'];
  debug?: FullRoleRenderOptions['debug'];
}

interface RenderRoleResponse {
  ok: boolean;
  pngBase64: string;
  width: number;
  height: number;
  renderMs: number;
  warnings?: string[];
  missingTextureCount?: number;
}

interface RenderBatchRequest {
  items: Array<{ id: string; payload: unknown; width?: number; height?: number }>;
  width?: number;
  height?: number;
  background?: FullRoleRenderOptions['background'];
  debug?: FullRoleRenderOptions['debug'];
}

type RenderBatchItemResponse =
  { id: string; ok: true; pngBase64: string; width: number; height: number; renderMs: number } | { id: string; ok: false; error: string };

interface RenderBatchResponse {
  ok: boolean;
  items: RenderBatchItemResponse[];
}

interface ScoreRoleRequest {
  targetPngBase64: string;
  candidate: unknown;
  metrics: RenderMetricName[];
  width?: number;
  height?: number;
  background?: FullRoleRenderOptions['background'];
  debug?: FullRoleRenderOptions['debug'];
}

interface ScoreRoleResponse {
  ok: true;
  score: number;
  metrics: MetricMap;
  renderMs: number;
}

interface RenderAblationRequest {
  payload: unknown;
  modes: RenderMode[];
  width?: number;
  height?: number;
  background?: FullRoleRenderOptions['background'];
}

interface RenderAblationResponse {
  ok: true;
  renders: Record<string, string>;
  partContribution: PartContribution;
}

type TwroleBrowserRenderer = SharedBrowserRenderer<
  FullRoleRenderOptions,
  FullRoleRenderResult,
  RenderRoleRequest,
  RenderRoleResponse,
  RenderBatchRequest,
  RenderBatchResponse,
  ScoreRoleRequest,
  ScoreRoleResponse,
  RenderAblationRequest,
  RenderAblationResponse
>;

declare global {
  interface Window {
    __TWROLE_RENDER_TO_DATA_URL__?: TwroleBrowserRenderer;
    twroleBatchRenderer?: {
      ready: boolean;
      render(role: unknown, options?: FullRoleRenderOptions): Promise<FullRoleRenderResult>;
    };
  }
}

let assetsReady = false;
let lastCanvasSize = { width: 256, height: 256 };

function elapsedSince(start: number): number {
  return Math.round((performance.now() - start) * 10) / 10;
}

function rendererOptions(request: {
  width?: number;
  height?: number;
  background?: FullRoleRenderOptions['background'];
  debug?: FullRoleRenderOptions['debug'];
}): FullRoleRenderOptions {
  return {
    width: request.width,
    height: request.height,
    background: request.background ?? 'transparent',
    debug: request.debug
  };
}

async function renderRole(request: RenderRoleRequest): Promise<RenderRoleResponse> {
  const start = performance.now();
  const rendered = await captureFullRoleForBatch(request.payload, rendererOptions(request), 'png');
  lastCanvasSize = { width: rendered.width, height: rendered.height };
  return {
    ok: true,
    pngBase64: stripPngDataUrlPrefix(rendered.dataUrl),
    width: rendered.width,
    height: rendered.height,
    renderMs: elapsedSince(start),
    warnings: rendered.warnings,
    missingTextureCount: rendered.missingTextureCount
  };
}

async function renderRoleBatch(request: RenderBatchRequest): Promise<RenderBatchResponse> {
  const items: RenderBatchItemResponse[] = [];
  for (const item of request.items ?? []) {
    try {
      const rendered = await renderRole({
        payload: item.payload,
        width: item.width ?? request.width,
        height: item.height ?? request.height,
        background: request.background,
        debug: request.debug
      });
      items.push({
        id: item.id,
        ok: true,
        pngBase64: rendered.pngBase64,
        width: rendered.width,
        height: rendered.height,
        renderMs: rendered.renderMs
      });
    } catch (error) {
      items.push({ id: item.id, ok: false, error: errorMessage(error) });
    }
  }
  return { ok: items.every(item => item.ok), items };
}

async function decodePngBase64ToImageData(base64: string): Promise<ImageData> {
  const image = new Image();
  image.decoding = 'async';
  image.src = `data:image/png;base64,${stripPngDataUrlPrefix(base64)}`;
  await image.decode();

  if (
    !Number.isFinite(image.naturalWidth) ||
    !Number.isFinite(image.naturalHeight) ||
    image.naturalWidth <= 0 ||
    image.naturalHeight <= 0 ||
    image.naturalWidth > MAX_RENDER_DIMENSION ||
    image.naturalHeight > MAX_RENDER_DIMENSION
  ) {
    throw new Error(`Target PNG dimensions (${image.naturalWidth}x${image.naturalHeight}) must be between 1 and ${MAX_RENDER_DIMENSION}.`);
  }

  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  try {
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Could not create 2D context for target PNG.');
    context.drawImage(image, 0, 0);
    return context.getImageData(0, 0, canvas.width, canvas.height);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function ablationOptions(mode: RenderMode): FullRoleRenderOptions['debug'] {
  if (mode === 'without_head') return { hideParts: ['head'], hideHeadLayer: true };
  if (mode === 'without_hand') return { hideParts: ['hand'] };
  if (mode === 'without_foot') return { hideParts: ['foot'] };
  if (mode === 'without_cape') return { hideParts: ['cape'] };
  if (mode === 'without_decorations') return { hideDecorations: true };
  if (mode === 'without_head_layer') return { hideHeadLayer: true };
  if (mode === 'only_decorations') return { onlyDecorations: true };
  if (mode === 'only_head') return { onlyHead: true };
  return {};
}

function mergedDebug(base: FullRoleRenderOptions['debug'] | undefined, override: FullRoleRenderOptions['debug'] | undefined): FullRoleRenderOptions['debug'] {
  return {
    hideParts: [...(base?.hideParts ?? []), ...(override?.hideParts ?? [])],
    hideDecorations: !!base?.hideDecorations || !!override?.hideDecorations,
    hideHeadLayer: !!base?.hideHeadLayer || !!override?.hideHeadLayer,
    onlyDecorations: !!base?.onlyDecorations || !!override?.onlyDecorations,
    onlyHead: !!base?.onlyHead || !!override?.onlyHead
  };
}

async function renderImageData(
  capture: ReturnType<typeof createBatchRoleCapture>,
  options: FullRoleRenderOptions,
  includePng = false
): Promise<FullRoleBatchCapture & { imageData: ImageData }> {
  const rendered = await capture(options, includePng ? 'both' : 'pixels');
  if (!rendered.imageData) throw new Error('Renderer did not return ImageData.');
  return { ...rendered, imageData: rendered.imageData };
}

const PART_ABLATION_MODES: readonly [keyof PartContribution, RenderMode][] = [
  ['head', 'without_head'],
  ['hand', 'without_hand'],
  ['foot', 'without_foot'],
  ['cape', 'without_cape'],
  ['deco', 'without_decorations']
];

async function computePartContribution(
  capture: ReturnType<typeof createBatchRoleCapture>,
  full: ImageData,
  baseOptions: FullRoleRenderOptions,
  cachedByMode?: ReadonlyMap<RenderMode, ImageData>
): Promise<PartContribution> {
  const deltas = {} as Record<keyof PartContribution, number>;
  for (const [part, mode] of PART_ABLATION_MODES) {
    const existing = cachedByMode?.get(mode);
    const imageData =
      existing ??
      (
        await renderImageData(capture, {
          ...baseOptions,
          debug: mergedDebug(baseOptions.debug, ablationOptions(mode))
        })
      ).imageData;
    deltas[part] = imageDeltaMagnitude(full, imageData);
  }
  return contributionFromAblations(deltas);
}

async function scoreRole(request: ScoreRoleRequest): Promise<ScoreRoleResponse> {
  const start = performance.now();
  const target = await decodePngBase64ToImageData(request.targetPngBase64);
  const width = request.width ?? target.width;
  const height = request.height ?? target.height;
  if (width !== target.width || height !== target.height) {
    throw new Error(`Image size mismatch: target ${target.width}x${target.height} vs requested ${width}x${height}`);
  }
  const capture = createBatchRoleCapture(request.candidate);
  const baseOptions = {
    ...rendererOptions({ ...request, width, height }),
    width,
    height
  };
  const candidate = await renderImageData(capture, baseOptions);
  const contribution = request.metrics.includes('fake_part_score') ? await computePartContribution(capture, candidate.imageData, baseOptions) : undefined;

  const metrics = computeRenderMetrics(target, candidate.imageData, request.metrics, contribution);
  return {
    ok: true,
    score: compositeScore(metrics, width, height),
    metrics,
    renderMs: elapsedSince(start)
  };
}

async function renderAblation(request: RenderAblationRequest): Promise<RenderAblationResponse> {
  const modes: RenderMode[] = request.modes?.length ? request.modes : ['full'];
  const baseOptions = rendererOptions(request);
  const capture = createBatchRoleCapture(request.payload);
  const renders: Record<string, string> = {};
  const imageDataByMode = new Map<RenderMode, ImageData>();

  for (const mode of modes) {
    const rendered = await renderImageData(
      capture,
      {
        ...baseOptions,
        debug: mergedDebug(baseOptions.debug, ablationOptions(mode))
      },
      true
    );
    renders[mode] = stripPngDataUrlPrefix(rendered.dataUrl);
    imageDataByMode.set(mode, rendered.imageData);
    lastCanvasSize = { width: rendered.width, height: rendered.height };
  }

  const full = imageDataByMode.get('full') ?? (await renderImageData(capture, baseOptions)).imageData;
  const partContribution = await computePartContribution(capture, full, baseOptions, imageDataByMode);

  return { ok: true, renders, partContribution };
}

function stableHash(value: unknown): string {
  const text = JSON.stringify(value);
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

const assetManifestHash = stableHash(defaultGafAssetManifest);

function getRendererInfo(): RendererInfo {
  return {
    ok: true,
    renderer: RENDERER_NAME,
    version: RENDERER_VERSION,
    pixiReady: true,
    assetsReady,
    assetManifestHash,
    canvasSize: lastCanvasSize,
    renderMode: RENDERER_BROWSER_MODE
  };
}

const browserRenderer: TwroleBrowserRenderer = {
  ready: false,
  render: renderFullRoleToDataUrl,
  renderRole,
  renderRoleBatch,
  scoreRole,
  renderAblation,
  getRendererInfo
};

window.__TWROLE_RENDER_TO_DATA_URL__ = browserRenderer;
window.twroleBatchRenderer = {
  ready: false,
  render: renderFullRoleToDataUrl
};

async function initializeRenderer(): Promise<void> {
  document.body.style.margin = '0';
  document.body.style.background = 'transparent';
  // The optional weapon atlas is loaded by the selected render, not batch boot.
  const textures = [gafSources.actorTexture, gafSources.decorationsTexture].filter(Boolean);
  await Assets.load([...new Set(textures)]);
  assetsReady = true;
  browserRenderer.ready = true;
  if (window.twroleBatchRenderer) window.twroleBatchRenderer.ready = true;
  document.body.dataset.twroleBatchRenderer = 'ready';
  document.body.textContent = 'twrole batch renderer ready';
}

void initializeRenderer().catch(error => {
  document.body.dataset.twroleBatchRenderer = 'error';
  document.body.textContent = `twrole batch renderer failed: ${errorMessage(error)}`;
  throw error;
});
