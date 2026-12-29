mod compositor;
mod geometry;
mod optimizer;
mod stamp;
mod validator;
mod white_geom;

use core::slice;
use crate::compositor::{
    composite_stack, compute_opaque_bounds, compute_zone_row_span, score_pose_rim, GridData,
    PoseData, SpriteData,
};
use crate::geometry::{contained, FullPose, ShapeGeom, SpriteGeom};
use crate::optimizer::{
    commit_layer, eval_pose, grow_stroke, prepare_sweep, repack_find_worst, search_contour_layer,
    search_layout_layer, set_layer_context, OptState,
};
use crate::stamp::compute_stamp;
use crate::validator::{
    accumulate_tile_redundancy, eval_precision_tile, validate_stack, validate_white_stack,
};

pub struct BfEngine {
    sprites: Vec<SpriteData>,
    grids: Vec<GridData>,
    opt: OptState,
    poses_scratch: Vec<PoseData>,
    pixels_scratch: Vec<u8>,
    patches_scratch: Vec<u8>,
    queue_scratch: Vec<usize>,
    solid_words_scratch: Vec<i32>,
    tint_words_scratch: Vec<i32>,
    precision_cells: Vec<u8>,
    red_solid_count: Vec<u16>,
    red_sole_solid_owner: Vec<i32>,
    red_semi_remain: Vec<f32>,
    red_semi_count: Vec<u16>,
    red_sole_semi_owner: Vec<i32>,
    red_highest_color: Vec<i32>,
    red_solid_above_color: Vec<u16>,
    red_sole_mask_owner: Vec<i32>,
}

impl BfEngine {
    fn new() -> Self {
        Self {
            sprites: Vec::new(),
            grids: Vec::new(),
            opt: OptState::new(),
            poses_scratch: Vec::new(),
            pixels_scratch: Vec::new(),
            patches_scratch: Vec::new(),
            queue_scratch: Vec::new(),
            solid_words_scratch: Vec::new(),
            tint_words_scratch: Vec::new(),
            precision_cells: Vec::new(),
            red_solid_count: Vec::new(),
            red_sole_solid_owner: Vec::new(),
            red_semi_remain: Vec::new(),
            red_semi_count: Vec::new(),
            red_sole_semi_owner: Vec::new(),
            red_highest_color: Vec::new(),
            red_solid_above_color: Vec::new(),
            red_sole_mask_owner: Vec::new(),
        }
    }
}

#[no_mangle]
pub extern "C" fn wasm_alloc(bytes: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(bytes);
    let ptr = buf.as_mut_ptr();
    core::mem::forget(buf);
    ptr
}

#[no_mangle]
pub unsafe extern "C" fn wasm_dealloc(ptr: *mut u8, bytes: usize) {
    if !ptr.is_null() && bytes > 0 {
        drop(Vec::from_raw_parts(ptr, 0, bytes));
    }
}

#[no_mangle]
pub extern "C" fn bf_engine_create() -> *mut BfEngine {
    Box::into_raw(Box::new(BfEngine::new()))
}

#[no_mangle]
pub unsafe extern "C" fn bf_engine_destroy(ptr: *mut BfEngine) {
    if !ptr.is_null() {
        drop(Box::from_raw(ptr));
    }
}

#[no_mangle]
pub unsafe extern "C" fn bf_register_sprite(
    ptr: *mut BfEngine,
    width: usize,
    height: usize,
    origin_x: f64,
    origin_y: f64,
    rgba_ptr: *const u8,
) -> usize {
    let eng = &mut *ptr;
    let rgba = slice::from_raw_parts(rgba_ptr, width * height * 4).to_vec();
    let opaque_bounds = compute_opaque_bounds(&rgba, width, height);
    let id = eng.sprites.len();
    eng.sprites.push(SpriteData {
        width,
        height,
        origin_x,
        origin_y,
        rgba,
        opaque_bounds,
        geom: SpriteGeom::empty(),
    });
    id
}

