use crate::compositor::{
    composite_stack, composite_stack_with_proof, for_each_footprint_xy, GridData, PoseData,
    SpriteData,
};
use super::leak::{backdrop_loss_term, visible_flags};
use super::{
    RedundancyScratch, ValidateScratch, BLACK_CHROMA_LIMIT, EXPOSED, LEAK_BRIGHTNESS_PAD,
    LEAK_CHROMA_LIMIT, LEAK_CHROMA_PAD, LEAK_MIN_ALPHA, WHITE_CHROMA_MIN,
};

/// Evaluate a single 8x precision tile end-to-end inside WASM:
/// composite -> zone 0/1/2/3 classification -> leak/cyan/backdrop/loss -> lossless early exit.
/// Returns: 0 = ok, 1 = outside, 2 = color (cyan), 3 = noGain (lossless violation).
#[allow(clippy::too_many_arguments)]
pub fn eval_precision_tile(
    poses: &[PoseData],
    sprites: &[SpriteData],
    g: &GridData,
    white: bool,
    threshold: i32,
    cyan_limit: i32,
    lock_coverage: bool,
    prior_cells: Option<&[u8]>,
    scratch: &mut ValidateScratch,
    out_cells: &mut [u8],
    out_leak_indices: &mut [u32],
    out_metrics: &mut [f64; 6],
    prior_proof: Option<&[u8]>,
    out_proof: Option<&mut [u8]>,
) -> i32 {
    let n = g.zone.len();
    if scratch.pixels.len() < n * 4 {
        scratch.pixels.resize(n * 4, 0);
    }
    let px = &mut scratch.pixels[..n * 4];
    px.fill(0);
    let reuse = if white && prior_cells.is_some() && out_proof.is_some() {
        prior_proof
    } else {
        None
    };
    if let Some(proof) = out_proof {
        let white_limit = if cyan_limit > 0 { threshold.min(cyan_limit) } else { threshold };
        let white_floor = (255 - white_limit.clamp(0, 255)) as u8;
        composite_stack_with_proof(
            poses,
            sprites,
            g,
            px,
            reuse,
            proof,
            white_floor,
            &mut scratch.proof_skip,
        );
    } else if !poses.is_empty() {
        composite_stack(poses, sprites, g, px);
    }

    let white_chroma = threshold.max(WHITE_CHROMA_MIN);
    let leak_white_chroma = white_chroma + LEAK_CHROMA_PAD;
    let bg_opt = if !white && g.has_backdrop {
        Some(g.backdrop_rgba.as_slice())
    } else {
        None
    };

    let mut covered: usize = 0;
    let mut leaks: usize = 0;
    let mut exposed: usize = 0;
    let mut visible: usize = 0;
    let mut loss: f64 = 0.0;
    let mut leak_written: usize = 0;
    let max_leaks = out_leak_indices.len();
    let thr_f = threshold as f64;

    for i in 0..n {
        let k = i * 4;
        let a = px[k + 3];
        let z = g.zone[i];
        if reuse.is_some_and(|proof| proof[i] != 0) {
            let cell = prior_cells.unwrap()[i];
            if z == 1 && cell == 2 {
                covered += 1;
            }
            if (z == 1 || z == 3) && cell == 4 {
                leaks += 1;
                if leak_written < max_leaks {
                    out_leak_indices[leak_written] = i as u32;
                    leak_written += 1;
                }
            }
            out_cells[i] = cell;
            continue;
        }
        if z == 0 {
            if a >= 8 {
                return 1;
            }
            out_cells[i] = 0;
            continue;
        }
        if z == 2 {
            out_cells[i] = 3;
            continue;
        }
        let r = px[k] as i32;
        let gr = px[k + 1] as i32;
        let b = px[k + 2] as i32;
        let lo = r.min(gr).min(b);
        let hi = r.max(gr).max(b);
        let chroma = hi - lo;

        if cyan_limit > 0 && (gr.min(b) - r) * (a as i32) > cyan_limit * 255 {
            return 2;
        }

        let solid = if white {
            a >= 245 && (255 - lo) <= threshold && chroma <= white_chroma
        } else {
            a >= 245 && hi <= threshold && chroma <= BLACK_CHROMA_LIMIT
        };
        let leak = if white {
            a >= LEAK_MIN_ALPHA
                && ((255 - lo) > threshold + LEAK_BRIGHTNESS_PAD || chroma > leak_white_chroma)
        } else {
            a >= LEAK_MIN_ALPHA
                && (hi > threshold + LEAK_BRIGHTNESS_PAD || chroma > LEAK_CHROMA_LIMIT)
        };

        if z == 3 {
            let fg_flags = if white {
                0
            } else {
                visible_flags(r as u8, gr as u8, b as u8, a, thr_f, None, 0)
            };
            if leak {
                leaks += 1;
                if leak_written < max_leaks {
                    out_leak_indices[leak_written] = i as u32;
                    leak_written += 1;
                }
            }
            if fg_flags != 0 {
                visible += 1;
            }
            let cell = if leak || fg_flags != 0 {
                4
            } else if solid {
                2
            } else {
                0
            };
            out_cells[i] = cell;
            continue;
        }

        let flags = if white {
            0
        } else {
            visible_flags(r as u8, gr as u8, b as u8, a, thr_f, bg_opt, k)
        };
        if solid {
            covered += 1;
        }
        if leak {
            leaks += 1;
            if leak_written < max_leaks {
                out_leak_indices[leak_written] = i as u32;
                leak_written += 1;
            }
        }
        if let Some(bg) = bg_opt {
            loss += backdrop_loss_term(bg, k, a, thr_f);
        }
        if flags != 0 {
            visible += 1;
        }
        if if white { a < 245 } else { (flags & EXPOSED) != 0 } {
            exposed += 1;
        }
        let cell = if solid {
            2
        } else if leak || flags != 0 {
            4
        } else {
            1
        };
        if lock_coverage {
            if let Some(prior) = prior_cells {
                if prior[i] == 2 && cell != 2 {
                    return 3;
                }
            }
        }
        out_cells[i] = cell;
    }

    out_metrics[0] = covered as f64;
    out_metrics[1] = leaks as f64;
    out_metrics[2] = exposed as f64;
    out_metrics[3] = visible as f64;
    out_metrics[4] = loss;
    out_metrics[5] = leak_written as f64;
    0
}

