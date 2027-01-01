import { buildLayerOrder } from '../src/lib/editor/layerOrdering';
import { expect, type Download, type Locator, type Page, type TestInfo } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ungzip } from 'pako';
import type { DecorationLayer, RoleDocument } from '../src/types/role';

interface LegacyDecoEntry {
  c: string;
  x: number;
  y: number;
  sx: number;
  sy: number;
  r: number;
}

interface LegacyDecoGroup {
  id?: string;
  name?: string;
  visible?: boolean;
  collapsed?: boolean;
  itemIndexes?: number[];
  members?: Array<{ type: 'layer' | 'group'; id: string; itemIndex?: number }>;
}

interface LegacyPayload {
  data: {
    dr?: number;
    cr: {
      head?: { f: number; s: number };
      cape?: { f: number; s: number };
      hand?: { f: number; s: number };
      foot?: { f: number; s: number };
      deco: LegacyDecoEntry[];
    };
  };
  decoGroups?: LegacyDecoGroup[];
}

export interface PageErrorMonitor {
  errors: string[];
}

export function makeEditorSmokeRole(decoCount: number, options: { grouped?: boolean } = {}): RoleDocument {
  const decoCodes = readFixtureDecoCodes(decoCount);
  const decorations: DecorationLayer[] = decoCodes.map((code, index) => ({
    id: `e2e-deco-${index + 1}`,
    code,
    assetId: decoAssetIdFromCode(code),
    name: `E2E Layer ${index + 1}`,
    x: index * 8,
    y: index * -6,
    scaleX: 1,
    scaleY: 1,
    rotation: index * 7,
    visible: true,
    opacity: 1
  }));

  return {
    schemaVersion: 1,
    name: 'E2E Smoke Role',
    camp: 'royal',
    gender: 'male',
    positionRange: 60,
    parts: { head: '1', hand: '1', foot: '1', cape: '1' },
    partFrames: { head: 1, hand: 1, foot: 1, cape: 1 },
    partScales: { head: 1, hand: 1, foot: 1, cape: 1 },
    layerOrder: buildLayerOrder(decorations),
    headLayer: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, visible: true, opacity: 1 },
    decorations,
    groups: options.grouped
      ? [
          {
            id: 'e2e-group-1',
            name: 'E2E Group',
            members: decorations.slice(0, 2).map((deco) => ({ type: 'layer', id: deco.id })),
            visible: true
          }
        ]
      : [],
    updatedAt: '2026-01-01T00:00:00.000Z'
  };
}

function readFixtureDecoCodes(count: number): string[] {
  const manifestPath = path.resolve(process.cwd(), 'src/generated/gafManifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { decorationGafSymbols?: string[] };
  const codes = manifest.decorationGafSymbols ?? [];
  if (codes.length < count) {
    throw new Error(`Need ${count} deco symbols for E2E fixtures, found ${codes.length}.`);
  }
  return codes.slice(0, count);
}

function decoAssetIdFromCode(code: string): string {
  return `deco-${code.replace(/[^a-z0-9_-]/gi, '-')}`;
}

export async function writeRoleFixture(testInfo: TestInfo, name: string, role: RoleDocument): Promise<string> {
  const filePath = testInfo.outputPath(`${name}.json`);
  await mkdir(path.dirname(filePath), { recursive: true });
  // Legacy specs spread the modern fixture before setting headLayerIndex.
  // Omit the inherited order so the importer actually exercises that fallback.
  const fixture = 'headLayerIndex' in role ? { ...role, layerOrder: undefined } : role;
  await writeFile(filePath, JSON.stringify(fixture, null, 2), 'utf8');
  return filePath;
}

export async function writeTextFixture(testInfo: TestInfo, name: string, text: string): Promise<string> {
  const filePath = testInfo.outputPath(name);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, text, 'utf8');
  return filePath;
}

export async function importRoleFile(page: Page, filePath: string, expectedDecoCount?: number): Promise<void> {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('import-file-input')).toBeAttached();
  await page.getByTestId('import-file-input').setInputFiles(filePath);
  if (expectedDecoCount != null) {
    await expect
      .poll(async () => visibleLayerIds(page), { timeout: 20_000 })
      .toHaveLength(expectedDecoCount + 1);
    return;
  }
  await expect(page.locator('[data-layer-id]').first()).toBeVisible({ timeout: 20_000 });
}

