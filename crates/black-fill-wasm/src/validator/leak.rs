use super::{BLACK_CHROMA_LIMIT, EXPOSED, VISIBLE};

#[inline(always)]
pub(super) fn backdrop_loss_term(bg: &[f32], k: usize, a: u8, thresh_f: f64) -> f64 {
    let bg0 = bg[k] as f64;
    let bg1 = bg[k + 1] as f64;
    let bg2 = bg[k + 2] as f64;
    let hi = bg0.max(bg1).max(bg2);
    let lo = bg0.min(bg1).min(bg2);
    let strength = (hi - thresh_f).max(hi - lo) / 255.0;
    let rem = (strength * (1.0 - (a as f64) / 255.0)).max(0.0);
    rem * rem
}

pub(super) fn largest_leak_area(
    patches: &mut [u8],
    width: usize,
    height: usize,
    step: f64,
    queue: &mut Vec<usize>,
) -> f64 {
    let n = patches.len();
    let w = width as isize;
    let h = height as isize;
    let mut max_area = 0.0_f64;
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
            let y = (idx / width) as isize;
            let x = (idx % width) as isize;
            for dy in -1..=1 {
                let ny = y + dy;
                if ny < 0 || ny >= h {
                    continue;
                }
                let row = (ny as usize) * width;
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
        let area = (queue.len() as f64) * step * step;
        if area > max_area {
            max_area = area;
        }
    }
    max_area
}

#[inline(always)]
pub(super) fn visible_flags(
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn largest_leak_area_finds_largest_8_connected_component() {
        let mut patches = vec![
            1, 0, 0, 1,
            0, 1, 0, 0,
            0, 0, 0, 1,
        ];
        let mut queue = Vec::new();
        let area = largest_leak_area(&mut patches, 4, 3, 0.5, &mut queue);
        assert!((area - 2.0 * 0.25).abs() < 1e-9);
    }

    #[test]
    fn visible_flags_classifies_opaque_black_and_colored_pixels() {
        assert_eq!(visible_flags(5, 5, 5, 255, 16.0, None, 0), 0);
        assert_eq!(visible_flags(200, 10, 10, 255, 16.0, None, 0), VISIBLE);
        let bg = [255.0_f32, 0.0, 0.0, 255.0];
        assert_eq!(visible_flags(0, 0, 0, 0, 16.0, Some(&bg), 0), VISIBLE | EXPOSED);
    }
}
