import fs from 'node:fs';
import readline from 'node:readline';
import { fillCases } from '../../src/test/blackFillFixtures.ts';
import { filterPartOptionsByCamp } from '../../src/mock/options.ts';
import { parseRoleBytes } from '../../src/lib/serialization/roleSerializationImport.ts';
import { decodePngFile } from '../../src/test/blackFillAudit.ts';
import { analyzeShape, makeGrid } from '../../src/lib/conversion/black-fill-v2/shapeAnalysis.ts';
import { backdrop, backdropPixels } from '../../src/lib/conversion/black-fill-v2/backdrop.ts';
import { materials, describe, rimSpecialistMaterials } from '../../src/lib/conversion/black-fill-v2/materialGeometry.ts';
import { validator, measure, visibleFlags, isExposed, MAX_LEAK, MAX_PATCH } from '../../src/lib/conversion/black-fill-v2/qualityValidator.ts';
import { contained, composite, layer as poseToLayer } from '../../src/lib/conversion/black-fill-v2/compositor.ts';
import { detectLines } from '../../src/lib/conversion/black-fill-v2/lineRepair.ts';
import { compactLayout } from '../../src/lib/conversion/black-fill-v2/losslessOptimizer.ts';
import { solveBlackFill, repairBlackFill } from '../../src/lib/conversion/black-fill-v2/solver.ts';
import { round, normalizeRotationDegrees } from '../../src/lib/math.ts';
import { ORIGINAL_DECO_MIN_SCALE, ORIGINAL_DECO_MAX_SCALE } from '../../src/constants/editor.ts';

const atlas = decodePngFile('public/assets/gaf/decorations.png');
const parts = filterPartOptionsByCamp('deco', 'skydow');
const partsByCode = new Map(parts.map(p => [p.code, p]));
const partsById = new Map(parts.map(p => [p.id, p]));
const baseContrastPart = parts.find(p => p.code === 'skydow_deco_302');
const noopTick = () => undefined;

const caseCache = new Map();

function getUnderlay(caseId) {
  if (caseId === 'hat') {
    return parseRoleBytes(fs.readFileSync('reports/black-fill-visuals/V5/Skydow-hat-V5.twrole')).role.decorations.slice(25);
  }
  if (caseId === 'contrast' && baseContrastPart) {
    return [
      {
        id: 'base',
        assetId: baseContrastPart.id,
        code: baseContrastPart.code,
        name: 'base',
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotation: 0,
        visible: true,
        opacity: 1
      }
    ];
  }
  return [];
}

async function getCaseCtx(caseId, blackThreshold = 32) {
  const key = `${caseId}:${blackThreshold}`;
  if (caseCache.has(key)) return caseCache.get(key);
  const draft = fillCases[caseId];
  if (!draft) throw new Error(`Unknown caseId: ${caseId}`);
  const underlay = getUnderlay(caseId);
  const options = {
    preferredLayerCount: 40,
    maxLayerCount: 40,
    blackThreshold,
    positionRange: 60,
    targetCoverage: 0.99
  };
  const request = { draft, parts, atlas, underlay, options };
  const shape = analyzeShape(draft, 60);
  if (!shape) throw new Error(`Invalid shape for ${caseId}`);
  const fine = makeGrid(shape.polygon, shape.dump, Math.max(shape.extent / 1280, Math.min(1 / 12, shape.extent / 320)));
  const bg = await backdropPixels(request, fine, noopTick);
  const contrast = await backdrop(request, fine, noopTick);
  const pool = await materials(request, noopTick);
  const rimPool = await rimSpecialistMaterials(request, pool, noopTick);
  const matByCode = new Map();
  for (const m of [...pool, ...rimPool]) {
    if (!matByCode.has(m.part.code)) matByCode.set(m.part.code, m);
  }
  for (const part of parts) {
    if (matByCode.has(part.code)) continue;
    const m = describe(part, request, 4);
    if (m) matByCode.set(part.code, m);
  }
  const validate = await validator(shape, request, noopTick);
  const ctx = {
    caseId,
    blackThreshold,
    draft,
    underlay,
    options,
    request,
    shape,
    fine,
    bg,
    contrast,
    pool,
    rimPool,
    matByCode,
    validate
  };
  caseCache.set(key, ctx);
  return ctx;
}

