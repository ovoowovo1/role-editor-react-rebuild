import type { Grid, Material, Pose, Shape, Sprite } from './types';
import {
  WasmScratchSlot,
  withTempBuffers,
  type BlackFillWasmExports,
  type WasmPrecisionTileResult,
  type WasmSinkRect,
  type WasmValidationMetrics,
  type WasmWhiteValidationMetrics
} from './wasmExports';
import { createBlackFillWasmLoader } from './wasmLoader';

export type {
  BlackFillWasmExports,
  WasmPrecisionTileResult,
  WasmSinkRect,
  WasmValidationMetrics,
  WasmWhiteValidationMetrics
};

export class BlackFillWasmKernel {
  private engPtr: number;
  private spriteIds = new WeakMap<Sprite, number>();
  private spriteGeomRegistered = new WeakSet<Material>();
  private readonly gridIds = new WeakMap<object, {
    id: number;
    distance?: Float32Array;
    contrast?: Float32Array;
    backdropRgba?: Float32Array;
    geometry?: Shape;
  }>();
  private lastPrecisionCells: Uint8Array | null = null;
  private disposed = false;

  private readonly scratchSlots: WasmScratchSlot[] = [];
  private readonly tileIndices: WasmScratchSlot;
  private readonly posesSlot: WasmScratchSlot;
  private readonly byteScratchSlot: WasmScratchSlot;
  private readonly cellsScratchSlot: WasmScratchSlot;
  private readonly leakIndicesSlot: WasmScratchSlot;
  private readonly metricsSlot: WasmScratchSlot;
  private readonly outPoseSlot: WasmScratchSlot;
  private readonly stampWordsSlot: WasmScratchSlot;
  private readonly stampSolidSlot: WasmScratchSlot;
  private readonly stampTintSlot: WasmScratchSlot;
  private readonly stampStatsSlot: WasmScratchSlot;
  private readonly maskScratchSlot: WasmScratchSlot;
  private readonly sinkZoneSlot: WasmScratchSlot;
  private readonly sinkMaskSlot: WasmScratchSlot;
  private readonly sinkOutSlot: WasmScratchSlot;
  private readonly sinkRectOutSlot: WasmScratchSlot;
  private readonly ccIndicesSlot: WasmScratchSlot;
  private readonly ccOffsetsSlot: WasmScratchSlot;
  private readonly evalCurRgbaSlot: WasmScratchSlot;
  private readonly evalOpaqueSlot: WasmScratchSlot;
  private readonly evalRatiosSlot: WasmScratchSlot;

  constructor(private readonly wasm: BlackFillWasmExports) {
    this.engPtr = wasm.bf_engine_create();
    this.tileIndices = this.createSlot();
    this.posesSlot = this.createSlot();
    this.byteScratchSlot = this.createSlot();
    this.cellsScratchSlot = this.createSlot();
    this.leakIndicesSlot = this.createSlot();
    this.metricsSlot = this.createSlot(8 * 8);
    this.outPoseSlot = this.createSlot(7 * 8);
    this.stampWordsSlot = this.createSlot();
    this.stampSolidSlot = this.createSlot();
    this.stampTintSlot = this.createSlot();
    this.stampStatsSlot = this.createSlot(2 * 8);
    this.maskScratchSlot = this.createSlot();
    this.sinkZoneSlot = this.createSlot();
    this.sinkMaskSlot = this.createSlot();
    this.sinkOutSlot = this.createSlot();
    this.sinkRectOutSlot = this.createSlot();
    this.ccIndicesSlot = this.createSlot();
    this.ccOffsetsSlot = this.createSlot();
    this.evalCurRgbaSlot = this.createSlot();
    this.evalOpaqueSlot = this.createSlot();
    this.evalRatiosSlot = this.createSlot();
  }

  private createSlot(initialBytes = 0): WasmScratchSlot {
    const slot = new WasmScratchSlot(this.wasm);
    this.scratchSlots.push(slot);
    if (initialBytes > 0) slot.ensure(initialBytes);
    return slot;
  }

