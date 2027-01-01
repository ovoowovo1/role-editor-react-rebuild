mod collage;
mod numeric;
mod rng;
mod variant_cache;

use crate::collage::{CollageEngine, EngineSettings, MemStat};
use wasm_ffi_common::{alloc_buffer, dealloc_buffer, engine_mut, engine_ref, slice_from_raw, slice_from_raw_mut};

#[no_mangle]
pub extern "C" fn wasm_alloc(bytes: usize) -> *mut u8 {
    alloc_buffer(bytes)
}

#[no_mangle]
pub unsafe extern "C" fn wasm_dealloc(ptr: *mut u8, bytes: usize) {
    // SAFETY: Caller passes a pointer returned by `wasm_alloc(bytes)` (or null).
    unsafe { dealloc_buffer(ptr, bytes) };
}

#[no_mangle]
pub unsafe extern "C" fn engine_create(
    width: i32,
    height: i32,
    seed: u32,
    target_straight_ptr: *const u8,
    mask_ptr: *const u8,
    placement_mask_ptr: *const u8,
    f64_settings_ptr: *const f64,
) -> *mut CollageEngine {
    let n_pixels = (width * height) as usize;
    let target_straight = slice_from_raw(target_straight_ptr, n_pixels * 4).to_vec();
    let mask = slice_from_raw(mask_ptr, n_pixels).to_vec();
    let placement_mask = slice_from_raw(placement_mask_ptr, n_pixels).to_vec();
    let s = slice_from_raw(f64_settings_ptr, 27);

    let settings = EngineSettings {
        tile_budget: s[0] as i32,
        candidate_batch: s[1] as i32,
        replace_candidate_batch: s[2] as i32,
        color_topk: s[3] as i32,
        color_sigma: s[4],
        exploration: s[5],
        tile_penalty_mse: s[6],
        gradient_local_radius: s[7] as i32,
        gradient_pixel_mix: s[8],
        gradient_std_sigma: s[9],
        gradient_std_weight: s[10],
        gradient_complexity_threshold: s[11],
        gradient_original_max_px: s[12],
        min_rendered_px: s[13],
        max_rendered_px: s[14],
        rotation_prob: s[15],
        flip_prob: s[16],
        remove_every: s[17] as i32,
        replace_every: s[18] as i32,
        prune_rounds: s[19] as i32,
        prune_sample_size: s[20] as i32,
        prune_penalty_factor: s[21],
        replace_min_gain_mse: s[22],
        full_error_recompute_every: s[23] as i32,
        variant_cache_items: (s[24] as usize).max(16),
        error_cell_size: s[25] as i32,
        role_export_max_side: s[26],
    };

    Box::into_raw(Box::new(CollageEngine::new(
        width,
        height,
        seed,
        settings,
        target_straight,
        mask,
        placement_mask,
    )))
}

#[no_mangle]
pub unsafe extern "C" fn engine_destroy(ptr: *mut CollageEngine) {
    if !ptr.is_null() {
        drop(Box::from_raw(ptr));
    }
}

#[no_mangle]
pub unsafe extern "C" fn engine_add_source(
    ptr: *mut CollageEngine,
    thumb_w: i32,
    thumb_h: i32,
    orig_w: i32,
    orig_h: i32,
    s_factor: f64,
    mean_r: f64,
    mean_g: f64,
    mean_b: f64,
    std_r: f64,
    std_g: f64,
    std_b: f64,
    alpha_ratio: f64,
    straight_rgba_ptr: *const u8,
) {
    let engine = engine_mut(ptr);
    let len = (thumb_w * thumb_h * 4) as usize;
    let straight_rgba = slice_from_raw(straight_rgba_ptr, len);
    engine.add_source(
        thumb_w,
        thumb_h,
        orig_w,
        orig_h,
        s_factor,
        [mean_r, mean_g, mean_b],
        [std_r, std_g, std_b],
        alpha_ratio,
        straight_rgba,
    );
}

