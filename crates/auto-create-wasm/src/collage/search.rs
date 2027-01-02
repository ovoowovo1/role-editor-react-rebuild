use crate::numeric::{bbox_clip, TileSpatialIndex};
use crate::variant_cache::variant_geometry;
use super::types::{Candidate, TileRecord};
use super::CollageEngine;

impl CollageEngine {
    pub fn try_add(&mut self, step: i32, total_steps: i32) -> bool {
        if self.settings.tile_budget > 0 && (self.active_tile_count as i32) >= self.settings.tile_budget {
            return false;
        }
        let progress = (step as f64) / (total_steps.max(1) as f64);
        let (fx, fy) = {
            let err = self.errors.as_mut().unwrap();
            err.choose_focus(&mut self.rng)
        };
        let (target_color, target_std, complexity) = self.focus_gradient_color(fx, fy);
        self.choose_source_ids(target_color, target_std, None, None);
        if self.source_id_scratch.is_empty() {
            self.rejected += 1;
            return false;
        }
        self.fill_cumulative_scores();

        let batch = self.settings.candidate_batch.max(1) as usize;
        let jitter = (self.settings.error_cell_size as f64 * 0.35).max(1.0);
        let is_grad = complexity >= self.settings.gradient_complexity_threshold;
        let mut desired_px = None;
        let mut max_rendered_px = self.settings.max_rendered_px;
        if is_grad {
            desired_px = Some(self.settings.min_rendered_px.max(self.settings.gradient_original_max_px));
            let auto_max = if max_rendered_px > 0.0 {
                max_rendered_px
            } else {
                self.auto_max_rendered_px()
            };
            max_rendered_px = auto_max.min(self.settings.gradient_original_max_px);
        }

        let mut best: Option<Candidate> = None;
        let n_src_ids = self.source_id_scratch.len();
        for _ in 0..batch {
            let pick_i = self.rng.weighted_index_from_cumulative(&self.cum_scratch[..n_src_ids]);
            let source_id = self.source_id_scratch[pick_i];
            let incumbent = best.as_ref().map(|b| b.score).unwrap_or(f64::NEG_INFINITY);
            if let Some(mut cand) = self.propose_candidate(
                source_id,
                fx,
                fy,
                progress,
                desired_px,
                max_rendered_px,
                self.settings.rotation_prob,
                self.settings.flip_prob,
                jitter,
                incumbent,
                true,
            ) {
                if self.evaluate_candidate_core(&mut cand, incumbent) {
                    if best.as_ref().map(|b| cand.score > b.score).unwrap_or(true) {
                        best = Some(cand);
                    }
                }
            }
        }

        let Some(best_cand) = best else {
            self.rejected += 1;
            return false;
        };

        let eval_color = self
            .focus_gradient_color(best_cand.center_x.round() as i32, best_cand.center_y.round() as i32)
            .0;
        if best_cand.score > 0.0 {
            self.alpha_over_full(best_cand.bbox, &best_cand.rgba);
            if let Some(ref mut err) = self.errors {
                err.update_bbox(
                    best_cand.bbox,
                    &self.canvas,
                    &self.target_premult,
                    &self.mask,
                    &self.focus_mask,
                );
            }
            let src_thumb_w = self.sources[best_cand.source_id].thumb_w;
            let src_thumb_h = self.sources[best_cand.source_id].thumb_h;
            let geom = variant_geometry(
                src_thumb_w,
                src_thumb_h,
                best_cand.sx_internal,
                best_cand.sy_internal,
                best_cand.r_deg,
            );
            self.cache.insert(
                best_cand.source_id,
                geom,
                best_cand.sx_internal,
                best_cand.sy_internal,
                best_cand.rgba,
            );

            let tile_idx = self.tiles.len();
            self.tiles.push(TileRecord {
                active: true,
                source_id: best_cand.source_id,
                sx_internal: best_cand.sx_internal,
                sy_internal: best_cand.sy_internal,
                r_deg: best_cand.r_deg,
                bbox: best_cand.bbox,
                center_x: best_cand.center_x,
                center_y: best_cand.center_y,
                gain_mse: best_cand.global_gain_mse,
            });
            self.spatial_index.update(tile_idx, best_cand.bbox);
            self.active_tile_count += 1;
            self.accepted += 1;
            self.memory
                .note_trial(best_cand.source_id, eval_color, true, best_cand.global_gain_mse);
            true
        } else {
            self.memory
                .note_trial(best_cand.source_id, eval_color, false, best_cand.global_gain_mse);
            self.rejected += 1;
            false
        }
    }

