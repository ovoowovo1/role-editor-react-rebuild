use crate::compositor::{composite_stack, score_pose_rim, PoseData};
use crate::geometry::{contained, FullPose};
use crate::stamp::compute_stamp;
use crate::white_geom;
use crate::{get_grid, BfEngine};
use super::read_poses_into;
use wasm_ffi_common::{engine_mut, engine_ref, slice_from_raw, slice_from_raw_mut};

#[no_mangle]
pub unsafe extern "C" fn bf_composite(
    ptr: *mut BfEngine,
    grid_id: usize,
    poses_ptr: *const f64,
    pose_count: usize,
    dst_ptr: *mut u8,
) {
    let eng = engine_mut(ptr);
    let Some(g) = get_grid(&eng.grids, grid_id) else {
        return;
    };
    let dst = slice_from_raw_mut(dst_ptr, g.zone.len() * 4);
    read_poses_into(&mut eng.poses_scratch, poses_ptr, pose_count);
    composite_stack(&eng.poses_scratch, &eng.sprites, g, dst);
}

#[no_mangle]
pub unsafe extern "C" fn bf_all_contained(
    ptr: *mut BfEngine,
    grid_id: usize,
    poses_ptr: *const f64,
    pose_count: usize,
) -> i32 {
    let eng = engine_mut(ptr);
    let Some(g) = get_grid(&eng.grids, grid_id) else {
        return 0;
    };
    read_poses_into(&mut eng.poses_scratch, poses_ptr, pose_count);
    let mut hull = core::mem::take(&mut eng.opt.world_hull_scratch);
    let mut ok = 1;
    for p in &eng.poses_scratch {
        let fp = FullPose {
            sprite_id: p.sprite_id,
            x: p.x,
            y: p.y,
            sx: p.sx,
            sy: p.sy,
            deg: 0.0,
            cos: p.cos,
            sin: p.sin,
        };
        if !contained(&fp, &eng.sprites[p.sprite_id].geom, &g.geom, &mut hull) {
            ok = 0;
            break;
        }
    }
    eng.opt.world_hull_scratch = hull;
    ok
}

#[no_mangle]
pub unsafe extern "C" fn bf_stamp(
    ptr: *mut BfEngine,
    grid_id: usize,
    sprite_id: usize,
    x: f64,
    y: f64,
    sx: f64,
    sy: f64,
    cos: f64,
    sin: f64,
    focus_x: f64,
    focus_y: f64,
    extent: f64,
    threshold: f64,
    out_words_ptr: *mut i32,
    out_solid_ptr: *mut i32,
    out_tint_ptr: *mut i32,
    out_stats_ptr: *mut f64,
) -> usize {
    let eng = engine_mut(ptr);
    let Some(g) = get_grid(&eng.grids, grid_id) else {
        return 0;
    };
    let m = &eng.sprites[sprite_id];
    let words_len = (g.zone.len() + 31) / 32;
    let out_words = slice_from_raw_mut(out_words_ptr, words_len);
    let out_solid = slice_from_raw_mut(out_solid_ptr, words_len);
    let out_tint = slice_from_raw_mut(out_tint_ptr, words_len);
    let out_stats = slice_from_raw_mut(out_stats_ptr, 2);
    let p = PoseData {
        sprite_id,
        x,
        y,
        sx,
        sy,
        cos,
        sin,
    };
    let (count, area, inward) = compute_stamp(
        &p,
        m,
        g,
        focus_x,
        focus_y,
        extent,
        threshold,
        &mut eng.solid_words_scratch,
        &mut eng.tint_words_scratch,
        out_words,
        out_solid,
        out_tint,
    );
    out_stats[0] = area as f64;
    out_stats[1] = inward;
    count
}

#[no_mangle]
pub unsafe extern "C" fn bf_build_sink_mask(
    zone_ptr: *const u8,
    mask_ptr: *const u8,
    width: usize,
    height: usize,
    out_ptr: *mut u8,
) {
    let n = width * height;
    if n == 0 || zone_ptr.is_null() || out_ptr.is_null() {
        return;
    }
    let zone = slice_from_raw(zone_ptr, n);
    let mask = if mask_ptr.is_null() {
        None
    } else {
        Some(slice_from_raw(mask_ptr, n))
    };
    let out = slice_from_raw_mut(out_ptr, n);
    white_geom::build_sink_mask(zone, mask, width, height, out);
}