export function watchPageErrors(page: Page, expectedConsoleError?: (text: string) => boolean): PageErrorMonitor {
  const monitor: PageErrorMonitor = { errors: [] };
  page.on('pageerror', (error) => {
    monitor.errors.push(`pageerror: ${error.message}`);
  });
  page.on('console', (message) => {
    if (message.type() === 'error') {
      const text = message.text();
      const sourceUrl = message.location().url;
      if (!isIgnorableConsoleError(text, sourceUrl) && !expectedConsoleError?.(text)) {
        monitor.errors.push(`console: ${text}`);
      }
    }
  });
  return monitor;
}

function isIgnorableConsoleError(text: string, sourceUrl = ''): boolean {
  const details = `${text} ${sourceUrl}`;
  return (
    details.includes('cloudflareinsights.com') ||
    details.includes('/cdn-cgi/rum') ||
    details.includes('/api/color-block-presets') ||
    details.includes('fonts.googleapis.com') ||
    details.includes('fonts.gstatic.com') ||
    text.includes('Failed to load resource: net::ERR_FAILED') ||
    text.includes('Failed to load resource: net::ERR_CONNECTION_REFUSED') ||
    text.includes('Failed to load resource: the server responded with a status of 502') ||
    text.includes('Access to XMLHttpRequest') && details.includes('cloudflareinsights.com')
  );
}

export function expectNoPageErrors(monitor: PageErrorMonitor): void {
  expect(monitor.errors).toEqual([]);
}

export async function pointerDrag(
  page: Page,
  source: Locator,
  target: Locator,
  targetVerticalRatio = 0.2,
  options: { steps?: number; release?: boolean } = {}
): Promise<void> {
  const sourceBox = await source.boundingBox();
  const targetBox = await target.boundingBox();
  if (!sourceBox || !targetBox) throw new Error('Expected both drag source and target to be visible.');
  const { steps = 6, release = true } = options;
  await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    targetBox.x + targetBox.width / 2,
    targetBox.y + targetBox.height * targetVerticalRatio,
    { steps }
  );
  if (release) {
    await page.mouse.up();
  }
}

export async function saveDownload(download: Download, testInfo: TestInfo, name: string): Promise<string> {
  const filePath = testInfo.outputPath('downloads', name);
  await mkdir(path.dirname(filePath), { recursive: true });
  await download.saveAs(filePath);
  return filePath;
}

export async function downloadJsonExport(page: Page, testInfo: TestInfo, name = 'role.json'): Promise<string> {
  const downloadPromise = page.waitForEvent('download');
  await page.getByTestId('menu-file').click();
  await page.getByTestId('export-json-button').click();
  return saveDownload(await downloadPromise, testInfo, name);
}

export async function downloadTwrole(page: Page, testInfo: TestInfo, name = 'role.twrole'): Promise<string> {
  const downloadPromise = page.waitForEvent('download');
  await page.getByTestId('menu-file').click();
  await page.getByTestId('download-twrole-button').click();
  return saveDownload(await downloadPromise, testInfo, name);
}

export async function setNumberInput(page: Page, testId: string, value: number): Promise<void> {
  const input = page.getByTestId(testId);
  await input.fill(String(value));
  await input.blur();
}

export async function readLegacyPayload(filePath: string): Promise<LegacyPayload> {
  const bytes = await readFile(filePath);
  if (bytes[0] === 0 && bytes[1] === 1) {
    return JSON.parse(ungzip(bytes.subarray(2), { to: 'string' }) as string) as LegacyPayload;
  }
  return JSON.parse(bytes.toString('utf8')) as LegacyPayload;
}

export async function firstGroupId(page: Page): Promise<string> {
  const groupId = await page.locator('[data-group-id]').first().getAttribute('data-group-id');
  if (!groupId) throw new Error('Expected at least one group row.');
  return groupId;
}

export function nonHeadDecoCodes(payload: LegacyPayload): string[] {
  return payload.data.cr.deco.filter((deco) => deco.c !== 'head').map((deco) => deco.c);
}

export function nonHeadDecoEntries(payload: LegacyPayload): LegacyDecoEntry[] {
  return payload.data.cr.deco.filter((deco) => deco.c !== 'head');
}

export function findDecoEntry(payload: LegacyPayload, code: string): LegacyDecoEntry {
  const entry = nonHeadDecoEntries(payload).find((deco) => deco.c === code);
  if (!entry) throw new Error(`Expected exported deco code ${code}`);
  return entry;
}

export async function visibleLayerIds(page: Page): Promise<string[]> {
  return page.locator('[data-testid^="layer-row-"]').evaluateAll((nodes) =>
    nodes
      .map((node) => node.getAttribute('data-testid')?.replace(/^layer-row-/, ''))
      .filter((id): id is string => Boolean(id))
  );
}
