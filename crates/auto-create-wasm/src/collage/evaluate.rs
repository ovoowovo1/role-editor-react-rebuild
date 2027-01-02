use crate::numeric::{BBox, ALPHA_MSE_WEIGHT};
use crate::variant_cache::TransformedImage;
use super::types::{Candidate, INV_255};
use super::CollageEngine;

#[cfg(target_feature = "simd128")]
use core::arch::wasm32::*;

// SAFETY: Caller compiles with `target_feature = "simd128"`; pure register-only SIMD shuffles/adds.
#[inline]
#[cfg(target_feature = "simd128")]
unsafe fn hsum_f32x4(v: v128) -> f32 {
    let shuf = i32x4_shuffle::<2, 3, 0, 1>(v, v);
    let sum1 = f32x4_add(v, shuf);
    let shuf2 = i32x4_shuffle::<1, 0, 3, 2>(sum1, sum1);
    let sum2 = f32x4_add(sum1, shuf2);
    f32x4_extract_lane::<0>(sum2)
}

impl CollageEngine {
    #[inline]
    pub fn current_mse(&self) -> f64 {
        let total = self.errors.as_ref().map(|e| e.total_sse).unwrap_or(0.0);
        total / self.global_den.max(1.0)
    }

    pub fn recompute_errors(&mut self) {
        if let Some(ref mut err) = self.errors {
            err.recompute_all(&self.canvas, &self.target_premult, &self.focus_mask);
        }
    }

    /// Returns 0 = invalid, 1 = fast, 2 = scan
    pub(super) fn containment_mode(&self, rgba: &TransformedImage, bbox: BBox) -> u8 {
        if rgba.alpha_sum <= 0 {
            return 0;
        }
        let [left, top, _, _] = bbox;
        let [al, at, ar, ab] = rgba.alpha_bounds;
        if ar <= al || ab <= at {
            return 0;
        }
        let vl = left + al;
        let vt = top + at;
        let vr = left + ar;
        let vb = top + ab;
        if vl < 0 || vt < 0 || vr > self.width || vb > self.height {
            return 0;
        }
        let area = (vr - vl) * (vb - vt);
        if self.placement_index.count([vl, vt, vr, vb]) == area {
            1
        } else {
            2
        }
    }

