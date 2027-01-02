use super::footprint::for_each_footprint_xy;
use super::sample::sample_rgba;
use super::types::{GridData, PoseData, SpriteData};

#[inline(always)]
pub(crate) fn composite_pixel(dst: &mut [u8], off: usize, src: &[f64; 4]) {
    // An exactly opaque sample overwrites the destination. Keep
    // the same half-up rounding as the general source-over path.
    let a = src[3] / 255.0;
    // Common pure-black over black: RGB remains exactly zero,
    // while alpha uses the same source-over rounding.
    if src[0] == 0.0 && src[1] == 0.0 && src[2] == 0.0 {
        if a == 1.0 {
            dst[off..off + 4].copy_from_slice(&[0, 0, 0, 255]);
            return;
        }
        if dst[off + 3] == 0 || (dst[off] | dst[off + 1] | dst[off + 2]) == 0 {
            let behind = (dst[off + 3] as f64) / 255.0 * (1.0 - a);
            let alpha = a + behind;
            let va = (255.0 * alpha + 0.5).floor().clamp(0.0, 255.0) as u8;
            dst[off..off + 4].copy_from_slice(&[0, 0, 0, va]);
            return;
        }
    }
    if a == 1.0 {
        dst[off] = (src[0] + 0.5).floor().clamp(0.0, 255.0) as u8;
        dst[off + 1] = (src[1] + 0.5).floor().clamp(0.0, 255.0) as u8;
        dst[off + 2] = (src[2] + 0.5).floor().clamp(0.0, 255.0) as u8;
        dst[off + 3] = 255;
        return;
    }
    let behind = (dst[off + 3] as f64) / 255.0 * (1.0 - a);
    let alpha = a + behind;
    let inv_alpha = 1.0 / alpha;
    let r = ((src[0] * a + (dst[off] as f64) * behind) * inv_alpha + 0.5).floor();
    let gr = ((src[1] * a + (dst[off + 1] as f64) * behind) * inv_alpha + 0.5).floor();
    let b = ((src[2] * a + (dst[off + 2] as f64) * behind) * inv_alpha + 0.5).floor();
    dst[off] = r.clamp(0.0, 255.0) as u8;
    dst[off + 1] = gr.clamp(0.0, 255.0) as u8;
    dst[off + 2] = b.clamp(0.0, 255.0) as u8;
    let va = (255.0 * alpha + 0.5).floor();
    dst[off + 3] = va.clamp(0.0, 255.0) as u8;
}

pub fn composite_stack(poses: &[PoseData], sprites: &[SpriteData], g: &GridData, dst: &mut [u8]) {
    for p in poses {
        let m = &sprites[p.sprite_id];
        for_each_footprint_xy::<false, 4, _>(p, m, g, None, |i, _x, _y, src| {
            composite_pixel(dst, i * 4, src);
        });
    }
}

/// Prove a pixel remains solid white for ANY additional paint below the
/// unchanged upper stack. Track a conservative lower bound for all RGB
/// channels. Source-over gives the destination a weight in [0, 1-a],
/// independent of its initial alpha. Monotone byte rounding preserves
/// the bound; a small downward margin protects floating-point ties.
#[allow(clippy::too_many_arguments)]
pub fn composite_stack_with_proof(
    poses: &[PoseData],
    sprites: &[SpriteData],
    g: &GridData,
    dst: &mut [u8],
    prior: Option<&[u8]>,
    proof: &mut [u8],
    white_floor: u8,
    skip_scratch: &mut Vec<f32>,
) {
    let skip = prior.map(|mask| {
        if skip_scratch.len() < mask.len() {
            skip_scratch.resize(mask.len(), 0.0);
        }
        let buf = &mut skip_scratch[..mask.len()];
        for (dst_v, &v) in buf.iter_mut().zip(mask.iter()) {
            *dst_v = if v != 0 { 1.0_f32 } else { 0.0 };
        }
        buf as &[f32]
    });
    proof.fill(0);
    for p in poses {
        let m = &sprites[p.sprite_id];
        for_each_footprint_xy::<false, 1, _>(p, m, g, skip, |i, _x, _y, src| {
            let a = (src[3] / 255.0).clamp(0.0, 1.0);
            let lo = src[0].min(src[1]).min(src[2]);
            let blended = lo * a + (proof[i] as f64) * (1.0 - a);
            proof[i] = (lo.min(blended) + 0.5 - 1e-9).floor().clamp(0.0, 255.0) as u8;
            composite_pixel(dst, i * 4, src);
        });
    }
    for i in 0..proof.len() {
        // The transparent-start replay is a lower bound on final alpha.
        // Only solid-white classification (not RGBA equality) is cached.
        proof[i] = if prior.is_some_and(|mask| mask[i] != 0)
            || ((g.zone[i] == 1 || g.zone[i] == 3) && dst[i * 4 + 3] >= 245 && proof[i] >= white_floor)
        {
            1
        } else {
            0
        };
    }
}

