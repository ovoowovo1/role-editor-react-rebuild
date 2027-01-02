use crate::numeric::{bbox_intersects, BBox, ALPHA_MSE_WEIGHT};
use crate::variant_cache::TransformedImage;
use super::types::{Candidate, INV_255};
use super::CollageEngine;

impl CollageEngine {
    pub(super) fn masked_sse_full(&self, bbox: BBox) -> f64 {
        let [left, top, right, bottom] = bbox;
        let wu = self.width as usize;
        let mut sse = 0.0f64;
        for y in top..bottom {
            let Some((start, end)) = self.mask_index.row_visible_range(y, left, right) else {
                continue;
            };
            let yu = y as usize;
            for x in start..end {
                let p = yu * wu + x as usize;
                if !self.mask_index.is_set(p) {
                    continue;
                }
                let o = p * 4;
                let dr = self.canvas[o] - self.target_premult[o];
                let dg = self.canvas[o + 1] - self.target_premult[o + 1];
                let db = self.canvas[o + 2] - self.target_premult[o + 2];
                let da = self.canvas[o + 3] - self.target_premult[o + 3];
                sse += (dr * dr + dg * dg + db * db + ALPHA_MSE_WEIGHT * da * da) as f64;
            }
        }
        sse
    }

    pub(super) fn masked_sse_patch(
        &self,
        patch: &[f32],
        bbox: BBox,
        stop_at: f64,
        before_sse: f64,
        incumbent_gain: f64,
        den: f64,
    ) -> f64 {
        let [left, top, right, bottom] = bbox;
        let pw = (right - left) as usize;
        let wu = self.width as usize;
        let mut sse = 0.0f64;
        for y in top..bottom {
            let Some((start, end)) = self.mask_index.row_visible_range(y, left, right) else {
                continue;
            };
            let yu = y as usize;
            let py = (y - top) as usize;
            for x in start..end {
                let p = yu * wu + x as usize;
                if !self.mask_index.is_set(p) {
                    continue;
                }
                let po = (py * pw + (x - left) as usize) * 4;
                let to = p * 4;
                let dr = patch[po] - self.target_premult[to];
                let dg = patch[po + 1] - self.target_premult[to + 1];
                let db = patch[po + 2] - self.target_premult[to + 2];
                let da = patch[po + 3] - self.target_premult[to + 3];
                sse += (dr * dr + dg * dg + db * db + ALPHA_MSE_WEIGHT * da * da) as f64;
                if sse >= stop_at && (before_sse - sse) / den <= incumbent_gain {
                    return sse;
                }
            }
        }
        sse
    }

    pub(super) fn alpha_over_patch(
        dst: &mut [f32],
        dst_w: usize,
        src: &TransformedImage,
        src_x: i32,
        src_y: i32,
        dst_x: i32,
        dst_y: i32,
        width: i32,
        height: i32,
    ) {
        let sw = src.width as usize;
        for y in 0..height {
            let sy = (src_y + y) as usize;
            let start = src_x.max(src.alpha_row_start[sy]);
            let end = (src_x + width).min(src.alpha_row_end[sy]);
            if end <= start {
                continue;
            }
            let dy = (dst_y + y) as usize;
            for sx in start..end {
                let so = (sy * sw + sx as usize) * 4;
                let alpha_byte = src.data[so + 3];
                if alpha_byte == 0 {
                    continue;
                }
                let dx = (dst_x + sx - src_x) as usize;
                let doff = (dy * dst_w + dx) * 4;
                if alpha_byte == 255 {
                    dst[doff] = src.data[so] as f32;
                    dst[doff + 1] = src.data[so + 1] as f32;
                    dst[doff + 2] = src.data[so + 2] as f32;
                    dst[doff + 3] = 255.0;
                } else {
                    let src_a = (alpha_byte as f32) * INV_255;
                    let inv = 1.0 - src_a;
                    dst[doff] = (src.data[so] as f32) * src_a + dst[doff] * inv;
                    dst[doff + 1] = (src.data[so + 1] as f32) * src_a + dst[doff + 1] * inv;
                    dst[doff + 2] = (src.data[so + 2] as f32) * src_a + dst[doff + 2] * inv;
                    dst[doff + 3] = (src_a + dst[doff + 3] * INV_255 * inv) * 255.0;
                }
            }
        }
    }

