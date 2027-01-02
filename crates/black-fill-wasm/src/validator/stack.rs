use crate::compositor::{composite_stack, GridData, PoseData, SpriteData};
use super::leak::{backdrop_loss_term, largest_leak_area, visible_flags};
use super::{
    ValidateScratch, BLACK, BLACK_CHROMA_LIMIT, EXPOSED, LEAK, LEAK_BRIGHTNESS_PAD,
    LEAK_CHROMA_LIMIT, LEAK_CHROMA_PAD, LEAK_MIN_ALPHA, MAX_LEAK, MAX_PATCH, VISIBLE,
    WHITE_CHROMA_MIN,
};

pub fn validate_stack(
    poses: &[PoseData],
    sprites: &[SpriteData],
    g: &GridData,
    threshold: i32,
    scratch: &mut ValidateScratch,
    out_mask: &mut [u8],
    out_metrics: &mut [f64; 8],
) -> i32 {
    let n = g.zone.len();
    scratch.pixels.resize(n * 4, 0);
    scratch.pixels.fill(0);
    composite_stack(poses, sprites, g, &mut scratch.pixels);

    scratch.patches.resize(n, 0);
    scratch.patches.fill(0);
    out_mask.fill(0);

    let pixels = &scratch.pixels[..n * 4];
    let patches = &mut scratch.patches[..n];

    let mut covered: usize = 0;
    let mut leak_samples: usize = 0;
    let spill_samples: usize = 0;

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

    let largest_leak_area = if leak_samples > 0 {
        largest_leak_area(patches, g.width, g.height, g.step, &mut scratch.queue)
    } else {
        0.0
    };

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
            background_loss += backdrop_loss_term(bg_buf, k, a, thresh_f);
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
#[allow(clippy::too_many_arguments)]
pub fn validate_white_stack(
    poses: &[PoseData],
    sprites: &[SpriteData],
    g: &GridData,
    threshold: i32,
    concentrate_cyan: i32,
    scratch: &mut ValidateScratch,
    out_mask: &mut [u8],
    out_cells: &mut [u8],
    out_metrics: &mut [f64; 7],
) -> i32 {
    let n = g.zone.len();
    scratch.pixels.resize(n * 4, 0);
    scratch.pixels.fill(0);
    composite_stack(poses, sprites, g, &mut scratch.pixels);

    scratch.patches.resize(n, 0);
    scratch.patches.fill(0);

    let pixels = &scratch.pixels[..n * 4];
    let patches = &mut scratch.patches[..n];

    let white_chroma = threshold.max(WHITE_CHROMA_MIN);
    let leak_chroma = white_chroma + LEAK_CHROMA_PAD;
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
        let is_leak =
            a >= LEAK_MIN_ALPHA && (inv_hi > threshold + LEAK_BRIGHTNESS_PAD || chroma > leak_chroma);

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

    let largest_leak_area = if leak_samples > 0 {
        largest_leak_area(patches, g.width, g.height, g.step, &mut scratch.queue)
    } else {
        0.0
    };

    let width = g.width;
    let mut longest: usize = 0;
    let mut horizontal: usize = 0;
    if scratch.vertical.len() < width {
        scratch.vertical.resize(width, 0);
    }
    let vertical = &mut scratch.vertical[..width];
    vertical.fill(0);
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
