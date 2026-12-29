#[cfg(feature = "white-solid-proof")]
use crate::compositor::composite_stack_with_proof;
use crate::compositor::{composite_stack, for_each_footprint_xy, GridData, PoseData, SpriteData};

const MAX_LEAK: f64 = 0.0002;
const MAX_PATCH: f64 = 0.04;
const BLACK_CHROMA_LIMIT: i32 = 8;
const LEAK_CHROMA_LIMIT: i32 = 12;
const LEAK_BRIGHTNESS_PAD: i32 = 8;
const LEAK_MIN_ALPHA: u8 = 24;

const BLACK: u8 = 1;
const EXPOSED: u8 = 2;
const LEAK: u8 = 4;
const VISIBLE: u8 = 8;

#[inline(always)]
fn visible_flags(
    r: u8,
    g: u8,
    b: u8,
    a: u8,
    limit: f64,
    bg: Option<&[f32]>,
    k: usize,
) -> u8 {
    // Fully opaque foreground has no backdrop contribution. Integer
    // channels are already rounded, and cannot be marked exposed.
    if a == 255 {
        let hi = r.max(g).max(b);
        let lo = r.min(g).min(b);
        return if hi as f64 <= limit && (hi - lo) as i32 <= BLACK_CHROMA_LIMIT {
            0
        } else {
            VISIBLE
        };
    }
    let opacity = (a as f64) / 255.0;
    let remain = 1.0 - opacity;
    let (bg0, bg1, bg2) = match bg {
        Some(buf) => (buf[k] as f64, buf[k + 1] as f64, buf[k + 2] as f64),
        None => (0.0, 0.0, 0.0),
    };
    let rr = ((r as f64) * opacity + bg0 * remain + 0.5).floor();
    let gg = ((g as f64) * opacity + bg1 * remain + 0.5).floor();
    let bb = ((b as f64) * opacity + bg2 * remain + 0.5).floor();
    let hi = rr.max(gg).max(bb);
    let lo = rr.min(gg).min(bb);
    if hi <= limit && (hi - lo) <= (BLACK_CHROMA_LIMIT as f64) {
        return 0;
    }
    // No backdrop means the composed and intrinsic flags coincide;
    // the failed threshold above is sufficient.
    if bg.is_none() {
        return VISIBLE;
    }
    let fr = ((r as f64) * opacity + 0.5).floor();
    let fg = ((g as f64) * opacity + 0.5).floor();
    let fb = ((b as f64) * opacity + 0.5).floor();
    let fhi = fr.max(fg).max(fb);
    let flo = fr.min(fg).min(fb);
    let intrinsic = fhi > limit || (fhi - flo) > (BLACK_CHROMA_LIMIT as f64);
    let exposed = bg.is_some()
        && (!intrinsic || (rr - fr).max(gg - fg).max(bb - fb) > limit);
    VISIBLE | if exposed { EXPOSED } else { 0 }
}

