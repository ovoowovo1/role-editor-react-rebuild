import type { Grid, Material, Pose, Shape, Sprite } from './types';

function resolveWasmUrl(solidProof: boolean): string {
  try {
    return solidProof ? new URL('./wasm/black_fill_solid_proof.wasm', import.meta.url).href
      : new URL('./wasm/black_fill_wasm.wasm', import.meta.url).href;
  } catch {
    return '';
  }
}

export interface BlackFillWasmExports {
  memory: WebAssembly.Memory;
  wasm_alloc(bytes: number): number;
  wasm_dealloc(ptr: number, bytes: number): void;
  bf_engine_create(): number;
  bf_engine_destroy(ptr: number): void;
  bf_register_sprite(
    ptr: number,
    width: number,
    height: number,
    originX: number,
    originY: number,
    rgbaPtr: number
  ): number;
  bf_register_sprite_geom(
    ptr: number,
    spriteId: number,
    coreX: number,
    coreY: number,
    area: number,
    hullPtr: number,
    hullF64Len: number
  ): void;
  bf_register_grid(
    ptr: number,
    gx: number,
    gy: number,
    step: number,
    width: number,
    height: number,
    total: number,
    zonePtr: number,
    distPtr: number,
    contrastPtr: number,
    hasContrast: number,
    bgPtr: number,
    hasBg: number
  ): number;
  bf_register_shape_geom(
    ptr: number,
    gridId: number,
    range: number,
    polyPtr: number,
    polyF64Len: number,
    edgesPtr: number,
    edgesF64Len: number
  ): void;
  bf_composite(ptr: number, gridId: number, posesPtr: number, poseCount: number, dstPtr: number): void;
  bf_build_sink_mask(zonePtr: number, maskPtr: number, width: number, height: number, outPtr: number): void;
  bf_find_sink_rects(
    width: number,
    height: number,
    gx0: number,
    gy0: number,
    step: number,
    zonePtr: number,
    sinkPtr: number,
    cellsPtr: number,
    angle: number,
    outPtr: number
  ): number;
  bf_split_connected_mask(
    width: number,
    height: number,
    sinkPtr: number,
    visitedPtr: number,
    outIndicesPtr: number,
    outOffsetsPtr: number
  ): number;
  bf_eval_block_under_cur(
    ptr: number,
    gridId: number,
    posesPtr: number,
    poseCount: number,
    curRgbaPtr: number,
    opaqueAbovePtr: number,
    outMaskPtr: number,
    threshold: number,
    maxOutsideCyan: number,
    outRatiosPtr: number
  ): number;
  bf_set_precision_cells(ptr: number, cellsPtr: number, len: number): void;
  bf_eval_precision_tile(
    ptr: number,
    gridId: number,
    posesPtr: number,
    poseCount: number,
    whiteFlag: number,
    threshold: number,
    cyanLimit: number,
    lockCoverage: number,
    priorCellsPtr: number,
    outCellsPtr: number,
    outLeakIndicesPtr: number,
    maxLeaks: number,
    outMetricsPtr: number,
    priorProofPtr: number,
    outProofPtr: number
  ): number;
  bf_score_pose_rim(
    ptr: number,
    spriteId: number,
    px: number,
    py: number,
    sx: number,
    sy: number,
    cos: number,
    sin: number,
    gx: number,
    gy: number,
    step: number,
    gw: number,
    gh: number,
    whiteFlag: number,
    threshold: number,
    cyanLimit: number
  ): number;
  bf_accumulate_tile_redundancy(
    ptr: number,
    gridId: number,
    posesPtr: number,
    globalIndicesPtr: number,
    poseCount: number,
    totalPoses: number,
    whiteFlag: number,
    threshold: number,
    outSoleSolidPtr: number,
    outSoleMaskPtr: number
  ): void;
  bf_validate_stack(
    ptr: number,
    gridId: number,
    threshold: number,
    posesPtr: number,
    poseCount: number,
    outMaskPtr: number,
    outMetricsPtr: number
  ): number;
  bf_validate_white(
    ptr: number,
    gridId: number,
    threshold: number,
    concentrateCyan: number,
    posesPtr: number,
    poseCount: number,
    outMaskPtr: number,
    outCellsPtr: number,
    outMetricsPtr: number
  ): number;
  bf_opt_prepare_sweep(ptr: number, gridId: number, posesPtr: number, poseCount: number): void;
  bf_opt_set_layer(
    ptr: number,
    gridId: number,
    layerIdx: number,
    threshold: number,
    penalty: number,
    mode: number
  ): void;
  bf_opt_eval_pose(
    ptr: number,
    gridId: number,
    spriteId: number,
    x: number,
    y: number,
    sx: number,
    sy: number,
    cos: number,
    sin: number
  ): number;
  bf_opt_commit_layer(
    ptr: number,
    gridId: number,
    spriteId: number,
    x: number,
    y: number,
    sx: number,
    sy: number,
    cos: number,
    sin: number
  ): void;
  bf_opt_search_layout_layer(
    ptr: number,
    gridId: number,
    spriteId: number,
    x: number,
    y: number,
    sx: number,
    sy: number,
    deg: number,
    cos: number,
    sin: number,
    outPosePtr: number
  ): number;
  bf_opt_search_contour_layer(
    ptr: number,
    gridId: number,
    spriteId: number,
    x: number,
    y: number,
    sx: number,
    sy: number,
    deg: number,
    cos: number,
    sin: number,
    outPosePtr: number
  ): number;
  bf_opt_repack_find_worst(
    ptr: number,
    gridId: number,
    posesPtr: number,
    poseCount: number,
    threshold: number,
    penalty: number
  ): number;
  bf_opt_grow_stroke(
    ptr: number,
    gridId: number,
    spriteId: number,
    x: number,
    y: number,
    sx: number,
    sy: number,
    deg: number,
    cos: number,
    sin: number,
    maskPtr: number,
    maskWordsLen: number,
    threshold: number,
    outPosePtr: number
  ): number;
  bf_all_contained(ptr: number, gridId: number, posesPtr: number, poseCount: number): number;
  bf_stamp(
    ptr: number,
    gridId: number,
    spriteId: number,
    x: number,
    y: number,
    sx: number,
    sy: number,
    cos: number,
    sin: number,
    focusX: number,
    focusY: number,
    extent: number,
    threshold: number,
    outWordsPtr: number,
    outSolidPtr: number,
    outTintPtr: number,
    outStatsPtr: number
  ): number;
}

