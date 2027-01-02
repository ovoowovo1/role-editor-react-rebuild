import { Application, Assets } from 'pixi.js';
import { actorAtlasFrames, gafSources } from '../../data/gafManifest';
import type { PartOption } from '../../types/role';
import { shouldUseActorPartRuntimePreview } from './actorPartPreviewPolicy';
import { type CreateGafClipOptions, createGafClip } from './gafMovieClip';
import { actorRuntimeManifest } from './gafRuntimeManifest';

const previewCache = new Map<string, Promise<string | null>>();
const PREVIEW_PADDING = 3;
const MAX_PREVIEW_CANVAS_SIZE = 180;
const SHARED_APP_IDLE_MS = 2_000;

let sharedPreviewApp: Application | null = null;
let sharedPreviewIdleTimer: ReturnType<typeof setTimeout> | null = null;
let renderQueue: Promise<void> = Promise.resolve();

function destroySharedPreviewApp(): void {
  if (sharedPreviewIdleTimer) {
    clearTimeout(sharedPreviewIdleTimer);
    sharedPreviewIdleTimer = null;
  }
  if (sharedPreviewApp) {
    try {
      sharedPreviewApp.destroy(true, { children: true, texture: false });
    } catch {
      // Ignore WebGL teardown errors on a lost context.
    }
    sharedPreviewApp = null;
  }
}

function scheduleSharedAppDispose(): void {
  if (!sharedPreviewApp) return;
  if (sharedPreviewIdleTimer) clearTimeout(sharedPreviewIdleTimer);
  sharedPreviewIdleTimer = setTimeout(() => {
    sharedPreviewIdleTimer = null;
    destroySharedPreviewApp();
  }, SHARED_APP_IDLE_MS);
}

function isSharedAppUsable(app: Application | null): app is Application {
  if (!app?.stage || app.stage.destroyed || !app.renderer) return false;
  const gl = (app.renderer as { gl?: WebGLRenderingContext }).gl;
  if (gl && typeof gl.isContextLost === 'function' && gl.isContextLost()) return false;
  return true;
}

function acquireSharedPreviewApp(width: number, height: number): Application {
  if (sharedPreviewIdleTimer) {
    clearTimeout(sharedPreviewIdleTimer);
    sharedPreviewIdleTimer = null;
  }
  if (!isSharedAppUsable(sharedPreviewApp)) {
    destroySharedPreviewApp();
    sharedPreviewApp = new Application({
      width,
      height,
      backgroundAlpha: 0,
      antialias: true,
      autoStart: false,
      resolution: 1,
      autoDensity: false,
      preserveDrawingBuffer: true
    });
  } else {
    sharedPreviewApp.renderer.resize(width, height);
  }
  return sharedPreviewApp;
}

function enqueuePreviewRender<T>(task: () => Promise<T>): Promise<T> {
  const next = renderQueue.then(task);
  renderQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function cacheKey(option: PartOption): string {
  return `${option.actorLibrary}:${option.frame}`;
}

function safeDimension(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  return Math.max(1, Math.ceil(value));
}

function actorPreviewClipOptions(frame: number, category: PartOption['category']): CreateGafClipOptions {
  return {
    initialFrame: frame,
    ...(category === 'cape' ? { nestedTimelineFrame: 'first' as const } : {})
  };
}

async function renderActorPartPreview(option: PartOption): Promise<string | null> {
  if (!shouldUseActorPartRuntimePreview(option)) return null;
  const { actorLibrary, frame } = option;
  if (!actorLibrary || frame === undefined) return null;

  try {
    await Assets.load(gafSources.actorTexture);
  } catch {
    return null;
  }

  return enqueuePreviewRender(async () => {
    const failedTextures = new Set<string>();
    const clip = createGafClip(
      failedTextures,
      actorLibrary,
      actorRuntimeManifest,
      gafSources.actorTexture,
      actorAtlasFrames[actorLibrary] ?? [],
      actorPreviewClipOptions(frame, option.category)
    );

    let app: Application | null = null;
    try {
      const bounds = clip.getLocalBounds();
      const contentWidth = safeDimension(bounds.width);
      const contentHeight = safeDimension(bounds.height);
      const fitScale = Math.min(MAX_PREVIEW_CANVAS_SIZE / contentWidth, MAX_PREVIEW_CANVAS_SIZE / contentHeight, 1);
      const width = safeDimension(contentWidth * fitScale + PREVIEW_PADDING * 2);
      const height = safeDimension(contentHeight * fitScale + PREVIEW_PADDING * 2);

      app = acquireSharedPreviewApp(width, height);
      clip.position.set(-bounds.x * fitScale + PREVIEW_PADDING, -bounds.y * fitScale + PREVIEW_PADDING);
      clip.scale.set(fitScale);
      app.stage.addChild(clip);
      app.renderer.render(app.stage);
      if (!isSharedAppUsable(app)) {
        destroySharedPreviewApp();
        app = null;
        return null;
      }
      return (app.view as HTMLCanvasElement).toDataURL('image/png');
    } catch {
      destroySharedPreviewApp();
      app = null;
      return null;
    } finally {
      if (app?.stage && !app.stage.destroyed && clip.parent === app.stage) {
        app.stage.removeChild(clip);
      }
      if (!clip.destroyed) {
        clip.destroy({ children: true });
      }
      if (sharedPreviewApp) {
        scheduleSharedAppDispose();
      }
    }
  });
}

export function loadActorPartPreview(option: PartOption): Promise<string | null> | null {
  if (!shouldUseActorPartRuntimePreview(option)) return null;
  const key = cacheKey(option);
  const cached = previewCache.get(key);
  if (cached) return cached;
  const promise = renderActorPartPreview(option).then(
    result => {
      if (result === null && previewCache.get(key) === promise) {
        previewCache.delete(key);
      }
      return result;
    },
    () => {
      if (previewCache.get(key) === promise) {
        previewCache.delete(key);
      }
      return null;
    }
  );
  previewCache.set(key, promise);
  return promise;
}