#[no_mangle]
pub unsafe extern "C" fn bf_register_sprite_geom(
    ptr: *mut BfEngine,
    sprite_id: usize,
    core_x: f64,
    core_y: f64,
    area: f64,
    hull_ptr: *const f64,
    hull_f64_len: usize,
) {
    let eng = &mut *ptr;
    let m = &mut eng.sprites[sprite_id];
    let hull = if !hull_ptr.is_null() && hull_f64_len > 0 {
        slice::from_raw_parts(hull_ptr, hull_f64_len).to_vec()
    } else {
        Vec::new()
    };
    m.geom = SpriteGeom {
        core_x,
        core_y,
        area,
        hull,
    };
}

#[no_mangle]
pub unsafe extern "C" fn bf_register_grid(
    ptr: *mut BfEngine,
    gx: f64,
    gy: f64,
    step: f64,
    width: usize,
    height: usize,
    total: f64,
    zone_ptr: *const u8,
    dist_ptr: *const f32,
    contrast_ptr: *const f32,
    has_contrast: i32,
    bg_ptr: *const f32,
    has_bg: i32,
) -> usize {
    let eng = &mut *ptr;
    let n = width * height;
    let zone = slice::from_raw_parts(zone_ptr, n).to_vec();
    let zone_row_span = compute_zone_row_span(&zone, width, height);
    let distance = if !dist_ptr.is_null() {
        slice::from_raw_parts(dist_ptr, n).to_vec()
    } else {
        Vec::new()
    };
    let contrast = if has_contrast != 0 && !contrast_ptr.is_null() {
        slice::from_raw_parts(contrast_ptr, n).to_vec()
    } else {
        Vec::new()
    };
    let backdrop_rgba = if has_bg != 0 && !bg_ptr.is_null() {
        slice::from_raw_parts(bg_ptr, n * 4).to_vec()
    } else {
        Vec::new()
    };
    let id = eng.grids.len();
    eng.grids.push(GridData {
        x: gx,
        y: gy,
        step,
        width,
        height,
        total,
        zone,
        zone_row_span,
        distance,
        contrast,
        backdrop_rgba,
        has_backdrop: has_bg != 0 && !bg_ptr.is_null(),
        geom: ShapeGeom::empty(),
    });
    id
}

#[no_mangle]
pub unsafe extern "C" fn bf_register_shape_geom(
    ptr: *mut BfEngine,
    grid_id: usize,
    range: f64,
    poly_ptr: *const f64,
    poly_f64_len: usize,
    edges_ptr: *const f64,
    edges_f64_len: usize,
) {
    let eng = &mut *ptr;
    let g = &mut eng.grids[grid_id];
    let polygon = if !poly_ptr.is_null() && poly_f64_len > 0 {
        slice::from_raw_parts(poly_ptr, poly_f64_len).to_vec()
    } else {
        Vec::new()
    };
    let edges = if !edges_ptr.is_null() && edges_f64_len > 0 {
        slice::from_raw_parts(edges_ptr, edges_f64_len).to_vec()
    } else {
        Vec::new()
    };
    g.geom = ShapeGeom::from_parts(range, polygon, edges);
}

#[inline(always)]
unsafe fn read_poses_into(out: &mut Vec<PoseData>, poses_ptr: *const f64, count: usize) {
    let raw = slice::from_raw_parts(poses_ptr, count * 7);
    out.clear();
    if out.capacity() < count {
        out.reserve(count - out.capacity());
    }
    for i in 0..count {
        let b = i * 7;
        out.push(PoseData {
            sprite_id: raw[b] as usize,
            x: raw[b + 1],
            y: raw[b + 2],
            sx: raw[b + 3],
            sy: raw[b + 4],
            cos: raw[b + 5],
            sin: raw[b + 6],
        });
    }
}