function roundDeco(d) {
  return {
    code: d.code,
    x: round(Number(d.x), 3),
    y: round(Number(d.y), 3),
    scaleX: round(Number(d.scaleX), 4),
    scaleY: round(Number(d.scaleY), 4),
    rotation: round(normalizeRotationDegrees((Number(d.rotation) * Math.PI) / 180), 3)
  };
}

function decoToPose(d, ctx) {
  let m = ctx.matByCode.get(d.code);
  if (!m) {
    const part = partsByCode.get(d.code) ?? partsById.get(d.assetId);
    if (part) {
      m = describe(part, ctx.request, 1);
      if (m) ctx.matByCode.set(part.code, m);
    }
  }
  if (!m) return null;
  const rad = (d.rotation * Math.PI) / 180;
  return {
    m,
    x: d.x,
    y: d.y,
    sx: d.scaleX,
    sy: d.scaleY,
    deg: d.rotation,
    cos: Math.cos(rad),
    sin: Math.sin(rad)
  };
}

function snapPose(pose, shape) {
  if (contained(pose, shape)) return { pose, snapped: false };
  const cx = shape.focus.x;
  const cy = shape.focus.y;
  const dx = Math.sign(cx - pose.x) * 0.001;
  const dy = Math.sign(cy - pose.y) * 0.001;
  const tries = [
    [0, 0, 0.999],
    [dx, dy, 1],
    [dx, 0, 1],
    [0, dy, 1],
    [dx, dy, 0.999],
    [dx * 2, dy * 2, 0.998],
    [0, 0, 0.995]
  ];
  for (const [ox, oy, sf] of tries) {
    const q = {
      ...pose,
      x: round(pose.x + ox, 3),
      y: round(pose.y + oy, 3),
      sx: round(pose.sx * sf, 4),
      sy: round(pose.sy * sf, 4)
    };
    if (contained(q, shape)) return { pose: q, snapped: true };
  }
  return { pose, snapped: false };
}

function evaluateOne(ctx, rawDecos, snap = false, previewFloor = null) {
  if (!Array.isArray(rawDecos) || rawDecos.length === 0) {
    return {
      legal: false,
      failureReason: 'empty',
      layers: 0,
      coveredRatio: 0,
      leakRatio: 0,
      leakSamples: 0,
      spillSamples: 0,
      largestLeakArea: 0,
      visibleColorSamples: 0,
      exposedSamples: 0,
      lineCount: 0,
      lineLength: 0,
      snapped: false
    };
  }
  const overLimit = rawDecos.length > 40;
  const rounded = rawDecos.map(roundDeco);
  const stack = [];
  let anySnapped = false;
  let allContained = true;
  for (let i = rounded.length - 1; i >= 0; i--) {
    let p = decoToPose(rounded[i], ctx);
    if (!p) {
      return {
        legal: false,
        failureReason: 'unknown_material',
        layers: rounded.length,
        coveredRatio: 0,
        leakRatio: 0,
        leakSamples: 0,
        spillSamples: 0,
        largestLeakArea: 0,
        visibleColorSamples: 0,
        exposedSamples: 0,
        lineCount: 0,
        lineLength: 0,
        snapped: false
      };
    }
    if (!contained(p, ctx.shape)) {
      if (snap) {
        const res = snapPose(p, ctx.shape);
        p = res.pose;
        if (res.snapped) anySnapped = true;
      }
      if (!contained(p, ctx.shape)) allContained = false;
    }
    stack.push(p);
  }
  const { fine, bg, blackThreshold } = ctx;
  const pixels = new Uint8Array(fine.zone.length * 4);
  composite(stack, fine, pixels);
  const mask = new Uint8Array(fine.zone.length);
  const metrics = measure(pixels, fine, blackThreshold, mask);
  let visibleColorSamples = 0;
  let exposedSamples = 0;
  for (let i = 0; i < mask.length; i++) {
    if (fine.zone[i] !== 1) continue;
    const k = i * 4;
    const flags = visibleFlags(pixels[k], pixels[k + 1], pixels[k + 2], pixels[k + 3], blackThreshold, bg, k);
    mask[i] |= flags;
    if (flags & 8) visibleColorSamples++;
    if (isExposed(flags)) exposedSamples++;
  }
  let failureReason = null;
  if (overLimit) failureReason = 'over_limit';
  else if (!allContained) failureReason = 'not_contained';
  else if (metrics.spillSamples > 0) failureReason = 'spill';
  else if (metrics.leakRatio > MAX_LEAK) failureReason = 'leak_ratio';
  else if (metrics.largestLeakArea >= MAX_PATCH) failureReason = 'leak_patch';
  else if (!metrics.coveredRatio) failureReason = 'zero_coverage';

  const lines = failureReason === null && visibleColorSamples > 0 ? detectLines(mask, fine) : [];
  const lineLength = lines.reduce((sum, l) => sum + l.length, 0);

  if (failureReason === null && previewFloor) {
    if (
      metrics.coveredRatio < previewFloor.coveredRatio ||
      metrics.leakSamples > previewFloor.leakSamples ||
      exposedSamples > previewFloor.exposedSamples ||
      visibleColorSamples > previewFloor.visibleColorSamples ||
      lineLength > previewFloor.lineLength + 1e-6
    ) {
      failureReason = 'preview_regression';
    }
  }
  const roundedOut = stack
    .slice()
    .reverse()
    .map(p => ({
      code: p.m.part.code,
      x: p.x,
      y: p.y,
      scaleX: p.sx,
      scaleY: p.sy,
      rotation: p.deg
    }));
  return {
    legal: failureReason === null,
    failureReason,
    layers: stack.length,
    coveredRatio: metrics.coveredRatio,
    leakRatio: metrics.leakRatio,
    leakSamples: metrics.leakSamples,
    spillSamples: metrics.spillSamples,
    largestLeakArea: metrics.largestLeakArea,
    visibleColorSamples,
    exposedSamples,
    lineCount: lines.length,
    lineLength,
    snapped: anySnapped,
    roundedDecorations: roundedOut
  };
}

