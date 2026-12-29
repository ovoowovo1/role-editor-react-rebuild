/// Build a safe-sink mask: dump zone (2) OR solid opaque white (zone == 1 && (mask & 1) != 0 && (mask & 2) == 0),
/// with 1-cell morphological closing so single-pixel interior seams don't split the sink.
pub fn build_sink_mask(
    zone: &[u8],
    mask: Option<&[u8]>,
    width: usize,
    height: usize,
    out: &mut [u8],
) {
    let n = zone.len();
    if n == 0 || out.len() < n {
        return;
    }
    match mask {
        None => {
            for i in 0..n {
                out[i] = if zone[i] == 2 { 1 } else { 0 };
            }
        }
        Some(m) => {
            let mut raw = vec![0u8; n];
            for i in 0..n {
                if zone[i] == 2 || (zone[i] == 1 && (m[i] & 1) != 0 && (m[i] & 2) == 0) {
                    raw[i] = 1;
                }
            }
            out[..n].copy_from_slice(&raw);
            if height >= 3 && width >= 3 {
                for y in 1..height - 1 {
                    let row = y * width;
                    for x in 1..width - 1 {
                        let i = row + x;
                        if out[i] != 0 || zone[i] != 1 {
                            continue;
                        }
                        if (raw[i - 1] != 0 && raw[i + 1] != 0)
                            || (raw[i - width] != 0 && raw[i + width] != 0)
                        {
                            out[i] = 1;
                        }
                    }
                }
            }
        }
    }
}

#[derive(Clone, Copy)]
struct SinkRect {
    u_near: f64,
    u_far: f64,
    v_lo: f64,
    v_hi: f64,
    width: f64,
    depth: f64,
    area: f64,
    red: u32,
}

impl SinkRect {
    fn write_to(&self, out: &mut [f64], offset: usize) {
        out[offset] = self.u_near;
        out[offset + 1] = self.u_far;
        out[offset + 2] = self.v_lo;
        out[offset + 3] = self.v_hi;
        out[offset + 4] = self.width;
        out[offset + 5] = self.depth;
        out[offset + 6] = self.area;
        out[offset + 7] = self.red as f64;
    }

    fn eq_rect(&self, other: &SinkRect) -> bool {
        self.u_near == other.u_near
            && self.u_far == other.u_far
            && self.v_lo == other.v_lo
            && self.v_hi == other.v_hi
    }
}

