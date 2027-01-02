use crate::compositor::PoseData;
use crate::geometry::FullPose;
use crate::optimizer::{
    commit_layer, eval_pose, grow_stroke, prepare_sweep, repack_find_worst, search_contour_layer,
    search_layout_layer, set_layer_context,
};
use crate::{get_grid, BfEngine};
use super::{read_poses_into, write_out_pose};
use wasm_ffi_common::{engine_mut, engine_ref, slice_from_raw};

#[no_mangle]
pub unsafe extern "C" fn bf_opt_prepare_sweep(
    ptr: *mut BfEngine,
    grid_id: usize,
    poses_ptr: *const f64,
    pose_count: usize,
) {
    let eng = engine_mut(ptr);
    let Some(g) = get_grid(&eng.grids, grid_id) else {
        return;
    };
    read_poses_into(&mut eng.poses_scratch, poses_ptr, pose_count);
    prepare_sweep(&mut eng.opt, &eng.poses_scratch, &eng.sprites, g);
}

#[no_mangle]
pub unsafe extern "C" fn bf_opt_set_layer(
    ptr: *mut BfEngine,
    grid_id: usize,
    layer_idx: usize,
    threshold: f64,
    penalty: f64,
    mode: i32,
) {
    let eng = engine_mut(ptr);
    let Some(g) = get_grid(&eng.grids, grid_id) else {
        return;
    };
    set_layer_context(&mut eng.opt, g, layer_idx, threshold, penalty, mode);
}

#[no_mangle]
pub unsafe extern "C" fn bf_opt_eval_pose(
    ptr: *mut BfEngine,
    grid_id: usize,
    sprite_id: usize,
    x: f64,
    y: f64,
    sx: f64,
    sy: f64,
    cos: f64,
    sin: f64,
) -> f64 {
    let eng = engine_ref(ptr);
    let Some(g) = get_grid(&eng.grids, grid_id) else {
        return 0.0;
    };
    let p = PoseData {
        sprite_id,
        x,
        y,
        sx,
        sy,
        cos,
        sin,
    };
    eval_pose(&eng.opt, &p, &eng.sprites, g)
}

#[no_mangle]
pub unsafe extern "C" fn bf_opt_commit_layer(
    ptr: *mut BfEngine,
    grid_id: usize,
    sprite_id: usize,
    x: f64,
    y: f64,
    sx: f64,
    sy: f64,
    cos: f64,
    sin: f64,
) {
    let eng = engine_mut(ptr);
    let Some(g) = get_grid(&eng.grids, grid_id) else {
        return;
    };
    let p = PoseData {
        sprite_id,
        x,
        y,
        sx,
        sy,
        cos,
        sin,
    };
    commit_layer(&mut eng.opt, &p, &eng.sprites, g);
}

#[no_mangle]
pub unsafe extern "C" fn bf_opt_search_layout_layer(
    ptr: *mut BfEngine,
    grid_id: usize,
    sprite_id: usize,
    x: f64,
    y: f64,
    sx: f64,
    sy: f64,
    deg: f64,
    cos: f64,
    sin: f64,
    out_pose_ptr: *mut f64,
) -> f64 {
    let eng = engine_mut(ptr);
    let Some(g) = get_grid(&eng.grids, grid_id) else {
        return 0.0;
    };
    let initial = FullPose {
        sprite_id,
        x,
        y,
        sx,
        sy,
        deg,
        cos,
        sin,
    };
    let (best, score) = search_layout_layer(&mut eng.opt, initial, &eng.sprites, g);
    write_out_pose(out_pose_ptr, &best);
    score
}

#[no_mangle]
pub unsafe extern "C" fn bf_opt_search_contour_layer(
    ptr: *mut BfEngine,
    grid_id: usize,
    sprite_id: usize,
    x: f64,
    y: f64,
    sx: f64,
    sy: f64,
    deg: f64,
    cos: f64,
    sin: f64,
    out_pose_ptr: *mut f64,
) -> f64 {
    let eng = engine_mut(ptr);
    let Some(g) = get_grid(&eng.grids, grid_id) else {
        return 0.0;
    };
    let initial = FullPose {
        sprite_id,
        x,
        y,
        sx,
        sy,
        deg,
        cos,
        sin,
    };
    let (best, score) = search_contour_layer(&mut eng.opt, initial, &eng.sprites, g);
    write_out_pose(out_pose_ptr, &best);
    score
}

#[no_mangle]
pub unsafe extern "C" fn bf_opt_repack_find_worst(
    ptr: *mut BfEngine,
    grid_id: usize,
    poses_ptr: *const f64,
    pose_count: usize,
    threshold: f64,
    penalty: f64,
    out_cost: *mut f64,
) -> isize {
    let eng = engine_mut(ptr);
    let Some(g) = get_grid(&eng.grids, grid_id) else {
        return -1;
    };
    read_poses_into(&mut eng.poses_scratch, poses_ptr, pose_count);
    let (index, cost) = repack_find_worst(
        &mut eng.opt,
        &eng.poses_scratch,
        &eng.sprites,
        g,
        threshold,
        penalty,
    );
    if !out_cost.is_null() {
        out_cost.write_unaligned(cost);
    }
    index
}

#[no_mangle]
pub unsafe extern "C" fn bf_opt_grow_stroke(
    ptr: *mut BfEngine,
    grid_id: usize,
    sprite_id: usize,
    x: f64,
    y: f64,
    sx: f64,
    sy: f64,
    deg: f64,
    cos: f64,
    sin: f64,
    mask_ptr: *const i32,
    mask_words_len: usize,
    threshold: f64,
    out_pose_ptr: *mut f64,
) -> f64 {
    let eng = engine_mut(ptr);
    let Some(g) = get_grid(&eng.grids, grid_id) else {
        return f64::NEG_INFINITY;
    };
    let mask = slice_from_raw(mask_ptr, mask_words_len);
    let initial = FullPose {
        sprite_id,
        x,
        y,
        sx,
        sy,
        deg,
        cos,
        sin,
    };
    let (best, score) = grow_stroke(&mut eng.opt, initial, &eng.sprites, g, mask, threshold);
    write_out_pose(out_pose_ptr, &best);
    score
}