/// Bit-exact Rust implementation of edgeBands.ts `score()` rim gain evaluation.
#[allow(clippy::too_many_arguments)]
pub fn score_pose_rim(
    m: &SpriteData,
    px: f64,
    py: f64,
    sx: f64,
    sy: f64,
    cos: f64,
    sin: f64,
    gx: f64,
    gy: f64,
    step: f64,
    gw: usize,
    gh: usize,
    cells: &[u8],
    white: bool,
    threshold: f64,
    cyan_limit: f64,
) -> f64 {
    if cells.len() < gw * gh {
        return 0.0;
    }
    let qx = m.origin_x + (m.width as f64) * 0.5;
    let qy = m.origin_y + (m.height as f64) * 0.5;
    let cx = px + qx * sx * cos - qy * sy * sin;
    let cy = py + qx * sx * sin + qy * sy * cos;
    let mw1 = (m.width as f64) + 1.0;
    let mh1 = (m.height as f64) + 1.0;
    let w = (mw1 * sx * cos.abs() + mh1 * sy * sin.abs()) * 0.5;
    let h = (mw1 * sx * sin.abs() + mh1 * sy * cos.abs()) * 0.5;

    let x0 = ((cx - w - gx) / step).floor().max(0.0) as usize;
    let x1 = ((cx + w - gx) / step).ceil().min(gw as f64).max(0.0) as usize;
    let y0 = ((cy - h - gy) / step).floor().max(0.0) as usize;
    let y1 = ((cy + h - gy) / step).ceil().min(gh as f64).max(0.0) as usize;
    if x0 >= x1 || y0 >= y1 {
        return 0.0;
    }

    let area = ((x1 - x0) * (y1 - y0)) as f64;
    let stride = ((area / 50000.0).sqrt().floor() as usize).max(1);
    let white_chroma = threshold.max(8.0) + 2.0;
    let cyan_cap = cyan_limit * 255.0;
    let err_cap = threshold + 2.0;
    let mut rgba = [0.0_f64; 4];
    let mut gain = 0.0_f64;

    let mut row = y0;
    while row < y1 {
        let dy = gy + (row as f64 + 0.5) * step - py;
        let row_off = row * gw;
        let mut col = x0;
        while col < x1 {
            let c = cells[row_off + col];
            if c == 1 || c == 4 {
                let dx = gx + (col as f64 + 0.5) * step - px;
                sample_rgba(
                    m,
                    (dx * cos + dy * sin) / sx - m.origin_x - 0.5,
                    (dy * cos - dx * sin) / sy - m.origin_y - 0.5,
                    &mut rgba,
                );
                if rgba[3] >= 8.0 {
                    if white && cyan_limit > 0.0 && (rgba[1].min(rgba[2]) - rgba[0]) * rgba[3] > cyan_cap {
                        return 0.0;
                    }
                    let lo = rgba[0].min(rgba[1]).min(rgba[2]);
                    let hi = rgba[0].max(rgba[1]).max(rgba[2]);
                    let err = if white { 255.0 - lo } else { hi };
                    if err > err_cap || (white && hi - lo > white_chroma) {
                        return 0.0;
                    }
                    gain += rgba[3] / 255.0;
                }
            }
            col += stride;
        }
        row += stride;
    }

    gain * ((stride * stride) as f64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn composite_pixel_handles_opaque_and_semi_transparent_blends() {
        let mut dst = [0u8, 0, 0, 0];
        composite_pixel(&mut dst, 0, &[100.0, 50.0, 25.0, 255.0]);
        assert_eq!(dst, [100, 50, 25, 255]);

        composite_pixel(&mut dst, 0, &[0.0, 0.0, 0.0, 127.5]);
        assert_eq!(dst[3], 255);
        assert!(dst[0] < 100);
    }
}
