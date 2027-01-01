export interface AutoCreateWasmExports {
  memory: WebAssembly.Memory;
  wasm_alloc(bytes: number): number;
  wasm_dealloc(ptr: number, bytes: number): void;
  engine_create(width: number, height: number, seed: number, targetStraightPtr: number, maskPtr: number, placementMaskPtr: number, settingsPtr: number): number;
  engine_destroy(ptr: number): void;
  engine_add_source(
    ptr: number,
    thumbW: number,
    thumbH: number,
    origW: number,
    origH: number,
    sFactor: number,
    meanR: number,
    meanG: number,
    meanB: number,
    stdR: number,
    stdG: number,
    stdB: number,
    alphaRatio: number,
    straightRgbaPtr: number
  ): void;
  engine_finalize_init(ptr: number): void;
  engine_step(ptr: number, step: number, totalSteps: number): number;
  engine_final_prune_step(ptr: number): number;
  engine_recompute_errors(ptr: number): void;
  engine_current_mse(ptr: number): number;
  engine_stats(ptr: number, outPtr: number): void;
  engine_diag_counters(ptr: number, outPtr: number): void;
  engine_write_preview_rgba(ptr: number, outPtr: number): void;
  engine_export_tile_count(ptr: number): number;
  engine_export_tiles(ptr: number, outSourceIdsPtr: number, outF64ParamsPtr: number): void;
  engine_rng_state(ptr: number): number;
  engine_rng_has_spare(ptr: number): number;
  engine_rng_spare(ptr: number): number;
  engine_set_rng(ptr: number, state: number, hasSpare: number, spare: number): void;
  engine_export_source_stats(ptr: number, outCountsPtr: number, outFloatsPtr: number): void;
  engine_color_stat_count(ptr: number): number;
  engine_export_color_stats(ptr: number, outKeysPtr: number, outCountsPtr: number, outFloatsPtr: number): void;
  engine_restore_memory(
    ptr: number,
    nSources: number,
    srcCountsPtr: number,
    srcFloatsPtr: number,
    nColor: number,
    colorKeysPtr: number,
    colorCountsPtr: number,
    colorFloatsPtr: number
  ): void;
  engine_restore_tiles(
    ptr: number,
    count: number,
    sourceIdsPtr: number,
    paramsPtr: number,
    accepted: number,
    rejected: number,
    pruned: number,
    replaced: number
  ): number;
}
