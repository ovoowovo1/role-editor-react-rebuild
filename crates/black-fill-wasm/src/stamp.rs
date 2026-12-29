use crate::compositor::{for_each_footprint_xy, footprint_bounds, GridData, PoseData, SpriteData};

pub fn compute_stamp(
    p: &PoseData,
    m: &SpriteData,
    g: &GridData,
    focus_x: f64,
    focus_y: f64,
    extent: f64,
    threshold: f64,
    solid_words: &mut Vec<i32>,
    tint_words: &mut Vec<i32>,
    out_words: &mut [i32],
    out_solid: &mut [i32],
    out_tint: &mut [i32],
) -> (usize, usize, f64) {
    let bounds = match footprint_bounds(p, m, g) {
        Some(b) => b,
        None => return (0, 0, 1.0),
    };
    let (x0, x1, y0, y1) = bounds;
    let words_len = (g.zone.len() + 31) / 32;
    if solid_words.len() < words_len {
        solid_words.resize(words_len, 0);
        tint_words.resize(words_len, 0);
    }

    let mut area: usize = 0;
    let mut dist_sq = 0.0_f64;
    let mut colors: usize = 0;
    let gx = g.x;
    let gy = g.y;
    let step = g.step;
    let thresh_pad = threshold + 3.0;

    for_each_footprint_xy::<true, 4, _>(p, m, g, None, |i, x, y, c| {
        let w_idx = i >> 5;
        let bit = 1_i32 << (i & 31);
        if c[3] >= 245.0 {
            solid_words[w_idx] |= bit;
            area += 1;
        }
        let hi = c[0].max(c[1]).max(c[2]);
        let lo = c[0].min(c[1]).min(c[2]);
        if c[3] >= 38.0 && (hi > thresh_pad || (hi - lo) > 11.0) {
            tint_words[w_idx] |= bit;
            let dx = gx + (x as f64 + 0.5) * step - focus_x;
            let dy = gy + (y as f64 + 0.5) * step - focus_y;
            dist_sq += dx * dx + dy * dy;
            colors += 1;
        }
    });

    // Only scan and clear words actually within the footprint's row spans.
    let mut count: usize = 0;
    let mut last_word: isize = -1;
    for y in y0..y1 {
        let row_off = y * g.width;
        let w_start = (row_off + x0) >> 5;
        let w_end = (row_off + x1 - 1) >> 5;
        let j0 = if (w_start as isize) <= last_word {
            (last_word + 1) as usize
        } else {
            w_start
        };
        if j0 > w_end {
            continue;
        }
        for j in j0..=w_end {
            let s = solid_words[j];
            let t = tint_words[j];
            if (s | t) != 0 {
                out_words[count] = j as i32;
                out_solid[count] = s;
                out_tint[count] = t;
                count += 1;
                solid_words[j] = 0;
                tint_words[j] = 0;
            }
        }
        last_word = w_end as isize;
    }

    let inward = 1.0 - ((dist_sq / (colors.max(1) as f64)).sqrt() / extent).min(1.0);
    (count, area, inward)
}
