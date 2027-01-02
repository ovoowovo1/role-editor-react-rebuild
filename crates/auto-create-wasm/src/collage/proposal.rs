use crate::rng::{clamp_f64, clamp_i32};
use crate::variant_cache::variant_geometry;
use super::memory::ExperienceMemory;
use super::types::{round_digits, Candidate, DISCRETE_ROTATIONS};
use super::CollageEngine;

impl CollageEngine {
    pub(super) fn local_target_stats(&self, x: i32, y: i32, radius: i32) -> ([f64; 3], [f64; 3], f64) {
        if let Some(stats) = self.target_moments.stats(x, y, radius) {
            return stats;
        }
        let cx = clamp_i32(x, 0, self.width - 1) as usize;
        let cy = clamp_i32(y, 0, self.height - 1) as usize;
        let o = (cy * self.width as usize + cx) * 4;
        (
            [
                self.target_straight[o] as f64,
                self.target_straight[o + 1] as f64,
                self.target_straight[o + 2] as f64,
            ],
            [0.0, 0.0, 0.0],
            0.0,
        )
    }

    pub(super) fn focus_gradient_color(&self, fx: i32, fy: i32) -> ([f64; 3], [f64; 3], f64) {
        let (mean, std, complexity) = self.local_target_stats(fx, fy, self.settings.gradient_local_radius);
        let cx = clamp_i32(fx, 0, self.width - 1) as usize;
        let cy = clamp_i32(fy, 0, self.height - 1) as usize;
        let o = (cy * self.width as usize + cx) * 4;
        let mix = clamp_f64(self.settings.gradient_pixel_mix, 0.0, 1.0);
        let inv_mix = 1.0 - mix;
        let color = [
            (self.target_straight[o] as f64) * mix + mean[0] * inv_mix,
            (self.target_straight[o + 1] as f64) * mix + mean[1] * inv_mix,
            (self.target_straight[o + 2] as f64) * mix + mean[2] * inv_mix,
        ];
        (color, std, complexity)
    }

    pub(super) fn choose_source_ids(
        &mut self,
        target_color: [f64; 3],
        target_std: [f64; 3],
        topk_override: Option<i32>,
        exploration_override: Option<f64>,
    ) {
        let n = self.sources.len();
        self.source_id_scratch.clear();
        if n == 0 {
            return;
        }

        let sigma_den = (2.0 * self.settings.color_sigma * self.settings.color_sigma).max(1.0);
        let std_den = (2.0 * self.settings.gradient_std_sigma * self.settings.gradient_std_sigma).max(1.0);
        let complexity =
            (target_std[0] * target_std[0] + target_std[1] * target_std[1] + target_std[2] * target_std[2]).sqrt();
        let mix = clamp_f64(
            complexity / (self.settings.gradient_complexity_threshold * 3.0).max(1.0),
            0.0,
            1.0,
        );
        let std_weight = clamp_f64(self.settings.gradient_std_weight * mix, 0.0, 1.0);
        let bin = ExperienceMemory::color_bin(target_color);

        for i in 0..n {
            let s = &self.sources[i];
            let dr = s.mean_rgb[0] - target_color[0];
            let dg = s.mean_rgb[1] - target_color[1];
            let db = s.mean_rgb[2] - target_color[2];
            let mut base = (-(dr * dr + dg * dg + db * db) / sigma_den).exp();
            if std_weight > 0.0 {
                let sr = s.std_rgb[0] - target_std[0];
                let sg = s.std_rgb[1] - target_std[1];
                let sb = s.std_rgb[2] - target_std[2];
                let std_score = (-(sr * sr + sg * sg + sb * sb) / std_den).exp();
                base *= (1.0 - std_weight) + std_weight * std_score;
            }
            let alpha_bonus = 0.7 + 0.6 * (s.alpha_ratio * 2.0).min(1.0);
            let mem_bonus = self.memory.source_multiplier_for_bin(i, bin);
            self.score_scratch[i] = (base * alpha_bonus * mem_bonus).max(1.0e-9);
        }

        let topk = clamp_i32(topk_override.unwrap_or(self.settings.color_topk), 1, n as i32) as usize;
        let exploration = exploration_override.unwrap_or(self.settings.exploration);

        if self.rng.next_f64() < exploration {
            for i in 0..n {
                self.source_id_scratch.push(i);
            }
            self.rng.shuffle_usize(&mut self.source_id_scratch);
            self.source_id_scratch.truncate(topk);
            return;
        }

        for index in 0..n {
            let s_idx = self.score_scratch[index];
            if self.source_id_scratch.len() == topk {
                let last = *self.source_id_scratch.last().unwrap();
                if s_idx <= self.score_scratch[last] {
                    continue;
                }
            }
            let mut insert_at = self.source_id_scratch.len();
            while insert_at > 0 {
                let prev = self.source_id_scratch[insert_at - 1];
                let delta = s_idx - self.score_scratch[prev];
                if delta < 0.0 || (delta == 0.0 && index > prev) {
                    break;
                }
                insert_at -= 1;
            }
            if insert_at >= topk {
                continue;
            }
            if self.source_id_scratch.len() < topk {
                self.source_id_scratch.push(index);
            }
            let end = self.source_id_scratch.len() - 1;
            for move_i in ((insert_at + 1)..=end).rev() {
                self.source_id_scratch[move_i] = self.source_id_scratch[move_i - 1];
            }
            self.source_id_scratch[insert_at] = index;
        }
    }

