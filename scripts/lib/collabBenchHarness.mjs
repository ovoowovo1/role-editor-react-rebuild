import { existsSync } from 'node:fs';
import { preview } from 'vite';
import { makeEditorSmokeRole } from '../../e2e/editorSmoke.helpers.ts';

export const DEFAULT_COLLAB_BENCH_API_PORT = 18924;
export const DEFAULT_COLLAB_BENCH_PREVIEW_PORT = 18925;

export function resolveChromeLaunchOptions() {
  const chrome = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  return { executablePath: existsSync(chrome) ? chrome : undefined };
}

export function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

export function readCliArg(argv, flag, fallback) {
  const prefix = `${flag}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === flag && i + 1 < argv.length) return argv[i + 1];
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  return fallback;
}

export function startCollabPreview(
  outDir,
  {
    port = DEFAULT_COLLAB_BENCH_PREVIEW_PORT,
    apiPort = DEFAULT_COLLAB_BENCH_API_PORT,
    logLevel = 'info'
  } = {}
) {
  return preview({
    configFile: false,
    logLevel,
    build: { outDir },
    preview: {
      host: '127.0.0.1',
      port,
      strictPort: true,
      proxy: { '/api/collab': { target: `http://127.0.0.1:${apiPort}`, ws: true } }
    }
  });
}

export function makeBenchCollabRole(count, idOfIndex) {
  const role = makeEditorSmokeRole(1);
  role.decorations = Array.from({ length: count }, (_, i) => ({
    ...role.decorations[0],
    id: idOfIndex(i),
    x: i ? (i % 23 - 11) * 4 : 0,
    y: i ? (i % 17 - 8) * 5 : 0,
    scaleX: i ? 0.3 : 1,
    scaleY: i ? 0.3 : 1
  }));
  role.headLayerIndex = count;
  return role;
}

export async function importRoleAndCreateRoom(hostPage, origin, role, fileName, firstLayerId) {
  await hostPage.goto(origin);
  await hostPage.getByTestId('import-file-input').setInputFiles({
    name: fileName,
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(role))
  });
  const badge = hostPage.getByTestId(`layer-row-${firstLayerId}`).locator('.layer-badge');
  await badge.waitFor();
  await hostPage.getByTestId('collab-open-button').click();
  await hostPage.getByTestId('collab-create-submit').click();
  const url = await hostPage.getByTestId('collab-share-url-input').inputValue();
  await hostPage.keyboard.press('Escape');
  return { url, badge };
}