/// Project safe sink along `angle` and write up to 3 strong inscribed rects into `out` (stride 8 f64s).
/// Returns the number of rects written (0..=3).
pub fn find_sink_rects(
    width: usize,
    height: usize,
    gx0: f64,
    gy0: f64,
    step: f64,
    zone: &[u8],
    sink: &[u8],
    cells: Option<&[u8]>,
    angle: f64,
    out: &mut [f64],
) -> usize {
    let n = width * height;
    if n == 0 || zone.len() < n || sink.len() < n || out.len() < 24 {
        return 0;
    }
    let c = angle.cos();
    let s = angle.sin();
    let mut pts_u = Vec::<f64>::new();
    let mut pts_v = Vec::<f64>::new();
    let mut gap_u = Vec::<f64>::new();
    let mut gap_v = Vec::<f64>::new();
    let mut v_min = f64::INFINITY;
    let mut v_max = f64::NEG_INFINITY;

    for y in 0..height {
        let wy = gy0 + (y as f64 + 0.5) * step;
        let row = y * width;
        for x in 0..width {
            let i = row + x;
            if sink[i] != 0 {
                let wx = gx0 + (x as f64 + 0.5) * step;
                let u = wx * c + wy * s;
                let v = wy * c - wx * s;
                pts_u.push(u);
                pts_v.push(v);
                if v < v_min {
                    v_min = v;
                }
                if v > v_max {
                    v_max = v;
                }
            } else {
                let is_gap = match cells {
                    Some(cs) => cs[i] == 1,
                    None => zone[i] == 1,
                };
                if is_gap {
                    let wx = gx0 + (x as f64 + 0.5) * step;
                    gap_u.push(wx * c + wy * s);
                    gap_v.push(wy * c - wx * s);
                }
            }
        }
    }

    if pts_u.len() < 2 {
        return 0;
    }
    let bins = ((v_max - v_min) / (step * 1.4)).floor().max(1.0).min(48.0) as usize;
    let dv = step.max((v_max - v_min) / bins as f64);
    let mut u_lo = vec![f64::INFINITY; bins];
    let mut u_hi = vec![f64::NEG_INFINITY; bins];
    let mut cnt = vec![0u32; bins];
    let mut red_behind = vec![0u32; bins];

    for i in 0..pts_u.len() {
        let raw_b = ((pts_v[i] - v_min) / dv).floor() as isize;
        let b = raw_b.max(0).min(bins as isize - 1) as usize;
        let u = pts_u[i];
        if u < u_lo[b] {
            u_lo[b] = u;
        }
        if u > u_hi[b] {
            u_hi[b] = u;
        }
        cnt[b] += 1;
    }

    for i in 0..gap_u.len() {
        let b = ((gap_v[i] - v_min) / dv).floor() as isize;
        if b >= 0 && (b as usize) < bins {
            let bi = b as usize;
            if cnt[bi] != 0 && gap_u[i] < u_lo[bi] {
                red_behind[bi] += 1;
            }
        }
    }

    let mut best_area: Option<SinkRect> = None;
    let mut best_wide: Option<SinkRect> = None;
    let mut best_red: Option<SinkRect> = None;

    for i in 0..bins {
        if cnt[i] == 0 {
            continue;
        }
        let mut lo = u_lo[i];
        let mut hi = u_hi[i];
        let mut red = 0u32;
        for j in i..bins {
            if cnt[j] == 0 {
                break;
            }
            if u_lo[j] > lo {
                lo = u_lo[j];
            }
            if u_hi[j] < hi {
                hi = u_hi[j];
            }
            red += red_behind[j];
            let depth = hi - lo;
            if depth < 0.8 {
                break;
            }
            let w = (j - i + 1) as f64 * dv;
            let area = w * depth;
            let r = SinkRect {
                u_near: lo,
                u_far: hi,
                v_lo: v_min + i as f64 * dv,
                v_hi: v_min + (j + 1) as f64 * dv,
                width: w,
                depth,
                area,
                red,
            };
            if best_area.map_or(true, |b| area > b.area) {
                best_area = Some(r);
            }
            if depth >= 1.5 && best_wide.map_or(true, |b| w > b.width) {
                best_wide = Some(r);
            }
            if red > 0
                && best_red.map_or(true, |b| {
                    red as f64 * depth.sqrt() > b.red as f64 * b.depth.sqrt()
                })
            {
                best_red = Some(r);
            }
        }
    }

    let mut written = 0usize;
    if let Some(a) = best_area {
        a.write_to(out, written * 8);
        written += 1;
    }
    if let Some(w) = best_wide {
        if best_area.map_or(true, |a| !w.eq_rect(&a)) {
            w.write_to(out, written * 8);
            written += 1;
        }
    }
    if let Some(r) = best_red {
        let dup_a = best_area.map_or(false, |a| r.eq_rect(&a));
        let dup_w = best_wide.map_or(false, |w| r.eq_rect(&w));
        if !dup_a && !dup_w {
            r.write_to(out, written * 8);
            written += 1;
        }
    }
    written
}

const LEAK_MIN_ALPHA: u32 = 24;
const LEAK_BRIGHTNESS_PAD: u32 = 8;