    pub(super) fn render_patch_from_tiles(
        &mut self,
        bbox: BBox,
        exclude_idx: Option<usize>,
        replace_idx: Option<usize>,
        replacement: Option<&Candidate>,
    ) {
        let [left, top, right, bottom] = bbox;
        let pw = (right - left) as usize;
        let len = pw * ((bottom - top) as usize) * 4;
        if self.patch_scratch.len() < len {
            self.patch_scratch.resize(len, 0.0);
        }
        self.patch_scratch[..len].fill(0.0);

        self.spatial_index.query(bbox, &mut self.spatial_query_scratch);
        if let (Some(r_idx), Some(r_cand)) = (replace_idx, replacement) {
            if bbox_intersects(r_cand.bbox, bbox) && !self.spatial_query_scratch.contains(&r_idx) {
                self.spatial_query_scratch.push(r_idx);
                self.spatial_query_scratch.sort_unstable();
            }
        }

        let n_query = self.spatial_query_scratch.len();
        for qi in 0..n_query {
            let idx = self.spatial_query_scratch[qi];
            if exclude_idx == Some(idx) {
                continue;
            }
            if !self.tiles[idx].active {
                continue;
            }
            let use_rep = replace_idx == Some(idx) && replacement.is_some();
            let tile_box = if use_rep {
                replacement.unwrap().bbox
            } else {
                self.tiles[idx].bbox
            };
            if !bbox_intersects(tile_box, bbox) {
                continue;
            }
            let il = left.max(tile_box[0]);
            let it = top.max(tile_box[1]);
            let ir = right.min(tile_box[2]);
            let ib = bottom.min(tile_box[3]);
            if ir <= il || ib <= it {
                continue;
            }
            if use_rep {
                let r_rgba = &replacement.unwrap().rgba;
                Self::alpha_over_patch(
                    &mut self.patch_scratch[..len],
                    pw,
                    r_rgba,
                    il - tile_box[0],
                    it - tile_box[1],
                    il - left,
                    it - top,
                    ir - il,
                    ib - it,
                );
            } else {
                let t = &self.tiles[idx];
                let s = &self.sources[t.source_id];
                let rgba = self.cache.get_or_render(
                    t.source_id,
                    &s.mipmap,
                    s.thumb_w,
                    s.thumb_h,
                    t.sx_internal,
                    t.sy_internal,
                    t.r_deg,
                    true,
                );
                Self::alpha_over_patch(
                    &mut self.patch_scratch[..len],
                    pw,
                    &rgba,
                    il - tile_box[0],
                    it - tile_box[1],
                    il - left,
                    it - top,
                    ir - il,
                    ib - it,
                );
            }
        }
    }

    pub(super) fn copy_patch_to_canvas(&mut self, bbox: BBox) {
        let [left, top, right, bottom] = bbox;
        let pw = (right - left) as usize;
        let wu = self.width as usize;
        for y in top..bottom {
            let po = ((y - top) as usize) * pw * 4;
            let co = ((y as usize) * wu + (left as usize)) * 4;
            self.canvas[co..(co + pw * 4)].copy_from_slice(&self.patch_scratch[po..(po + pw * 4)]);
        }
    }

    pub(super) fn fill_active_indices(&mut self) {
        self.active_indices_scratch.clear();
        for (i, t) in self.tiles.iter().enumerate() {
            if t.active {
                self.active_indices_scratch.push(i);
            }
        }
    }
}