#[no_mangle]
pub unsafe extern "C" fn bf_composite(
    ptr: *mut BfEngine,
    grid_id: usize,
    poses_ptr: *const f64,
    pose_count: usize,
    dst_ptr: *mut u8,
) {
    let eng = &mut *ptr;
    let g = &eng.grids[grid_id];
    let dst = slice::from_raw_parts_mut(dst_ptr, g.zone.len() * 4);
    read_poses_into(&mut eng.poses_scratch, poses_ptr, pose_count);
    composite_stack(&eng.poses_scratch, &eng.sprites, g, dst);
}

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
    let eng = &mut *ptr;
    let g = &eng.grids[grid_id];
    read_poses_into(&mut eng.poses_scratch, poses_ptr, pose_count);
    let out_mask = slice::from_raw_parts_mut(out_mask_ptr, g.zone.len());
    let out_metrics = &mut *(out_metrics_ptr as *mut [f64; 8]);
    validate_stack(
        &eng.poses_scratch,
        &eng.sprites,
        g,
        threshold,
        &mut eng.pixels_scratch,
        &mut eng.patches_scratch,
        &mut eng.queue_scratch,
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
    let eng = &mut *ptr;
    let g = &eng.grids[grid_id];
    read_poses_into(&mut eng.poses_scratch, poses_ptr, pose_count);
    let out_mask = slice::from_raw_parts_mut(out_mask_ptr, g.zone.len());
    let out_cells = slice::from_raw_parts_mut(out_cells_ptr, g.zone.len());
    let out_metrics = &mut *(out_metrics_ptr as *mut [f64; 7]);
    validate_white_stack(
        &eng.poses_scratch,
        &eng.sprites,
        g,
        threshold,
        concentrate_cyan,
        &mut eng.pixels_scratch,
        &mut eng.patches_scratch,
        &mut eng.queue_scratch,
        out_mask,
        out_cells,
        out_metrics,
    )
}

#[no_mangle]
pub unsafe extern "C" fn bf_opt_prepare_sweep(
    ptr: *mut BfEngine,
    grid_id: usize,
    poses_ptr: *const f64,
    pose_count: usize,
) {
    let eng = &mut *ptr;
    let g = &eng.grids[grid_id];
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
    let eng = &mut *ptr;
    let g = &eng.grids[grid_id];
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
    let eng = &*ptr;
    let g = &eng.grids[grid_id];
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
    let eng = &mut *ptr;
    let g = &eng.grids[grid_id];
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
    let eng = &mut *ptr;
    let g = &eng.grids[grid_id];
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
    let out = slice::from_raw_parts_mut(out_pose_ptr, 7);
    out[0] = best.x;
    out[1] = best.y;
    out[2] = best.sx;
    out[3] = best.sy;
    out[4] = best.deg;
    out[5] = best.cos;
    out[6] = best.sin;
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
    let eng = &mut *ptr;
    let g = &eng.grids[grid_id];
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
    let out = slice::from_raw_parts_mut(out_pose_ptr, 7);
    out[0] = best.x;
    out[1] = best.y;
    out[2] = best.sx;
    out[3] = best.sy;
    out[4] = best.deg;
    out[5] = best.cos;
    out[6] = best.sin;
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
) -> isize {
    let eng = &mut *ptr;
    let g = &eng.grids[grid_id];
    read_poses_into(&mut eng.poses_scratch, poses_ptr, pose_count);
    repack_find_worst(&mut eng.opt, &eng.poses_scratch, &eng.sprites, g, threshold, penalty)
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
    let eng = &mut *ptr;
    let g = &eng.grids[grid_id];
    let mask = slice::from_raw_parts(mask_ptr, mask_words_len);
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
    let out = slice::from_raw_parts_mut(out_pose_ptr, 7);
    out[0] = best.x;
    out[1] = best.y;
    out[2] = best.sx;
    out[3] = best.sy;
    out[4] = best.deg;
    out[5] = best.cos;
    out[6] = best.sin;
    score
}

