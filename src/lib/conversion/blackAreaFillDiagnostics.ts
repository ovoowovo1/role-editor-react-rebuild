import {
  getDumpDrafts,
  type BlackAreaFillDraft
} from '../../types/blackAreaFill';
import type { PinOutlineDraft } from '../../types/pinOutline';
import type { DecorationLayer } from '../../types/role';
import { validateDumpsInsideTarget } from './blackAreaFillGeometry';
import type { BlackFillV2Result } from './black-fill-v2/types';

export interface DiagnosticGrid {
  width: number;
  height: number;
  cells: Uint8Array;
}

export interface GapRegion {
  /** [minX, minY, maxX, maxY] in preview-grid cell coordinates. */
  bbox: [number, number, number, number];
  cells: number;
}

const CELL_NAMES: Record<number, string> = {
  1: 'uncovered',
  4: 'visibleColorOrLeak',
  5: 'exposedBackdrop'
};

const round = (n: number) => Math.round(n * 1000) / 1000;

function serializeDraft(draft: PinOutlineDraft) {
  const pins = draft.pins.map((p) => [round(p.x), round(p.y)]);
  type Edge = { at: number; mode: 'curve'; cx?: number; cy?: number }
    | { at: number; mode: 'formula'; formula?: string };
  const edges = draft.pins.flatMap<Edge>((p, at) => {
    const cfg = draft.edgesByPinId[p.id];
    if (!cfg || cfg.mode === 'line') return [];
    if (cfg.mode === 'curve') return [{ at, mode: 'curve', cx: cfg.controlX, cy: cfg.controlY }];
    return [{ at, mode: 'formula', formula: cfg.formula }];
  });
  return { pins, ...(edges.length ? { edges } : {}) };
}

/** Connected-component summary (4-neighbour) of cells with the same code, largest first. */
export function summarizeGaps(grid: DiagnosticGrid, maxRegions = 20): Record<string, GapRegion[]> {
  const { width, height, cells } = grid;
  const seen = new Uint8Array(cells.length);
  const out: Record<string, GapRegion[]> = {};
  for (let start = 0; start < cells.length; start += 1) {
    const code = cells[start];
    const name = CELL_NAMES[code];
    if (!name || seen[start]) continue;
    const stack = [start];
    seen[start] = 1;
    let count = 0;
    let minX = width, minY = height, maxX = 0, maxY = 0;
    while (stack.length) {
      const i = stack.pop() as number;
      const x = i % width;
      const y = (i - x) / width;
      count += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      const nbs = [x > 0 ? i - 1 : -1, x < width - 1 ? i + 1 : -1, y > 0 ? i - width : -1, y < height - 1 ? i + width : -1];
      for (const n of nbs) {
        if (n >= 0 && !seen[n] && cells[n] === code) {
          seen[n] = 1;
          stack.push(n);
        }
      }
    }
    (out[name] ??= []).push({ bbox: [minX, minY, maxX, maxY], cells: count });
  }
  for (const key of Object.keys(out)) {
    out[key].sort((a, b) => b.cells - a.cells);
    out[key] = out[key].slice(0, maxRegions);
  }
  return out;
}

export function buildDecorationRows(decorations: readonly DecorationLayer[]) {
  const nonDefault: { i: number; visible?: boolean; opacity?: number }[] = [];
  decorations.forEach((d, i) => {
    if (d.visible !== true || d.opacity !== 1) {
      nonDefault.push({ i, visible: d.visible, opacity: d.opacity });
    }
  });
  return {
    columns: ['code', 'x', 'y', 'scaleX', 'scaleY', 'rotation'],
    rows: decorations.map((d) => [d.code, round(d.x), round(d.y), d.scaleX, d.scaleY, round(d.rotation)]),
    ...(nonDefault.length ? { nonDefault } : {})
  };
}

