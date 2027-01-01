import { guardWhite } from '../src/lib/conversion/black-fill-v2/whiteGuard';
// Standalone benchmark only. Never imported by the editor.
import { createVerifier } from '../src/lib/conversion/black-fill-v2/precision';
import { analyzeShape } from '../src/lib/conversion/black-fill-v2/shapeAnalysis';
import { describe } from '../src/lib/conversion/black-fill-v2/materialGeometry';
import { restoreSeedStack } from '../src/lib/conversion/black-fill-v2/solver';
import { ensureBlackFillWasm } from '../src/lib/conversion/black-fill-v2/wasmKernel';
import { ThirdBackend } from '../src/lib/conversion/black-fill-v2/thirdGpu';
import { thirdLayout, concaveLayout } from '../src/lib/conversion/black-fill-v2/whiteLayout';
import { royalLayout, royalScore, refineRoyal } from '../src/lib/conversion/black-fill-v2/royalOptimize';
import { refineThird, planes } from '../src/lib/conversion/black-fill-v2/thirdOptimize';
import type { FillRequest, Pose } from '../src/lib/conversion/black-fill-v2/types';

self.onmessage = async ({ data }) => {
  try {
    const req: FillRequest = data.request;
    const royal = req.whiteCamp === 'royal',
      code = royal ? 'royal_deco_47' : 'third_deco_45';
    const shape = analyzeShape(req.draft, 60)!;
    const m = describe(req.parts.find(p => p.code === code)!, req, 0)!;
    await ensureBlackFillWasm();
    const verifier = createVerifier(req, shape, 128, [m], async () => {});
    const grid = verifier.grid,
      start = performance.now();
    const gpu = new ThirdBackend(device => {
      if (device !== 'webgpu') throw Error(device);
    });
    const checkpoint = async () => true;
    const optimize = (src: Pose[], count: number, step = false) =>
      royal
        ? refineRoyal(
            shape,
            grid,
            m,
            src,
            count,
            checkpoint,
            royalScore(grid, m, gpu),
            false,
            undefined,
            false,
            step ? (data.polish ? 'polish' : 'step') : false
          )
        : refineThird(
            shape,
            grid,
            m,
            src,
            count,
            checkpoint,
            gpu.scorer(grid, m, src.length),
            true,
            undefined,
            false,
            step ? (data.polish ? 'polish' : 'step') : false
          );
    let stack: Pose[];
    if (data.seed) stack = restoreSeedStack(data.seed, [m], req);
    else {
      const src = !planes(shape).length ? concaveLayout(shape, m) : royal ? royalLayout(shape, m, 1210) : thirdLayout(shape, m, 1400);
      const generated = await optimize(src, 999);
      if (!generated) throw Error('Could not generate layout');
      stack = generated;
    }
    if ((stack.length !== 999 && !(data.lastCut && stack.length === 600)) || stack.some(p => p.m.part.code !== code)) throw Error('Invalid input');
    const generationMs = performance.now() - start;
    for (const budget of data.guard || data.lastCut ? [500] : [999, 800, 700, 600, 500, 400, 300]) {
      const t = performance.now();
      if (data.guard) {
        stack = (await guardWhite(stack, budget, royal ? royalScore(grid, m, gpu) : gpu.scorer(grid, m, stack.length), checkpoint))!;
        if (data.polish) stack = (await optimize(stack, budget, true)) ?? stack;
      } else if (data.steps && budget < stack.length) {
        const adjusted = await optimize(stack, budget, true);
        if (!adjusted) throw Error('Compression failed at ' + budget);
        stack = adjusted;
      }
      const candidate = stack.slice(-budget);
      const optimizeMs = performance.now() - t;
      const checked = await verifier.check(candidate);
      const result =
        typeof checked === 'string'
          ? { reject: checked }
          : (() => {
              const r = checked.result,
                v = r.verification!;
              const valid = !r.spillSamples && r.leakRatio <= 0.0002 && r.decorations.length === budget;
              return {
                coverage: r.coveredRatio,
                full: v.fullCovered! / (v.total + (v.excludedBoundary ?? 0)),
                spill: r.spillSamples,
                leaks: r.leakSamples,
                valid,
                pass: valid && r.coveredRatio >= 0.99,
                rows: valid ? r.decorations.map(d => [d.code, d.x, d.y, d.scaleX, d.scaleY, d.rotation]) : undefined
              };
            })();
      self.postMessage({ budget, generationMs, optimizeMs, verifyMs: performance.now() - t - optimizeMs, ...result });
    }
    gpu.close();
    self.postMessage({ done: true });
  } catch (e) {
    self.postMessage({ error: String(e) });
  }
};
