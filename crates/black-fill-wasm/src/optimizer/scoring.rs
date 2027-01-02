use crate::compositor::{for_each_footprint_xy, GridData, PoseData, SpriteData};
use super::{BLACK_CHROMA_LIMIT, LEAK_BRIGHTNESS_PAD, LEAK_CHROMA_LIMIT};
use super::state::OptState;

#[inline(always)]
pub(super) fn backdrop_blend_penalty<const HAS_BG: bool>(
    r: f64,
    g: f64,
    b: f64,
    a: f64,
    limit: f64,
    contrast: f64,
    bg_buf: &[f32],
    k: usize,
) -> f64 {
    if !HAS_BG {
        let v = (contrast * (1.0 - a)).max(0.0);
        v * v
    } else {
        let remain = 1.0 - a;
        // SAFETY: `HAS_BG` is true only when `g.has_backdrop` guarantees `bg_buf.len() == g.zone.len() * 4`
        // and `k = i * 4` with `i < g.zone.len()`, so `k + 2 < bg_buf.len()`.
        let rr = r + (unsafe { *bg_buf.get_unchecked(k) } as f64) * remain;
        let gg = g + (unsafe { *bg_buf.get_unchecked(k + 1) } as f64) * remain;
        let bb = b + (unsafe { *bg_buf.get_unchecked(k + 2) } as f64) * remain;
        let hi = rr.max(gg).max(bb);
        let chroma = hi - rr.min(gg).min(bb);
        let excess = (hi - limit).max(chroma - BLACK_CHROMA_LIMIT).max(0.0) / 255.0;
        excess * excess
    }
}

#[inline(always)]
#[allow(clippy::too_many_arguments)]
pub(super) fn utility<const HAS_BG: bool>(
    r: f64,
    g: f64,
    b: f64,
    a: f64,
    threshold: f64,
    weight: f64,
    contrast: f64,
    penalty: f64,
    bg_buf: &[f32],
    k: usize,
) -> f64 {
    let hi = r.max(g).max(b);
    let chroma = hi - r.min(g).min(b);
    let bad = (hi - (threshold + LEAK_BRIGHTNESS_PAD) * a).max(chroma - 14.0 * a);
    if bad > 0.0 && a > 0.32 {
        return -(bad * 1.4 + 4.0).min(30.0);
    }
    let solid = ((a - 0.8) / 0.17).max(0.0).min(1.0);
    -penalty * backdrop_blend_penalty::<HAS_BG>(r, g, b, a, threshold, contrast, bg_buf, k)
        + weight * (0.5 * a + 0.5 * solid)
}

#[inline(always)]
#[allow(clippy::too_many_arguments)]
pub(super) fn merit<const HAS_BG: bool>(
    r: f64,
    g: f64,
    b: f64,
    a: f64,
    threshold: f64,
    contrast: f64,
    penalty: f64,
    bg_buf: &[f32],
    k: usize,
) -> f64 {
    let hi = r.max(g).max(b);
    let chroma = hi - r.min(g).min(b);
    let bad = (hi - (threshold + LEAK_BRIGHTNESS_PAD) * a).max(chroma - LEAK_CHROMA_LIMIT * a);
    if a > 0.09 && bad > 0.0 {
        return -penalty * (0.15 + bad / 9.0).min(1.0);
    }
    let solid = ((a - 0.918) / 0.078).max(0.0).min(1.0);
    0.12 * a + 0.88 * solid
        - 35.0 * backdrop_blend_penalty::<HAS_BG>(r, g, b, a, threshold, contrast, bg_buf, k)
        - 0.02 * (chroma - BLACK_CHROMA_LIMIT * a).max(0.0)
}