#[no_mangle]
pub unsafe extern "C" fn bf_all_contained(
    ptr: *mut BfEngine,
    grid_id: usize,
    poses_ptr: *const f64,
    pose_count: usize,
) -> i32 {
    let eng = &mut *ptr;
    let g = &eng.grids[grid_id];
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
    let eng = &mut *ptr;
    let g = &eng.grids[grid_id];
    let m = &eng.sprites[sprite_id];
    let words_len = (g.zone.len() + 31) / 32;
    let out_words = slice::from_raw_parts_mut(out_words_ptr, words_len);
    let out_solid = slice::from_raw_parts_mut(out_solid_ptr, words_len);
    let out_tint = slice::from_raw_parts_mut(out_tint_ptr, words_len);
    let out_stats = slice::from_raw_parts_mut(out_stats_ptr, 2);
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
    let zone = slice::from_raw_parts(zone_ptr, n);
    let mask = if mask_ptr.is_null() {
        None
    } else {
        Some(slice::from_raw_parts(mask_ptr, n))
    };
    let out = slice::from_raw_parts_mut(out_ptr, n);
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
    let zone = slice::from_raw_parts(zone_ptr, n);
    let sink = slice::from_raw_parts(sink_ptr, n);
    let cells = if cells_ptr.is_null() {
        None
    } else {
        Some(slice::from_raw_parts(cells_ptr, n))
    };
    let out = slice::from_raw_parts_mut(out_ptr, 24);
    white_geom::find_sink_rects(width, height, gx0, gy0, step, zone, sink, cells, angle, out)
}

#[no_mangle]
pub unsafe extern "C" fn bf_eval_block_merge(
    zone_ptr: *const u8,
    n: usize,
    total: u32,
    cur_rgba_ptr: *const u8,
    blk_rgba_ptr: *const u8,
    out_mask_ptr: *mut u8,
    threshold: u32,
    max_outside_cyan: f64,
    out_ratios_ptr: *mut f64,
) -> i32 {
    if n == 0
        || zone_ptr.is_null()
        || cur_rgba_ptr.is_null()
        || blk_rgba_ptr.is_null()
        || out_ratios_ptr.is_null()
    {
        return 0;
    }
    let zone = slice::from_raw_parts(zone_ptr, n);
    let cur_rgba = slice::from_raw_parts(cur_rgba_ptr, n * 4);
    let blk_rgba = slice::from_raw_parts(blk_rgba_ptr, n * 4);
    let out_mask = if out_mask_ptr.is_null() {
        None
    } else {
        Some(slice::from_raw_parts_mut(out_mask_ptr, n))
    };
    let out_ratios = slice::from_raw_parts_mut(out_ratios_ptr, 2);
    white_geom::eval_block_merge(
        zone,
        total,
        cur_rgba,
        blk_rgba,
        out_mask,
        threshold,
        max_outside_cyan,
        out_ratios,
    )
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
    let sink = slice::from_raw_parts(sink_ptr, n);
    let visited = slice::from_raw_parts_mut(visited_ptr, n);
    let out_indices = slice::from_raw_parts_mut(out_indices_ptr, n);
    let out_offsets = slice::from_raw_parts_mut(out_offsets_ptr, n + 1);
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
    let eng = &mut *ptr;
    let Some(g) = eng.grids.get(grid_id) else {
        return 0;
    };
    let n = g.zone.len();
    if n == 0 {
        return 0;
    }
    eng.poses_scratch.clear();
    if pose_count > 0 && !poses_ptr.is_null() {
        let raw = slice::from_raw_parts(poses_ptr, pose_count * 7);
        for i in 0..pose_count {
            let b = i * 7;
            eng.poses_scratch.push(PoseData {
                sprite_id: raw[b] as usize,
                x: raw[b + 1],
                y: raw[b + 2],
                sx: raw[b + 3],
                sy: raw[b + 4],
                cos: raw[b + 5],
                sin: raw[b + 6],
            });
        }
    }
    if eng.pixels_scratch.len() < n * 4 {
        eng.pixels_scratch.resize(n * 4, 0);
    }
    let cur_rgba = slice::from_raw_parts(cur_rgba_ptr, n * 4);
    let opaque_above = slice::from_raw_parts(opaque_above_ptr, n);
    let out_mask = if out_mask_ptr.is_null() {
        None
    } else {
        Some(slice::from_raw_parts_mut(out_mask_ptr, n))
    };
    let out_ratios = slice::from_raw_parts_mut(out_ratios_ptr, 2);
    white_geom::eval_block_under_cur(
        g,
        &eng.sprites,
        &eng.poses_scratch,
        cur_rgba,
        opaque_above,
        &mut eng.pixels_scratch[..n * 4],
        out_mask,
        threshold,
        max_outside_cyan,
        out_ratios,
    )
}

