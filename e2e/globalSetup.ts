import { execFileSync } from 'node:child_process';
import { createServer, type ViteDevServer } from 'vite';
import { type CollabTestServerHandle, startCollabTestServer } from './collabTestServer';

const COLLAB_PORT = Number(process.env.COLLAB_TEST_PORT ?? 8787);
const VITE_HOST = process.env.PLAYWRIGHT_VITE_HOST ?? '127.0.0.1';
const VITE_PORT = Number(process.env.PLAYWRIGHT_VITE_PORT ?? 5174);

async function isReachable(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return response.ok || response.status < 500;
  } catch {
    return false;
  }
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const reuseExisting = !process.env.CI;
  let collabServer: CollabTestServerHandle | null = null;
  let viteServer: ViteDevServer | null = null;

  if (!reuseExisting || !(await isReachable(`http://127.0.0.1:${COLLAB_PORT}/__test__/health`))) {
    collabServer = await startCollabTestServer(COLLAB_PORT);
  }

  if (!reuseExisting || !(await isReachable(`http://${VITE_HOST}:${VITE_PORT}/`))) {
    process.env.PLAYWRIGHT_VITE = '1';
    execFileSync(process.execPath, ['scripts/generateGafManifest.mjs'], { stdio: 'inherit' });
    viteServer = await createServer({
      server: {
        host: VITE_HOST,
        port: VITE_PORT,
        strictPort: true,
        watch: null
      }
    });
    await viteServer.listen();
  }

  return async () => {
    await Promise.allSettled([viteServer?.close(), collabServer?.close()]);
  };
}
