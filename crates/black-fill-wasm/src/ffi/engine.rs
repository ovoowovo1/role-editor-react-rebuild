use crate::compositor::{compute_opaque_bounds, compute_zone_row_span, GridData, SpriteData};
use crate::geometry::{ShapeGeom, SpriteGeom};
use crate::{get_grid_mut, BfEngine};
use wasm_ffi_common::{alloc_buffer, dealloc_buffer, engine_mut, slice_from_raw};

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
    let eng = engine_mut(ptr);
    let rgba = slice_from_raw(rgba_ptr, width * height * 4).to_vec();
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
    let eng = engine_mut(ptr);
    let m = &mut eng.sprites[sprite_id];
    let hull = if !hull_ptr.is_null() && hull_f64_len > 0 {
        slice_from_raw(hull_ptr, hull_f64_len).to_vec()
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
    let eng = engine_mut(ptr);
    let n = width * height;
    let zone = slice_from_raw(zone_ptr, n).to_vec();
    let zone_row_span = compute_zone_row_span(&zone, width, height);
    let distance = if !dist_ptr.is_null() {
        slice_from_raw(dist_ptr, n).to_vec()
    } else {
        Vec::new()
    };
    let contrast = if has_contrast != 0 && !contrast_ptr.is_null() {
        slice_from_raw(contrast_ptr, n).to_vec()
    } else {
        Vec::new()
    };
    let backdrop_rgba = if has_bg != 0 && !bg_ptr.is_null() {
        slice_from_raw(bg_ptr, n * 4).to_vec()
    } else {
        Vec::new()
    };
    let grid = GridData {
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
    };
    if let Some(id) = eng.free_grid_ids.pop() {
        eng.grids[id] = Some(grid);
        id
    } else {
        let id = eng.grids.len();
        eng.grids.push(Some(grid));
        id
    }
}

#[no_mangle]
pub unsafe extern "C" fn bf_release_grid(ptr: *mut BfEngine, grid_id: usize) {
    if ptr.is_null() {
        return;
    }
    let eng = engine_mut(ptr);
    if let Some(slot) = eng.grids.get_mut(grid_id) {
        if slot.take().is_some() {
            eng.free_grid_ids.push(grid_id);
        }
    }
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
    let eng = engine_mut(ptr);
    let Some(g) = get_grid_mut(&mut eng.grids, grid_id) else {
        return;
    };
    let polygon = if !poly_ptr.is_null() && poly_f64_len > 0 {
        slice_from_raw(poly_ptr, poly_f64_len).to_vec()
    } else {
        Vec::new()
    };
    let edges = if !edges_ptr.is_null() && edges_f64_len > 0 {
        slice_from_raw(edges_ptr, edges_f64_len).to_vec()
    } else {
        Vec::new()
    };
    g.geom = ShapeGeom::from_parts(range, polygon, edges);
}