#[no_mangle]
pub unsafe extern "C" fn bf_set_precision_cells(
    ptr: *mut BfEngine,
    cells_ptr: *const u8,
    len: usize,
) {
    let eng = &mut *ptr;
    eng.precision_cells.clear();
    if !cells_ptr.is_null() && len > 0 {
        eng.precision_cells
            .extend_from_slice(slice::from_raw_parts(cells_ptr, len));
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
    #[cfg(feature = "white-solid-proof")] prior_proof_ptr: *const u8,
    #[cfg(feature = "white-solid-proof")] out_proof_ptr: *mut u8,
) -> i32 {
    let eng = &mut *ptr;
    let g = &eng.grids[grid_id];
    let n = g.zone.len();
    eng.poses_scratch.clear();
    if pose_count > 0 && !poses_ptr.is_null() {
        let raw = slice::from_raw_parts(poses_ptr, pose_count * 7);
        for i in 0..pose_count {
            let b = i * 7;
            eng.poses_scratch.push(PoseData {
                sprite_id: raw[b] as usize,
                x: raw[b + 1],
                y: raw[b + 2],
                sx: raw[b + 3],
                sy: raw[b + 4],
                cos: raw[b + 5],
                sin: raw[b + 6],
            });
        }
    }
    let prior_cells = if prior_cells_ptr.is_null() {
        None
    } else {
        Some(slice::from_raw_parts(prior_cells_ptr, n))
    };
    let out_cells = slice::from_raw_parts_mut(out_cells_ptr, n);
    let out_leak_indices = if out_leak_indices_ptr.is_null() || max_leaks == 0 {
        &mut []
    } else {
        slice::from_raw_parts_mut(out_leak_indices_ptr, max_leaks)
    };
    let out_metrics = &mut *(out_metrics_ptr as *mut [f64; 6]);
    eval_precision_tile(
        &eng.poses_scratch,
        &eng.sprites,
        g,
        white_flag != 0,
        threshold,
        cyan_limit,
        lock_coverage != 0,
        prior_cells,
        &mut eng.pixels_scratch,
        out_cells,
        out_leak_indices,
        out_metrics,
        #[cfg(feature = "white-solid-proof")]
        if prior_proof_ptr.is_null() { None } else { Some(slice::from_raw_parts(prior_proof_ptr, n)) },
        #[cfg(feature = "white-solid-proof")]
        if out_proof_ptr.is_null() { None } else { Some(slice::from_raw_parts_mut(out_proof_ptr, n)) },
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
    let eng = &*ptr;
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
    let eng = &mut *ptr;
    let g = &eng.grids[grid_id];
    eng.poses_scratch.clear();
    let raw = slice::from_raw_parts(poses_ptr, pose_count * 7);
    for i in 0..pose_count {
        let b = i * 7;
        eng.poses_scratch.push(PoseData {
            sprite_id: raw[b] as usize,
            x: raw[b + 1],
            y: raw[b + 2],
            sx: raw[b + 3],
            sy: raw[b + 4],
            cos: raw[b + 5],
            sin: raw[b + 6],
        });
    }
    let global_indices = slice::from_raw_parts(global_indices_ptr, pose_count);
    let out_sole_solid = slice::from_raw_parts_mut(out_sole_solid_ptr, total_poses);
    let out_sole_mask = slice::from_raw_parts_mut(out_sole_mask_ptr, total_poses);
    accumulate_tile_redundancy(
        &eng.poses_scratch,
        global_indices,
        &eng.sprites,
        g,
        white_flag != 0,
        threshold,
        &mut eng.red_solid_count,
        &mut eng.red_sole_solid_owner,
        &mut eng.red_semi_remain,
        &mut eng.red_semi_count,
        &mut eng.red_sole_semi_owner,
        &mut eng.red_highest_color,
        &mut eng.red_solid_above_color,
        &mut eng.red_sole_mask_owner,
        out_sole_solid,
        out_sole_mask,
    );
}