    pub(super) fn fill_cumulative_scores(&mut self) {
        let mut total = 0.0f64;
        for (i, &id) in self.source_id_scratch.iter().enumerate() {
            total += self.score_scratch[id].max(1.0e-12);
            self.cum_scratch[i] = total;
        }
    }

    #[inline]
    pub(super) fn role_export_scale(&self) -> f64 {
        let max_side = (self.width.max(self.height).max(1)) as f64;
        (self.settings.role_export_max_side / max_side).min(1.0)
    }

    #[inline]
    pub(super) fn auto_max_rendered_px(&self) -> f64 {
        let m = self.width.min(self.height) as f64;
        (m * 0.18).round().clamp(32.0, 160.0)
    }

    pub(super) fn propose_candidate(
        &mut self,
        source_id: usize,
        mut cx: i32,
        mut cy: i32,
        progress: f64,
        desired_px: Option<f64>,
        max_rendered_px: f64,
        rot_prob: f64,
        flip_prob: f64,
        jitter_px: f64,
        incumbent_score: f64,
        check_upper_bound: bool,
    ) -> Option<Candidate> {
        self.diag.candidates_proposed += 1;
        let max_px = if max_rendered_px > 0.0 {
            max_rendered_px
        } else {
            self.auto_max_rendered_px()
        };
        let min_px = self.settings.min_rendered_px.round().max(2.0);
        let mut size_px = if let Some(dpx) = desired_px {
            dpx * self.rng.normal(0.0, 0.22).exp()
        } else {
            let min_dim = (self.width.min(self.height).max(1)) as f64;
            let early = (min_dim * 0.13).max(18.0).min(max_px);
            let late = (min_dim * 0.035).min(24.0).max(min_px);
            let base = early * (1.0 - progress).powf(0.75) + late * progress.powf(0.75);
            base * self.rng.normal(0.0, 0.5).exp()
        };
        size_px = clamp_f64(size_px, min_px, max_px);

        let src = &self.sources[source_id];
        let max_orig = (src.orig_w.max(src.orig_h).max(1)) as f64;
        let final_scale = clamp_f64(size_px / max_orig, min_px / max_orig, 2.0);
        let sx_sign = if self.rng.next_f64() < flip_prob { -1.0 } else { 1.0 };
        let sy_sign = if self.rng.next_f64() < flip_prob { -1.0 } else { 1.0 };
        let aspect_jitter = self.rng.normal(0.0, 0.06).exp();
        let mut sx_internal = (sx_sign * final_scale) / src.s_factor;
        let mut sy_internal = (sy_sign * final_scale * aspect_jitter) / src.s_factor;

        let mut r_deg = 0.0;
        let mut cache_variant = true;
        if self.rng.next_f64() < rot_prob && size_px >= (self.settings.min_rendered_px * 2.0).max(8.0) {
            if self.rng.next_f64() < 0.65 {
                let idx = self.rng.integer(0, DISCRETE_ROTATIONS.len() as i32) as usize;
                r_deg = DISCRETE_ROTATIONS[idx];
            } else {
                r_deg = self.rng.uniform(-180.0, 180.0);
                cache_variant = false;
            }
        }

        let role_scale = self.role_export_scale();
        let scale_den = (src.s_factor * role_scale).max(1.0e-12);
        sx_internal = round_digits(sx_internal * src.s_factor * role_scale, 4) / scale_den;
        sy_internal = round_digits(sy_internal * src.s_factor * role_scale, 4) / scale_den;
        r_deg = round_digits(r_deg, 3);
        if sx_internal == 0.0 || sy_internal == 0.0 {
            return None;
        }

        if jitter_px > 0.0 {
            cx = ((cx as f64) + self.rng.normal(0.0, jitter_px)).round() as i32;
            cy = ((cy as f64) + self.rng.normal(0.0, jitter_px)).round() as i32;
        }
        cx = clamp_i32(cx, 0, (self.width - 1).max(0));
        cy = clamp_i32(cy, 0, (self.height - 1).max(0));

        let geom = variant_geometry(src.thumb_w, src.thumb_h, sx_internal, sy_internal, r_deg);
        if (geom.width as f64) > (self.width as f64) * 1.5 || (geom.height as f64) > (self.height as f64) * 1.5 {
            return None;
        }

        let left = ((cx as f64) - (geom.width as f64) * 0.5).round() as i32;
        let top = ((cy as f64) - (geom.height as f64) * 0.5).round() as i32;
        let bbox = [left, top, left + geom.width, top + geom.height];

        if check_upper_bound {
            if let Some(ref err) = self.errors {
                let upper = err.focus_sse_upper_bound(bbox) / self.global_den.max(1.0) - self.settings.tile_penalty_mse;
                if upper <= incumbent_score {
                    return None;
                }
            }
        }

        let rgba = self.cache.get_or_render(
            source_id,
            &src.mipmap,
            src.thumb_w,
            src.thumb_h,
            sx_internal,
            sy_internal,
            r_deg,
            cache_variant,
        );

        Some(Candidate {
            source_id,
            sx_internal,
            sy_internal,
            r_deg,
            center_x: (left as f64) + (geom.width as f64) * 0.5,
            center_y: (top as f64) + (geom.height as f64) * 0.5,
            rgba,
            bbox,
            sse_before: 0.0,
            sse_after: 0.0,
            global_gain_mse: -1.0e30,
            score: -1.0e30,
        })
    }
}
