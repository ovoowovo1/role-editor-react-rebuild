use crate::compositor::{for_each_footprint_xy, GridData, PoseData, SpriteData};
use crate::geometry::{contained, place, to_world, transformed, FullPose};
use super::scoring::eval_pose;
use super::state::{commit_layer, prepare_sweep, set_layer_context, OptState};

#[inline]
#[allow(clippy::too_many_arguments)]
fn for_each_base_neighbor(
    anchor: &FullPose,
    geom: &crate::geometry::SpriteGeom,
    cx: f64,
    cy: f64,
    step: f64,
    anchor_rad: f64,
    f: f64,
    sign: f64,
    mut visit: impl FnMut(FullPose),
) {
    visit(transformed(anchor, geom, 0.0, 0.0, f * sign, 1.0));
    visit(transformed(anchor, geom, 0.0, 0.0, 0.0, 1.0 + f * sign));
    visit(place(
        anchor.sprite_id,
        geom.core_x,
        geom.core_y,
        cx,
        cy,
        anchor.sx * (1.0 + f * sign),
        anchor.sy,
        anchor_rad,
    ));
    visit(place(
        anchor.sprite_id,
        geom.core_x,
        geom.core_y,
        cx,
        cy,
        anchor.sx,
        anchor.sy * (1.0 + f * sign),
        anchor_rad,
    ));
    for d in [-1.0_f64, 0.0_f64, 1.0_f64] {
        visit(transformed(anchor, geom, step * sign, step * d, 0.0, 1.0));
    }
    visit(transformed(anchor, geom, 0.0, step * sign, 0.0, 1.0));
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
            for_each_base_neighbor(&anchor, geom, cx, cy, step, anchor_rad, f, sign, |q| {
                try_pose(q, &mut best, &mut score, &mut hull);
            });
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
    let key = |p: &FullPose| [p.x.to_bits(), p.y.to_bits(), p.sx.to_bits(), p.sy.to_bits(), p.deg.to_bits()];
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
) -> (isize, f64) {
    if poses.is_empty() {
        return (-1, f64::INFINITY);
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
    (remove, least)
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
            if mask.get(w_idx).is_some_and(|&bits| (bits & (1_i32 << (i & 31))) != 0) {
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
            for_each_base_neighbor(&anchor, geom, cx, cy, step, anchor_rad, f, sign, |q| {
                offer(q, &mut best, &mut score, &mut hull);
            });
            offer(
                transformed(&anchor, geom, step * sign * 0.5, 0.0, 0.0, 1.0 + f),
                &mut best,
                &mut score,
                &mut hull,
            );
            offer(
                transformed(&anchor, geom, 0.0, step * sign * 0.5, 0.0, 1.0 + f),
                &mut best,
                &mut score,
                &mut hull,
            );
        }
    }

    opt.world_hull_scratch = hull;
    (best, score)
}