/// Merge `cur_rgba OVER blk_rgba` across the grid, computing `coveredRatio` and `leakRatio`,
/// and optionally writing `out_mask`. Returns 1 on success, 0 if rejected (null).
pub fn eval_block_merge(
    zone: &[u8],
    total: u32,
    cur_rgba: &[u8],
    blk_rgba: &[u8],
    out_mask: Option<&mut [u8]>,
    threshold: u32,
    max_outside_cyan: f64,
    out_ratios: &mut [f64],
) -> i32 {
    let n = zone.len();
    if n == 0 || cur_rgba.len() < n * 4 || blk_rgba.len() < n * 4 || out_ratios.len() < 2 {
        return 0;
    }
    let white_chroma = threshold.max(8);
    let leak_chroma = white_chroma + 4;
    let check_cyan = max_outside_cyan > 0.0;
    let cyan_limit = max_outside_cyan * 255.0;
    let mut covered: u32 = 0;
    let mut leak_samples: u32 = 0;
    let mut mask = out_mask;

    for i in 0..n {
        let z = zone[i];
        let j = i * 4;
        let ca_byte = cur_rgba[j + 3];
        let (r, g, b, a): (u32, u32, u32, u32);

        if ca_byte == 255 {
            r = cur_rgba[j] as u32;
            g = cur_rgba[j + 1] as u32;
            b = cur_rgba[j + 2] as u32;
            a = 255;
        } else {
            let ba_byte = blk_rgba[j + 3];
            if ba_byte == 0 {
                r = cur_rgba[j] as u32;
                g = cur_rgba[j + 1] as u32;
                b = cur_rgba[j + 2] as u32;
                a = ca_byte as u32;
            } else if ca_byte == 0 {
                r = blk_rgba[j] as u32;
                g = blk_rgba[j + 1] as u32;
                b = blk_rgba[j + 2] as u32;
                a = ba_byte as u32;
            } else {
                let ca = ca_byte as f64 / 255.0;
                let behind = (ba_byte as f64 / 255.0) * (1.0 - ca);
                let alpha = ca + behind;
                r = ((cur_rgba[j] as f64 * ca + blk_rgba[j] as f64 * behind) / alpha).round() as u32;
                g = ((cur_rgba[j + 1] as f64 * ca + blk_rgba[j + 1] as f64 * behind) / alpha).round() as u32;
                b = ((cur_rgba[j + 2] as f64 * ca + blk_rgba[j + 2] as f64 * behind) / alpha).round() as u32;
                a = (255.0 * alpha).round() as u32;
            }
        }

        if z == 0 {
            if a >= 8 {
                return 0;
            }
            if let Some(m) = mask.as_deref_mut() {
                m[i] = 0;
            }
            continue;
        }
        if z == 2 {
            if let Some(m) = mask.as_deref_mut() {
                m[i] = 0;
            }
            continue;
        }

        if check_cyan {
            let min_gb = if g < b { g } else { b } as i32;
            let cyan = min_gb - r as i32;
            if (cyan as f64) * (a as f64) > cyan_limit {
                return 0;
            }
        }

        let hi = r.max(g).max(b);
        let lo = r.min(g).min(b);
        let inv_hi = 255 - lo;
        let chroma = hi - lo;

        let is_white = a >= 245 && inv_hi <= threshold && chroma <= white_chroma;
        if is_white {
            covered += 1;
        }
        if a >= LEAK_MIN_ALPHA && (inv_hi > threshold + LEAK_BRIGHTNESS_PAD || chroma > leak_chroma) {
            leak_samples += 1;
        }
        if let Some(m) = mask.as_deref_mut() {
            m[i] = (if is_white { 1 } else { 0 }) | (if a < 245 { 2 } else { 0 });
        }
    }

    if covered == 0 || total == 0 {
        return 0;
    }
    out_ratios[0] = covered as f64 / total as f64;
    out_ratios[1] = leak_samples as f64 / total as f64;
    1
}

