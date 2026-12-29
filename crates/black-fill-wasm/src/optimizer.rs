use crate::compositor::{for_each_footprint_xy, GridData, PoseData, SpriteData};
use crate::geometry::{contained, place, to_world, transformed, FullPose};

const BLACK_CHROMA_LIMIT: f64 = 8.0;
const LEAK_BRIGHTNESS_PAD: f64 = 8.0;
const LEAK_CHROMA_LIMIT: f64 = 12.0;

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

#[inline(always)]
fn backdrop_blend_penalty<const HAS_BG: bool>(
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
fn utility<const HAS_BG: bool>(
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
fn merit<const HAS_BG: bool>(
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
        let t = 1.0 - (unsafe { *above.get_unchecked(j + 3) } as f64);
        let s = a * t;
        let u = t - s;
        let r = (unsafe { *above.get_unchecked(j) } as f64) + c[0] * s + (unsafe { *below.get_unchecked(j) } as f64) * u;
        let gr = (unsafe { *above.get_unchecked(j + 1) } as f64) + c[1] * s + (unsafe { *below.get_unchecked(j + 1) } as f64) * u;
        let b = (unsafe { *above.get_unchecked(j + 2) } as f64) + c[2] * s + (unsafe { *below.get_unchecked(j + 2) } as f64) * u;
        let alpha = (unsafe { *above.get_unchecked(j + 3) } as f64) + s + (unsafe { *below.get_unchecked(j + 3) } as f64) * u;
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

pub fn commit_layer(opt: &mut OptState, p: &PoseData, sprites: &[SpriteData], g: &GridData) {
    paint_layer(&mut opt.above, p, &sprites[p.sprite_id], g, true);
}

pub fn search_layout_layer(
    opt: &mut OptState,
    initial: FullPose,
    sprites: &[SpriteData],
    g: &GridData,
) -> (FullPose, f64) {
    let m = &sprites[initial.sprite_id];
    let geom = &m.geom;
    let shape_geom = &g.geom;
    let penalty = opt.penalty;

    let mut best = initial;
    let mut score = eval_pose(opt, &best.as_pose_data(), sprites, g);

    let scales_hi: [f64; 6] = [0.11, 0.055, 0.028, 0.014, 0.007, 0.003];
    let scales_lo: [f64; 4] = [0.16, 0.075, 0.032, 0.014];
    let scales: &[f64] = if penalty > 65.0 { &scales_hi } else { &scales_lo };

    let mut hull = core::mem::take(&mut opt.world_hull_scratch);
    let try_pose = |q: FullPose, best: &mut FullPose, score: &mut f64, hull: &mut Vec<f64>| {
        if !contained(&q, geom, shape_geom, hull) {
            return;
        }
        let v = eval_pose(opt, &q.as_pose_data(), sprites, g);
        if v > *score + 0.001 {
            *best = q;
            *score = v;
        }
    };

    for &f in scales {
        let anchor = best;
        let (cx, cy) = to_world(&anchor, geom.core_x, geom.core_y);
        let step = (geom.area * (anchor.sx * anchor.sy).abs()).sqrt() * f;
        let anchor_rad = anchor.deg * core::f64::consts::PI / 180.0;
        for sign in [-1.0_f64, 1.0_f64] {
            try_pose(transformed(&anchor, geom, 0.0, 0.0, f * sign, 1.0), &mut best, &mut score, &mut hull);
            try_pose(transformed(&anchor, geom, 0.0, 0.0, 0.0, 1.0 + f * sign), &mut best, &mut score, &mut hull);
            try_pose(
                place(anchor.sprite_id, geom.core_x, geom.core_y, cx, cy, anchor.sx * (1.0 + f * sign), anchor.sy, anchor_rad),
                &mut best,
                &mut score,
                &mut hull,
            );
            try_pose(
                place(anchor.sprite_id, geom.core_x, geom.core_y, cx, cy, anchor.sx, anchor.sy * (1.0 + f * sign), anchor_rad),
                &mut best,
                &mut score,
                &mut hull,
            );
            for d in [-1.0_f64, 0.0_f64, 1.0_f64] {
                try_pose(transformed(&anchor, geom, step * sign, step * d, 0.0, 1.0), &mut best, &mut score, &mut hull);
            }
            try_pose(transformed(&anchor, geom, 0.0, step * sign, 0.0, 1.0), &mut best, &mut score, &mut hull);
            if penalty > 65.0 {
                for dx in [-1.0_f64, 1.0_f64] {
                    try_pose(
                        transformed(&anchor, geom, step * dx * 0.5, step * sign * 0.5, 0.0, 1.0 + f),
                        &mut best,
                        &mut score,
                        &mut hull,
                    );
                    try_pose(
                        transformed(&anchor, geom, step * dx * 0.5, step * sign * 0.5, f * sign, 1.0),
                        &mut best,
                        &mut score,
                        &mut hull,
                    );
                }
            }
        }
    }
    opt.world_hull_scratch = hull;
    (best, score)
}

pub fn search_contour_layer(
    opt: &mut OptState,
    initial: FullPose,
    sprites: &[SpriteData],
    g: &GridData,
) -> (FullPose, f64) {
    let m = &sprites[initial.sprite_id];
    let geom = &m.geom;
    let shape_geom = &g.geom;

    let mut best = initial;
    let mut value = eval_pose(opt, &best.as_pose_data(), sprites, g);

    let scales: [f64; 6] = [0.12, 0.06, 0.03, 0.015, 0.007, 0.003];
    let mut hull = core::mem::take(&mut opt.world_hull_scratch);
    // Rounded transforms can coincide, notably the mirrored diagonal
    // rotations and the finest scale steps. A contour trial only reads
    // the fixed sweep context, so repeating an identical pose cannot
    // improve a monotonically increasing best score.
    let key = |p: &FullPose| [p.x.to_bits(), p.y.to_bits(), p.sx.to_bits(), p.sy.to_bits(), p.deg.to_bits()];
    // A fixed, direct-mapped cache avoids allocating a hash table for each
    // layer. Collisions merely evict an old key; exact equality is required
    // to skip a trial, so neither collisions nor evictions affect results.
    let mut seen = [[0_u64; 5]; 256];
    let mut occupied = [false; 256];
    let slot_of = |k: &[u64; 5]| {
        let mut h = k[0].rotate_left(7) ^ k[1].rotate_left(19) ^ k[2].rotate_left(31)
            ^ k[3].rotate_left(43) ^ k[4].rotate_left(53);
        h ^= h >> 33;
        h = h.wrapping_mul(0xff51afd7ed558ccd);
        h ^= h >> 33;
        (h as usize) & 255
    };
    let initial_key = key(&initial);
    let initial_slot = slot_of(&initial_key);
    seen[initial_slot] = initial_key;
    occupied[initial_slot] = true;

    for &f in &scales {
        for _step in 0..3 {
            let p = best;
            let (cx, cy) = to_world(&p, geom.core_x, geom.core_y);
            let unit = (geom.area * (p.sx * p.sy).abs()).sqrt() * f;
            let p_rad = p.deg * core::f64::consts::PI / 180.0;
            let mut changed = false;

            let mut test = |x: f64, y: f64, a: f64, w: f64, h: f64, best: &mut FullPose, value: &mut f64, changed: &mut bool, hull: &mut Vec<f64>| {
                let q = place(
                    p.sprite_id,
                    geom.core_x,
                    geom.core_y,
                    cx + x * unit,
                    cy + y * unit,
                    p.sx * (1.0 + w * f),
                    p.sy * (1.0 + h * f),
                    p_rad + a * f,
                );
                let pose_key = key(&q);
                let slot = slot_of(&pose_key);
                if occupied[slot] && seen[slot] == pose_key {
                    return;
                }
                seen[slot] = pose_key;
                occupied[slot] = true;
                if !contained(&q, geom, shape_geom, hull) {
                    return;
                }
                let v = eval_pose(opt, &q.as_pose_data(), sprites, g);
                if v > *value + 0.001 {
                    *value = v;
                    *best = q;
                    *changed = true;
                }
            };

            for d in [-1.0_f64, 1.0_f64] {
                test(0.0, 0.0, d, 0.0, 0.0, &mut best, &mut value, &mut changed, &mut hull);
                test(0.0, 0.0, 0.0, d, 0.0, &mut best, &mut value, &mut changed, &mut hull);
                test(0.0, 0.0, 0.0, 0.0, d, &mut best, &mut value, &mut changed, &mut hull);
                test(0.0, 0.0, 0.0, d, d, &mut best, &mut value, &mut changed, &mut hull);
                test(0.0, d, 0.0, 0.0, 0.0, &mut best, &mut value, &mut changed, &mut hull);
                for e in [-1.0_f64, 0.0_f64, 1.0_f64] {
                    test(d, e, 0.0, 0.0, 0.0, &mut best, &mut value, &mut changed, &mut hull);
                    test(d * 0.5, e * 0.5, 0.0, 1.0, 1.0, &mut best, &mut value, &mut changed, &mut hull);
                    test(e * 0.5, d * 0.5, d, 0.0, 0.0, &mut best, &mut value, &mut changed, &mut hull);
                    test(d * 0.5, e * 0.5, -d, 0.0, 0.0, &mut best, &mut value, &mut changed, &mut hull);
                }
            }
            if !changed {
                break;
            }
        }
    }
    opt.world_hull_scratch = hull;
    (best, value)
}

pub fn repack_find_worst(
    opt: &mut OptState,
    poses: &[PoseData],
    sprites: &[SpriteData],
    g: &GridData,
    threshold: f64,
    penalty: f64,
) -> isize {
    if poses.is_empty() {
        return -1;
    }
    prepare_sweep(opt, poses, sprites, g);
    let mut least = f64::INFINITY;
    let mut remove: isize = -1;
    for i in (0..poses.len()).rev() {
        set_layer_context(opt, g, i, threshold, penalty, 0);
        let cost = eval_pose(opt, &poses[i], sprites, g);
        if cost < least {
            least = cost;
            remove = i as isize;
        }
        commit_layer(opt, &poses[i], sprites, g);
    }
    remove
}

pub fn grow_stroke(
    opt: &mut OptState,
    initial: FullPose,
    sprites: &[SpriteData],
    g: &GridData,
    mask: &[i32],
    threshold: f64,
) -> (FullPose, f64) {
    let m = &sprites[initial.sprite_id];
    let geom = &m.geom;
    let shape_geom = &g.geom;

    let mut best = initial;
    let mut score = f64::NEG_INFINITY;
    let mut hull = core::mem::take(&mut opt.world_hull_scratch);

    let offer = |trial: FullPose, best: &mut FullPose, score: &mut f64, hull: &mut Vec<f64>| {
        if !contained(&trial, geom, shape_geom, hull) {
            return;
        }
        let mut gain = 0.0_f64;
        for_each_footprint_xy::<true, 4, _>(&trial.as_pose_data(), m, g, None, |i, _x, _y, c| {
            let w_idx = i >> 5;
            if w_idx < mask.len() && (unsafe { *mask.get_unchecked(w_idx) } & (1_i32 << (i & 31))) != 0 {
                return;
            }
            let hi = c[0].max(c[1]).max(c[2]);
            let lo = c[0].min(c[1]).min(c[2]);
            if c[3] > 32.0 && (hi > threshold || (hi - lo) > 11.0) {
                gain -= 80.0;
            } else {
                gain += if c[3] >= 245.0 { 1.0 } else { c[3] / 510.0 };
            }
        });
        if gain > *score {
            *score = gain;
            *best = trial;
        }
    };

    offer(initial, &mut best, &mut score, &mut hull);
    let scales: [f64; 5] = [0.2, 0.1, 0.05, 0.025, 0.012];
    for &f in &scales {
        let anchor = best;
        let (cx, cy) = to_world(&anchor, geom.core_x, geom.core_y);
        let step = f * (geom.area * (anchor.sx * anchor.sy).abs()).sqrt();
        let anchor_rad = anchor.deg * core::f64::consts::PI / 180.0;
        for sign in [-1.0_f64, 1.0_f64] {
            offer(transformed(&anchor, geom, 0.0, 0.0, sign * f, 1.0), &mut best, &mut score, &mut hull);
            offer(transformed(&anchor, geom, 0.0, 0.0, 0.0, 1.0 + sign * f), &mut best, &mut score, &mut hull);
            offer(
                place(anchor.sprite_id, geom.core_x, geom.core_y, cx, cy, anchor.sx * (1.0 + sign * f), anchor.sy, anchor_rad),
                &mut best,
                &mut score,
                &mut hull,
            );
            offer(
                place(anchor.sprite_id, geom.core_x, geom.core_y, cx, cy, anchor.sx, anchor.sy * (1.0 + sign * f), anchor_rad),
                &mut best,
                &mut score,
                &mut hull,
            );
            for d in [-1.0_f64, 0.0_f64, 1.0_f64] {
                offer(transformed(&anchor, geom, step * sign, step * d, 0.0, 1.0), &mut best, &mut score, &mut hull);
            }
            offer(transformed(&anchor, geom, 0.0, step * sign, 0.0, 1.0), &mut best, &mut score, &mut hull);
            offer(transformed(&anchor, geom, step * sign * 0.5, 0.0, 0.0, 1.0 + f), &mut best, &mut score, &mut hull);
            offer(transformed(&anchor, geom, 0.0, step * sign * 0.5, 0.0, 1.0 + f), &mut best, &mut score, &mut hull);
        }
    }

    opt.world_hull_scratch = hull;
    (best, score)
}