  releaseGrid(key: object): void {
    if (this.disposed) return;
    const gridId = this.gridIds.get(key);
    if (gridId === undefined) return;
    this.gridIds.delete(key);
    this.wasm.bf_release_grid(this.engPtr, gridId.id);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const slot of this.scratchSlots) {
      slot.release();
    }
    this.wasm.bf_engine_destroy(this.engPtr);
    this.engPtr = 0;
  }

  ensureSprite(m: Sprite): number {
    const cached = this.spriteIds.get(m);
    if (cached !== undefined) return cached;
    const len = m.rgba.byteLength;
    if (len !== m.width * m.height * 4) throw new RangeError('Invalid sprite RGBA length');
    const id = withTempBuffers(this.wasm, [len], ([ptr]) => {
      new Uint8Array(this.wasm.memory.buffer, ptr, len).set(m.rgba);
      return this.wasm.bf_register_sprite(this.engPtr, m.width, m.height, m.originX, m.originY, ptr);
    });
    this.spriteIds.set(m, id);
    return id;
  }

  ensureGrid(
    key: object,
    grid: Grid,
    distance?: Float32Array,
    contrast?: Float32Array,
    backdropRgba?: Float32Array
  ): number {
    const cached = this.gridIds.get(key);
    const n = grid.zone.length;
    if (n !== grid.width * grid.height) throw new RangeError('Invalid grid dimensions');
    if (distance?.length !== n) distance = cached?.distance;
    if (contrast?.length !== n) contrast = cached?.contrast;
    if (backdropRgba?.length !== n * 4) backdropRgba = cached?.backdropRgba;
    if (cached) {
      if (cached.distance === distance && cached.contrast === contrast && cached.backdropRgba === backdropRgba) {
        return cached.id;
      }
      this.releaseGrid(key);
    }
    const id = withTempBuffers(
      this.wasm,
      [n, distance ? n * 4 : 0, contrast ? n * 4 : 0, backdropRgba ? n * 16 : 0],
      ([zonePtr, distPtr, contrastPtr, bgPtr]) => {
        new Uint8Array(this.wasm.memory.buffer, zonePtr, n).set(grid.zone);
        if (distance && distPtr) new Float32Array(this.wasm.memory.buffer, distPtr, n).set(distance);
        if (contrast && contrastPtr) new Float32Array(this.wasm.memory.buffer, contrastPtr, n).set(contrast);
        if (backdropRgba && bgPtr) new Float32Array(this.wasm.memory.buffer, bgPtr, n * 4).set(backdropRgba);
        return this.wasm.bf_register_grid(
          this.engPtr,
          grid.x,
          grid.y,
          grid.step,
          grid.width,
          grid.height,
          grid.total,
          zonePtr,
          distPtr,
          contrastPtr,
          contrast ? 1 : 0,
          bgPtr,
          backdropRgba ? 1 : 0
        );
      }
    );
    this.gridIds.set(key, { id, distance, contrast, backdropRgba });
    return id;
  }

  ensureMaterialGeom(m: Material): number {
    const sid = this.ensureSprite(m);
    if (this.spriteGeomRegistered.has(m)) return sid;
    const hullLen = m.hull.length * 2;
    withTempBuffers(this.wasm, [hullLen * 8], ([hullPtr]) => {
      if (hullPtr) {
        const arr = new Float64Array(this.wasm.memory.buffer, hullPtr, hullLen);
        for (let i = 0; i < m.hull.length; i++) {
          arr[i * 2] = m.hull[i].x;
          arr[i * 2 + 1] = m.hull[i].y;
        }
      }
      this.wasm.bf_register_sprite_geom(this.engPtr, sid, m.core.x, m.core.y, m.area, hullPtr, hullLen);
    });
    this.spriteGeomRegistered.add(m);
    return sid;
  }

  ensureShapeGrid(shape: Shape): number {
    return this.ensureGrid(shape.grid, shape.grid, shape.distance, shape.contrast, shape.backdropRgba);
  }

  ensureShapeGeom(shape: Shape): number {
    const gridId = this.ensureShapeGrid(shape);
    const entry = this.gridIds.get(shape.grid)!;
    if (entry.geometry === shape) return gridId;
    const polyLen = shape.polygon.length * 2;
    const edgesLen = shape.edges.length * 4;
    withTempBuffers(this.wasm, [polyLen * 8, edgesLen * 8], ([polyPtr, edgesPtr]) => {
      if (polyPtr) {
        const arr = new Float64Array(this.wasm.memory.buffer, polyPtr, polyLen);
        for (let i = 0; i < shape.polygon.length; i++) {
          arr[i * 2] = shape.polygon[i].x;
          arr[i * 2 + 1] = shape.polygon[i].y;
        }
      }
      if (edgesPtr) {
        const arr = new Float64Array(this.wasm.memory.buffer, edgesPtr, edgesLen);
        for (let i = 0; i < shape.edges.length; i++) {
          const e = shape.edges[i];
          const b = i * 4;
          arr[b] = e.minX;
          arr[b + 1] = e.minY;
          arr[b + 2] = e.maxX;
          arr[b + 3] = e.maxY;
        }
      }
      this.wasm.bf_register_shape_geom(this.engPtr, gridId, shape.range, polyPtr, polyLen, edgesPtr, edgesLen);
    });
    entry.geometry = shape;
    return gridId;
  }

  private writePoses(poses: readonly Pose<Sprite>[]): number {
    const ptr = this.posesSlot.ensure(poses.length * 7 * 8, 64 * 7 * 8);
    for (let i = 0; i < poses.length; i++) {
      this.ensureSprite(poses[i].m);
    }
    const arr = new Float64Array(this.wasm.memory.buffer, ptr, poses.length * 7);
    for (let i = 0; i < poses.length; i++) {
      const p = poses[i];
      const b = i * 7;
      arr[b] = this.spriteIds.get(p.m)!;
      arr[b + 1] = p.x;
      arr[b + 2] = p.y;
      arr[b + 3] = p.sx;
      arr[b + 4] = p.sy;
      arr[b + 5] = p.cos;
      arr[b + 6] = p.sin;
    }
    return ptr;
  }

  composite(poses: readonly Pose<Sprite>[], grid: Grid, dst: Uint8Array): void {
    if (dst.length < grid.zone.length * 4) throw new RangeError('Composite destination too small');
    const gridId = this.ensureGrid(grid, grid);
    const posesPtr = this.writePoses(poses);
    const dstPtr = this.byteScratchSlot.ensure(dst.length);
    new Uint8Array(this.wasm.memory.buffer, dstPtr, dst.length).set(dst);
    this.wasm.bf_composite(this.engPtr, gridId, posesPtr, poses.length, dstPtr);
    dst.set(new Uint8Array(this.wasm.memory.buffer, dstPtr, dst.length));
  }

  validateStack(
    poses: readonly Pose<Sprite>[],
    grid: Grid,
    threshold: number,
    backdropRgba: Float32Array | undefined,
    outMask: Uint8Array
  ): WasmValidationMetrics | null {
    if (outMask.length < grid.zone.length) throw new RangeError('Validation mask too small');
    const gridId = this.ensureGrid(grid, grid, undefined, undefined, backdropRgba);
    const posesPtr = this.writePoses(poses);
    const maskPtr = this.byteScratchSlot.ensure(outMask.length);
    const ok = this.wasm.bf_validate_stack(
      this.engPtr,
      gridId,
      threshold,
      posesPtr,
      poses.length,
      maskPtr,
      this.metricsSlot.ptr
    );
    if (!ok) return null;
    outMask.set(new Uint8Array(this.wasm.memory.buffer, maskPtr, outMask.length));
    const m = new Float64Array(this.wasm.memory.buffer, this.metricsSlot.ptr, 8);
    return {
      coveredRatio: m[0],
      leakRatio: m[1],
      leakSamples: m[2],
      spillSamples: m[3],
      largestLeakArea: m[4],
      visibleColorSamples: m[5],
      backgroundLoss: m[6],
      exposedSamples: m[7],
    };
  }

  validateWhiteStack(
    poses: readonly Pose<Sprite>[],
    grid: Grid,
    threshold: number,
    concentrateCyan: boolean | number,
    outMask: Uint8Array,
    outCells: Uint8Array
  ): WasmWhiteValidationMetrics | null {
    if (Math.min(outMask.length, outCells.length) < grid.zone.length) throw new RangeError('White validation output too small');
    const gridId = this.ensureGrid(grid, grid);
    const posesPtr = this.writePoses(poses);
    const maskPtr = this.byteScratchSlot.ensure(outMask.length);
    const cellsPtr = this.cellsScratchSlot.ensure(outCells.length);
    const cyanArg = typeof concentrateCyan === 'number' ? Math.trunc(concentrateCyan) : concentrateCyan ? 1 : 0;
    const ok = this.wasm.bf_validate_white(
      this.engPtr,
      gridId,
      threshold,
      cyanArg,
      posesPtr,
      poses.length,
      maskPtr,
      cellsPtr,
      this.metricsSlot.ptr
    );
    if (!ok) return null;
    outMask.set(new Uint8Array(this.wasm.memory.buffer, maskPtr, outMask.length));
    outCells.set(new Uint8Array(this.wasm.memory.buffer, cellsPtr, outCells.length));
    const m = new Float64Array(this.wasm.memory.buffer, this.metricsSlot.ptr, 7);
    return {
      coveredRatio: m[0],
      leakRatio: m[1],
      leakSamples: m[2],
      spillSamples: m[3],
      largestLeakArea: m[4],
      exposedSamples: m[5],
      lineLength: m[6],
    };
  }

  syncPrecisionCells(cells: Uint8Array): void {
    if (this.lastPrecisionCells === cells) return;
    const ptr = this.byteScratchSlot.ensure(cells.length);
    if (cells.length > 0) {
      new Uint8Array(this.wasm.memory.buffer, ptr, cells.length).set(cells);
    }
    this.wasm.bf_set_precision_cells(this.engPtr, ptr, cells.length);
    this.lastPrecisionCells = cells;
  }

  supportsSolidProof(): boolean {
    return this.wasm.bf_eval_precision_tile.length >= 15;
  }

  evalPrecisionTile(
    poses: readonly Pose<Sprite>[],
    grid: Grid,
    backdropRgba: Float32Array | undefined,
    white: boolean,
    threshold: number,
    cyanLimit: number,
    lockCoverage: boolean,
    priorCells: Uint8Array | undefined,
    outCells: Uint8Array,
    priorSolidProof?: Uint8Array,
    outSolidProof?: Uint8Array
  ): WasmPrecisionTileResult {
    if (outCells.length !== grid.zone.length || (lockCoverage && priorCells && priorCells.length !== outCells.length)) {
      throw new RangeError('Invalid precision tile cell count');
    }
    const gridId = this.ensureGrid(grid, grid, undefined, undefined, backdropRgba);
    const posesPtr = this.writePoses(poses);
    const n = outCells.length;
    const outCellsPtr = this.cellsScratchSlot.ensure(n);
    const leakPtr = this.leakIndicesSlot.ensure(n * 4, 4096 * 4);
    let priorPtr = 0;
    let priorProofPtr = 0;
    let outProofPtr = 0;
    const proofEnabled = white && outSolidProof?.length === n && this.supportsSolidProof();
    const reuseProof = proofEnabled && priorSolidProof?.length === n && priorCells?.length === n;
    if (proofEnabled) {
      const scratch = this.byteScratchSlot.ensure(n * 3);
      outProofPtr = scratch + n * 2;
      if (reuseProof && priorSolidProof) {
        priorProofPtr = scratch + n;
        new Uint8Array(this.wasm.memory.buffer, priorProofPtr, n).set(priorSolidProof);
      }
      if ((reuseProof || lockCoverage) && priorCells) {
        priorPtr = scratch;
        new Uint8Array(this.wasm.memory.buffer, priorPtr, n).set(priorCells);
      }
    } else if (lockCoverage && priorCells) {
      priorPtr = this.byteScratchSlot.ensure(priorCells.length);
      new Uint8Array(this.wasm.memory.buffer, priorPtr, priorCells.length).set(priorCells);
    }
    const status = this.wasm.bf_eval_precision_tile(
      this.engPtr,
      gridId,
      posesPtr,
      poses.length,
      white ? 1 : 0,
      threshold,
      cyanLimit,
      lockCoverage ? 1 : 0,
      priorPtr,
      outCellsPtr,
      leakPtr,
      n,
      this.metricsSlot.ptr,
      priorProofPtr,
      outProofPtr
    ) as 0 | 1 | 2 | 3;
    if (status !== 0) {
      return { status, covered: 0, leaks: 0, exposed: 0, visible: 0, loss: 0, leakIndices: [] };
    }
    outCells.set(new Uint8Array(this.wasm.memory.buffer, outCellsPtr, n));
    if (outSolidProof) {
      if (proofEnabled) outSolidProof.set(new Uint8Array(this.wasm.memory.buffer, outProofPtr, n));
      else outSolidProof.fill(0);
    }
    const m = new Float64Array(this.wasm.memory.buffer, this.metricsSlot.ptr, 6);
    const leakWritten = m[5];
    const leakIndices: number[] = [];
    if (leakWritten > 0) {
      const view = new Uint32Array(this.wasm.memory.buffer, leakPtr, leakWritten);
      for (let i = 0; i < leakWritten; i++) leakIndices.push(view[i]);
    }
    return {
      status: 0,
      covered: m[0],
      leaks: m[1],
      exposed: m[2],
      visible: m[3],
      loss: m[4],
      leakIndices,
    };
  }

  scorePoseRim(
    p: Pose<Sprite>,
    grid: Grid,
    cells: Uint8Array,
    white: boolean,
    threshold: number,
    cyanLimit: number
  ): number {
    this.syncPrecisionCells(cells);
    const spriteId = this.ensureSprite(p.m);
    return this.wasm.bf_score_pose_rim(
      this.engPtr,
      spriteId,
      p.x,
      p.y,
      p.sx,
      p.sy,
      p.cos,
      p.sin,
      grid.x,
      grid.y,
      grid.step,
      grid.width,
      grid.height,
      white ? 1 : 0,
      threshold,
      cyanLimit
    );
  }

  rankTilesRedundancy(
    blocks: readonly { grid: Grid }[],
    tiles: readonly { stack: readonly Pose<Sprite>[] }[],
    fullStack: readonly Pose<Sprite>[],
    white: boolean,
    threshold: number
  ): { soleSolid: Uint32Array; soleMask: Uint32Array } {
    const total = fullStack.length;
    const soleSolid = new Uint32Array(total);
    const soleMask = new Uint32Array(total);
    if (total === 0 || blocks.length === 0) return { soleSolid, soleMask };

    const refIndices = new Map<Pose<Sprite>, number[]>();
    for (let i = 0; i < total; i++) {
      const p = fullStack[i];
      let arr = refIndices.get(p);
      if (!arr) {
        arr = [];
        refIndices.set(p, arr);
      }
      arr.push(i);
    }

    const solidBytes = total * 4;
    withTempBuffers(this.wasm, [solidBytes, solidBytes], ([solidPtr, maskPtr]) => {
      new Uint32Array(this.wasm.memory.buffer, solidPtr, total).fill(0);
      new Uint32Array(this.wasm.memory.buffer, maskPtr, total).fill(0);
      for (let t = 0; t < blocks.length; t++) {
        const local = tiles[t].stack;
        const count = local.length;
        if (count === 0) continue;
        const g = blocks[t].grid;
        const gridId = this.ensureGrid(g, g);
        const posesPtr = this.writePoses(local);
        const idxPtr = this.tileIndices.ensure(count * 4, 256 * 4);
        const idxView = new Uint32Array(this.wasm.memory.buffer, idxPtr, count);
        const used = new Map<Pose<Sprite>, number>();
        for (let i = 0; i < count; i++) {
          const p = local[i];
          const list = refIndices.get(p);
          if (!list) {
            idxView[i] = 0;
            continue;
          }
          const k = used.get(p) ?? 0;
          idxView[i] = list[Math.min(k, list.length - 1)];
          used.set(p, k + 1);
        }
        this.wasm.bf_accumulate_tile_redundancy(
          this.engPtr,
          gridId,
          posesPtr,
          idxPtr,
          count,
          total,
          white ? 1 : 0,
          threshold,
          solidPtr,
          maskPtr
        );
      }
      soleSolid.set(new Uint32Array(this.wasm.memory.buffer, solidPtr, total));
      soleMask.set(new Uint32Array(this.wasm.memory.buffer, maskPtr, total));
    });
    return { soleSolid, soleMask };
  }

  optPrepareSweep(shape: Shape, stack: readonly Pose[]): number {
    const gridId = this.ensureShapeGrid(shape);
    const posesPtr = this.writePoses(stack);
    this.wasm.bf_opt_prepare_sweep(this.engPtr, gridId, posesPtr, stack.length);
    return gridId;
  }

  optSetLayer(gridId: number, layerIdx: number, threshold: number, penalty: number, mode: 0 | 1): void {
    this.wasm.bf_opt_set_layer(this.engPtr, gridId, layerIdx, threshold, penalty, mode);
  }

  optEvalPose(gridId: number, p: Pose): number {
    const sid = this.ensureSprite(p.m);
    return this.wasm.bf_opt_eval_pose(this.engPtr, gridId, sid, p.x, p.y, p.sx, p.sy, p.cos, p.sin);
  }

  optCommitLayer(gridId: number, p: Pose): void {
    const sid = this.ensureSprite(p.m);
    this.wasm.bf_opt_commit_layer(this.engPtr, gridId, sid, p.x, p.y, p.sx, p.sy, p.cos, p.sin);
  }

  private readOutPose(m: Material): Pose {
    const out = new Float64Array(this.wasm.memory.buffer, this.outPoseSlot.ptr, 7);
    return {
      m,
      x: out[0],
      y: out[1],
      sx: out[2],
      sy: out[3],
      deg: out[4],
      cos: out[5],
      sin: out[6],
    };
  }

  private optSearchLayer(
    searchFn: BlackFillWasmExports['bf_opt_search_layout_layer'],
    gridId: number,
    p: Pose
  ): { pose: Pose; score: number } {
    const sid = this.ensureMaterialGeom(p.m);
    const score = searchFn(
      this.engPtr,
      gridId,
      sid,
      p.x,
      p.y,
      p.sx,
      p.sy,
      p.deg,
      p.cos,
      p.sin,
      this.outPoseSlot.ptr
    );
    return { pose: this.readOutPose(p.m), score };
  }

  optSearchLayoutLayer(gridId: number, p: Pose): { pose: Pose; score: number } {
    return this.optSearchLayer(this.wasm.bf_opt_search_layout_layer, gridId, p);
  }

  optSearchContourLayer(gridId: number, p: Pose): { pose: Pose; score: number } {
    return this.optSearchLayer(this.wasm.bf_opt_search_contour_layer, gridId, p);
  }

  optRepackFindWorst(shape: Shape, stack: readonly Pose[], threshold: number, penalty: number) {
    const gridId = this.ensureShapeGrid(shape);
    const posesPtr = this.writePoses(stack);
    const index = this.wasm.bf_opt_repack_find_worst(
      this.engPtr, gridId, posesPtr, stack.length, threshold, penalty, this.metricsSlot.ptr
    );
    const cost = index < 0 ? Infinity : new Float64Array(this.wasm.memory.buffer, this.metricsSlot.ptr, 1)[0];
    return { index, cost };
  }

  optGrowStroke(shape: Shape, p: Pose, mask: Int32Array, threshold: number): Pose {
    const gridId = this.ensureShapeGeom(shape);
    const sid = this.ensureMaterialGeom(p.m);
    const maskPtr = this.maskScratchSlot.ensure(mask.length * 4);
    new Int32Array(this.wasm.memory.buffer, maskPtr, mask.length).set(mask);
    this.wasm.bf_opt_grow_stroke(
      this.engPtr,
      gridId,
      sid,
      p.x,
      p.y,
      p.sx,
      p.sy,
      p.deg,
      p.cos,
      p.sin,
      maskPtr,
      mask.length,
      threshold,
      this.outPoseSlot.ptr
    );
    return this.readOutPose(p.m);
  }

  allContained(shape: Shape, stack: readonly Pose[]): boolean {
    const gridId = this.ensureShapeGeom(shape);
    for (let i = 0; i < stack.length; i++) {
      this.ensureMaterialGeom(stack[i].m);
    }
    const ptr = this.writePoses(stack);
    return this.wasm.bf_all_contained(this.engPtr, gridId, ptr, stack.length) !== 0;
  }

  private ensureSinkScratch(n: number): void {
    this.sinkRectOutSlot.ensure(24 * 8);
    this.sinkZoneSlot.ensure(n, 4096);
    this.sinkMaskSlot.ensure(n, 4096);
    this.sinkOutSlot.ensure(n, 4096);
  }

  buildSinkMask(
    zone: Uint8Array,
    mask: Uint8Array | null,
    width: number,
    height: number
  ): Uint8Array | null {
    const n = width * height;
    if (n === 0 || zone.length < n || (mask && mask.length < n)) return null;
    this.ensureSinkScratch(n);
    new Uint8Array(this.wasm.memory.buffer, this.sinkZoneSlot.ptr, n).set(zone.subarray(0, n));
    if (mask) {
      new Uint8Array(this.wasm.memory.buffer, this.sinkMaskSlot.ptr, n).set(mask.subarray(0, n));
    }
    this.wasm.bf_build_sink_mask(
      this.sinkZoneSlot.ptr,
      mask ? this.sinkMaskSlot.ptr : 0,
      width,
      height,
      this.sinkOutSlot.ptr
    );
    return new Uint8Array(this.wasm.memory.buffer, this.sinkOutSlot.ptr, n).slice();
  }

  findSinkRects(
    width: number,
    height: number,
    gx0: number,
    gy0: number,
    step: number,
    zone: Uint8Array,
    sink: Uint8Array,
    cells: Uint8Array | null,
    angle: number
  ): WasmSinkRect[] | null {
    const n = width * height;
    if (n === 0 || zone.length < n || sink.length < n || (cells && cells.length < n)) return null;
    this.ensureSinkScratch(n);
    new Uint8Array(this.wasm.memory.buffer, this.sinkZoneSlot.ptr, n).set(zone.subarray(0, n));
    new Uint8Array(this.wasm.memory.buffer, this.sinkMaskSlot.ptr, n).set(sink.subarray(0, n));
    if (cells) {
      new Uint8Array(this.wasm.memory.buffer, this.sinkOutSlot.ptr, n).set(cells.subarray(0, n));
    }
    const count = this.wasm.bf_find_sink_rects(
      width,
      height,
      gx0,
      gy0,
      step,
      this.sinkZoneSlot.ptr,
      this.sinkMaskSlot.ptr,
      cells ? this.sinkOutSlot.ptr : 0,
      angle,
      this.sinkRectOutSlot.ptr
    );
    if (count === 0) return [];
    const data = new Float64Array(this.wasm.memory.buffer, this.sinkRectOutSlot.ptr, count * 8);
    const out: WasmSinkRect[] = [];
    for (let i = 0; i < count; i++) {
      const o = i * 8;
      out.push({
        uNear: data[o],
        uFar: data[o + 1],
        vLo: data[o + 2],
        vHi: data[o + 3],
        width: data[o + 4],
        depth: data[o + 5],
        area: data[o + 6],
        red: data[o + 7],
      });
    }
    return out;
  }

  splitConnectedMask(
    width: number,
    height: number,
    sink: Uint8Array
  ): number[][] | null {
    const n = width * height;
    if (n === 0 || sink.length < n) return null;
    this.ensureSinkScratch(n);
    const indicesPtr = this.ccIndicesSlot.ensure(n * 4, 4096 * 4);
    const offsetsPtr = this.ccOffsetsSlot.ensure((n + 1) * 4, 4097 * 4);
    new Uint8Array(this.wasm.memory.buffer, this.sinkMaskSlot.ptr, n).set(sink.subarray(0, n));
    const compCount = this.wasm.bf_split_connected_mask(
      width,
      height,
      this.sinkMaskSlot.ptr,
      this.sinkOutSlot.ptr,
      indicesPtr,
      offsetsPtr
    );
    if (compCount === 0) return [];
    const offsets = new Uint32Array(this.wasm.memory.buffer, offsetsPtr, compCount + 1);
    const totalIdx = offsets[compCount];
    const indices = new Uint32Array(this.wasm.memory.buffer, indicesPtr, totalIdx);
    const components: number[][] = new Array(compCount);
    for (let c = 0; c < compCount; c++) {
      const start = offsets[c];
      const end = offsets[c + 1];
      const arr = new Array<number>(end - start);
      for (let k = start; k < end; k++) arr[k - start] = indices[k];
      components[c] = arr;
    }
    return components;
  }

  evalBlockUnderCur(
    blk: readonly Pose<Sprite>[],
    grid: Grid,
    curRgba: Uint8Array,
    opaqueAbove: Float32Array,
    outMask: Uint8Array | null,
    threshold: number,
    maxOutsideCyan: number
  ): { coveredRatio: number; leakRatio: number } | null {
    const n = grid.zone.length;
    if (n === 0 || curRgba.length < n * 4 || opaqueAbove.length < n) return null;
    this.ensureSinkScratch(n);
    const ratiosPtr = this.evalRatiosSlot.ensure(16);
    const curRgbaPtr = this.evalCurRgbaSlot.ensure(n * 4, 4096 * 4);
    const opaquePtr = this.evalOpaqueSlot.ensure(n * 4, 4096 * 4);
    const gridId = this.ensureGrid(grid, grid);
    const posesPtr = this.writePoses(blk);
    new Uint8Array(this.wasm.memory.buffer, curRgbaPtr, n * 4).set(curRgba.subarray(0, n * 4));
    new Float32Array(this.wasm.memory.buffer, opaquePtr, n).set(opaqueAbove.subarray(0, n));
    const ok = this.wasm.bf_eval_block_under_cur(
      this.engPtr,
      gridId,
      posesPtr,
      blk.length,
      curRgbaPtr,
      opaquePtr,
      outMask ? this.sinkOutSlot.ptr : 0,
      threshold,
      maxOutsideCyan,
      ratiosPtr
    );
    if (!ok) return null;
    if (outMask) {
      outMask.set(new Uint8Array(this.wasm.memory.buffer, this.sinkOutSlot.ptr, n));
    }
    const ratios = new Float64Array(this.wasm.memory.buffer, ratiosPtr, 2);
    return { coveredRatio: ratios[0], leakRatio: ratios[1] };
  }

  stamp(
    p: Pose,
    shape: Shape,
    threshold: number
  ): {
    words: Int32Array;
    solid: Int32Array;
    tint: Int32Array;
    area: number;
    inward: number;
  } {
    const gridId = this.ensureShapeGrid(shape);
    const sid = this.ensureSprite(p.m);
    const wordsLen = Math.ceil(shape.grid.zone.length / 32);
    const wordsPtr = this.stampWordsSlot.ensure(wordsLen * 4);
    const solidPtr = this.stampSolidSlot.ensure(wordsLen * 4);
    const tintPtr = this.stampTintSlot.ensure(wordsLen * 4);
    const count = this.wasm.bf_stamp(
      this.engPtr,
      gridId,
      sid,
      p.x,
      p.y,
      p.sx,
      p.sy,
      p.cos,
      p.sin,
      shape.focus.x,
      shape.focus.y,
      shape.extent,
      threshold,
      wordsPtr,
      solidPtr,
      tintPtr,
      this.stampStatsSlot.ptr
    );
    const words = new Int32Array(this.wasm.memory.buffer, wordsPtr, count).slice();
    const solid = new Int32Array(this.wasm.memory.buffer, solidPtr, count).slice();
    const tint = new Int32Array(this.wasm.memory.buffer, tintPtr, count).slice();
    const stats = new Float64Array(this.wasm.memory.buffer, this.stampStatsSlot.ptr, 2);
    return { words, solid, tint, area: stats[0], inward: stats[1] };
  }
}

