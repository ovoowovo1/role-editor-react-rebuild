use crate::compositor::{for_each_footprint_xy, GridData, PoseData, SpriteData};
use super::scoring::{merit, utility};

pub struct OptState {
    pub buffers: Vec<f32>,
    pub above: Vec<f32>,
    pub base: Vec<f32>,
    pub weight: Vec<f32>,
    pub world_hull_scratch: Vec<f64>,
    pub stride: usize,
    pub layer_idx: usize,
    pub mode: i32,
    pub threshold: f64,
    pub penalty: f64,
}

impl OptState {
    pub fn new() -> Self {
        Self {
            buffers: Vec::new(),
            above: Vec::new(),
            base: Vec::new(),
            weight: Vec::new(),
            world_hull_scratch: Vec::new(),
            stride: 0,
            layer_idx: 0,
            mode: 0,
            threshold: 32.0,
            penalty: 65.0,
        }
    }
}

pub fn paint_layer(dst: &mut [f32], p: &PoseData, m: &SpriteData, g: &GridData, under: bool) {
    for_each_footprint_xy::<false, 4, _>(p, m, g, None, |i, _x, _y, c| {
        let j = 4 * i;
        let a = c[3] / 255.0;
        let src = if under {
            a * (1.0 - (dst[j + 3] as f64))
        } else {
            a
        };
        let keep = if under { 1.0 } else { 1.0 - a };
        dst[j] = (c[0] * src + (dst[j] as f64) * keep) as f32;
        dst[j + 1] = (c[1] * src + (dst[j + 1] as f64) * keep) as f32;
        dst[j + 2] = (c[2] * src + (dst[j + 2] as f64) * keep) as f32;
        dst[j + 3] = (src + (dst[j + 3] as f64) * keep) as f32;
    });
}

pub fn prepare_sweep(opt: &mut OptState, poses: &[PoseData], sprites: &[SpriteData], g: &GridData) {
    let stride = g.zone.len() * 4;
    let n_layers = poses.len();
    opt.stride = stride;
    opt.buffers.resize(n_layers * stride, 0.0);
    opt.above.resize(stride, 0.0);
    opt.above.fill(0.0);

    for i in 0..n_layers {
        let off = i * stride;
        if i == 0 {
            opt.buffers[off..off + stride].fill(0.0);
        } else {
            let prev = (i - 1) * stride;
            opt.buffers.copy_within(prev..prev + stride, off);
            paint_layer(
                &mut opt.buffers[off..off + stride],
                &poses[i - 1],
                &sprites[poses[i - 1].sprite_id],
                g,
                false,
            );
        }
    }
}

fn set_layer_context_impl<const HAS_BG: bool>(
    opt: &mut OptState,
    g: &GridData,
    layer_idx: usize,
    threshold: f64,
    penalty: f64,
    mode: i32,
) {
    let n = g.zone.len();
    opt.base.resize(n, 0.0);
    opt.weight.resize(n, 0.0);
    let below = &opt.buffers[layer_idx * opt.stride..(layer_idx + 1) * opt.stride];
    let above = &opt.above;
    let bg_buf = g.backdrop_rgba.as_slice();
    let contrast_slice = g.contrast.as_slice();
    let has_contrast = !contrast_slice.is_empty();
    let inv_step3 = 1.0 / g.step / 3.0;

    for i in 0..n {
        // SAFETY: `n == g.zone.len()`, so `i < g.zone.len()`.
        if unsafe { *g.zone.get_unchecked(i) } != 1 {
            opt.weight[i] = 0.0;
            continue;
        }
        let j = i * 4;
        let aa = above[j + 3] as f64;
        if aa == 1.0 {
            continue;
        }
        let t = 1.0 - aa;
        let r = (above[j] as f64) + t * (below[j] as f64);
        let gr = (above[j + 1] as f64) + t * (below[j + 1] as f64);
        let b = (above[j + 2] as f64) + t * (below[j + 2] as f64);
        let a = aa + t * (below[j + 3] as f64);
        let contrast = if has_contrast {
            contrast_slice[i] as f64
        } else {
            0.0
        };
        if mode == 0 {
            let w = 0.35 + ((g.distance[i] as f64) * inv_step3).min(0.95);
            opt.weight[i] = w as f32;
            opt.base[i] = utility::<HAS_BG>(r, gr, b, a, threshold, w, contrast, penalty, bg_buf, j) as f32;
        } else {
            opt.weight[i] = 1.0;
            opt.base[i] = merit::<HAS_BG>(r, gr, b, a, threshold, contrast, penalty, bg_buf, j) as f32;
        }
    }
}

pub fn set_layer_context(
    opt: &mut OptState,
    g: &GridData,
    layer_idx: usize,
    threshold: f64,
    penalty: f64,
    mode: i32,
) {
    opt.layer_idx = layer_idx;
    opt.threshold = threshold;
    opt.penalty = penalty;
    opt.mode = mode;

    if g.has_backdrop {
        set_layer_context_impl::<true>(opt, g, layer_idx, threshold, penalty, mode);
    } else {
        set_layer_context_impl::<false>(opt, g, layer_idx, threshold, penalty, mode);
    }
}

pub fn commit_layer(opt: &mut OptState, p: &PoseData, sprites: &[SpriteData], g: &GridData) {
    paint_layer(&mut opt.above, p, &sprites[p.sprite_id], g, true);
}
