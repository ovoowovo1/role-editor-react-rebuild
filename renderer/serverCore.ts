import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  type EvaluateMethod,
  errorMessage,
  MAX_RENDER_DIMENSION,
  RENDERER_NAME,
  RENDERER_VERSION,
  type RendererInfo,
  VALID_SCORE_METRICS as SCORE_METRIC_NAMES
} from './protocol.js';

export { type EvaluateMethod, errorMessage, MAX_RENDER_DIMENSION, RENDERER_NAME, RENDERER_VERSION, type RendererInfo };

export const DEFAULT_BODY_LIMIT = '25mb';
export const MAX_BATCH_ITEMS = 500;
export const MAX_ABLATION_MODES = 32;
export const DEFAULT_MAX_QUEUE_DEPTH = 32;
export const RENDERER_BACKEND = 'node-express-playwright-chromium';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

export function assertRendererAuthConfig(host: string, authToken: string | undefined): void {
  if (!isLoopbackHost(host) && !authToken?.trim()) {
    throw new Error(`Refusing to bind renderer to non-loopback host "${host}" without RENDERER_AUTH_TOKEN. Set RENDERER_AUTH_TOKEN or bind to 127.0.0.1.`);
  }
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const provided = match[1].trim();
  if (!provided) return false;
  return timingSafeEqual(sha256Digest(provided), sha256Digest(expectedToken));
}

export interface RendererClient {
  call(method: 'getRendererInfo'): Promise<RendererInfo>;
  call(method: EvaluateMethod, payload?: unknown): Promise<unknown>;
}

export interface QueuedTask<T> {
  run(): Promise<T>;
}

export interface TaskQueue {
  enqueue<T>(task: QueuedTask<T>): Promise<T>;
}

export class QueueFullError extends Error {
  readonly status = 503;
  constructor(message = 'Renderer queue is full. Please retry later.') {
    super(message);
    this.name = 'QueueFullError';
  }
}