pub fn validate_stack(
    poses: &[PoseData],
    sprites: &[SpriteData],
    g: &GridData,
    threshold: i32,
    pixels: &mut Vec<u8>,
    patches: &mut Vec<u8>,
    queue: &mut Vec<usize>,
    out_mask: &mut [u8],
    out_metrics: &mut [f64; 8],
) -> i32 {
    let n = g.zone.len();
    pixels.resize(n * 4, 0);
    pixels.fill(0);
    composite_stack(poses, sprites, g, pixels);

    patches.resize(n, 0);
    patches.fill(0);
    out_mask.fill(0);

    let mut covered: usize = 0;
    let mut leak_samples: usize = 0;
    let spill_samples: usize = 0;
    let mut largest_leak_area: f64 = 0.0;

    for i in 0..n {
        let j = i * 4;
        let a = pixels[j + 3];
        let z = g.zone[i];
        if z == 0 {
            if a >= 8 {
                return 0;
            }
            continue;
        }
        if z == 2 || a < LEAK_MIN_ALPHA {
            continue;
        }
        let r = pixels[j] as i32;
        let gr = pixels[j + 1] as i32;
        let b = pixels[j + 2] as i32;
        let hi = r.max(gr).max(b);
        let lo = r.min(gr).min(b);
        let chroma = hi - lo;

        if a >= 245 && hi <= threshold && chroma <= BLACK_CHROMA_LIMIT {
            covered += 1;
            out_mask[i] = BLACK;
        }
        if hi > threshold + LEAK_BRIGHTNESS_PAD || chroma > LEAK_CHROMA_LIMIT {
            patches[i] = 1;
            leak_samples += 1;
            out_mask[i] |= LEAK;
        }
    }

    if leak_samples > 0 {
        let w = g.width as isize;
        let h = g.height as isize;
        for i in 0..n {
            if patches[i] == 0 {
                continue;
            }
            queue.clear();
            queue.push(i);
            patches[i] = 0;
            let mut k = 0;
            while k < queue.len() {
                let idx = queue[k];
                k += 1;
                let y = (idx / g.width) as isize;
                let x = (idx % g.width) as isize;
                for dy in -1..=1 {
                    let ny = y + dy;
                    if ny < 0 || ny >= h {
                        continue;
                    }
                    let row = (ny as usize) * g.width;
                    for dx in -1..=1 {
                        let nx = x + dx;
                        if nx < 0 || nx >= w {
                            continue;
                        }
                        let p = row + (nx as usize);
                        if patches[p] != 0 {
                            patches[p] = 0;
                            queue.push(p);
                        }
                    }
                }
            }
            let area = (queue.len() as f64) * g.step * g.step;
            if area > largest_leak_area {
                largest_leak_area = area;
            }
        }
    }

    let covered_ratio = (covered as f64) / g.total;
    let leak_ratio = (leak_samples as f64) / g.total;
    if leak_ratio > MAX_LEAK || largest_leak_area >= MAX_PATCH || covered == 0 {
        return 0;
    }

    let thresh_f = threshold as f64;
    let bg = if g.has_backdrop {
        Some(g.backdrop_rgba.as_slice())
    } else {
        None
    };

    let mut background_loss = 0.0_f64;
    let mut exposed_samples: usize = 0;
    let mut visible_color_samples: usize = 0;

    for i in 0..n {
        if g.zone[i] != 1 {
            continue;
        }
        let k = i * 4;
        let a = pixels[k + 3];
        let flags = visible_flags(pixels[k], pixels[k + 1], pixels[k + 2], a, thresh_f, bg, k);
        out_mask[i] |= flags;
        if (flags & VISIBLE) != 0 {
            visible_color_samples += 1;
        }
        if (flags & EXPOSED) != 0 {
            exposed_samples += 1;
        }
        if let Some(bg_buf) = bg {
            let bg0 = bg_buf[k] as f64;
            let bg1 = bg_buf[k + 1] as f64;
            let bg2 = bg_buf[k + 2] as f64;
            let hi = bg0.max(bg1).max(bg2);
            let lo = bg0.min(bg1).min(bg2);
            let strength = (hi - thresh_f).max(hi - lo) / 255.0;
            let rem = (strength * (1.0 - (a as f64) / 255.0)).max(0.0);
            background_loss += rem * rem;
        }
    }

    out_metrics[0] = covered_ratio;
    out_metrics[1] = leak_ratio;
    out_metrics[2] = leak_samples as f64;
    out_metrics[3] = spill_samples as f64;
    out_metrics[4] = largest_leak_area;
    out_metrics[5] = visible_color_samples as f64;
    out_metrics[6] = background_loss / g.total;
    out_metrics[7] = exposed_samples as f64;
    1
}

