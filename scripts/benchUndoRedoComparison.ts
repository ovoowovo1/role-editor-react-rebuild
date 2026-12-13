import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import * as Y from 'yjs';
import { HEAD_LAYER_ID } from '../src/constants/layers';
import { createDefaultRole, partOptions } from '../src/mock/options';
import { syncGroups, touch } from '../src/lib/editor/editorRoleUtils';
import {
  applyRoleHistoryPatch,
  createHistoryIdPool,
  createRoleHistoryPatch
} from '../src/lib/editor/editorRoleHistoryPatch';
import { createRoleTransactionDraft } from '../src/lib/editor/roleTransactionDraft';
import { roleWithMovedSelectedToBoundary } from '../src/lib/editor/editorDecorationMutations';
import { roleWithUngrouped } from '../src/lib/editor/editorGroupMutations';
import {
  applyRolePatchToYDoc,
  LOCAL_YJS_ORIGIN,
  replaceYDocFromRole
} from '../src/lib/collab/roleYjsSchema';
import { createRoleUndoManager } from '../src/lib/collab/roleUndo';
import type { DecorationLayer, RoleDocument } from '../src/types/role';

type ScenarioName =
  | 'single-translate-roundtrip'
  | 'multi-translate-roundtrip'
  | 'visibility-toggle-roundtrip'
  | 'update-decoration-clone-path'
  | 'ungroup-path'
  | 'move-to-boundary-path'
  | 'collab-single-edit-and-undo'
  | 'collab-20-layer-edit-and-undo';

interface TimingSummary {
  median: number;
  p95: number;
  min: number;
  max: number;
}

interface LayerBenchmarkResult {
  layers: number;
  scenarios: Record<ScenarioName, TimingSummary>;
}

interface SustainedResult {
  layers: number;
  steps: number;
  totalMs: number;
  heapDeltaMB: number;
}

interface BenchmarkOptions {
  layers: number[];
  warmup: number;
  runs: number;
  iterations: number;
  output?: string;
}

function parseOptions(argv: string[]): BenchmarkOptions {
  const value = (name: string, fallback: string): string => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] ?? fallback : fallback;
  };
  const layers = value('layers', '100,1000,5000')
    .split(',')
    .map(Number)
    .filter((count) => Number.isInteger(count) && count > 0);
  return {
    layers: layers.length ? layers : [100, 1000, 5000],
    warmup: Math.max(0, Number(value('warmup', '1')) || 1),
    runs: Math.max(1, Number(value('runs', '5')) || 5),
    iterations: Math.max(1, Number(value('iterations', '20')) || 20),
    output: argv.includes('--output') ? value('output', '') : undefined
  };
}

function makeFixture(count: number): RoleDocument {
  const role = createDefaultRole();
  const option = partOptions.deco.find((candidate) => candidate.atlas) ?? partOptions.deco[0];
  const decorations: DecorationLayer[] = Array.from({ length: count }, (_, index) => ({
    id: `bench-${index}`,
    code: option.code,
    assetId: option.id,
    name: `Layer ${index}`,
    x: (index % 100) - 50,
    y: (Math.floor(index / 100) % 100) - 50,
    scaleX: 0.2,
    scaleY: 0.2,
    rotation: index % 360,
    visible: true,
    opacity: 1
  }));
  return {
    ...role,
    decorations,
    groups: [
      {
        id: 'bench-group',
        name: 'Benchmark group',
        members: decorations.slice(0, Math.min(20, count)).map((item) => ({ type: 'layer', id: item.id })),
        visible: true
      }
    ],
    layerOrder: [...decorations.map((item) => item.id), HEAD_LAYER_ID]
  };
}

function summarize(samples: number[]): TimingSummary {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (rank: number) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * rank) - 1))];
  return {
    median: percentile(0.5),
    p95: percentile(0.95),
    min: sorted[0],
    max: sorted[sorted.length - 1]
  };
}