export function createTaskQueue(maxPending = DEFAULT_MAX_QUEUE_DEPTH): TaskQueue {
  let chain: Promise<void> = Promise.resolve();
  let pending = 0;

  return {
    enqueue<T>(task: QueuedTask<T>): Promise<T> {
      if (pending >= maxPending) {
        return Promise.reject(new QueueFullError());
      }
      pending += 1;
      const run = async (): Promise<T> => {
        try {
          return await task.run();
        } finally {
          pending = Math.max(0, pending - 1);
        }
      };
      const next = chain.then(run);
      // Keep only the completion signal, never the last batch of PNG payloads.
      chain = next.then(
        () => undefined,
        () => undefined
      );
      return next;
    }
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (!isObject(value)) throw new Error(`${label} must be an object.`);
  return value;
}

function numberOrDefault(value: unknown, fallback: number): number {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.min(MAX_RENDER_DIMENSION, Math.max(1, Math.round(numeric)));
}

export function validateRenderRoleRequest(body: unknown): Record<string, unknown> {
  const request = requireObject(body, 'Request body');
  if (!Object.hasOwn(request, 'payload')) throw new Error('payload is required.');
  const width = numberOrDefault(request.width, 128);
  return {
    ...request,
    width,
    height: numberOrDefault(request.height, width),
    background: request.background ?? 'transparent'
  };
}

export function validateBatchRequest(body: unknown): Record<string, unknown> {
  const request = requireObject(body, 'Request body');
  if (!Array.isArray(request.items)) throw new Error('items must be an array.');
  if (request.items.length > MAX_BATCH_ITEMS) {
    throw new Error(`items cannot exceed ${MAX_BATCH_ITEMS} entries.`);
  }
  const width = numberOrDefault(request.width, 128);
  const height = numberOrDefault(request.height, width);
  const items = request.items.map((item, index) => {
    const entry = requireObject(item, `items[${index}]`);
    const itemWidth = entry.width !== undefined ? numberOrDefault(entry.width, width) : undefined;
    const itemHeight = entry.height !== undefined ? numberOrDefault(entry.height, itemWidth ?? height) : undefined;
    return {
      ...entry,
      ...(itemWidth !== undefined ? { width: itemWidth } : {}),
      ...(itemHeight !== undefined ? { height: itemHeight } : {})
    };
  });
  return {
    ...request,
    items,
    width,
    height,
    background: request.background ?? 'transparent'
  };
}

const FORBIDDEN_MODE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SCORE_METRICS = 32;
const VALID_SCORE_METRICS = new Set<string>(SCORE_METRIC_NAMES);

export function validateScoreRequest(body: unknown): Record<string, unknown> {
  const request = requireObject(body, 'Request body');
  if (typeof request.targetPngBase64 !== 'string' || !request.targetPngBase64) {
    throw new Error('targetPngBase64 is required.');
  }
  if (!Object.hasOwn(request, 'candidate')) throw new Error('candidate is required.');
  if (!Array.isArray(request.metrics)) throw new Error('metrics must be an array.');
  if (request.metrics.length > MAX_SCORE_METRICS) {
    throw new Error(`metrics cannot exceed ${MAX_SCORE_METRICS} items.`);
  }
  const seenMetrics = new Set<string>();
  const metrics: string[] = [];
  for (let index = 0; index < request.metrics.length; index += 1) {
    const metric = request.metrics[index];
    if (typeof metric !== 'string' || !VALID_SCORE_METRICS.has(metric)) {
      throw new Error(`metrics[${index}] must be a supported metric name.`);
    }
    if (!seenMetrics.has(metric)) {
      seenMetrics.add(metric);
      metrics.push(metric);
    }
  }
  const width = request.width !== undefined ? numberOrDefault(request.width, 128) : undefined;
  const height = request.height !== undefined ? numberOrDefault(request.height, width ?? 128) : undefined;
  return {
    ...request,
    metrics,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    background: request.background ?? 'transparent'
  };
}

export function validateAblationRequest(body: unknown): Record<string, unknown> {
  const request = requireObject(body, 'Request body');
  if (!Object.hasOwn(request, 'payload')) throw new Error('payload is required.');
  if (!Array.isArray(request.modes)) throw new Error('modes must be an array.');
  if (request.modes.length > MAX_ABLATION_MODES) {
    throw new Error(`modes cannot exceed ${MAX_ABLATION_MODES} items.`);
  }
  const modes = request.modes.map((mode, index) => {
    if (typeof mode !== 'string' || !mode.trim() || FORBIDDEN_MODE_KEYS.has(mode)) {
      throw new Error(`modes[${index}] must be a valid mode name.`);
    }
    return mode;
  });
  const width = numberOrDefault(request.width, 128);
  return {
    ...request,
    modes,
    width,
    height: numberOrDefault(request.height, width),
    background: request.background ?? 'transparent'
  };
}

export async function healthPayload(renderer: RendererClient, commit: string): Promise<Record<string, unknown>> {
  const info = await renderer.call('getRendererInfo');
  return {
    ok: true,
    renderer: RENDERER_NAME,
    commit,
    pixiReady: info.pixiReady,
    assetsReady: info.assetsReady,
    version: RENDERER_VERSION,
    rendererBackend: RENDERER_BACKEND,
    roleEditorCommit: commit,
    assetManifestHash: info.assetManifestHash,
    canvasSize: info.canvasSize,
    renderMode: info.renderMode
  };
}

function sendError(response: Response, status: number, error: unknown): void {
  if (response.headersSent || response.writableEnded || response.destroyed) return;
  response.status(status).json({ ok: false, error: errorMessage(error) });
}

const SKIPPED = Symbol('skipped');

async function handleJson<T>(response: Response, queue: TaskQueue, action: () => Promise<T>): Promise<void> {
  try {
    const result = await queue.enqueue<T | typeof SKIPPED>({
      run: async (): Promise<T | typeof SKIPPED> => {
        if (response.destroyed || response.writableEnded) return SKIPPED;
        return action();
      }
    });
    if (result === SKIPPED || response.headersSent || response.writableEnded || response.destroyed) return;
    response.json(result);
  } catch (error) {
    const status = error instanceof QueueFullError ? error.status : 500;
    sendError(response, status, error);
  }
}

export interface CreateRendererAppOptions {
  renderer: RendererClient;
  commit: string;
  bodyLimit?: string;
  queue?: TaskQueue;
  staticDir?: string;
  authToken?: string;
}

export function createRendererApp(options: CreateRendererAppOptions): express.Express {
  const { renderer, commit, bodyLimit = DEFAULT_BODY_LIMIT, staticDir } = options;
  const authToken = options.authToken?.trim() || undefined;
  const queue = options.queue ?? createTaskQueue();
  const app = express();
  app.use(express.json({ limit: bodyLimit }));

  const requireAuth = (request: Request, response: Response, next: NextFunction): void => {
    if (!authToken) {
      next();
      return;
    }
    if (!verifyBearerToken(request.header('authorization'), authToken)) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      sendError(response, 401, 'Unauthorized');
      return;
    }
    next();
  };

  const registerPostRoute = (routePath: string, method: EvaluateMethod, validate: (body: unknown) => Record<string, unknown>): void => {
    app.post(routePath, requireAuth, (request: Request, response: Response) => {
      let payload: Record<string, unknown>;
      try {
        payload = validate(request.body);
      } catch (error) {
        sendError(response, 400, error);
        return;
      }
      void handleJson(response, queue, () => renderer.call(method, payload));
    });
  };

  app.get('/health', (request, response) => {
    if (authToken && !verifyBearerToken(request.header('authorization'), authToken)) {
      response.status(200).json({ ok: true, commit });
      return;
    }
    void handleJson(response, queue, () => healthPayload(renderer, commit));
  });

  registerPostRoute('/render-role', 'renderRole', validateRenderRoleRequest);
  registerPostRoute('/render-role-batch', 'renderRoleBatch', validateBatchRequest);
  registerPostRoute('/score-role', 'scoreRole', validateScoreRequest);
  registerPostRoute('/render-ablation', 'renderAblation', validateAblationRequest);

  if (staticDir && existsSync(staticDir)) {
    app.use(express.static(staticDir));
    const rendererPage = path.join(staticDir, 'batch-render.html');
    if (existsSync(rendererPage)) {
      app.get('/batch-render', (request, response, next) => {
        if (request.path !== '/batch-render') return next();
        response.sendFile(rendererPage);
      });
    }
    app.get(/.*/, (_request, response) => {
      response.sendFile(path.join(staticDir, 'index.html'));
    });
  }

  app.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
    if (!error) return next();
    const status =
      typeof (error as { status?: unknown }).status === 'number'
        ? (error as { status: number }).status
        : typeof (error as { statusCode?: unknown }).statusCode === 'number'
          ? (error as { statusCode: number }).statusCode
          : 400;
    sendError(response, status >= 400 && status < 600 ? status : 400, error);
  });

  return app;
}