/// Validate a white-fill stack directly in WASM memory without JS RGB inversion.
/// Metrics written: [covered_ratio, leak_ratio, leak_samples, spill_samples, largest_leak_area, exposed_samples, longest_seam]
pub fn validate_white_stack(
    poses: &[PoseData],
    sprites: &[SpriteData],
    g: &GridData,
    threshold: i32,
    concentrate_cyan: i32,
    pixels: &mut Vec<u8>,
    patches: &mut Vec<u8>,
    queue: &mut Vec<usize>,
    out_mask: &mut [u8],
    out_cells: &mut [u8],
    out_metrics: &mut [f64; 7],
) -> i32 {
    let n = g.zone.len();
    pixels.resize(n * 4, 0);
    pixels.fill(0);
    composite_stack(poses, sprites, g, pixels);

    patches.resize(n, 0);
    patches.fill(0);

    let white_chroma = threshold.max(8);
    let leak_chroma = white_chroma + 4;
    // concentrate_cyan: 0 = off, 1 = tolerance-linked default (max(28, round(threshold * 2.25)) = 36 at 16),
    // >= 2 = explicit premultiplied byte cap (e.g. fallback on extreme tiny dumps).
    let max_outside_cyan: i32 = if concentrate_cyan <= 0 {
        0
    } else if concentrate_cyan == 1 {
        ((threshold * 9 + 2) / 4).max(28)
    } else {
        concentrate_cyan
    };
    let mut covered: usize = 0;
    let mut leak_samples: usize = 0;
    let mut exposed_samples: usize = 0;
    let mut largest_leak_area: f64 = 0.0;

    for i in 0..n {
        let j = i * 4;
        let a = pixels[j + 3];
        let z = g.zone[i];
        if z == 0 {
            if a >= 8 {
                return 0;
            }
            out_mask[i] = 0;
            out_cells[i] = 0;
            continue;
        }
        if z == 2 {
            out_mask[i] = 0;
            out_cells[i] = 3;
            continue;
        }

        let r = pixels[j] as i32;
        let gr = pixels[j + 1] as i32;
        let b = pixels[j + 2] as i32;

        if max_outside_cyan > 0 {
            let cyan = gr.min(b) - r;
            if cyan * (a as i32) > max_outside_cyan * 255 {
                return 0;
            }
        }

        let hi = r.max(gr).max(b);
        let lo = r.min(gr).min(b);
        let inv_hi = 255 - lo;
        let chroma = hi - lo;

        let is_white = a >= 245 && inv_hi <= threshold && chroma <= white_chroma;
        let is_leak = a >= LEAK_MIN_ALPHA && (inv_hi > threshold + LEAK_BRIGHTNESS_PAD || chroma > leak_chroma);

        let mut m: u8 = 0;
        if is_white {
            covered += 1;
            m |= BLACK;
        }
        if is_leak {
            patches[i] = 1;
            leak_samples += 1;
            m |= LEAK;
        }
        if a < 245 {
            exposed_samples += 1;
            m |= EXPOSED;
        }
        out_mask[i] = m;
        out_cells[i] = if is_leak {
            4
        } else if is_white {
            2
        } else {
            1
        };
    }

    if covered == 0 {
        return 0;
    }

    if leak_samples > 0 {
        let w = g.width as isize;
        let h = g.height as isize;
        for i in 0..n {
            if patches[i] == 0 {
                continue;
            }
            queue.clear();
            queue.push(i);
            patches[i] = 0;
            let mut k = 0;
            while k < queue.len() {
                let idx = queue[k];
                k += 1;
                let y = (idx / g.width) as isize;
                let x = (idx % g.width) as isize;
                for dy in -1..=1 {
                    let ny = y + dy;
                    if ny < 0 || ny >= h {
                        continue;
                    }
                    let row = (ny as usize) * g.width;
                    for dx in -1..=1 {
                        let nx = x + dx;
                        if nx < 0 || nx >= w {
                            continue;
                        }
                        let p = row + (nx as usize);
                        if patches[p] != 0 {
                            patches[p] = 0;
                            queue.push(p);
                        }
                    }
                }
            }
            let area = (queue.len() as f64) * g.step * g.step;
            if area > largest_leak_area {
                largest_leak_area = area;
            }
        }
    }

    let width = g.width;
    let mut longest: usize = 0;
    let mut horizontal: usize = 0;
    let mut vertical = vec![0usize; width];
    for i in 0..n {
        let col = i % width;
        if out_cells[i] == 4 {
            horizontal = if col != 0 { horizontal + 1 } else { 1 };
            vertical[col] += 1;
            if horizontal > longest {
                longest = horizontal;
            }
            if vertical[col] > longest {
                longest = vertical[col];
            }
        } else {
            horizontal = 0;
            vertical[col] = 0;
        }
    }

    out_metrics[0] = (covered as f64) / g.total;
    out_metrics[1] = (leak_samples as f64) / g.total;
    out_metrics[2] = leak_samples as f64;
    out_metrics[3] = 0.0;
    out_metrics[4] = largest_leak_area;
    out_metrics[5] = exposed_samples as f64;
    out_metrics[6] = (longest as f64) * g.step;
    1
}