/** Pretty JSON where small leaf-like values stay on one line to save tokens. */
export function stringifyDiagnostics(value: unknown, indent = 0): string {
  const flat = JSON.stringify(value);
  if (flat === undefined) return 'null';
  const isContainer = value !== null && typeof value === 'object';
  if (!isContainer || flat.length <= 110) return flat;
  const pad = '  '.repeat(indent + 1);
  const end = '  '.repeat(indent);
  if (Array.isArray(value)) {
    return `[\n${value.map((v) => pad + stringifyDiagnostics(v, indent + 1)).join(',\n')}\n${end}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
  return `{\n${entries.map(([k, v]) => `${pad}${JSON.stringify(k)}: ${stringifyDiagnostics(v, indent + 1)}`).join(',\n')}\n${end}}`;
}

export interface BuildDiagnosticsInput {
  draft: BlackAreaFillDraft;
  whiteCamp?: string;
  options: Record<string, unknown>;
  result?: BlackFillV2Result | null;
  decorations?: readonly DecorationLayer[] | null;
  diagnostic?: DiagnosticGrid | null;
}

export function buildBlackAreaFillDiagnostics(input: BuildDiagnosticsInput) {
  const { draft, whiteCamp, options, result, diagnostic } = input;
  const dumps = getDumpDrafts(draft);
  const containment = validateDumpsInsideTarget(draft.target, dumps);
  const decorations = input.decorations ?? result?.decorations ?? null;
  const indexOf = (d: PinOutlineDraft, ids: Iterable<string>) =>
    [...ids].map((id) => d.pins.findIndex((p) => p.id === id)).filter((i) => i >= 0);

  const problems: string[] = [];
  if (draft.target.pins.length > 0 && !containment.targetClosed) problems.push('target not closed');
  Object.entries(containment.targetEdgeErrors).forEach(([id, m]) => {
    problems.push(`target edge at ${draft.target.pins.findIndex((p) => p.id === id)}: ${m}`);
  });
  dumps.forEach((d, i) => {
    const r = containment.dumpResults[i];
    if (!r || d.pins.length === 0) return;
    if (!r.dumpClosed) problems.push(`dump ${i} not closed`);
    const pinsOut = indexOf(d, r.outOfBoundsPinIds);
    if (pinsOut.length) problems.push(`dump ${i} pins outside target: ${pinsOut.join(',')}`);
    const edgesOut = indexOf(d, r.outOfBoundsEdgePinIds);
    if (edgesOut.length) problems.push(`dump ${i} edges outside target at: ${edgesOut.join(',')}`);
    Object.entries(r.dumpEdgeErrors).forEach(([id, m]) => {
      problems.push(`dump ${i} edge at ${d.pins.findIndex((p) => p.id === id)}: ${m}`);
    });
  });

  const cleanOptions = Object.fromEntries(
    Object.entries(options).filter(([, v]) => v !== null && v !== undefined)
  );

  return {
    v: 1,
    mode: whiteCamp ? `white(${whiteCamp})` : 'black',
    note: 'x,y are character-local coords. pins are [x,y] in order (index i = screen label i+1); edge i joins pin i to pin i+1, unlisted edges are straight lines. target = region that must be solid black/white, dumps = pockets where other colors are allowed. gaps bbox = [minX,minY,maxX,maxY] in preview-grid cells.',
    target: serializeDraft(draft.target),
    dumps: dumps.filter((d) => d.pins.length > 0).map(serializeDraft),
    ...(problems.length ? { problems } : {}),
    options: cleanOptions,
    result: result
      ? {
          layerCount: result.decorations.length,
          coveredRatio: result.verification ? result.coveredRatio : round(result.coveredRatio),
          ...(result.verification ? { verification: result.verification } : {}),
          leakSamples: result.leakSamples,
          spillSamples: result.spillSamples,
          largestLeakArea: result.largestLeakArea
        }
      : null,
    decorations: decorations ? buildDecorationRows(decorations) : null,
    gaps: diagnostic
      ? { gridWidth: diagnostic.width, gridHeight: diagnostic.height, regions: summarizeGaps(diagnostic) }
      : null
  };
}