export interface WasmValidationMetrics {
  coveredRatio: number;
  leakRatio: number;
  leakSamples: number;
  spillSamples: number;
  largestLeakArea: number;
  visibleColorSamples: number;
  backgroundLoss: number;
  exposedSamples: number;
}

export interface WasmWhiteValidationMetrics {
  coveredRatio: number;
  leakRatio: number;
  leakSamples: number;
  spillSamples: number;
  largestLeakArea: number;
  exposedSamples: number;
  lineLength: number;
}

export interface WasmPrecisionTileResult {
  status: 0 | 1 | 2 | 3;
  covered: number;
  leaks: number;
  exposed: number;
  visible: number;
  loss: number;
  leakIndices: number[];
}

export class BlackFillWasmKernel {
  private engPtr: number;
  private spriteIds = new WeakMap<Sprite, number>();
  private spriteGeomRegistered = new WeakSet<Material>();
  private gridIds = new WeakMap<object, number>();
  private shapeGeomRegistered = new WeakSet<Shape>();

  private posesPtr = 0;
  private posesCap = 0;
  private byteScratchPtr = 0;
  private byteScratchCap = 0;
  private cellsScratchPtr = 0;
  private cellsScratchCap = 0;
  private leakIndicesPtr = 0;
  private leakIndicesCap = 0;
  private lastPrecisionCells: Uint8Array | null = null;
  private metricsPtr: number;
  private outPosePtr: number;
  private stampWordsPtr = 0;
  private stampSolidPtr = 0;
  private stampTintPtr = 0;
  private stampWordsCap = 0;
  private maskScratchPtr = 0;
  private maskScratchCap = 0;
  private stampStatsPtr: number;