/// Evaluate a single 8x precision tile end-to-end inside WASM:
/// composite -> zone 0/1/2/3 classification -> leak/cyan/backdrop/loss -> lossless early exit.
/// Returns: 0 = ok, 1 = outside, 2 = color (cyan), 3 = noGain (lossless violation).
pub fn eval_precision_tile(
    poses: &[PoseData],
    sprites: &[SpriteData],
    g: &GridData,
    white: bool,
    threshold: i32,
    cyan_limit: i32,
    lock_coverage: bool,
    prior_cells: Option<&[u8]>,
    pixels: &mut Vec<u8>,
    out_cells: &mut [u8],
    out_leak_indices: &mut [u32],
    out_metrics: &mut [f64; 6],
    #[cfg(feature = "white-solid-proof")] prior_proof: Option<&[u8]>,
    #[cfg(feature = "white-solid-proof")] out_proof: Option<&mut [u8]>,
) -> i32 {
    let n = g.zone.len();
    if pixels.len() < n * 4 {
        pixels.resize(n * 4, 0);
    }
    let px = &mut pixels[..n * 4];
    px.fill(0);
    #[cfg(feature = "white-solid-proof")]
    let reuse = if white && prior_cells.is_some() && out_proof.is_some() { prior_proof } else { None };
    #[cfg(feature = "white-solid-proof")]
    if let Some(proof) = out_proof {
        let white_limit = if cyan_limit > 0 { threshold.min(cyan_limit) } else { threshold };
        let white_floor = (255 - white_limit.clamp(0, 255)) as u8;
        composite_stack_with_proof(poses, sprites, g, px, reuse, proof, white_floor);
    } else if !poses.is_empty() {
        composite_stack(poses, sprites, g, px);
    }
    #[cfg(not(feature = "white-solid-proof"))]
    if !poses.is_empty() {
        composite_stack(poses, sprites, g, px);
    }

    let white_chroma = threshold.max(8);
    let leak_white_chroma = white_chroma + 4;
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
        #[cfg(feature = "white-solid-proof")]
        if reuse.is_some_and(|proof| proof[i] != 0) {
            let cell = prior_cells.unwrap()[i];
            // The unchanged upper stack proves the pixel satisfies every
            // solid-white condition regardless of any added lower paints.
            if z == 1 && cell == 2 { covered += 1; }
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
            let b0 = bg[k] as f64;
            let b1 = bg[k + 1] as f64;
            let b2 = bg[k + 2] as f64;
            let high = b0.max(b1).max(b2);
            let low = b0.min(b1).min(b2);
            let strength = (high - thr_f).max(high - low) / 255.0;
            let term = strength * (1.0 - (a as f64) / 255.0);
            loss += term * term;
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
/// Uses reusable caller-supplied scratch buffers (zero per-tile allocations) and exact
/// alpha-saturation transmittance `Π(1 - a_k / 255)` so redundant stacked duplicates are
/// not falsely marked essential.
#[allow(clippy::too_many_arguments)]
pub fn accumulate_tile_redundancy(
    poses: &[PoseData],
    global_indices: &[u32],
    sprites: &[SpriteData],
    g: &GridData,
    white: bool,
    threshold: i32,
    solid_count_buf: &mut Vec<u16>,
    sole_solid_owner_buf: &mut Vec<i32>,
    semi_remain_buf: &mut Vec<f32>,
    semi_count_buf: &mut Vec<u16>,
    sole_semi_owner_buf: &mut Vec<i32>,
    highest_color_buf: &mut Vec<i32>,
    solid_above_color_buf: &mut Vec<u16>,
    sole_mask_owner_buf: &mut Vec<i32>,
    out_sole_solid: &mut [u32],
    out_sole_mask: &mut [u32],
) {
    if poses.is_empty() {
        return;
    }
    let n = g.zone.len();
    let white_chroma = threshold.max(8);
    let thr_f = threshold as f64;
    let white_chroma_f = white_chroma as f64;
    let black_chroma_f = BLACK_CHROMA_LIMIT as f64;
    const SOLID_REMAIN_LIMIT: f32 = 10.0 / 255.0;

    if solid_count_buf.len() < n {
        solid_count_buf.resize(n, 0);
    }
    if sole_solid_owner_buf.len() < n {
        sole_solid_owner_buf.resize(n, -1);
    }
    if semi_remain_buf.len() < n {
        semi_remain_buf.resize(n, 1.0);
    }
    if semi_count_buf.len() < n {
        semi_count_buf.resize(n, 0);
    }
    if sole_semi_owner_buf.len() < n {
        sole_semi_owner_buf.resize(n, -1);
    }
    if highest_color_buf.len() < n {
        highest_color_buf.resize(n, -1);
    }

    let solid_count = &mut solid_count_buf[..n];
    let sole_solid_owner = &mut sole_solid_owner_buf[..n];
    let semi_remain = &mut semi_remain_buf[..n];
    let semi_count = &mut semi_count_buf[..n];
    let sole_semi_owner = &mut sole_semi_owner_buf[..n];
    let highest_color = &mut highest_color_buf[..n];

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
        if solid_above_color_buf.len() < n {
            solid_above_color_buf.resize(n, 0);
        }
        if sole_mask_owner_buf.len() < n {
            sole_mask_owner_buf.resize(n, -1);
        }
        solid_above_color_buf[..n].fill(0);
        sole_mask_owner_buf[..n].fill(-1);
    }

    if any_color || any_multi_semi {
        let solid_above_color = if any_color {
            &mut solid_above_color_buf[..n]
        } else {
            &mut []
        };
        let sole_mask_owner = if any_color {
            &mut sole_mask_owner_buf[..n]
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