    pub fn try_prune_once(&mut self) -> bool {
        self.fill_active_indices();
        if self.active_indices_scratch.is_empty() {
            return false;
        }
        let sample_size = self.settings.prune_sample_size.max(1) as usize;
        if self.active_indices_scratch.len() > sample_size {
            self.rng.shuffle_usize(&mut self.active_indices_scratch);
            self.active_indices_scratch.truncate(sample_size);
        }
        let tiles = &self.tiles;
        self.active_indices_scratch
            .sort_by(|&a, &b| tiles[a].gain_mse.total_cmp(&tiles[b].gain_mse));

        let n_sample = self.active_indices_scratch.len();
        for si in 0..n_sample {
            let idx = self.active_indices_scratch[si];
            let tile_bbox = self.tiles[idx].bbox;
            let Some(clipped) = bbox_clip(tile_bbox, self.width, self.height) else {
                self.tiles[idx].active = false;
                self.spatial_index.remove(idx);
                self.active_tile_count = self.active_tile_count.saturating_sub(1);
                self.pruned += 1;
                return true;
            };
            let before = self.masked_sse_full(clipped);
            self.render_patch_from_tiles(clipped, Some(idx), None, None);
            let pw = (clipped[2] - clipped[0]) as usize;
            let ph = (clipped[3] - clipped[1]) as usize;
            let after = self.masked_sse_patch(
                &self.patch_scratch[..(pw * ph * 4)],
                clipped,
                f64::INFINITY,
                0.0,
                f64::INFINITY,
                1.0,
            );
            let delta_global = (after - before) / self.global_den.max(1.0);
            if delta_global <= self.settings.tile_penalty_mse * self.settings.prune_penalty_factor {
                self.copy_patch_to_canvas(clipped);
                self.tiles[idx].active = false;
                self.spatial_index.remove(idx);
                self.active_tile_count = self.active_tile_count.saturating_sub(1);
                if let Some(ref mut err) = self.errors {
                    err.update_bbox(clipped, &self.canvas, &self.target_premult, &self.mask, &self.focus_mask);
                }
                self.pruned += 1;
                return true;
            }
        }
        false
    }

    pub fn try_prune(&mut self, rounds: i32) {
        for _ in 0..rounds.max(1) {
            if !self.try_prune_once() {
                break;
            }
        }
    }

