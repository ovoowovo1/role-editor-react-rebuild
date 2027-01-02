mod evaluate;
mod memory;
mod patch;
mod proposal;
mod search;
mod types;

pub use memory::ExperienceMemory;
pub use types::{DiagCounters, EngineSettings, MemStat, SourceEntry, TileRecord};

use crate::numeric::{BinaryMaskIndex, ErrorField, TargetMomentIndex, TileSpatialIndex, ALPHA_MSE_WEIGHT};
use crate::rng::SeededRandom;
use crate::variant_cache::{MipmapSource, VariantCache};
use types::INV_255;

pub struct CollageEngine {
    pub width: i32,
    pub height: i32,
    pub settings: EngineSettings,
    pub sources: Vec<SourceEntry>,
    pub target_straight: Vec<u8>,
    pub target_premult: Vec<f32>,
    pub mask: Vec<u8>,
    pub focus_mask: Vec<u8>,
    pub placement_mask: Vec<u8>,
    pub canvas: Vec<f32>,
    pub rng: SeededRandom,
    pub cache: VariantCache,
    pub memory: ExperienceMemory,
    pub mask_index: BinaryMaskIndex,
    pub placement_index: BinaryMaskIndex,
    pub target_moments: TargetMomentIndex,
    pub errors: Option<ErrorField>,
    pub spatial_index: TileSpatialIndex,
    pub tiles: Vec<TileRecord>,
    pub global_den: f64,
    pub active_tile_count: u32,
    pub accepted: u32,
    pub rejected: u32,
    pub pruned: u32,
    pub replaced: u32,
    pub diag: DiagCounters,
    pub(super) score_scratch: Vec<f64>,
    pub(super) source_id_scratch: Vec<usize>,
    pub(super) cum_scratch: Vec<f64>,
    pub(super) patch_scratch: Vec<f32>,
    pub(super) spatial_query_scratch: Vec<usize>,
    pub(super) active_indices_scratch: Vec<usize>,
}

impl CollageEngine {
    pub fn new(
        width: i32,
        height: i32,
        seed: u32,
        settings: EngineSettings,
        target_straight: Vec<u8>,
        mask: Vec<u8>,
        placement_mask: Vec<u8>,
    ) -> Self {
        let n_pixels = (width * height) as usize;
        let mut target_premult = vec![0.0f32; n_pixels * 4];
        let mut mask_count = 0usize;
        let mut focus_mask = vec![0u8; n_pixels];

        for p in 0..n_pixels {
            let o = p * 4;
            let a = target_straight[o + 3] as f32;
            let af = a * INV_255;
            target_premult[o] = (target_straight[o] as f32) * af;
            target_premult[o + 1] = (target_straight[o + 1] as f32) * af;
            target_premult[o + 2] = (target_straight[o + 2] as f32) * af;
            target_premult[o + 3] = a;
            if mask[p] != 0 {
                mask_count += 1;
                if placement_mask[p] != 0 {
                    focus_mask[p] = 1;
                }
            }
        }

        let global_den = (mask_count.max(1) as f64) * (3.0 + ALPHA_MSE_WEIGHT as f64);
        let mask_index = BinaryMaskIndex::new(&mask, width, height);
        let placement_index = BinaryMaskIndex::new(&placement_mask, width, height);
        let target_moments = TargetMomentIndex::new(&target_straight, &mask, width, height);

        Self {
            width,
            height,
            settings,
            sources: Vec::new(),
            target_straight,
            target_premult,
            mask,
            focus_mask,
            placement_mask,
            canvas: vec![0.0f32; n_pixels * 4],
            rng: SeededRandom::new(seed),
            cache: VariantCache::new(settings.variant_cache_items),
            memory: ExperienceMemory::new(0),
            mask_index,
            placement_index,
            target_moments,
            errors: None,
            spatial_index: TileSpatialIndex::new(settings.error_cell_size * 2),
            tiles: Vec::new(),
            global_den,
            active_tile_count: 0,
            accepted: 0,
            rejected: 0,
            pruned: 0,
            replaced: 0,
            diag: DiagCounters::default(),
            score_scratch: Vec::new(),
            source_id_scratch: Vec::new(),
            cum_scratch: Vec::new(),
            patch_scratch: Vec::new(),
            spatial_query_scratch: Vec::new(),
            active_indices_scratch: Vec::new(),
        }
    }