    pub(super) fn evaluate_candidate_core(&mut self, cand: &mut Candidate, incumbent_score: f64) -> bool {
        self.diag.candidates_evaluated += 1;
        let [left, top, right, bottom] = cand.bbox;
        if cand.rgba.width != right - left || cand.rgba.height != bottom - top || cand.rgba.alpha_sum <= 0 {
            return false;
        }

        let mode = self.containment_mode(&cand.rgba, cand.bbox);
        if mode == 0 {
            self.diag.containment_rejected += 1;
            return false;
        }
        if mode == 1 {
            self.diag.containment_fast_accepted += 1;
        } else {
            self.diag.containment_fallbacks += 1;
        }

        let [al, at, ar, ab] = cand.rgba.alpha_bounds;
        let vis = [left + al, top + at, left + ar, top + ab];
        if self.mask_index.count(vis) <= 0 {
            return false;
        }

        let mut before_sse = 0.0f64;
        let wu = self.width as usize;
        let rw = cand.rgba.width as usize;
        let rh = cand.rgba.height as usize;

        for ly in 0..rh {
            let start = cand.rgba.alpha_row_start[ly];
            let end = cand.rgba.alpha_row_end[ly];
            if end <= start {
                continue;
            }
            let y = (top + ly as i32) as usize;
            let mut src_off = (ly * rw + start as usize) * 4;
            let mut pixel = y * wu + (left + start) as usize;
            for _lx in start..end {
                let alpha_byte = cand.rgba.data[src_off + 3];
                if alpha_byte > 0 {
                    if mode == 2 && self.placement_mask[pixel] == 0 {
                        self.diag.containment_rejected += 1;
                        return false;
                    }
                    if self.mask[pixel] != 0 {
                        self.diag.candidate_pixels_evaluated += 1;
                        let off = pixel * 4;
                        #[cfg(target_feature = "simd128")]
                        // SAFETY: `pixel < width * height` so `off + 4 <= self.canvas.len() == self.target_premult.len()`,
                        // and `v128_load` allows unaligned 16-byte loads on wasm32 SIMD128.
                        unsafe {
                            let c = v128_load(self.canvas.as_ptr().add(off) as *const v128);
                            let t = v128_load(self.target_premult.as_ptr().add(off) as *const v128);
                            let d = f32x4_sub(c, t);
                            let sq = f32x4_mul(d, d);
                            before_sse += hsum_f32x4(sq) as f64;
                        }
                        #[cfg(not(target_feature = "simd128"))]
                        {
                            let dr = self.canvas[off] - self.target_premult[off];
                            let dg = self.canvas[off + 1] - self.target_premult[off + 1];
                            let db = self.canvas[off + 2] - self.target_premult[off + 2];
                            let da = self.canvas[off + 3] - self.target_premult[off + 3];
                            before_sse += (dr * dr + dg * dg + db * db + ALPHA_MSE_WEIGHT * da * da) as f64;
                        }
                    }
                }
                src_off += 4;
                pixel += 1;
            }
        }

        let penalty = self.settings.tile_penalty_mse;
        let den = self.global_den.max(1.0);
        if before_sse / den - penalty <= incumbent_score {
            self.diag.candidate_upper_bound_rejected += 1;
            return false;
        }

        let mut after_sse = 0.0f64;
        let after_limit = if incumbent_score == f64::NEG_INFINITY {
            f64::INFINITY
        } else {
            before_sse - (incumbent_score + penalty) * den
        };

        for ly in 0..rh {
            let start = cand.rgba.alpha_row_start[ly];
            let end = cand.rgba.alpha_row_end[ly];
            if end <= start {
                continue;
            }
            let y = (top + ly as i32) as usize;
            let mut src_off = (ly * rw + start as usize) * 4;
            let mut pixel = y * wu + (left + start) as usize;
            for _lx in start..end {
                let alpha_byte = cand.rgba.data[src_off + 3];
                if alpha_byte > 0 && self.mask[pixel] != 0 {
                    let off = pixel * 4;
                    #[cfg(target_feature = "simd128")]
                    // SAFETY: `pixel < width * height` so `off + 4 <= self.canvas.len() == self.target_premult.len()`,
                    // and `v128_load` allows unaligned 16-byte loads on wasm32 SIMD128.
                    unsafe {
                        let before = v128_load(self.canvas.as_ptr().add(off) as *const v128);
                        let tgt = v128_load(self.target_premult.as_ptr().add(off) as *const v128);
                        let after = if alpha_byte == 255 {
                            f32x4(
                                cand.rgba.data[src_off] as f32,
                                cand.rgba.data[src_off + 1] as f32,
                                cand.rgba.data[src_off + 2] as f32,
                                255.0,
                            )
                        } else {
                            let src_a = (alpha_byte as f32) * INV_255;
                            let inv = 1.0 - src_a;
                            let src_v = f32x4(
                                (cand.rgba.data[src_off] as f32) * src_a,
                                (cand.rgba.data[src_off + 1] as f32) * src_a,
                                (cand.rgba.data[src_off + 2] as f32) * src_a,
                                src_a * 255.0,
                            );
                            f32x4_add(src_v, f32x4_mul(before, f32x4_splat(inv)))
                        };
                        let d = f32x4_sub(after, tgt);
                        let sq = f32x4_mul(d, d);
                        after_sse += hsum_f32x4(sq) as f64;
                    }
                    #[cfg(not(target_feature = "simd128"))]
                    {
                        let (ar_v, ag_v, ab_v, aa_v) = if alpha_byte == 255 {
                            (
                                cand.rgba.data[src_off] as f32,
                                cand.rgba.data[src_off + 1] as f32,
                                cand.rgba.data[src_off + 2] as f32,
                                255.0f32,
                            )
                        } else {
                            let src_a = (alpha_byte as f32) * INV_255;
                            let inv = 1.0 - src_a;
                            (
                                (cand.rgba.data[src_off] as f32) * src_a + self.canvas[off] * inv,
                                (cand.rgba.data[src_off + 1] as f32) * src_a + self.canvas[off + 1] * inv,
                                (cand.rgba.data[src_off + 2] as f32) * src_a + self.canvas[off + 2] * inv,
                                (src_a + self.canvas[off + 3] * INV_255 * inv) * 255.0,
                            )
                        };
                        let ar = ar_v - self.target_premult[off];
                        let ag = ag_v - self.target_premult[off + 1];
                        let ab = ab_v - self.target_premult[off + 2];
                        let aa = aa_v - self.target_premult[off + 3];
                        after_sse += (ar * ar + ag * ag + ab * ab + ALPHA_MSE_WEIGHT * aa * aa) as f64;
                    }

                    if after_sse >= after_limit && (before_sse - after_sse) / den - penalty <= incumbent_score {
                        self.diag.candidate_after_sse_early_rejected += 1;
                        return false;
                    }
                }
                src_off += 4;
                pixel += 1;
            }
        }

        cand.sse_before = before_sse;
        cand.sse_after = after_sse;
        cand.global_gain_mse = (before_sse - after_sse) / den;
        cand.score = cand.global_gain_mse - penalty;
        true
    }

    pub(super) fn alpha_over_full(&mut self, bbox: BBox, rgba: &TransformedImage) {
        let [left, top, _, _] = bbox;
        let rw = rgba.width as usize;
        let wu = self.width as usize;
        for ly in 0..(rgba.height as usize) {
            let start = rgba.alpha_row_start[ly];
            let end = rgba.alpha_row_end[ly];
            if end <= start {
                continue;
            }
            let y = (top + ly as i32) as usize;
            let mut src_off = (ly * rw + start as usize) * 4;
            let mut dst_off = (y * wu + (left + start) as usize) * 4;
            for _lx in start..end {
                let alpha_byte = rgba.data[src_off + 3];
                if alpha_byte == 255 {
                    self.canvas[dst_off] = rgba.data[src_off] as f32;
                    self.canvas[dst_off + 1] = rgba.data[src_off + 1] as f32;
                    self.canvas[dst_off + 2] = rgba.data[src_off + 2] as f32;
                    self.canvas[dst_off + 3] = 255.0;
                } else if alpha_byte > 0 {
                    let src_a = (alpha_byte as f32) * INV_255;
                    let inv = 1.0 - src_a;
                    self.canvas[dst_off] = (rgba.data[src_off] as f32) * src_a + self.canvas[dst_off] * inv;
                    self.canvas[dst_off + 1] = (rgba.data[src_off + 1] as f32) * src_a + self.canvas[dst_off + 1] * inv;
                    self.canvas[dst_off + 2] = (rgba.data[src_off + 2] as f32) * src_a + self.canvas[dst_off + 2] * inv;
                    self.canvas[dst_off + 3] = (src_a + self.canvas[dst_off + 3] * INV_255 * inv) * 255.0;
                }
                src_off += 4;
                dst_off += 4;
            }
        }
    }
}