  constructor(private readonly wasm: BlackFillWasmExports) {
    this.engPtr = wasm.bf_engine_create();
    this.metricsPtr = wasm.wasm_alloc(8 * 8);
    this.outPosePtr = wasm.wasm_alloc(7 * 8);
    this.stampStatsPtr = wasm.wasm_alloc(2 * 8);
  }

  private ensurePosesBuf(count: number): number {
    if (count > this.posesCap) {
      if (this.posesPtr) this.wasm.wasm_dealloc(this.posesPtr, this.posesCap * 7 * 8);
      this.posesCap = Math.max(count, 64);
      this.posesPtr = this.wasm.wasm_alloc(this.posesCap * 7 * 8);
    }
    return this.posesPtr;
  }

  private ensureByteScratch(bytes: number): number {
    if (bytes > this.byteScratchCap) {
      if (this.byteScratchPtr) this.wasm.wasm_dealloc(this.byteScratchPtr, this.byteScratchCap);
      this.byteScratchCap = bytes;
      this.byteScratchPtr = this.wasm.wasm_alloc(bytes);
    }
    return this.byteScratchPtr;
  }

  private ensureCellsScratch(bytes: number): number {
    if (bytes > this.cellsScratchCap) {
      if (this.cellsScratchPtr) this.wasm.wasm_dealloc(this.cellsScratchPtr, this.cellsScratchCap);
      this.cellsScratchCap = bytes;
      this.cellsScratchPtr = this.wasm.wasm_alloc(bytes);
    }
    return this.cellsScratchPtr;
  }

  private ensureStampBufs(wordsLen: number): void {
    if (wordsLen > this.stampWordsCap) {
      if (this.stampWordsCap > 0) {
        this.wasm.wasm_dealloc(this.stampWordsPtr, this.stampWordsCap * 4);
        this.wasm.wasm_dealloc(this.stampSolidPtr, this.stampWordsCap * 4);
        this.wasm.wasm_dealloc(this.stampTintPtr, this.stampWordsCap * 4);
      }
      this.stampWordsCap = wordsLen;
      this.stampWordsPtr = this.wasm.wasm_alloc(wordsLen * 4);
      this.stampSolidPtr = this.wasm.wasm_alloc(wordsLen * 4);
      this.stampTintPtr = this.wasm.wasm_alloc(wordsLen * 4);
    }
  }