/// Accumulate per-layer unique contribution on a single precision tile (zone === 1 only).
#[allow(clippy::too_many_arguments)]
pub fn accumulate_tile_redundancy(
    poses: &[PoseData],
    global_indices: &[u32],
    sprites: &[SpriteData],
    g: &GridData,
    white: bool,
    threshold: i32,
    scratch: &mut RedundancyScratch,
    out_sole_solid: &mut [u32],
    out_sole_mask: &mut [u32],
) {
    if poses.is_empty() {
        return;
    }
    let n = g.zone.len();
    let white_chroma = threshold.max(WHITE_CHROMA_MIN);
    let thr_f = threshold as f64;
    let white_chroma_f = white_chroma as f64;
    let black_chroma_f = BLACK_CHROMA_LIMIT as f64;
    const SOLID_REMAIN_LIMIT: f32 = 10.0 / 255.0;

    if scratch.solid_count.len() < n {
        scratch.solid_count.resize(n, 0);
    }
    if scratch.sole_solid_owner.len() < n {
        scratch.sole_solid_owner.resize(n, -1);
    }
    if scratch.semi_remain.len() < n {
        scratch.semi_remain.resize(n, 1.0);
    }
    if scratch.semi_count.len() < n {
        scratch.semi_count.resize(n, 0);
    }
    if scratch.sole_semi_owner.len() < n {
        scratch.sole_semi_owner.resize(n, -1);
    }
    if scratch.highest_color.len() < n {
        scratch.highest_color.resize(n, -1);
    }

    let solid_count = &mut scratch.solid_count[..n];
    let sole_solid_owner = &mut scratch.sole_solid_owner[..n];
    let semi_remain = &mut scratch.semi_remain[..n];
    let semi_count = &mut scratch.semi_count[..n];
    let sole_semi_owner = &mut scratch.sole_semi_owner[..n];
    let highest_color = &mut scratch.highest_color[..n];

    solid_count.fill(0);
    sole_solid_owner.fill(-1);
    semi_remain.fill(1.0);
    semi_count.fill(0);
    sole_semi_owner.fill(-1);
    highest_color.fill(-1);

    let mut any_color = false;
    let mut any_multi_semi = false;

    for (local_idx, p) in poses.iter().enumerate() {
        let m = &sprites[p.sprite_id];
        let g_idx = global_indices[local_idx] as i32;
        for_each_footprint_xy::<true, 4, _>(p, m, g, None, |i, _x, _y, rgba| {
            let r = rgba[0];
            let gr = rgba[1];
            let b = rgba[2];
            let a = rgba[3];
            let lo = r.min(gr).min(b);
            let hi = r.max(gr).max(b);
            let chroma = hi - lo;
            let is_solid = if white {
                a >= 245.0 && (255.0 - lo) <= thr_f && chroma <= white_chroma_f
            } else {
                a >= 245.0 && hi <= thr_f && chroma <= black_chroma_f
            };
            if is_solid {
                let c = solid_count[i].saturating_add(1);
                solid_count[i] = c;
                if c == 1 {
                    sole_solid_owner[i] = g_idx;
                }
            } else {
                let is_off = if white {
                    (255.0 - lo) > thr_f || chroma > white_chroma_f
                } else {
                    hi > thr_f || chroma > black_chroma_f
                };
                if is_off {
                    highest_color[i] = local_idx as i32;
                    any_color = true;
                } else {
                    let c = semi_count[i].saturating_add(1);
                    semi_count[i] = c;
                    if c == 1 {
                        sole_semi_owner[i] = g_idx;
                    }
                    let t = (1.0 - (a as f32) / 255.0).max(0.0);
                    semi_remain[i] *= t;
                    if c > 1 && solid_count[i] == 0 {
                        any_multi_semi = true;
                    }
                }
            }
        });
    }

    if any_color {
        if scratch.solid_above_color.len() < n {
            scratch.solid_above_color.resize(n, 0);
        }
        if scratch.sole_mask_owner.len() < n {
            scratch.sole_mask_owner.resize(n, -1);
        }
        scratch.solid_above_color[..n].fill(0);
        scratch.sole_mask_owner[..n].fill(-1);
    }

    if any_color || any_multi_semi {
        let solid_above_color = if any_color {
            &mut scratch.solid_above_color[..n]
        } else {
            &mut []
        };
        let sole_mask_owner = if any_color {
            &mut scratch.sole_mask_owner[..n]
        } else {
            &mut []
        };
        for (local_idx, p) in poses.iter().enumerate() {
            let m = &sprites[p.sprite_id];
            let g_idx = global_indices[local_idx] as usize;
            let local_i32 = local_idx as i32;
            for_each_footprint_xy::<true, 4, _>(p, m, g, None, |i, _x, _y, rgba| {
                let r = rgba[0];
                let gr = rgba[1];
                let b = rgba[2];
                let a = rgba[3];
                let lo = r.min(gr).min(b);
                let hi = r.max(gr).max(b);
                let chroma = hi - lo;
                let is_off = if white {
                    (255.0 - lo) > thr_f || chroma > white_chroma_f
                } else {
                    hi > thr_f || chroma > black_chroma_f
                };
                if any_multi_semi && solid_count[i] == 0 && semi_count[i] > 1 && !is_off {
                    let rem = semi_remain[i];
                    if rem <= SOLID_REMAIN_LIMIT + 1e-4 {
                        let factor = (1.0 - (a as f32) / 255.0).max(1e-6);
                        let remain_without = rem / factor;
                        if remain_without > SOLID_REMAIN_LIMIT - 1e-4 {
                            out_sole_solid[g_idx] = out_sole_solid[g_idx].saturating_add(1);
                        }
                    }
                }
                if any_color && highest_color[i] >= 0 && local_i32 > highest_color[i] {
                    let is_solid = a >= 254.0 && !is_off;
                    if is_solid {
                        let c = solid_above_color[i].saturating_add(1);
                        solid_above_color[i] = c;
                        if c == 1 {
                            sole_mask_owner[i] = g_idx as i32;
                        }
                    }
                }
            });
        }
        if any_color {
            for i in 0..n {
                if g.zone[i] != 1 {
                    continue;
                }
                if highest_color[i] >= 0 && solid_above_color[i] == 1 && sole_mask_owner[i] >= 0 {
                    let idx = sole_mask_owner[i] as usize;
                    out_sole_mask[idx] = out_sole_mask[idx].saturating_add(1);
                }
            }
        }
    }

    for i in 0..n {
        if g.zone[i] != 1 {
            continue;
        }
        if solid_count[i] == 1 && sole_solid_owner[i] >= 0 {
            let idx = sole_solid_owner[i] as usize;
            out_sole_solid[idx] = out_sole_solid[idx].saturating_add(1);
        } else if solid_count[i] == 0
            && semi_count[i] == 1
            && semi_remain[i] <= SOLID_REMAIN_LIMIT + 1e-4
            && sole_semi_owner[i] >= 0
        {
            let idx = sole_semi_owner[i] as usize;
            out_sole_solid[idx] = out_sole_solid[idx].saturating_add(1);
        }
    }
}