    pub fn try_replace_once(&mut self, step: i32, total_steps: i32) -> bool {
        self.fill_active_indices();
        if self.active_indices_scratch.is_empty() {
            return false;
        }
        let pick = self.rng.integer(0, self.active_indices_scratch.len() as i32) as usize;
        let tile_idx = self.active_indices_scratch[pick];
        let old_bbox = self.tiles[tile_idx].bbox;
        let old_cx = self.tiles[tile_idx].center_x;
        let old_cy = self.tiles[tile_idx].center_y;
        if bbox_clip(old_bbox, self.width, self.height).is_none() {
            return false;
        }

        let (target_color, target_std, _) = self.focus_gradient_color(old_cx.round() as i32, old_cy.round() as i32);
        self.choose_source_ids(
            target_color,
            target_std,
            Some((self.settings.color_topk / 2).max(4)),
            Some(self.settings.exploration.max(0.1)),
        );
        if self.source_id_scratch.is_empty() {
            return false;
        }
        self.fill_cumulative_scores();

        let desired_px = ((old_bbox[2] - old_bbox[0]).max(old_bbox[3] - old_bbox[1]).max(4)) as f64;
        let progress = (step as f64) / (total_steps.max(1) as f64);
        let rot_prob = (self.settings.rotation_prob + 0.1).min(0.5);
        let jitter = (self.settings.error_cell_size as f64 * 0.1).max(1.0);
        let den = self.global_den.max(1.0);
        let mut best_gain = self.settings.replace_min_gain_mse;
        let mut best: Option<Candidate> = None;
        let batch = self.settings.replace_candidate_batch.max(1) as usize;
        let n_src_ids = self.source_id_scratch.len();

        for _ in 0..batch {
            let pick_i = self.rng.weighted_index_from_cumulative(&self.cum_scratch[..n_src_ids]);
            let source_id = self.source_id_scratch[pick_i];
            let Some(mut cand) = self.propose_candidate(
                source_id,
                old_cx.round() as i32,
                old_cy.round() as i32,
                progress,
                Some(desired_px),
                self.settings.max_rendered_px,
                rot_prob,
                self.settings.flip_prob,
                jitter,
                f64::NEG_INFINITY,
                false,
            ) else {
                continue;
            };
            if self.containment_mode(&cand.rgba, cand.bbox) == 0 {
                self.diag.containment_rejected += 1;
                continue;
            }
            let Some(union) = bbox_clip(
                [
                    old_bbox[0].min(cand.bbox[0]),
                    old_bbox[1].min(cand.bbox[1]),
                    old_bbox[2].max(cand.bbox[2]),
                    old_bbox[3].max(cand.bbox[3]),
                ],
                self.width,
                self.height,
            ) else {
                continue;
            };
            let before_union = self.masked_sse_full(union);
            let stop_at = before_union - best_gain * den;
            self.render_patch_from_tiles(union, None, Some(tile_idx), Some(&cand));
            let pw = (union[2] - union[0]) as usize;
            let ph = (union[3] - union[1]) as usize;
            let after_union = self.masked_sse_patch(
                &self.patch_scratch[..(pw * ph * 4)],
                union,
                stop_at,
                before_union,
                best_gain,
                den,
            );
            let gain_mse = (before_union - after_union) / den;
            if gain_mse > best_gain {
                cand.sse_before = before_union;
                cand.sse_after = after_union;
                cand.global_gain_mse = gain_mse;
                cand.score = gain_mse;
                best_gain = gain_mse;
                best = Some(cand);
            }
        }

        let Some(best_cand) = best else {
            return false;
        };
        let union = bbox_clip(
            [
                old_bbox[0].min(best_cand.bbox[0]),
                old_bbox[1].min(best_cand.bbox[1]),
                old_bbox[2].max(best_cand.bbox[2]),
                old_bbox[3].max(best_cand.bbox[3]),
            ],
            self.width,
            self.height,
        )
        .unwrap();
        self.render_patch_from_tiles(union, None, Some(tile_idx), Some(&best_cand));
        self.copy_patch_to_canvas(union);

        let s = &self.sources[best_cand.source_id];
        let geom = variant_geometry(
            s.thumb_w,
            s.thumb_h,
            best_cand.sx_internal,
            best_cand.sy_internal,
            best_cand.r_deg,
        );
        self.cache.insert(
            best_cand.source_id,
            geom,
            best_cand.sx_internal,
            best_cand.sy_internal,
            best_cand.rgba,
        );

        self.tiles[tile_idx] = TileRecord {
            active: true,
            source_id: best_cand.source_id,
            sx_internal: best_cand.sx_internal,
            sy_internal: best_cand.sy_internal,
            r_deg: best_cand.r_deg,
            bbox: best_cand.bbox,
            center_x: best_cand.center_x,
            center_y: best_cand.center_y,
            gain_mse: best_cand.global_gain_mse,
        };
        self.spatial_index.update(tile_idx, best_cand.bbox);
        if let Some(ref mut err) = self.errors {
            err.update_bbox(union, &self.canvas, &self.target_premult, &self.mask, &self.focus_mask);
        }
        self.replaced += 1;
        self.memory
            .note_trial(best_cand.source_id, target_color, true, best_cand.global_gain_mse);
        true
    }

