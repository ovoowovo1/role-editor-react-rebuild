use crate::compositor::{composite_stack, GridData, PoseData, SpriteData};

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
