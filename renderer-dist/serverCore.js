import express from 'express';
import { existsSync } from 'node:fs';
import path from 'node:path';
export const DEFAULT_BODY_LIMIT = '25mb';
export const MAX_RENDER_DIMENSION = 4096;
export const MAX_BATCH_ITEMS = 500;
export const MAX_ABLATION_MODES = 32;
export const DEFAULT_MAX_QUEUE_DEPTH = 32;
export const RENDERER_NAME = 'role-editor-react-rebuild';
export const RENDERER_VERSION = 'v1';
export const RENDERER_BACKEND = 'node-express-playwright-chromium';
export class QueueFullError extends Error {
    status = 503;
    constructor(message = 'Renderer queue is full. Please retry later.') {
        super(message);
        this.name = 'QueueFullError';
    }
}
export function createTaskQueue(maxPending = DEFAULT_MAX_QUEUE_DEPTH) {
    let chain = Promise.resolve();
    let pending = 0;
    return {
        enqueue(task) {
            if (pending >= maxPending) {
                return Promise.reject(new QueueFullError());
            }
            pending += 1;
            const run = async () => {
                try {
                    return await task.run();
                }
                finally {
                    pending = Math.max(0, pending - 1);
                }
            };
            const next = chain.then(run);
            // Keep only the completion signal, never the last batch of PNG payloads.
            chain = next.then(() => undefined, () => undefined);
            return next;
        }
    };
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function isObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function requireObject(value, label) {
    if (!isObject(value))
        throw new Error(`${label} must be an object.`);
    return value;
}
function numberOrDefault(value, fallback) {
    const numeric = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
    if (!Number.isFinite(numeric) || numeric <= 0)
        return fallback;
    return Math.min(MAX_RENDER_DIMENSION, Math.max(1, Math.round(numeric)));
}
export function validateRenderRoleRequest(body) {
    const request = requireObject(body, 'Request body');
    if (!Object.prototype.hasOwnProperty.call(request, 'payload'))
        throw new Error('payload is required.');
    return {
        ...request,
        width: numberOrDefault(request.width, 128),
        height: numberOrDefault(request.height, numberOrDefault(request.width, 128)),
        background: request.background ?? 'transparent'
    };
}
export function validateBatchRequest(body) {
    const request = requireObject(body, 'Request body');
    if (!Array.isArray(request.items))
        throw new Error('items must be an array.');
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
const VALID_SCORE_METRICS = new Set([
    'full_role_rgba_mse_alpha_weighted',
    'full_role_alpha_iou',
    'full_role_alpha_mae',
    'foreground_crop_rgb_l1',
    'bbox_center_error',
    'bbox_size_error',
    'fake_part_score'
]);
export function validateScoreRequest(body) {
    const request = requireObject(body, 'Request body');
    if (typeof request.targetPngBase64 !== 'string' || !request.targetPngBase64) {
        throw new Error('targetPngBase64 is required.');
    }
    if (!Object.prototype.hasOwnProperty.call(request, 'candidate'))
        throw new Error('candidate is required.');
    if (!Array.isArray(request.metrics))
        throw new Error('metrics must be an array.');
    if (request.metrics.length > MAX_SCORE_METRICS) {
        throw new Error(`metrics cannot exceed ${MAX_SCORE_METRICS} items.`);
    }
    const seenMetrics = new Set();
    const metrics = [];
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
export function validateAblationRequest(body) {
    const request = requireObject(body, 'Request body');
    if (!Object.prototype.hasOwnProperty.call(request, 'payload'))
        throw new Error('payload is required.');
    if (!Array.isArray(request.modes))
        throw new Error('modes must be an array.');
    if (request.modes.length > MAX_ABLATION_MODES) {
        throw new Error(`modes cannot exceed ${MAX_ABLATION_MODES} items.`);
    }
    const modes = request.modes.map((mode, index) => {
        if (typeof mode !== 'string' || !mode.trim() || FORBIDDEN_MODE_KEYS.has(mode)) {
            throw new Error(`modes[${index}] must be a valid mode name.`);
        }
        return mode;
    });
    return {
        ...request,
        modes,
        width: numberOrDefault(request.width, 128),
        height: numberOrDefault(request.height, numberOrDefault(request.width, 128)),
        background: request.background ?? 'transparent'
    };
}
export async function healthPayload(renderer, commit) {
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
function sendError(response, status, error) {
    if (response.headersSent || response.writableEnded || response.destroyed)
        return;
    response.status(status).json({ ok: false, error: errorMessage(error) });
}
async function handleJson(response, queue, action) {
    try {
        const result = await queue.enqueue({
            run: async () => {
                if (response.destroyed || response.writableEnded)
                    return undefined;
                return action();
            }
        });
        if (response.headersSent || response.writableEnded || response.destroyed)
            return;
        response.json(result);
    }
    catch (error) {
        const status = error instanceof QueueFullError ? error.status : 500;
        sendError(response, status, error);
    }
}
export function createRendererApp(options) {
    const { renderer, commit, bodyLimit = DEFAULT_BODY_LIMIT, staticDir } = options;
    const queue = options.queue ?? createTaskQueue();
    const app = express();
    app.use(express.json({ limit: bodyLimit }));
    app.get('/health', (_request, response) => {
        void handleJson(response, queue, () => healthPayload(renderer, commit));
    });
    app.post('/render-role', (request, response) => {
        let payload;
        try {
            payload = validateRenderRoleRequest(request.body);
        }
        catch (error) {
            sendError(response, 400, error);
            return;
        }
        void handleJson(response, queue, () => renderer.call('renderRole', payload));
    });
    app.post('/render-role-batch', (request, response) => {
        let payload;
        try {
            payload = validateBatchRequest(request.body);
        }
        catch (error) {
            sendError(response, 400, error);
            return;
        }
        void handleJson(response, queue, () => renderer.call('renderRoleBatch', payload));
    });
    app.post('/score-role', (request, response) => {
        let payload;
        try {
            payload = validateScoreRequest(request.body);
        }
        catch (error) {
            sendError(response, 400, error);
            return;
        }
        void handleJson(response, queue, () => renderer.call('scoreRole', payload));
    });
    app.post('/render-ablation', (request, response) => {
        let payload;
        try {
            payload = validateAblationRequest(request.body);
        }
        catch (error) {
            sendError(response, 400, error);
            return;
        }
        void handleJson(response, queue, () => renderer.call('renderAblation', payload));
    });
    if (staticDir && existsSync(staticDir)) {
        app.use(express.static(staticDir));
        const rendererPage = path.join(staticDir, 'batch-render.html');
        if (existsSync(rendererPage)) {
            app.get('/batch-render', (request, response, next) => {
                if (request.path !== '/batch-render')
                    return next();
                response.sendFile(rendererPage);
            });
        }
        app.get(/.*/, (_request, response) => {
            response.sendFile(path.join(staticDir, 'index.html'));
        });
    }
    app.use((error, _request, response, next) => {
        if (!error)
            return next();
        const status = typeof error.status === 'number'
            ? error.status
            : typeof error.statusCode === 'number'
                ? error.statusCode
                : 400;
        sendError(response, status >= 400 && status < 600 ? status : 400, error);
    });
    return app;
}
