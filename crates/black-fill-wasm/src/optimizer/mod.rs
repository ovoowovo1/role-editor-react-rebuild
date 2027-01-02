mod scoring;
mod search;
mod state;

pub use scoring::eval_pose;
pub use search::{grow_stroke, repack_find_worst, search_contour_layer, search_layout_layer};
pub use state::{commit_layer, prepare_sweep, set_layer_context, OptState};

pub(super) const BLACK_CHROMA_LIMIT: f64 = 8.0;
pub(super) const LEAK_BRIGHTNESS_PAD: f64 = 8.0;
pub(super) const LEAK_CHROMA_LIMIT: f64 = 12.0;