const wasmLoader = createBlackFillWasmLoader((exports) => new BlackFillWasmKernel(exports));

export function setBlackFillWasmEnabled(enabled: boolean): void {
  wasmLoader.setEnabled(enabled);
}

export function isBlackFillWasmEnabled(): boolean {
  return wasmLoader.isEnabled();
}

export function getBlackFillWasmSync(): BlackFillWasmKernel | null {
  return wasmLoader.getSync();
}

export function ensureBlackFillWasm(_legacySolidProof?: boolean): Promise<BlackFillWasmKernel | null> {
  return wasmLoader.ensure(_legacySolidProof);
}

export function buildSinkMaskWasm(
  zone: Uint8Array,
  mask: Uint8Array | null,
  width: number,
  height: number
): Uint8Array | null {
  return getBlackFillWasmSync()?.buildSinkMask(zone, mask, width, height) ?? null;
}

export function findSinkRectsWasm(
  width: number,
  height: number,
  gx0: number,
  gy0: number,
  step: number,
  zone: Uint8Array,
  sink: Uint8Array,
  cells: Uint8Array | null,
  angle: number
): WasmSinkRect[] | null {
  return getBlackFillWasmSync()?.findSinkRects(width, height, gx0, gy0, step, zone, sink, cells, angle) ?? null;
}

export function splitConnectedMaskWasm(
  width: number,
  height: number,
  sink: Uint8Array
): number[][] | null {
  return getBlackFillWasmSync()?.splitConnectedMask(width, height, sink) ?? null;
}

export function evalBlockUnderCurWasm(
  blk: readonly Pose<Sprite>[],
  grid: Grid,
  curRgba: Uint8Array,
  opaqueAbove: Float32Array,
  outMask: Uint8Array | null,
  threshold: number,
  maxOutsideCyan: number
): { coveredRatio: number; leakRatio: number } | null | undefined {
  const kernel = getBlackFillWasmSync();
  if (!kernel) return undefined;
  return kernel.evalBlockUnderCur(blk, grid, curRgba, opaqueAbove, outMask, threshold, maxOutsideCyan);
}