#[no_mangle]
pub unsafe extern "C" fn engine_finalize_init(ptr: *mut CollageEngine) {
    engine_mut(ptr).finalize_init();
}

#[no_mangle]
pub unsafe extern "C" fn engine_step(ptr: *mut CollageEngine, step: i32, total_steps: i32) -> u32 {
    if engine_mut(ptr).run_step(step, total_steps) {
        1
    } else {
        0
    }
}

#[no_mangle]
pub unsafe extern "C" fn engine_final_prune_step(ptr: *mut CollageEngine) -> u32 {
    if engine_mut(ptr).try_prune_once() {
        1
    } else {
        0
    }
}

#[no_mangle]
pub unsafe extern "C" fn engine_recompute_errors(ptr: *mut CollageEngine) {
    engine_mut(ptr).recompute_errors();
}

#[no_mangle]
pub unsafe extern "C" fn engine_current_mse(ptr: *mut CollageEngine) -> f64 {
    engine_ref(ptr).current_mse()
}

#[no_mangle]
pub unsafe extern "C" fn engine_stats(ptr: *mut CollageEngine, out_ptr: *mut u32) {
    let e = engine_ref(ptr);
    let out = slice_from_raw_mut(out_ptr, 5);
    out[0] = e.active_tile_count;
    out[1] = e.accepted;
    out[2] = e.rejected;
    out[3] = e.pruned;
    out[4] = e.replaced;
}

#[no_mangle]
pub unsafe extern "C" fn engine_diag_counters(ptr: *mut CollageEngine, out_ptr: *mut f64) {
    let e = engine_ref(ptr);
    let out = slice_from_raw_mut(out_ptr, 12);
    out[0] = e.diag.candidates_proposed as f64;
    out[1] = e.diag.candidates_evaluated as f64;
    out[2] = e.diag.candidate_pixels_evaluated as f64;
    out[3] = e.diag.containment_fast_accepted as f64;
    out[4] = e.diag.containment_fallbacks as f64;
    out[5] = e.diag.containment_rejected as f64;
    out[6] = e.diag.candidate_upper_bound_rejected as f64;
    out[7] = e.diag.candidate_after_sse_early_rejected as f64;
    out[8] = e.cache.hits as f64;
    out[9] = e.cache.misses as f64;
    out[10] = e.cache.evictions as f64;
    out[11] = e.cache.rasters_allocated as f64;
}

