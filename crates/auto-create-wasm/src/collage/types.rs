use crate::numeric::BBox;
use crate::variant_cache::{MipmapSource, TransformedImage};

pub(super) const INV_255: f32 = 1.0 / 255.0;
pub(super) const DISCRETE_ROTATIONS: [f64; 14] = [
    0.0, 15.0, -15.0, 30.0, -30.0, 45.0, -45.0, 60.0, -60.0, 90.0, -90.0, 135.0, -135.0, 180.0,
];

#[derive(Clone, Copy)]
pub struct EngineSettings {
    pub tile_budget: i32,
    pub candidate_batch: i32,
    pub replace_candidate_batch: i32,
    pub color_topk: i32,
    pub color_sigma: f64,
    pub exploration: f64,
    pub tile_penalty_mse: f64,
    pub gradient_local_radius: i32,
    pub gradient_pixel_mix: f64,
    pub gradient_std_sigma: f64,
    pub gradient_std_weight: f64,
    pub gradient_complexity_threshold: f64,
    pub gradient_original_max_px: f64,
    pub min_rendered_px: f64,
    pub max_rendered_px: f64,
    pub rotation_prob: f64,
    pub flip_prob: f64,
    pub remove_every: i32,
    pub replace_every: i32,
    pub prune_rounds: i32,
    pub prune_sample_size: i32,
    pub prune_penalty_factor: f64,
    pub replace_min_gain_mse: f64,
    pub full_error_recompute_every: i32,
    pub variant_cache_items: usize,
    pub error_cell_size: i32,
    pub role_export_max_side: f64,
}

pub struct SourceEntry {
    pub idx: usize,
    pub thumb_w: i32,
    pub thumb_h: i32,
    pub orig_w: i32,
    pub orig_h: i32,
    pub s_factor: f64,
    pub mean_rgb: [f64; 3],
    pub std_rgb: [f64; 3],
    pub alpha_ratio: f64,
    pub mipmap: MipmapSource,
}

#[derive(Clone, Copy, Default)]
pub struct MemStat {
    pub trials: i32,
    pub accepted: i32,
    pub gain_sum: f64,
    pub ema_gain: f64,
}

pub struct Candidate {
    pub source_id: usize,
    pub sx_internal: f64,
    pub sy_internal: f64,
    pub r_deg: f64,
    pub center_x: f64,
    pub center_y: f64,
    pub rgba: TransformedImage,
    pub bbox: BBox,
    pub sse_before: f64,
    pub sse_after: f64,
    pub global_gain_mse: f64,
    pub score: f64,
}

pub struct TileRecord {
    pub active: bool,
    pub source_id: usize,
    pub sx_internal: f64,
    pub sy_internal: f64,
    pub r_deg: f64,
    pub bbox: BBox,
    pub center_x: f64,
    pub center_y: f64,
    pub gain_mse: f64,
}

#[derive(Default)]
pub struct DiagCounters {
    pub candidates_proposed: u64,
    pub candidates_evaluated: u64,
    pub candidate_pixels_evaluated: u64,
    pub containment_fast_accepted: u64,
    pub containment_fallbacks: u64,
    pub containment_rejected: u64,
    pub candidate_upper_bound_rejected: u64,
    pub candidate_after_sse_early_rejected: u64,
}

#[inline]
pub(super) fn round_digits(val: f64, digits: i32) -> f64 {
    let factor = 10.0f64.powi(digits);
    (val * factor).round() / factor
}