async function handleCommand(msg) {
  const { cmd } = msg;
  if (cmd === 'export_case') {
    const threshold = msg.blackThreshold ?? 32;
    const ctx = await getCaseCtx(msg.caseId, threshold);
    const cacheDir = 'reports/v7/cache';
    fs.mkdirSync(cacheDir, { recursive: true });
    const outPath = `${cacheDir}/${msg.caseId}-t${threshold}.json`;
    const matList = Array.from(ctx.matByCode.values()).map(m => ({
      code: m.part.code,
      assetId: m.part.id,
      width: m.width,
      height: m.height,
      originX: m.originX,
      originY: m.originY,
      hull: m.hull,
      core: m.core,
      pivot: m.pivot,
      tip: m.tip,
      tangent: m.tangent,
      area: m.area,
      blackArea: m.blackArea,
      colorArea: m.colorArea,
      rimLength: m.rimLength,
      quality: m.quality,
      ratio: m.ratio,
      inPrimaryPool: ctx.pool.some(p => p.part.code === m.part.code),
      inRimPool: ctx.rimPool.some(p => p.part.code === m.part.code),
      rgbaB64: Buffer.from(m.rgba.buffer, m.rgba.byteOffset, m.rgba.byteLength).toString('base64')
    }));
    const payload = {
      caseId: msg.caseId,
      blackThreshold: threshold,
      minScale: ORIGINAL_DECO_MIN_SCALE,
      maxScale: ORIGINAL_DECO_MAX_SCALE,
      range: ctx.shape.range,
      extent: ctx.shape.extent,
      focus: ctx.shape.focus,
      radius: ctx.shape.radius,
      polygon: ctx.shape.polygon,
      dump: ctx.shape.dump,
      grid: {
        x: ctx.fine.x,
        y: ctx.fine.y,
        step: ctx.fine.step,
        width: ctx.fine.width,
        height: ctx.fine.height,
        total: ctx.fine.total,
        zoneB64: Buffer.from(ctx.fine.zone.buffer, ctx.fine.zone.byteOffset, ctx.fine.zone.byteLength).toString('base64')
      },
      backdropRgbaB64: ctx.bg ? Buffer.from(ctx.bg.buffer, ctx.bg.byteOffset, ctx.bg.byteLength).toString('base64') : null,
      contrastB64: ctx.contrast ? Buffer.from(ctx.contrast.buffer, ctx.contrast.byteOffset, ctx.contrast.byteLength).toString('base64') : null,
      materials: matList
    };
    fs.writeFileSync(outPath, JSON.stringify(payload));
    return {
      path: outPath,
      width: ctx.fine.width,
      height: ctx.fine.height,
      total: ctx.fine.total,
      materialCount: matList.length,
      hasBackdrop: Boolean(ctx.bg)
    };
  }

  if (cmd === 'validate_batch') {
    const ctx = await getCaseCtx(msg.caseId, msg.blackThreshold ?? 32);
    const results = msg.candidates.map(cand => evaluateOne(ctx, cand, Boolean(msg.snap), msg.previewFloor ?? null));
    return { results };
  }

  if (cmd === 'compact') {
    const ctx = await getCaseCtx(msg.caseId, msg.blackThreshold ?? 32);
    const evalRes = evaluateOne(ctx, msg.decorations, true, null);
    if (!evalRes.legal) return { ok: false, eval: evalRes };
    const stack = evalRes.roundedDecorations
      .slice()
      .reverse()
      .map(d => decoToPose(d, ctx));
    const verified = await ctx.validate(stack);
    if (!verified) return { ok: false, eval: evalRes };
    const reduced = await compactLayout({ stack, verified }, ctx.shape, ctx.pool, ctx.blackThreshold, noopTick, ctx.validate, () => {});
    const decos = reduced.stack
      .slice()
      .reverse()
      .map((p, idx) => poseToLayer(p, idx));
    const finalEval = evaluateOne(ctx, decos, false, null);
    return { ok: true, eval: finalEval, decorations: decos };
  }

  if (cmd === 'run_v55') {
    const ctx = await getCaseCtx(msg.caseId, msg.blackThreshold ?? 32);
    const totalMs = Math.max(1000, Math.round((msg.seconds ?? 90) * 1000));
    const repairMs = Math.min(120000, Math.round(totalMs * 0.17));
    const searchMs = totalMs - repairMs;
    const start = performance.now();
    let best = null;
    let at10m = null;
    const searchResult = await solveBlackFill(ctx.request, {
      stop: () => performance.now() - start >= searchMs,
      onProgress: p => {
        const ms = performance.now() - start;
        if (p.best) {
          best = p.best;
          if (ms <= 600000) at10m = p.best;
        }
      }
    });
    best = searchResult ?? best;
    if (best && performance.now() - start < totalMs) {
      const repaired = await repairBlackFill(ctx.request, best.decorations, {
        stop: () => performance.now() - start >= totalMs
      });
      if (
        repaired &&
        repaired.decorations.length <= 40 &&
        repaired.coveredRatio >= best.coveredRatio &&
        (repaired.visibleColorSamples ?? repaired.leakSamples) <= (best.visibleColorSamples ?? best.leakSamples) &&
        repaired.leakSamples <= best.leakSamples &&
        repaired.exposedSamples <= best.exposedSamples
      ) {
        best = repaired;
      }
    }
    const elapsedSec = (performance.now() - start) / 1000;
    const finalEval = best ? evaluateOne(ctx, best.decorations, false, null) : null;
    const eval10m = at10m ? evaluateOne(ctx, at10m.decorations, false, null) : null;
    return { elapsedSec, eval: finalEval, eval10m, decorations: best?.decorations ?? [] };
  }

  throw new Error(`Unknown command: ${cmd}`);
}

export { getCaseCtx, evaluateOne, decoToPose, roundDeco, parts };
if (process.env.V55_DIAGNOSTIC !== '1') {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async line => {
    if (!line.trim()) return;
    let id = null;
    try {
      const msg = JSON.parse(line);
      id = msg.id ?? null;
      const data = await handleCommand(msg);
      process.stdout.write(JSON.stringify({ id, ok: true, data }) + '\n');
    } catch (err) {
      process.stdout.write(JSON.stringify({ id, ok: false, error: String(err?.stack ?? err) }) + '\n');
    }
  });
}
