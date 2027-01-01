import { Application, Texture } from 'pixi.js';
import { type MutableRefObject, useEffect } from 'react';
import { getDevTestHooks } from '../../lib/dev/testHooks';
import { stageRendererResolution } from '../../lib/stage/characterStageHelpers';
import type { StageSceneState } from './types';

interface StageRender {
  frame: number;
  beforeRender?: Set<() => void>;
}
const pendingStageRenders = new WeakMap<Application, StageRender>();

export function cancelStageRender(app: Application | null | undefined): void {
  if (!app) return;
  const pending = pendingStageRenders.get(app);
  if (pending) {
    cancelAnimationFrame(pending.frame);
    pendingStageRenders.delete(app);
  }
}

export function isPixiAppUsable(app: Application | null | undefined): app is Application {
  return Boolean(app && app.stage && !app.stage.destroyed && app.renderer);
}

/**
 * Coalesce multiple scene/selection/transform updates within the same frame
 * into a single imperative Pixi render, avoiding idle 60fps ticker burn.
 */
export function requestStageRender(app: Application | null | undefined, beforeRender?: () => void): void {
  if (!isPixiAppUsable(app)) return;
  const existing = pendingStageRenders.get(app);
  if (existing) {
    if (beforeRender) {
      if (!existing.beforeRender) existing.beforeRender = new Set();
      existing.beforeRender.add(beforeRender);
    }
    return;
  }
  const pending: StageRender = { frame: 0, beforeRender: beforeRender ? new Set([beforeRender]) : undefined };
  pending.frame = requestAnimationFrame(() => {
    pendingStageRenders.delete(app);
    if (isPixiAppUsable(app)) {
      if (pending.beforeRender) for (const callback of pending.beforeRender) callback();
      if (import.meta.env.DEV) getDevTestHooks()?.onStageRender?.();
      app.render();
    }
  });
  pendingStageRenders.set(app, pending);
}

export function ensureRenderWhenTexturesLoad(app: Application | null | undefined, urls: readonly string[], onTextureLoaded?: () => void): () => void {
  if (!isPixiAppUsable(app) || !urls.length) return () => {};
  const cleanups: Array<() => void> = [];
  for (const url of new Set(urls)) {
    if (!url) continue;
    const baseTexture = Texture.from(url).baseTexture;
    if (import.meta.env.DEV) getDevTestHooks()?.onStageTextureObserved?.(url, baseTexture);
    if (baseTexture.valid) continue;
    let fired = false;
    const onReady = () => {
      if (fired) return;
      fired = true;
      baseTexture.off('loaded', onReady);
      baseTexture.off('update', onReady);
      onTextureLoaded?.();
      requestStageRender(app);
    };
    baseTexture.once('loaded', onReady);
    baseTexture.once('update', onReady);
    cleanups.push(() => {
      fired = true;
      baseTexture.off('loaded', onReady);
      baseTexture.off('update', onReady);
    });
  }
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

export function usePixiApplicationLifecycle({
  hostRef,
  appRef,
  sceneRef,
  stageTeardownRef,
  cancelDeferredStageSync
}: {
  hostRef: MutableRefObject<HTMLDivElement | null>;
  appRef: MutableRefObject<Application | null>;
  sceneRef: MutableRefObject<StageSceneState | null>;
  stageTeardownRef: MutableRefObject<(() => void) | null>;
  cancelDeferredStageSync(): void;
}): void {
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const app = new Application({
      antialias: true,
      autoStart: false,
      backgroundAlpha: 0,
      width: Math.max(1, host.clientWidth),
      height: Math.max(1, host.clientHeight),
      resolution: stageRendererResolution(window.devicePixelRatio || 1),
      autoDensity: true
    });
    appRef.current = app;

    const canvas = app.view as HTMLCanvasElement;
    canvas.style.display = 'block';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    host.appendChild(canvas);

    let resizeRafId = 0;
    let lastWidth = 0;
    let lastHeight = 0;
    const resizeRenderer = () => {
      resizeRafId = 0;
      const width = Math.max(1, host.clientWidth);
      const height = Math.max(1, host.clientHeight);
      if (width === lastWidth && height === lastHeight) return;
      lastWidth = width;
      lastHeight = height;
      app.renderer.resize(width, height);
      app.stage.hitArea = app.screen;
      app.render();
    };
    const scheduleRendererResize = () => {
      if (!resizeRafId) resizeRafId = requestAnimationFrame(resizeRenderer);
    };

    resizeRenderer();
    const resizeObserver = new ResizeObserver(scheduleRendererResize);
    resizeObserver.observe(host);

    return () => {
      resizeObserver.disconnect();
      if (resizeRafId) cancelAnimationFrame(resizeRafId);
      cancelStageRender(app);
      cancelDeferredStageSync();
      stageTeardownRef.current?.();
      stageTeardownRef.current = null;
      sceneRef.current = null;
      if (appRef.current === app) {
        appRef.current = null;
      }
      if (isPixiAppUsable(app)) {
        app.destroy(true, { children: true, texture: false });
      }
    };
  }, [appRef, cancelDeferredStageSync, hostRef, sceneRef, stageTeardownRef]);
}
