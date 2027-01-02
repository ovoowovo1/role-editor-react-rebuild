import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, chromium, type Page } from 'playwright';
import type { TwroleBrowserRenderer } from './protocol.js';
import {
  assertRendererAuthConfig,
  createRendererApp,
  createTaskQueue,
  DEFAULT_BODY_LIMIT,
  DEFAULT_MAX_QUEUE_DEPTH,
  type EvaluateMethod,
  errorMessage
} from './serverCore.js';

type RendererWindow = Window & {
  __TWROLE_RENDER_TO_DATA_URL__?: TwroleBrowserRenderer;
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const distDir = path.join(repoRoot, 'dist');

const HOST = process.env.RENDERER_HOST ?? '127.0.0.1';
const rawPort = Number(process.env.RENDERER_PORT ?? process.env.PORT ?? 9321);
const PORT = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 9321;
const BODY_LIMIT = process.env.RENDERER_BODY_LIMIT ?? DEFAULT_BODY_LIMIT;
const AUTH_TOKEN = process.env.RENDERER_AUTH_TOKEN?.trim() || undefined;
const MAX_QUEUE_DEPTH = Math.max(1, Number(process.env.RENDERER_MAX_QUEUE_DEPTH ?? DEFAULT_MAX_QUEUE_DEPTH) || DEFAULT_MAX_QUEUE_DEPTH);
const EVALUATE_TIMEOUT_MS = Math.max(5_000, Number(process.env.RENDERER_EVALUATE_TIMEOUT_MS ?? 120_000) || 120_000);

assertRendererAuthConfig(HOST, AUTH_TOKEN);

function getCommit(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return process.env.RENDERER_COMMIT ?? 'unknown';
  }
}

function defaultAppUrl(): string {
  const appHost = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST;
  const formattedHost = appHost.includes(':') && !appHost.startsWith('[') ? `[${appHost}]` : appHost;
  return process.env.RENDERER_APP_URL ?? `http://${formattedHost}:${PORT}/batch-render`;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms.`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

class BrowserRenderer {
  private browser: Browser | null = null;
  private launchingBrowser: Browser | null = null;
  private page: Page | null = null;
  private booting: Promise<Page> | null = null;
  private closed = false;

  async getPage(): Promise<Page> {
    if (this.closed) throw new Error('Browser renderer is shutting down.');
    if (this.page && !this.page.isClosed()) return this.page;
    if (this.booting) return this.booting;
    this.booting = this.boot();
    try {
      return await this.booting;
    } finally {
      this.booting = null;
    }
  }

  async restart(): Promise<Page> {
    await this.closeBrowserOnly();
    return this.getPage();
  }

  private async closeBrowserOnly(): Promise<void> {
    const launching = this.launchingBrowser;
    if (launching) {
      this.launchingBrowser = null;
      await launching.close().catch(() => undefined);
    }
    if (this.booting) {
      await this.booting.catch(() => undefined);
    }
    const browser = this.browser;
    this.page = null;
    this.browser = null;
    if (browser) {
      await browser.close().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.closeBrowserOnly();
  }

  async call<T>(method: EvaluateMethod, payload?: unknown, retry = true): Promise<T> {
    let outcome: { ok: true; value: T } | { ok: false; message: string; retryable: boolean };
    try {
      const page = await this.getPage();
      outcome = await withTimeout(
        page.evaluate(
          async ({ methodName, arg }) => {
            const renderer = (window as RendererWindow).__TWROLE_RENDER_TO_DATA_URL__;
            if (!renderer?.ready) {
              return { ok: false as const, message: 'Browser renderer is not ready.', retryable: true };
            }
            const fn = renderer[methodName];
            if (typeof fn !== 'function') {
              return {
                ok: false as const,
                message: `Renderer method ${methodName} is not available.`,
                retryable: false
              };
            }
            try {
              const value = await (fn as (value?: unknown) => unknown)(arg);
              return { ok: true as const, value };
            } catch (error) {
              return {
                ok: false as const,
                message: error instanceof Error ? error.message : String(error),
                retryable: false
              };
            }
          },
          { methodName: method, arg: payload }
        ) as Promise<{ ok: true; value: T } | { ok: false; message: string; retryable: boolean }>,
        EVALUATE_TIMEOUT_MS,
        `Renderer method ${method}`
      );
    } catch (error) {
      if (this.closed) throw error;
      if (!retry) {
        await this.closeBrowserOnly();
        throw error;
      }
      await this.restart();
      return this.call<T>(method, payload, false);
    }
    if (!outcome.ok) {
      if (outcome.retryable && retry && !this.closed) {
        await this.restart();
        return this.call<T>(method, payload, false);
      }
      throw new Error(outcome.message);
    }
    return outcome.value;
  }

  private async boot(): Promise<Page> {
    const browser = await chromium.launch({
      headless: true,
      args: ['--disable-dev-shm-usage']
    });
    if (this.closed) {
      await browser.close().catch(() => undefined);
      throw new Error('Browser renderer was closed during startup.');
    }
    this.launchingBrowser = browser;
    try {
      const page = await browser.newPage({
        viewport: { width: 512, height: 512 },
        deviceScaleFactor: 1
      });
      page.on('close', () => {
        if (this.page === page) this.page = null;
      });
      browser.on('disconnected', () => {
        if (this.browser === browser) {
          this.browser = null;
          this.page = null;
        }
      });

      await page.goto(defaultAppUrl(), { waitUntil: 'domcontentloaded', timeout: 60_000 });
      await page.waitForFunction(
        () => (window as RendererWindow).__TWROLE_RENDER_TO_DATA_URL__?.ready === true || document.body.dataset.twroleBatchRenderer === 'error',
        null,
        { timeout: 60_000 }
      );
      const bootError = await page.evaluate(() =>
        document.body.dataset.twroleBatchRenderer === 'error' ? document.body.textContent || 'Batch renderer initialization failed.' : null
      );
      if (bootError) {
        throw new Error(bootError);
      }
      if (this.closed) {
        await browser.close().catch(() => undefined);
        throw new Error('Browser renderer was closed during startup.');
      }
      this.browser = browser;
      this.page = page;
      return page;
    } catch (error) {
      await browser.close().catch(() => undefined);
      throw error;
    } finally {
      if (this.launchingBrowser === browser) this.launchingBrowser = null;
    }
  }
}

const renderer = new BrowserRenderer();
const app = createRendererApp({
  renderer,
  commit: getCommit(),
  bodyLimit: BODY_LIMIT,
  queue: createTaskQueue(MAX_QUEUE_DEPTH),
  staticDir: distDir,
  authToken: AUTH_TOKEN
});

const server = app.listen(PORT, HOST, () => {
  console.log(`Renderer service listening on http://${HOST}:${PORT}`);
  console.log(`Renderer app URL: ${defaultAppUrl()}`);
  void renderer.getPage().catch(error => {
    console.error(`Renderer boot failed: ${errorMessage(error)}`);
  });
});

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceExit = setTimeout(() => process.exit(0), 5_000);
  forceExit.unref();
  // Close Chromium before server.close so its keep-alive socket does not block HTTP shutdown.
  void renderer.close().finally(() => {
    server.close(() => {
      clearTimeout(forceExit);
      process.exit(0);
    });
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
