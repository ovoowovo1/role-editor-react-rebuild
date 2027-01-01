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
  bf_release_grid(ptr: number, gridId: number): void;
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
    penalty: number,
    outCost: number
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

/**
 * Exception-safe reusable WASM scratch buffer slot.
 * Always clears pointer & capacity before reallocating so a throwing `wasm_alloc`
 * can never leave a stale pointer that double-frees during `dispose()`.
 */
export class WasmScratchSlot {
  private _ptr = 0;
  private _bytes = 0;

  constructor(private readonly wasm: BlackFillWasmExports) {}

  get ptr(): number {
    return this._ptr;
  }

  ensure(minBytes: number, floorBytes = 0): number {
    if (minBytes <= 0) return this._ptr;
    if (minBytes <= this._bytes && this._ptr) return this._ptr;
    const prevPtr = this._ptr;
    const prevBytes = this._bytes;
    this._ptr = 0;
    this._bytes = 0;
    if (prevPtr && prevBytes > 0) {
      this.wasm.wasm_dealloc(prevPtr, prevBytes);
    }
    const targetBytes = Math.max(minBytes, floorBytes);
    const nextPtr = this.wasm.wasm_alloc(targetBytes);
    this._ptr = nextPtr;
    this._bytes = targetBytes;
    return nextPtr;
  }

  release(): void {
    const prevPtr = this._ptr;
    const prevBytes = this._bytes;
    this._ptr = 0;
    this._bytes = 0;
    if (prevPtr && prevBytes > 0) {
      this.wasm.wasm_dealloc(prevPtr, prevBytes);
    }
  }
}

/**
 * Allocates temporary WASM buffers inside a guarded scope so an OOM throw on a
 * later allocation still releases every earlier buffer cleanly.
 */
export function withTempBuffers<T>(
  wasm: BlackFillWasmExports,
  byteSizes: readonly number[],
  fn: (ptrs: number[]) => T
): T {
  const allocated: Array<{ ptr: number; bytes: number }> = [];
  const ptrs = new Array<number>(byteSizes.length).fill(0);
  try {
    for (let i = 0; i < byteSizes.length; i++) {
      const bytes = byteSizes[i];
      if (bytes > 0) {
        const ptr = wasm.wasm_alloc(bytes);
        ptrs[i] = ptr;
        allocated.push({ ptr, bytes });
      }
    }
    return fn(ptrs);
  } finally {
    for (let i = allocated.length - 1; i >= 0; i--) {
      wasm.wasm_dealloc(allocated[i].ptr, allocated[i].bytes);
    }
  }
}