  ensureSprite(m: Sprite): number {
    const cached = this.spriteIds.get(m);
    if (cached !== undefined) return cached;
    const len = m.rgba.byteLength;
    const ptr = this.wasm.wasm_alloc(len);
    let id: number;
    try {
      new Uint8Array(this.wasm.memory.buffer, ptr, len).set(m.rgba);
      id = this.wasm.bf_register_sprite(this.engPtr, m.width, m.height, m.originX, m.originY, ptr);
    } finally {
      this.wasm.wasm_dealloc(ptr, len);
    }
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
    if (cached !== undefined) return cached;
    const n = grid.zone.length;
    const zonePtr = this.wasm.wasm_alloc(n);
    const distPtr = distance ? this.wasm.wasm_alloc(n * 4) : 0;
    const contrastPtr = contrast ? this.wasm.wasm_alloc(n * 4) : 0;
    const bgPtr = backdropRgba ? this.wasm.wasm_alloc(n * 16) : 0;
    let id: number;
    try {
      new Uint8Array(this.wasm.memory.buffer, zonePtr, n).set(grid.zone);
      if (distance && distPtr) new Float32Array(this.wasm.memory.buffer, distPtr, n).set(distance);
      if (contrast && contrastPtr) new Float32Array(this.wasm.memory.buffer, contrastPtr, n).set(contrast);
      if (backdropRgba && bgPtr) new Float32Array(this.wasm.memory.buffer, bgPtr, n * 4).set(backdropRgba);
      id = this.wasm.bf_register_grid(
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
    } finally {
      this.wasm.wasm_dealloc(zonePtr, n);
      if (distPtr) this.wasm.wasm_dealloc(distPtr, n * 4);
      if (contrastPtr) this.wasm.wasm_dealloc(contrastPtr, n * 4);
      if (bgPtr) this.wasm.wasm_dealloc(bgPtr, n * 16);
    }
    this.gridIds.set(key, id);
    return id;
  }

  ensureMaterialGeom(m: Material): number {
    const sid = this.ensureSprite(m);
    if (this.spriteGeomRegistered.has(m)) return sid;
    const hullLen = m.hull.length * 2;
    const hullPtr = hullLen > 0 ? this.wasm.wasm_alloc(hullLen * 8) : 0;
    try {
      if (hullPtr) {
        const arr = new Float64Array(this.wasm.memory.buffer, hullPtr, hullLen);
        for (let i = 0; i < m.hull.length; i++) {
          arr[i * 2] = m.hull[i].x;
          arr[i * 2 + 1] = m.hull[i].y;
        }
      }
      this.wasm.bf_register_sprite_geom(this.engPtr, sid, m.core.x, m.core.y, m.area, hullPtr, hullLen);
    } finally {
      if (hullPtr) this.wasm.wasm_dealloc(hullPtr, hullLen * 8);
    }
    this.spriteGeomRegistered.add(m);
    return sid;
  }

  ensureShapeGrid(shape: Shape): number {
    return this.ensureGrid(shape, shape.grid, shape.distance, shape.contrast, shape.backdropRgba);
  }

  ensureShapeGeom(shape: Shape): number {
    const gridId = this.ensureShapeGrid(shape);
    if (this.shapeGeomRegistered.has(shape)) return gridId;
    const polyLen = shape.polygon.length * 2;
    const edgesLen = shape.edges.length * 4;
    const polyPtr = polyLen > 0 ? this.wasm.wasm_alloc(polyLen * 8) : 0;
    const edgesPtr = edgesLen > 0 ? this.wasm.wasm_alloc(edgesLen * 8) : 0;
    try {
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
    } finally {
      if (polyPtr) this.wasm.wasm_dealloc(polyPtr, polyLen * 8);
      if (edgesPtr) this.wasm.wasm_dealloc(edgesPtr, edgesLen * 8);
    }
    this.shapeGeomRegistered.add(shape);
    return gridId;
  }

  private writePoses(poses: readonly Pose<Sprite>[]): number {
    const ptr = this.ensurePosesBuf(poses.length);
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
    const gridId = this.ensureGrid(grid, grid);
    const posesPtr = this.writePoses(poses);
    const dstPtr = this.ensureByteScratch(dst.length);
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
    const gridId = this.ensureGrid(grid, grid, undefined, undefined, backdropRgba);
    const posesPtr = this.writePoses(poses);
    const maskPtr = this.ensureByteScratch(outMask.length);
    const ok = this.wasm.bf_validate_stack(
      this.engPtr,
      gridId,
      threshold,
      posesPtr,
      poses.length,
      maskPtr,
      this.metricsPtr
    );
    if (!ok) return null;
    outMask.set(new Uint8Array(this.wasm.memory.buffer, maskPtr, outMask.length));
    const m = new Float64Array(this.wasm.memory.buffer, this.metricsPtr, 8);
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
    const gridId = this.ensureGrid(grid, grid);
    const posesPtr = this.writePoses(poses);
    const maskPtr = this.ensureByteScratch(outMask.length);
    const cellsPtr = this.ensureCellsScratch(outCells.length);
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
      this.metricsPtr
    );
    if (!ok) return null;
    outMask.set(new Uint8Array(this.wasm.memory.buffer, maskPtr, outMask.length));
    outCells.set(new Uint8Array(this.wasm.memory.buffer, cellsPtr, outCells.length));
    const m = new Float64Array(this.wasm.memory.buffer, this.metricsPtr, 7);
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

  private ensureLeakIndicesScratch(count: number): number {
    if (count > this.leakIndicesCap) {
      if (this.leakIndicesPtr) this.wasm.wasm_dealloc(this.leakIndicesPtr, this.leakIndicesCap * 4);
      this.leakIndicesCap = Math.max(count, 4096);
      this.leakIndicesPtr = this.wasm.wasm_alloc(this.leakIndicesCap * 4);
    }
    return this.leakIndicesPtr;
  }

  syncPrecisionCells(cells: Uint8Array): void {
    if (this.lastPrecisionCells === cells) return;
    const ptr = this.ensureByteScratch(cells.length);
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
    const gridId = this.ensureGrid(grid, grid, undefined, undefined, backdropRgba);
    const posesPtr = this.writePoses(poses);
    const n = outCells.length;
    const outCellsPtr = this.ensureCellsScratch(n);
    const leakPtr = this.ensureLeakIndicesScratch(n);
    let priorPtr = 0, priorProofPtr = 0, outProofPtr = 0;
    const proofEnabled = white && outSolidProof?.length === n && this.supportsSolidProof();
    const reuseProof = proofEnabled && priorSolidProof?.length === n && priorCells?.length === n;
    if (proofEnabled) {
      const scratch = this.ensureByteScratch(n * 3);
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
      priorPtr = this.ensureByteScratch(priorCells.length);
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
      this.metricsPtr,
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
    const m = new Float64Array(this.wasm.memory.buffer, this.metricsPtr, 6);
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

    // Map each pose object reference to its global indices (handles duplicate references safely).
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
    const solidPtr = this.wasm.wasm_alloc(solidBytes);
    const maskPtr = this.wasm.wasm_alloc(solidBytes);
    let idxPtr = 0;
    let idxCap = 0;
    try {
      new Uint32Array(this.wasm.memory.buffer, solidPtr, total).fill(0);
      new Uint32Array(this.wasm.memory.buffer, maskPtr, total).fill(0);
      for (let t = 0; t < blocks.length; t++) {
        const local = tiles[t].stack;
        const count = local.length;
        if (count === 0) continue;
        const g = blocks[t].grid;
        const gridId = this.ensureGrid(g, g);
        const posesPtr = this.writePoses(local);
        if (count > idxCap) {
          if (idxPtr) this.wasm.wasm_dealloc(idxPtr, idxCap * 4);
          idxCap = Math.max(count, 256);
          idxPtr = this.wasm.wasm_alloc(idxCap * 4);
        }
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
    } finally {
      if (idxPtr) this.wasm.wasm_dealloc(idxPtr, idxCap * 4);
      this.wasm.wasm_dealloc(solidPtr, solidBytes);
      this.wasm.wasm_dealloc(maskPtr, solidBytes);
    }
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

  optSearchLayoutLayer(gridId: number, p: Pose): { pose: Pose; score: number } {
    const sid = this.ensureMaterialGeom(p.m);
    const score = this.wasm.bf_opt_search_layout_layer(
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
      this.outPosePtr
    );
    const out = new Float64Array(this.wasm.memory.buffer, this.outPosePtr, 7);
    const pose: Pose = {
      m: p.m,
      x: out[0],
      y: out[1],
      sx: out[2],
      sy: out[3],
      deg: out[4],
      cos: out[5],
      sin: out[6],
    };
    return { pose, score };
  }

  optSearchContourLayer(gridId: number, p: Pose): { pose: Pose; score: number } {
    const sid = this.ensureMaterialGeom(p.m);
    const score = this.wasm.bf_opt_search_contour_layer(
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
      this.outPosePtr
    );
    const out = new Float64Array(this.wasm.memory.buffer, this.outPosePtr, 7);
    const pose: Pose = {
      m: p.m,
      x: out[0],
      y: out[1],
      sx: out[2],
      sy: out[3],
      deg: out[4],
      cos: out[5],
      sin: out[6],
    };
    return { pose, score };
  }

  private ensureMaskScratch(wordsLen: number): number {
    if (wordsLen > this.maskScratchCap) {
      if (this.maskScratchPtr) this.wasm.wasm_dealloc(this.maskScratchPtr, this.maskScratchCap * 4);
      this.maskScratchCap = wordsLen;
      this.maskScratchPtr = this.wasm.wasm_alloc(wordsLen * 4);
    }
    return this.maskScratchPtr;
  }

  optRepackFindWorst(shape: Shape, stack: readonly Pose[], threshold: number, penalty: number): number {
    const gridId = this.ensureShapeGrid(shape);
    const posesPtr = this.writePoses(stack);
    return this.wasm.bf_opt_repack_find_worst(this.engPtr, gridId, posesPtr, stack.length, threshold, penalty);
  }

  optGrowStroke(shape: Shape, p: Pose, mask: Int32Array, threshold: number): Pose {
    const gridId = this.ensureShapeGeom(shape);
    const sid = this.ensureMaterialGeom(p.m);
    const maskPtr = this.ensureMaskScratch(mask.length);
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
      this.outPosePtr
    );
    const out = new Float64Array(this.wasm.memory.buffer, this.outPosePtr, 7);
    return {
      m: p.m,
      x: out[0],
      y: out[1],
      sx: out[2],
      sy: out[3],
      deg: out[4],
      cos: out[5],
      sin: out[6],
    };
  }

  allContained(shape: Shape, stack: readonly Pose[]): boolean {
    const gridId = this.ensureShapeGeom(shape);
    const ptr = this.ensurePosesBuf(stack.length);
    for (let i = 0; i < stack.length; i++) {
      this.ensureMaterialGeom(stack[i].m);
    }
    const arr = new Float64Array(this.wasm.memory.buffer, ptr, stack.length * 7);
    for (let i = 0; i < stack.length; i++) {
      const p = stack[i];
      const b = i * 7;
      arr[b] = this.spriteIds.get(p.m)!;
      arr[b + 1] = p.x;
      arr[b + 2] = p.y;
      arr[b + 3] = p.sx;
      arr[b + 4] = p.sy;
      arr[b + 5] = p.cos;
      arr[b + 6] = p.sin;
    }
    return this.wasm.bf_all_contained(this.engPtr, gridId, ptr, stack.length) !== 0;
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
    this.ensureStampBufs(wordsLen);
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
      this.stampWordsPtr,
      this.stampSolidPtr,
      this.stampTintPtr,
      this.stampStatsPtr
    );
    const words = new Int32Array(this.wasm.memory.buffer, this.stampWordsPtr, count).slice();
    const solid = new Int32Array(this.wasm.memory.buffer, this.stampSolidPtr, count).slice();
    const tint = new Int32Array(this.wasm.memory.buffer, this.stampTintPtr, count).slice();
    const stats = new Float64Array(this.wasm.memory.buffer, this.stampStatsPtr, 2);
    return { words, solid, tint, area: stats[0], inward: stats[1] };
  }
}

let wasmEnabled = true;
let cachedPromise: Promise<BlackFillWasmKernel | null> | null = null;
let cachedKernel: BlackFillWasmKernel | null = null;

export function setBlackFillWasmEnabled(enabled: boolean): void {
  wasmEnabled = enabled;
}

export function isBlackFillWasmEnabled(): boolean {
  return wasmEnabled;
}

export function getBlackFillWasmSync(): BlackFillWasmKernel | null {
  return wasmEnabled ? cachedKernel : null;
}

async function loadWasmBytes(solidProof: boolean): Promise<ArrayBuffer | Uint8Array | null> {
  // Node / Vitest / TSX filesystem loader (prefer direct file read when running under Node)
  const g = globalThis as unknown as { process?: { versions?: { node?: string } } };
  if (g.process?.versions?.node) {
    try {
      const fs = await import(/* @vite-ignore */ 'node:fs');
      const path = await import(/* @vite-ignore */ 'node:path');
      const url = await import(/* @vite-ignore */ 'node:url');
      const dir = path.dirname(url.fileURLToPath(import.meta.url));
      const candidate = path.resolve(dir, solidProof ? 'wasm/black_fill_solid_proof.wasm' : 'wasm/black_fill_wasm.wasm');
      if (fs.existsSync(candidate)) {
        return fs.readFileSync(candidate);
      }
    } catch {
      // Fall through to fetch
    }
  }
  // Browser / WebWorker via Vite new URL(..., import.meta.url)
  const wasmUrl = resolveWasmUrl(solidProof);
  if (typeof fetch === 'function' && wasmUrl && !wasmUrl.startsWith('file://')) {
    try {
      const response = await fetch(wasmUrl);
      if (response.ok) {
        const ct = response.headers?.get('content-type')?.toLowerCase() ?? '';
        if (!ct.includes('text/html')) {
          return await response.arrayBuffer();
        }
      }
    } catch {
      return null;
    }
  }
  return null;
}

export async function ensureBlackFillWasm(solidProof = false): Promise<BlackFillWasmKernel | null> {
  if (!wasmEnabled) return null;
  if (cachedKernel) return cachedKernel;
  if (typeof WebAssembly !== 'object') return null;
  if (!cachedPromise) {
    cachedPromise = (async () => {
      try {
        const bytes = await loadWasmBytes(solidProof) ?? (solidProof ? await loadWasmBytes(false) : null);
        if (!bytes) return null;
        const { instance } = await WebAssembly.instantiate(bytes as BufferSource, {});
        const exports = instance.exports as unknown as BlackFillWasmExports;
        cachedKernel = new BlackFillWasmKernel(exports);
        return cachedKernel;
      } catch (err) {
        console.warn('[BlackFillWasm] Failed to load WASM kernel; falling back to TypeScript.', err);
        return null;
      }
    })();
  }
  return cachedPromise;
}

let sinkScratchCap = 0;
let sinkZonePtr = 0;
let sinkMaskPtr = 0;
let sinkOutPtr = 0;
let sinkRectOutPtr = 0;

function ensureSinkScratch(wasm: BlackFillWasmExports, n: number): void {
  if (!sinkRectOutPtr) {
    sinkRectOutPtr = wasm.wasm_alloc(24 * 8);
  }
  if (n > sinkScratchCap) {
    if (sinkScratchCap > 0) {
      wasm.wasm_dealloc(sinkZonePtr, sinkScratchCap);
      wasm.wasm_dealloc(sinkMaskPtr, sinkScratchCap);
      wasm.wasm_dealloc(sinkOutPtr, sinkScratchCap);
    }
    sinkScratchCap = Math.max(n, 4096);
    sinkZonePtr = wasm.wasm_alloc(sinkScratchCap);
    sinkMaskPtr = wasm.wasm_alloc(sinkScratchCap);
    sinkOutPtr = wasm.wasm_alloc(sinkScratchCap);
  }
}

export function buildSinkMaskWasm(
  zone: Uint8Array,
  mask: Uint8Array | null,
  width: number,
  height: number
): Uint8Array | null {
  const kernel = cachedKernel;
  if (!kernel) return null;
  const n = width * height;
  if (n === 0 || zone.length < n) return null;
  const wasm = (kernel as unknown as { wasm: BlackFillWasmExports }).wasm;
  ensureSinkScratch(wasm, n);
  new Uint8Array(wasm.memory.buffer, sinkZonePtr, n).set(zone.subarray(0, n));
  if (mask) {
    new Uint8Array(wasm.memory.buffer, sinkMaskPtr, n).set(mask.subarray(0, n));
  }
  wasm.bf_build_sink_mask(sinkZonePtr, mask ? sinkMaskPtr : 0, width, height, sinkOutPtr);
  return new Uint8Array(wasm.memory.buffer, sinkOutPtr, n).slice();
}

export interface WasmSinkRect {
  uNear: number;
  uFar: number;
  vLo: number;
  vHi: number;
  width: number;
  depth: number;
  area: number;
  red: number;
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
  const kernel = cachedKernel;
  if (!kernel) return null;
  const n = width * height;
  if (n === 0 || zone.length < n || sink.length < n) return null;
  const wasm = (kernel as unknown as { wasm: BlackFillWasmExports }).wasm;
  ensureSinkScratch(wasm, n);
  new Uint8Array(wasm.memory.buffer, sinkZonePtr, n).set(zone.subarray(0, n));
  new Uint8Array(wasm.memory.buffer, sinkMaskPtr, n).set(sink.subarray(0, n));
  if (cells) {
    new Uint8Array(wasm.memory.buffer, sinkOutPtr, n).set(cells.subarray(0, n));
  }
  const count = wasm.bf_find_sink_rects(
    width,
    height,
    gx0,
    gy0,
    step,
    sinkZonePtr,
    sinkMaskPtr,
    cells ? sinkOutPtr : 0,
    angle,
    sinkRectOutPtr
  );
  if (count === 0) return [];
  const data = new Float64Array(wasm.memory.buffer, sinkRectOutPtr, count * 8);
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

let ccScratchCap = 0;
let ccIndicesPtr = 0;
let ccOffsetsPtr = 0;

function ensureCcScratch(wasm: BlackFillWasmExports, n: number): void {
  if (n > ccScratchCap) {
    if (ccScratchCap > 0) {
      wasm.wasm_dealloc(ccIndicesPtr, ccScratchCap * 4);
      wasm.wasm_dealloc(ccOffsetsPtr, (ccScratchCap + 1) * 4);
    }
    ccScratchCap = Math.max(n, 4096);
    ccIndicesPtr = wasm.wasm_alloc(ccScratchCap * 4);
    ccOffsetsPtr = wasm.wasm_alloc((ccScratchCap + 1) * 4);
  }
}

export function splitConnectedMaskWasm(
  width: number,
  height: number,
  sink: Uint8Array
): number[][] | null {
  const kernel = cachedKernel;
  if (!kernel) return null;
  const n = width * height;
  if (n === 0 || sink.length < n) return null;
  const wasm = (kernel as unknown as { wasm: BlackFillWasmExports }).wasm;
  ensureSinkScratch(wasm, n);
  ensureCcScratch(wasm, n);
  new Uint8Array(wasm.memory.buffer, sinkMaskPtr, n).set(sink.subarray(0, n));
  const compCount = wasm.bf_split_connected_mask(width, height, sinkMaskPtr, sinkOutPtr, ccIndicesPtr, ccOffsetsPtr);
  if (compCount === 0) return [];
  const offsets = new Uint32Array(wasm.memory.buffer, ccOffsetsPtr, compCount + 1);
  const totalIdx = offsets[compCount];
  const indices = new Uint32Array(wasm.memory.buffer, ccIndicesPtr, totalIdx);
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

let evalCurScratchCap = 0;
let evalCurRgbaPtr = 0;
let evalOpaquePtr = 0;
let evalRatiosPtr = 0;

function ensureEvalScratch(wasm: BlackFillWasmExports, n: number): void {
  if (!evalRatiosPtr) evalRatiosPtr = wasm.wasm_alloc(16);
  if (n > evalCurScratchCap) {
    if (evalCurScratchCap > 0) {
      wasm.wasm_dealloc(evalCurRgbaPtr, evalCurScratchCap * 4);
      wasm.wasm_dealloc(evalOpaquePtr, evalCurScratchCap * 4);
    }
    evalCurScratchCap = Math.max(n, 4096);
    evalCurRgbaPtr = wasm.wasm_alloc(evalCurScratchCap * 4);
    evalOpaquePtr = wasm.wasm_alloc(evalCurScratchCap * 4);
  }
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
  const kernel = cachedKernel;
  if (!kernel) return undefined;
  const n = grid.zone.length;
  if (n === 0 || curRgba.length < n * 4 || opaqueAbove.length < n) return null;
  const k = kernel as unknown as {
    wasm: BlackFillWasmExports;
    engPtr: number;
    ensureGrid: (key: object, g: Grid) => number;
    writePoses: (poses: readonly Pose<Sprite>[]) => number;
  };
  const wasm = k.wasm;
  ensureSinkScratch(wasm, n);
  ensureEvalScratch(wasm, n);
  const gridId = k.ensureGrid(grid, grid);
  const posesPtr = k.writePoses(blk);
  new Uint8Array(wasm.memory.buffer, evalCurRgbaPtr, n * 4).set(curRgba.subarray(0, n * 4));
  new Float32Array(wasm.memory.buffer, evalOpaquePtr, n).set(opaqueAbove.subarray(0, n));
  const ok = wasm.bf_eval_block_under_cur(
    k.engPtr,
    gridId,
    posesPtr,
    blk.length,
    evalCurRgbaPtr,
    evalOpaquePtr,
    outMask ? sinkOutPtr : 0,
    threshold,
    maxOutsideCyan,
    evalRatiosPtr
  );
  if (!ok) return null;
  if (outMask) {
    outMask.set(new Uint8Array(wasm.memory.buffer, sinkOutPtr, n));
  }
  const ratios = new Float64Array(wasm.memory.buffer, evalRatiosPtr, 2);
  return { coveredRatio: ratios[0], leakRatio: ratios[1] };
}
