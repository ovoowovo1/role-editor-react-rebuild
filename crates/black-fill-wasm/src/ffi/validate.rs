use crate::validator::{
    accumulate_tile_redundancy, eval_precision_tile, validate_stack, validate_white_stack,
};
use crate::{get_grid, BfEngine};
use super::read_poses_into;
use wasm_ffi_common::{engine_mut, slice_from_raw, slice_from_raw_mut};

#[no_mangle]
pub unsafe extern "C" fn bf_validate_stack(
    ptr: *mut BfEngine,
    grid_id: usize,
    threshold: i32,
    poses_ptr: *const f64,
    pose_count: usize,
    out_mask_ptr: *mut u8,
    out_metrics_ptr: *mut f64,
) -> i32 {
    let eng = engine_mut(ptr);
    let Some(g) = get_grid(&eng.grids, grid_id) else {
        return 0;
    };
    read_poses_into(&mut eng.poses_scratch, poses_ptr, pose_count);
    let out_mask = slice_from_raw_mut(out_mask_ptr, g.zone.len());
    let out_metrics: &mut [f64; 8] = slice_from_raw_mut(out_metrics_ptr, 8).try_into().unwrap();
    validate_stack(
        &eng.poses_scratch,
        &eng.sprites,
        g,
        threshold,
        &mut eng.val_scratch,
        out_mask,
        out_metrics,
    )
}

#[no_mangle]
pub unsafe extern "C" fn bf_validate_white(
    ptr: *mut BfEngine,
    grid_id: usize,
    threshold: i32,
    concentrate_cyan: i32,
    poses_ptr: *const f64,
    pose_count: usize,
    out_mask_ptr: *mut u8,
    out_cells_ptr: *mut u8,
    out_metrics_ptr: *mut f64,
) -> i32 {
    let eng = engine_mut(ptr);
    let Some(g) = get_grid(&eng.grids, grid_id) else {
        return 0;
    };
    read_poses_into(&mut eng.poses_scratch, poses_ptr, pose_count);
    let out_mask = slice_from_raw_mut(out_mask_ptr, g.zone.len());
    let out_cells = slice_from_raw_mut(out_cells_ptr, g.zone.len());
    let out_metrics: &mut [f64; 7] = slice_from_raw_mut(out_metrics_ptr, 7).try_into().unwrap();
    validate_white_stack(
        &eng.poses_scratch,
        &eng.sprites,
        g,
        threshold,
        concentrate_cyan,
        &mut eng.val_scratch,
        out_mask,
        out_cells,
        out_metrics,
    )
}

#[no_mangle]
pub unsafe extern "C" fn bf_set_precision_cells(
    ptr: *mut BfEngine,
    cells_ptr: *const u8,
    len: usize,
) {
    let eng = engine_mut(ptr);
    eng.precision_cells.clear();
    if !cells_ptr.is_null() && len > 0 {
        eng.precision_cells
            .extend_from_slice(slice_from_raw(cells_ptr, len));
    }
}

#[no_mangle]
pub unsafe extern "C" fn bf_eval_precision_tile(
    ptr: *mut BfEngine,
    grid_id: usize,
    poses_ptr: *const f64,
    pose_count: usize,
    white_flag: i32,
    threshold: i32,
    cyan_limit: i32,
    lock_coverage: i32,
    prior_cells_ptr: *const u8,
    out_cells_ptr: *mut u8,
    out_leak_indices_ptr: *mut u32,
    max_leaks: usize,
    out_metrics_ptr: *mut f64,
    prior_proof_ptr: *const u8,
    out_proof_ptr: *mut u8,
) -> i32 {
    let eng = engine_mut(ptr);
    let Some(g) = get_grid(&eng.grids, grid_id) else {
        return 1;
    };
    let n = g.zone.len();
    read_poses_into(&mut eng.poses_scratch, poses_ptr, pose_count);
    let prior_cells = if prior_cells_ptr.is_null() {
        None
    } else {
        Some(slice_from_raw(prior_cells_ptr, n))
    };
    let out_cells = slice_from_raw_mut(out_cells_ptr, n);
    let out_leak_indices = if out_leak_indices_ptr.is_null() || max_leaks == 0 {
        &mut []
    } else {
        slice_from_raw_mut(out_leak_indices_ptr, max_leaks)
    };
    let out_metrics: &mut [f64; 6] = slice_from_raw_mut(out_metrics_ptr, 6).try_into().unwrap();
    eval_precision_tile(
        &eng.poses_scratch,
        &eng.sprites,
        g,
        white_flag != 0,
        threshold,
        cyan_limit,
        lock_coverage != 0,
        prior_cells,
        &mut eng.val_scratch,
        out_cells,
        out_leak_indices,
        out_metrics,
        if prior_proof_ptr.is_null() {
            None
        } else {
            Some(slice_from_raw(prior_proof_ptr, n))
        },
        if out_proof_ptr.is_null() {
            None
        } else {
            Some(slice_from_raw_mut(out_proof_ptr, n))
        },
    )
}

#[no_mangle]
pub unsafe extern "C" fn bf_accumulate_tile_redundancy(
    ptr: *mut BfEngine,
    grid_id: usize,
    poses_ptr: *const f64,
    global_indices_ptr: *const u32,
    pose_count: usize,
    total_poses: usize,
    white_flag: i32,
    threshold: i32,
    out_sole_solid_ptr: *mut u32,
    out_sole_mask_ptr: *mut u32,
) {
    if pose_count == 0 || total_poses == 0 || poses_ptr.is_null() || global_indices_ptr.is_null() {
        return;
    }
    let eng = engine_mut(ptr);
    let Some(g) = get_grid(&eng.grids, grid_id) else {
        return;
    };
    read_poses_into(&mut eng.poses_scratch, poses_ptr, pose_count);
    let global_indices = slice_from_raw(global_indices_ptr, pose_count);
    let out_sole_solid = slice_from_raw_mut(out_sole_solid_ptr, total_poses);
    let out_sole_mask = slice_from_raw_mut(out_sole_mask_ptr, total_poses);
    accumulate_tile_redundancy(
        &eng.poses_scratch,
        global_indices,
        &eng.sprites,
        g,
        white_flag != 0,
        threshold,
        &mut eng.red_scratch,
        out_sole_solid,
        out_sole_mask,
    );
}