function makeScenarioRunner(role: RoleDocument, scenario: ScenarioName): () => void {
  const midIdx = Math.floor(role.decorations.length / 2);
  const singleId = role.decorations[midIdx].id;
  const multiIds = role.decorations
    .slice(Math.max(0, midIdx - 10), Math.min(role.decorations.length, midIdx + 10))
    .map((d) => d.id);
  const boundaryIds = role.decorations
    .slice(midIdx, Math.min(role.decorations.length, midIdx + 10))
    .map((d) => d.id);
  const pool = createHistoryIdPool();

  if (scenario === 'collab-single-edit-and-undo' || scenario === 'collab-20-layer-edit-and-undo') {
    const targetIds = scenario === 'collab-single-edit-and-undo' ? [singleId] : multiIds;
    const doc = new Y.Doc();
    replaceYDocFromRole(doc, role, 'init');
    const undoManager = createRoleUndoManager(doc);
    let step = 0;
    return () => {
      step += 1;
      const txId = `bench-tx-${step}`;
      const dx = step % 2 === 0 ? 1 : -1;
      const draft = createRoleTransactionDraft(role, pool);
      draft.translateDecorations(targetIds, dx, -dx);
      const committed = draft.finalize();
      if (!committed) return;
      undoManager.beginTaggedTransaction(txId);
      applyRolePatchToYDoc(doc, committed.before, committed.after, committed.patch, LOCAL_YJS_ORIGIN);
      undoManager.stopCapturing();
      undoManager.endTaggedTransaction();
      undoManager.undoByTxId(txId);
      undoManager.redoByTxId(txId);
      undoManager.undoByTxId(txId);
    };
  }

  return () => {
    switch (scenario) {
      case 'single-translate-roundtrip': {
        const draft = createRoleTransactionDraft(role, pool);
        draft.translateDecorations([singleId], 2, -2);
        const committed = draft.finalize();
        if (!committed) return;
        const undone = applyRoleHistoryPatch(committed.after, committed.patch, 'before');
        applyRoleHistoryPatch(undone, committed.patch, 'after');
        return;
      }
      case 'multi-translate-roundtrip': {
        const draft = createRoleTransactionDraft(role, pool);
        draft.translateDecorations(multiIds, 2, -2);
        const committed = draft.finalize();
        if (!committed) return;
        const undone = applyRoleHistoryPatch(committed.after, committed.patch, 'before');
        applyRoleHistoryPatch(undone, committed.patch, 'after');
        return;
      }
      case 'visibility-toggle-roundtrip': {
        const draft = createRoleTransactionDraft(role, pool);
        draft.toggleDecorationVisibility(singleId);
        const committed = draft.finalize();
        if (!committed) return;
        const undone = applyRoleHistoryPatch(committed.after, committed.patch, 'before');
        applyRoleHistoryPatch(undone, committed.patch, 'after');
        return;
      }
      case 'update-decoration-clone-path': {
        const draft = createRoleTransactionDraft(role, pool);
        draft.patchDecorationForSelectionDrag(singleId, { x: 12.5, opacity: 0.8 }, [singleId]);
        const committed = draft.finalize();
        if (!committed) return;
        const undone = applyRoleHistoryPatch(committed.after, committed.patch, 'before');
        applyRoleHistoryPatch(undone, committed.patch, 'after');
        return;
      }
      case 'ungroup-path': {
        const after = roleWithUngrouped(role, 'bench-group');
        const patch = createRoleHistoryPatch(role, after, pool);
        if (!patch) return;
        const undone = applyRoleHistoryPatch(after, patch, 'before');
        applyRoleHistoryPatch(undone, patch, 'after');
        return;
      }
      case 'move-to-boundary-path': {
        const moved = roleWithMovedSelectedToBoundary(role, boundaryIds, 'top');
        const after = syncGroups(touch(moved));
        const patch = createRoleHistoryPatch(role, after, pool);
        if (!patch) return;
        const undone = applyRoleHistoryPatch(after, patch, 'before');
        applyRoleHistoryPatch(undone, patch, 'after');
        return;
      }
    }
  };
}

function runSustainedStress(count: number, steps = 50): SustainedResult {
  let current = makeFixture(count);
  const pool = createHistoryIdPool();
  const patches = [];
  const midIdx = Math.floor(count / 2);
  const singleId = current.decorations[midIdx].id;
  const multiIds = current.decorations
    .slice(Math.max(0, midIdx - 10), Math.min(count, midIdx + 10))
    .map((d) => d.id);

  (globalThis as { gc?: () => void }).gc?.();
  const heapBefore = process.memoryUsage().heapUsed;
  const start = performance.now();

  for (let i = 0; i < steps; i += 1) {
    const draft = createRoleTransactionDraft(current, pool);
    const mod = i % 3;
    if (mod === 0) {
      draft.translateDecorations(multiIds, 1, -1);
    } else if (mod === 1) {
      draft.patchDecorationForSelectionDrag(
        singleId,
        { x: (i % 50) - 25, opacity: 0.5 + (i % 5) * 0.1 },
        [singleId]
      );
    } else {
      draft.toggleDecorationVisibility(singleId);
    }
    const committed = draft.finalize();
    if (committed) {
      patches.push(committed.patch);
      current = committed.after;
    }
  }

  for (let i = patches.length - 1; i >= 0; i -= 1) {
    current = applyRoleHistoryPatch(current, patches[i], 'before');
  }
  for (let i = 0; i < patches.length; i += 1) {
    current = applyRoleHistoryPatch(current, patches[i], 'after');
  }

  const totalMs = performance.now() - start;
  const heapAfter = process.memoryUsage().heapUsed;
  return {
    layers: count,
    steps,
    totalMs,
    heapDeltaMB: Math.round(((heapAfter - heapBefore) / (1024 * 1024)) * 1000) / 1000
  };
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  const scenarios: ScenarioName[] = [
    'single-translate-roundtrip',
    'multi-translate-roundtrip',
    'visibility-toggle-roundtrip',
    'update-decoration-clone-path',
    'ungroup-path',
    'move-to-boundary-path',
    'collab-single-edit-and-undo',
    'collab-20-layer-edit-and-undo'
  ];

  const results: LayerBenchmarkResult[] = [];
  for (const count of options.layers) {
    const role = makeFixture(count);
    const scenarioResults = {} as Record<ScenarioName, TimingSummary>;
    for (const scenario of scenarios) {
      const run = makeScenarioRunner(role, scenario);
      for (let w = 0; w < options.warmup; w += 1) {
        for (let i = 0; i < options.iterations; i += 1) run();
      }
      const samples: number[] = [];
      for (let r = 0; r < options.runs; r += 1) {
        for (let i = 0; i < options.iterations; i += 1) {
          const t0 = performance.now();
          run();
          samples.push(performance.now() - t0);
        }
      }
      scenarioResults[scenario] = summarize(samples);
    }
    results.push({ layers: count, scenarios: scenarioResults });
  }

  const sustained5000 = runSustainedStress(Math.max(...options.layers), 50);
  const payload = {
    mode: 'after',
    node: process.version,
    options,
    results,
    sustained5000
  };

  const json = JSON.stringify(payload, null, 2);
  if (options.output) {
    await mkdir(dirname(options.output), { recursive: true });
    await writeFile(options.output, `${json}\n`, 'utf8');
  }
  console.log(json);
}

void main();