#[no_mangle]
pub unsafe extern "C" fn bf_find_sink_rects(
    width: usize,
    height: usize,
    gx0: f64,
    gy0: f64,
    step: f64,
    zone_ptr: *const u8,
    sink_ptr: *const u8,
    cells_ptr: *const u8,
    angle: f64,
    out_ptr: *mut f64,
) -> usize {
    let n = width * height;
    if n == 0 || zone_ptr.is_null() || sink_ptr.is_null() || out_ptr.is_null() {
        return 0;
    }
    let zone = slice_from_raw(zone_ptr, n);
    let sink = slice_from_raw(sink_ptr, n);
    let cells = if cells_ptr.is_null() {
        None
    } else {
        Some(slice_from_raw(cells_ptr, n))
    };
    let out = slice_from_raw_mut(out_ptr, 24);
    white_geom::find_sink_rects(width, height, gx0, gy0, step, zone, sink, cells, angle, out)
}

#[no_mangle]
pub unsafe extern "C" fn bf_split_connected_mask(
    width: usize,
    height: usize,
    sink_ptr: *const u8,
    visited_ptr: *mut u8,
    out_indices_ptr: *mut u32,
    out_offsets_ptr: *mut u32,
) -> usize {
    let n = width * height;
    if n == 0
        || sink_ptr.is_null()
        || visited_ptr.is_null()
        || out_indices_ptr.is_null()
        || out_offsets_ptr.is_null()
    {
        return 0;
    }
    let sink = slice_from_raw(sink_ptr, n);
    let visited = slice_from_raw_mut(visited_ptr, n);
    let out_indices = slice_from_raw_mut(out_indices_ptr, n);
    let out_offsets = slice_from_raw_mut(out_offsets_ptr, n + 1);
    white_geom::split_connected_mask(width, height, sink, visited, out_indices, out_offsets)
}

#[no_mangle]
pub unsafe extern "C" fn bf_eval_block_under_cur(
    ptr: *mut BfEngine,
    grid_id: usize,
    poses_ptr: *const f64,
    pose_count: usize,
    cur_rgba_ptr: *const u8,
    opaque_above_ptr: *const f32,
    out_mask_ptr: *mut u8,
    threshold: u32,
    max_outside_cyan: f64,
    out_ratios_ptr: *mut f64,
) -> i32 {
    if ptr.is_null()
        || cur_rgba_ptr.is_null()
        || opaque_above_ptr.is_null()
        || out_ratios_ptr.is_null()
    {
        return 0;
    }
    let eng = engine_mut(ptr);
    let Some(g) = get_grid(&eng.grids, grid_id) else {
        return 0;
    };
    let n = g.zone.len();
    if n == 0 {
        return 0;
    }
    read_poses_into(&mut eng.poses_scratch, poses_ptr, pose_count);
    if eng.val_scratch.pixels.len() < n * 4 {
        eng.val_scratch.pixels.resize(n * 4, 0);
    }
    let cur_rgba = slice_from_raw(cur_rgba_ptr, n * 4);
    let opaque_above = slice_from_raw(opaque_above_ptr, n);
    let out_mask = if out_mask_ptr.is_null() {
        None
    } else {
        Some(slice_from_raw_mut(out_mask_ptr, n))
    };
    let out_ratios = slice_from_raw_mut(out_ratios_ptr, 2);
    white_geom::eval_block_under_cur(
        g,
        &eng.sprites,
        &eng.poses_scratch,
        cur_rgba,
        opaque_above,
        &mut eng.val_scratch.pixels[..n * 4],
        out_mask,
        threshold,
        max_outside_cyan,
        out_ratios,
    )
}

#[no_mangle]
pub unsafe extern "C" fn bf_score_pose_rim(
    ptr: *mut BfEngine,
    sprite_id: usize,
    px: f64,
    py: f64,
    sx: f64,
    sy: f64,
    cos: f64,
    sin: f64,
    gx: f64,
    gy: f64,
    step: f64,
    gw: usize,
    gh: usize,
    white_flag: i32,
    threshold: f64,
    cyan_limit: f64,
) -> f64 {
    let eng = engine_ref(ptr);
    let m = &eng.sprites[sprite_id];
    score_pose_rim(
        m,
        px,
        py,
        sx,
        sy,
        cos,
        sin,
        gx,
        gy,
        step,
        gw,
        gh,
        &eng.precision_cells,
        white_flag != 0,
        threshold,
        cyan_limit,
    )
}