    pub fn run_step(&mut self, step: i32, total_steps: i32) -> bool {
        let mut did_work = false;
        let active = self.active_tile_count as i32;
        if self.settings.tile_budget > 0 && active >= self.settings.tile_budget {
            if step % 2 == 0 {
                did_work = self.try_replace_once(step, total_steps);
            }
            if !did_work {
                did_work = self.try_prune_once();
            }
        } else {
            did_work = self.try_add(step, total_steps);
            if step % self.settings.remove_every.max(1) == 0 && self.active_tile_count > 0 {
                self.try_prune(self.settings.prune_rounds);
            }
            if step % self.settings.replace_every.max(1) == 0 && self.active_tile_count > 0 {
                self.try_replace_once(step, total_steps);
            }
        }
        if step % self.settings.full_error_recompute_every.max(250) == 0 {
            self.recompute_errors();
        }
        did_work
    }

    pub fn restore_tiles(
        &mut self,
        source_ids: &[u32],
        params: &[f64],
        accepted: u32,
        rejected: u32,
        pruned: u32,
        replaced: u32,
    ) -> bool {
        self.tiles.clear();
        self.spatial_index = TileSpatialIndex::new(self.settings.error_cell_size * 2);
        self.canvas.fill(0.0);

        let count = source_ids.len();
        let wu = self.width as usize;
        for i in 0..count {
            let source_id = source_ids[i] as usize;
            if source_id >= self.sources.len() {
                return false;
            }
            let p = i * 6;
            let center_x = params[p];
            let center_y = params[p + 1];
            let sx_internal = params[p + 2];
            let sy_internal = params[p + 3];
            let r_deg = params[p + 4];
            let gain_mse = params[p + 5];

            let (rgba, bbox) = {
                let s = &self.sources[source_id];
                let rgba = self.cache.get_or_render(
                    source_id,
                    &s.mipmap,
                    s.thumb_w,
                    s.thumb_h,
                    sx_internal,
                    sy_internal,
                    r_deg,
                    true,
                );
                let left = (center_x - (rgba.width as f64) * 0.5).round() as i32;
                let top = (center_y - (rgba.height as f64) * 0.5).round() as i32;
                let bbox = [left, top, left + rgba.width, top + rgba.height];
                (rgba, bbox)
            };

            let mode = self.containment_mode(&rgba, bbox);
            if mode == 0 {
                return false;
            }
            if mode == 2 {
                let [left, top, _, _] = bbox;
                let rw = rgba.width as usize;
                let rh = rgba.height as usize;
                for ly in 0..rh {
                    let start = rgba.alpha_row_start[ly];
                    let end = rgba.alpha_row_end[ly];
                    if end <= start {
                        continue;
                    }
                    let y = (top + ly as i32) as usize;
                    let mut src_off = (ly * rw + start as usize) * 4;
                    let mut pixel = y * wu + (left + start) as usize;
                    for _lx in start..end {
                        if rgba.data[src_off + 3] > 0 && self.placement_mask[pixel] == 0 {
                            return false;
                        }
                        src_off += 4;
                        pixel += 1;
                    }
                }
            }

            self.alpha_over_full(bbox, &rgba);
            let idx = self.tiles.len();
            self.tiles.push(TileRecord {
                active: true,
                source_id,
                sx_internal,
                sy_internal,
                r_deg,
                bbox,
                center_x,
                center_y,
                gain_mse,
            });
            self.spatial_index.update(idx, bbox);
        }

        self.active_tile_count = self.tiles.len() as u32;
        self.accepted = accepted;
        self.rejected = rejected;
        self.pruned = pruned;
        self.replaced = replaced;
        self.recompute_errors();
        true
    }
}