    pub fn add_source(
        &mut self,
        thumb_w: i32,
        thumb_h: i32,
        orig_w: i32,
        orig_h: i32,
        s_factor: f64,
        mean_rgb: [f64; 3],
        std_rgb: [f64; 3],
        alpha_ratio: f64,
        straight_rgba: &[u8],
    ) {
        let idx = self.sources.len();
        let mipmap = MipmapSource::from_straight_rgba(straight_rgba, thumb_w, thumb_h);
        self.sources.push(SourceEntry {
            idx,
            thumb_w,
            thumb_h,
            orig_w,
            orig_h,
            s_factor,
            mean_rgb,
            std_rgb,
            alpha_ratio,
            mipmap,
        });
    }

    pub fn finalize_init(&mut self) {
        let n = self.sources.len();
        self.memory = ExperienceMemory::new(n);
        self.score_scratch.resize(n, 0.0);
        self.cum_scratch.resize(n, 0.0);
        self.errors = Some(ErrorField::new(
            &self.canvas,
            &self.target_premult,
            &self.mask,
            &self.focus_mask,
            self.width,
            self.height,
            self.settings.error_cell_size,
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_settings() -> EngineSettings {
        EngineSettings {
            tile_budget: 8,
            candidate_batch: 4,
            replace_candidate_batch: 2,
            color_topk: 4,
            color_sigma: 40.0,
            exploration: 0.1,
            tile_penalty_mse: 0.0001,
            gradient_local_radius: 2,
            gradient_pixel_mix: 0.5,
            gradient_std_sigma: 20.0,
            gradient_std_weight: 0.2,
            gradient_complexity_threshold: 30.0,
            gradient_original_max_px: 16.0,
            min_rendered_px: 4.0,
            max_rendered_px: 16.0,
            rotation_prob: 0.0,
            flip_prob: 0.0,
            remove_every: 10,
            replace_every: 10,
            prune_rounds: 1,
            prune_sample_size: 4,
            prune_penalty_factor: 1.0,
            replace_min_gain_mse: 0.0001,
            full_error_recompute_every: 250,
            variant_cache_items: 16,
            error_cell_size: 4,
            role_export_max_side: 256.0,
        }
    }

    #[test]
    fn engine_accepts_source_and_reduces_mse() {
        let w = 64;
        let h = 64;
        let mut target = vec![0u8; (w * h * 4) as usize];
        for px in target.chunks_exact_mut(4) {
            px.copy_from_slice(&[200, 50, 50, 255]);
        }
        let mask = vec![1u8; (w * h) as usize];
        let mut settings = test_settings();
        settings.max_rendered_px = 12.0;
        settings.candidate_batch = 12;
        let mut engine = CollageEngine::new(w, h, 42, settings, target, mask.clone(), mask);
        let src = vec![200u8, 50, 50, 255].repeat(16);
        engine.add_source(4, 4, 4, 4, 1.0, [200.0, 50.0, 50.0], [0.0, 0.0, 0.0], 1.0, &src);
        engine.finalize_init();

        let initial_mse = engine.current_mse();
        assert!(initial_mse > 0.0);
        let mut accepted = false;
        for step in 0..5 {
            if engine.try_add(step, 10) {
                accepted = true;
                break;
            }
        }
        assert!(accepted);
        assert!(engine.current_mse() < initial_mse);
        assert!(engine.active_tile_count >= 1);
    }
}