#[no_mangle]
pub unsafe extern "C" fn engine_write_preview_rgba(ptr: *mut CollageEngine, out_ptr: *mut u8) {
    let e = engine_ref(ptr);
    let out = slice_from_raw_mut(out_ptr, e.canvas.len());
    for i in (0..e.canvas.len()).step_by(4) {
        let a = e.canvas[i + 3];
        if a > 1.0e-6 {
            let af = (a / 255.0).max(1.0e-6);
            out[i] = (e.canvas[i] / af).round().clamp(0.0, 255.0) as u8;
            out[i + 1] = (e.canvas[i + 1] / af).round().clamp(0.0, 255.0) as u8;
            out[i + 2] = (e.canvas[i + 2] / af).round().clamp(0.0, 255.0) as u8;
            out[i + 3] = a.round().clamp(0.0, 255.0) as u8;
        } else {
            out[i] = 0;
            out[i + 1] = 0;
            out[i + 2] = 0;
            out[i + 3] = 0;
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn engine_export_tile_count(ptr: *mut CollageEngine) -> u32 {
    engine_ref(ptr).active_tile_count
}

#[no_mangle]
pub unsafe extern "C" fn engine_export_tiles(
    ptr: *mut CollageEngine,
    out_source_ids: *mut u32,
    out_f64_params: *mut f64,
) {
    let e = engine_ref(ptr);
    let count = e.active_tile_count as usize;
    let ids = slice_from_raw_mut(out_source_ids, count);
    let params = slice_from_raw_mut(out_f64_params, count * 6);
    let mut k = 0usize;
    for t in &e.tiles {
        if !t.active {
            continue;
        }
        ids[k] = t.source_id as u32;
        let p = k * 6;
        params[p] = t.center_x;
        params[p + 1] = t.center_y;
        params[p + 2] = t.sx_internal;
        params[p + 3] = t.sy_internal;
        params[p + 4] = t.r_deg;
        params[p + 5] = t.gain_mse;
        k += 1;
    }
}

#[no_mangle]
pub unsafe extern "C" fn engine_rng_state(ptr: *mut CollageEngine) -> u32 {
    engine_ref(ptr).rng.state
}

#[no_mangle]
pub unsafe extern "C" fn engine_rng_has_spare(ptr: *mut CollageEngine) -> u32 {
    if engine_ref(ptr).rng.spare_normal.is_some() { 1 } else { 0 }
}

#[no_mangle]
pub unsafe extern "C" fn engine_rng_spare(ptr: *mut CollageEngine) -> f64 {
    engine_ref(ptr).rng.spare_normal.unwrap_or(0.0)
}

#[no_mangle]
pub unsafe extern "C" fn engine_set_rng(ptr: *mut CollageEngine, state: u32, has_spare: u32, spare: f64) {
    let e = engine_mut(ptr);
    e.rng.state = if state == 0 { 0x9e37_79b9 } else { state };
    e.rng.spare_normal = if has_spare != 0 { Some(spare) } else { None };
}

#[no_mangle]
pub unsafe extern "C" fn engine_export_source_stats(
    ptr: *mut CollageEngine,
    out_counts_ptr: *mut i32,
    out_floats_ptr: *mut f64,
) {
    let e = engine_ref(ptr);
    let stats = e.memory.source_stats_slice();
    let counts = slice_from_raw_mut(out_counts_ptr, stats.len() * 2);
    let floats = slice_from_raw_mut(out_floats_ptr, stats.len() * 2);
    for (i, s) in stats.iter().enumerate() {
        counts[i * 2] = s.trials;
        counts[i * 2 + 1] = s.accepted;
        floats[i * 2] = s.gain_sum;
        floats[i * 2 + 1] = s.ema_gain;
    }
}

#[no_mangle]
pub unsafe extern "C" fn engine_color_stat_count(ptr: *mut CollageEngine) -> u32 {
    engine_ref(ptr).memory.color_stats_len() as u32
}

#[no_mangle]
pub unsafe extern "C" fn engine_export_color_stats(
    ptr: *mut CollageEngine,
    out_keys_ptr: *mut u64,
    out_counts_ptr: *mut i32,
    out_floats_ptr: *mut f64,
) {
    let e = engine_ref(ptr);
    let n = e.memory.color_stats_len();
    let keys = slice_from_raw_mut(out_keys_ptr, n);
    let counts = slice_from_raw_mut(out_counts_ptr, n * 2);
    let floats = slice_from_raw_mut(out_floats_ptr, n * 2);
    for (i, (k, s)) in e.memory.color_stats_iter().enumerate() {
        keys[i] = k;
        counts[i * 2] = s.trials;
        counts[i * 2 + 1] = s.accepted;
        floats[i * 2] = s.gain_sum;
        floats[i * 2 + 1] = s.ema_gain;
    }
}

#[no_mangle]
pub unsafe extern "C" fn engine_restore_memory(
    ptr: *mut CollageEngine,
    n_sources: u32,
    src_counts_ptr: *const i32,
    src_floats_ptr: *const f64,
    n_color: u32,
    color_keys_ptr: *const u64,
    color_counts_ptr: *const i32,
    color_floats_ptr: *const f64,
) {
    let e = engine_mut(ptr);
    let ns = n_sources as usize;
    let src_counts = slice_from_raw(src_counts_ptr, ns * 2);
    let src_floats = slice_from_raw(src_floats_ptr, ns * 2);
    let mut src_stats = Vec::with_capacity(ns);
    for i in 0..ns {
        src_stats.push(MemStat {
            trials: src_counts[i * 2],
            accepted: src_counts[i * 2 + 1],
            gain_sum: src_floats[i * 2],
            ema_gain: src_floats[i * 2 + 1],
        });
    }

    let nc = n_color as usize;
    let c_keys = slice_from_raw(color_keys_ptr, nc);
    let c_counts = slice_from_raw(color_counts_ptr, nc * 2);
    let c_floats = slice_from_raw(color_floats_ptr, nc * 2);
    let mut color_stats = Vec::with_capacity(nc);
    for i in 0..nc {
        color_stats.push((
            c_keys[i],
            MemStat {
                trials: c_counts[i * 2],
                accepted: c_counts[i * 2 + 1],
                gain_sum: c_floats[i * 2],
                ema_gain: c_floats[i * 2 + 1],
            },
        ));
    }

    e.memory.restore_stats(&src_stats, &color_stats);
}

#[no_mangle]
pub unsafe extern "C" fn engine_restore_tiles(
    ptr: *mut CollageEngine,
    count: u32,
    source_ids_ptr: *const u32,
    params_ptr: *const f64,
    accepted: u32,
    rejected: u32,
    pruned: u32,
    replaced: u32,
) -> u32 {
    let e = engine_mut(ptr);
    let n = count as usize;
    let source_ids = slice_from_raw(source_ids_ptr, n);
    let params = slice_from_raw(params_ptr, n * 6);
    if e.restore_tiles(source_ids, params, accepted, rejected, pruned, replaced) {
        1
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rng::{clamp_f64, clamp_i32, SeededRandom};

    #[test]
    fn wasm_alloc_and_dealloc_work() {
        let ptr = wasm_alloc(128);
        assert!(!ptr.is_null());
        // SAFETY: `ptr` was allocated with 128 zeroed bytes by `wasm_alloc`.
        let slice = unsafe { slice_from_raw(ptr, 128) };
        assert!(slice.iter().all(|&b| b == 0));
        // SAFETY: `ptr` was allocated by `wasm_alloc(128)`.
        unsafe { wasm_dealloc(ptr, 128) };
    }

    #[test]
    fn rng_is_deterministic_for_same_seed() {
        let mut a = SeededRandom::new(42);
        let mut b = SeededRandom::new(42);
        for _ in 0..16 {
            assert_eq!(a.next_f64(), b.next_f64());
        }
    }

    #[test]
    fn numeric_clamp_bounds() {
        assert_eq!(clamp_i32(-5, 0, 10), 0);
        assert_eq!(clamp_i32(15, 0, 10), 10);
        assert_eq!(clamp_f64(0.5, 0.0, 1.0), 0.5);
        assert_eq!(clamp_f64(-2.0, 0.0, 1.0), 0.0);
    }

    #[test]
    fn engine_create_and_destroy_roundtrip() {
        let w = 4i32;
        let h = 4i32;
        let n = (w * h) as usize;
        let target = vec![128u8; n * 4];
        let mask = vec![1u8; n];
        let placement = vec![1u8; n];
        let settings = [
            10.0, 8.0, 4.0, 4.0, 12.0, 0.2, 1.0, 2.0, 0.5, 10.0, 0.5, 12.0, 64.0, 4.0, 32.0,
            0.5, 0.5, 10.0, 10.0, 2.0, 4.0, 0.5, 0.1, 20.0, 32.0, 4.0, 256.0,
        ];
        // SAFETY: All slices have valid lengths matching `w * h` and `27`.
        let ptr = unsafe {
            engine_create(
                w,
                h,
                7,
                target.as_ptr(),
                mask.as_ptr(),
                placement.as_ptr(),
                settings.as_ptr(),
            )
        };
        assert!(!ptr.is_null());
        // SAFETY: `ptr` was returned by `engine_create`.
        unsafe { engine_destroy(ptr) };
    }
}