/// Four-neighbour connected components of `sink`.
/// Writes flattened cell indices into `out_indices` and component start/end pairs into `out_offsets`
/// (out_offsets[c] .. out_offsets[c + 1]).
/// Returns the number of components written.
pub fn split_connected_mask(
    width: usize,
    height: usize,
    sink: &[u8],
    visited: &mut [u8],
    out_indices: &mut [u32],
    out_offsets: &mut [u32],
) -> usize {
    let n = width * height;
    if n == 0 || sink.len() < n || visited.len() < n || out_indices.len() < n || out_offsets.len() < n + 1 {
        return 0;
    }
    visited[..n].copy_from_slice(&sink[..n]);
    let mut comp_count = 0usize;
    let mut write_pos = 0usize;
    out_offsets[0] = 0;

    for i in 0..n {
        if visited[i] == 0 {
            continue;
        }
        let start = write_pos;
        visited[i] = 0;
        out_indices[write_pos] = i as u32;
        write_pos += 1;

        let mut read_pos = start;
        while read_pos < write_pos {
            let j = out_indices[read_pos] as usize;
            read_pos += 1;
            let x = j % width;
            if x > 0 {
                let nb = j - 1;
                if visited[nb] != 0 {
                    visited[nb] = 0;
                    out_indices[write_pos] = nb as u32;
                    write_pos += 1;
                }
            }
            if x + 1 < width {
                let nb = j + 1;
                if visited[nb] != 0 {
                    visited[nb] = 0;
                    out_indices[write_pos] = nb as u32;
                    write_pos += 1;
                }
            }
            if j >= width {
                let nb = j - width;
                if visited[nb] != 0 {
                    visited[nb] = 0;
                    out_indices[write_pos] = nb as u32;
                    write_pos += 1;
                }
            }
            if j + width < n {
                let nb = j + width;
                if visited[nb] != 0 {
                    visited[nb] = 0;
                    out_indices[write_pos] = nb as u32;
                    write_pos += 1;
                }
            }
        }
        comp_count += 1;
        out_offsets[comp_count] = write_pos as u32;
    }
    comp_count
}

use crate::compositor::{for_each_footprint_xy, GridData, PoseData, SpriteData};

/// Full `evalBlockUnderCur` in Rust:
/// 1. Composites `blk_poses` into `blk_rgba` (skipping pixels where `opaque_above[i] == 1.0`).
/// 2. Merges `cur_rgba OVER blk_rgba` across the grid, checking zone leaks / cyan limit.
/// 3. Computes `coveredRatio`, `leakRatio`, and optionally writes `out_mask`.
/// Returns 1 on success, 0 if rejected (null).
pub fn eval_block_under_cur(
    grid: &GridData,
    sprites: &[SpriteData],
    blk_poses: &[PoseData],
    cur_rgba: &[u8],
    opaque_above: &[f32],
    blk_rgba: &mut [u8],
    out_mask: Option<&mut [u8]>,
    threshold: u32,
    max_outside_cyan: f64,
    out_ratios: &mut [f64],
) -> i32 {
    let n = grid.zone.len();
    if n == 0
        || cur_rgba.len() < n * 4
        || opaque_above.len() < n
        || blk_rgba.len() < n * 4
        || out_ratios.len() < 2
    {
        return 0;
    }

    blk_rgba[..n * 4].fill(0);

    for p in blk_poses {
        let Some(m) = sprites.get(p.sprite_id) else {
            continue;
        };
        for_each_footprint_xy::<false, 1, _>(p, m, grid, Some(opaque_above), |i, _x, _y, src| {
            let off = i * 4;
            let a = src[3] / 255.0;
            let behind = (blk_rgba[off + 3] as f64) / 255.0 * (1.0 - a);
            let alpha = a + behind;
            if alpha > 0.0 {
                let inv_alpha = 1.0 / alpha;
                let r = ((src[0] * a + (blk_rgba[off] as f64) * behind) * inv_alpha + 0.5).floor();
                let gr = ((src[1] * a + (blk_rgba[off + 1] as f64) * behind) * inv_alpha + 0.5).floor();
                let b = ((src[2] * a + (blk_rgba[off + 2] as f64) * behind) * inv_alpha + 0.5).floor();
                blk_rgba[off] = r.clamp(0.0, 255.0) as u8;
                blk_rgba[off + 1] = gr.clamp(0.0, 255.0) as u8;
                blk_rgba[off + 2] = b.clamp(0.0, 255.0) as u8;
                let va = (255.0 * alpha + 0.5).floor();
                blk_rgba[off + 3] = va.clamp(0.0, 255.0) as u8;
            }
        });
    }

    eval_block_merge(
        &grid.zone,
        grid.total as u32,
        cur_rgba,
        blk_rgba,
        out_mask,
        threshold,
        max_outside_cyan,
        out_ratios,
    )
}