#[inline]
fn eval_pose_impl<const MODE: i32, const HAS_BG: bool>(
    opt: &OptState,
    p: &PoseData,
    sprites: &[SpriteData],
    g: &GridData,
) -> f64 {
    let below = &opt.buffers[opt.layer_idx * opt.stride..(opt.layer_idx + 1) * opt.stride];
    let above = &opt.above;
    let base_slice = opt.base.as_slice();
    let weight_slice = opt.weight.as_slice();
    let contrast_slice = g.contrast.as_slice();
    let has_contrast = !contrast_slice.is_empty();
    let bg_buf = g.backdrop_rgba.as_slice();
    let m = &sprites[p.sprite_id];
    let threshold = opt.threshold;
    let penalty = opt.penalty;
    let mut gain = 0.0_f64;

    for_each_footprint_xy::<true, 4, _>(p, m, g, Some(above), |i, _x, _y, c| {
        let j = i * 4;
        let a = c[3] / 255.0;
        // SAFETY: `for_each_footprint_xy` yields grid indices `i < g.zone.len()`, and `prepare_sweep` /
        // `set_layer_context_impl` size `above`, `below` to `g.zone.len() * 4` and `base_slice`, `weight_slice`
        // (and `contrast_slice` when `has_contrast`) to `g.zone.len()`.
        let t = 1.0 - (unsafe { *above.get_unchecked(j + 3) } as f64);
        let s = a * t;
        let u = t - s;
        let r = (unsafe { *above.get_unchecked(j) } as f64)
            + c[0] * s
            + (unsafe { *below.get_unchecked(j) } as f64) * u;
        let gr = (unsafe { *above.get_unchecked(j + 1) } as f64)
            + c[1] * s
            + (unsafe { *below.get_unchecked(j + 1) } as f64) * u;
        let b = (unsafe { *above.get_unchecked(j + 2) } as f64)
            + c[2] * s
            + (unsafe { *below.get_unchecked(j + 2) } as f64) * u;
        let alpha = (unsafe { *above.get_unchecked(j + 3) } as f64)
            + s
            + (unsafe { *below.get_unchecked(j + 3) } as f64) * u;
        let contrast = if has_contrast {
            (unsafe { *contrast_slice.get_unchecked(i) }) as f64
        } else {
            0.0
        };
        let v = if MODE == 0 {
            let w = (unsafe { *weight_slice.get_unchecked(i) }) as f64;
            utility::<HAS_BG>(r, gr, b, alpha, threshold, w, contrast, penalty, bg_buf, j)
        } else {
            merit::<HAS_BG>(r, gr, b, alpha, threshold, contrast, penalty, bg_buf, j)
        };
        gain += v - (unsafe { *base_slice.get_unchecked(i) }) as f64;
    });
    gain
}

#[inline]
pub fn eval_pose(opt: &OptState, p: &PoseData, sprites: &[SpriteData], g: &GridData) -> f64 {
    match (opt.mode == 0, g.has_backdrop) {
        (true, false) => eval_pose_impl::<0, false>(opt, p, sprites, g),
        (true, true) => eval_pose_impl::<0, true>(opt, p, sprites, g),
        (false, false) => eval_pose_impl::<1, false>(opt, p, sprites, g),
        (false, true) => eval_pose_impl::<1, true>(opt, p, sprites, g),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utility_and_merit_reward_opaque_black_and_penalize_bright_leaks() {
        let good_u = utility::<false>(0.0, 0.0, 0.0, 1.0, 16.0, 1.0, 0.0, 65.0, &[], 0);
        let bad_u = utility::<false>(200.0, 0.0, 0.0, 1.0, 16.0, 1.0, 0.0, 65.0, &[], 0);
        assert!(good_u > 0.0);
        assert!(bad_u < 0.0);

        let good_m = merit::<false>(0.0, 0.0, 0.0, 1.0, 16.0, 0.0, 65.0, &[], 0);
        let bad_m = merit::<false>(200.0, 0.0, 0.0, 1.0, 16.0, 0.0, 65.0, &[], 0);
        assert!(good_m > 0.0);
        assert!(bad_m < 0.0);
    }
}
