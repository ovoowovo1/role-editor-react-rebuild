mod compositor;
mod ffi;
mod geometry;
mod optimizer;
mod stamp;
mod validator;
mod white_geom;

pub use ffi::*;

use crate::compositor::{GridData, PoseData, SpriteData};
use crate::optimizer::OptState;
use crate::validator::{RedundancyScratch, ValidateScratch};

pub struct BfEngine {
    pub(crate) sprites: Vec<SpriteData>,
    pub(crate) grids: Vec<Option<GridData>>,
    pub(crate) free_grid_ids: Vec<usize>,
    pub(crate) opt: OptState,
    pub(crate) poses_scratch: Vec<PoseData>,
    pub(crate) val_scratch: ValidateScratch,
    pub(crate) solid_words_scratch: Vec<i32>,
    pub(crate) tint_words_scratch: Vec<i32>,
    pub(crate) precision_cells: Vec<u8>,
    pub(crate) red_scratch: RedundancyScratch,
}

impl BfEngine {
    pub(crate) fn new() -> Self {
        Self {
            sprites: Vec::new(),
            grids: Vec::new(),
            free_grid_ids: Vec::new(),
            opt: OptState::new(),
            poses_scratch: Vec::new(),
            val_scratch: ValidateScratch::default(),
            solid_words_scratch: Vec::new(),
            tint_words_scratch: Vec::new(),
            precision_cells: Vec::new(),
            red_scratch: RedundancyScratch::default(),
        }
    }
}

#[inline]
pub(crate) fn get_grid(grids: &[Option<GridData>], id: usize) -> Option<&GridData> {
    grids.get(id).and_then(|slot| slot.as_ref())
}

#[inline]
pub(crate) fn get_grid_mut(grids: &mut [Option<GridData>], id: usize) -> Option<&mut GridData> {
    grids.get_mut(id).and_then(|slot| slot.as_mut())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compositor::{compute_opaque_bounds, compute_zone_row_span};
    use wasm_ffi_common::{engine_mut, slice_from_raw};

    #[test]
    fn wasm_alloc_and_dealloc_work() {
        let ptr = wasm_alloc(64);
        assert!(!ptr.is_null());
        // SAFETY: `ptr` was allocated with 64 zeroed bytes.
        let bytes = unsafe { slice_from_raw(ptr, 64) };
        assert!(bytes.iter().all(|&b| b == 0));
        // SAFETY: `ptr` was allocated by `wasm_alloc(64)`.
        unsafe { wasm_dealloc(ptr, 64) };
    }

    #[test]
    fn engine_create_register_grid_and_destroy() {
        let eng_ptr = bf_engine_create();
        assert!(!eng_ptr.is_null());
        // SAFETY: `eng_ptr` is a live `BfEngine` created above.
        let eng = unsafe { engine_mut(eng_ptr) };
        assert!(eng.sprites.is_empty());
        assert!(eng.grids.is_empty());
        // SAFETY: `eng_ptr` was allocated via `Box::into_raw` in `bf_engine_create`.
        unsafe { bf_engine_destroy(eng_ptr) };
    }

    #[test]
    fn opaque_bounds_handles_transparent_and_opaque_pixels() {
        let empty = vec![0u8; 4 * 4 * 4];
        let (x0, y0, x1, y1) = compute_opaque_bounds(&empty, 4, 4);
        assert!(x0 >= x1 || y0 >= y1);

        let mut rgba = vec![0u8; 4 * 4 * 4];
        let idx = (2 * 4 + 1) * 4;
        rgba[idx + 3] = 255;
        let (bx0, by0, bx1, by1) = compute_opaque_bounds(&rgba, 4, 4);
        assert!(bx0 <= 1.0 && bx1 >= 1.0);
        assert!(by0 <= 2.0 && by1 >= 2.0);
    }

    #[test]
    fn zone_row_span_tracks_active_columns() {
        let zone = vec![0, 0, 0, 0, 0, 1, 1, 0, 1, 0, 0, 1];
        let spans = compute_zone_row_span(&zone, 4, 3);
        assert_eq!(spans.len(), 3);
        assert!(spans[0].0 >= spans[0].1);
        assert_eq!(spans[1], (1, 3));
        assert_eq!(spans[2], (0, 4));
    }
}
