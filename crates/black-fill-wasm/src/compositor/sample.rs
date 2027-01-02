use super::types::SpriteData;

/// Zero-bounds-check bilinear sample for strictly interior coordinates:
/// caller guarantees `0.0 <= x < (width - 1)` and `0.0 <= y < (height - 1)`.
#[inline(always)]
pub fn sample_rgba_interior(m: &SpriteData, x: f64, y: f64, out: &mut [f64; 4]) {
    let ix = x.floor() as usize;
    let iy = y.floor() as usize;
    let tx = x - (ix as f64);
    let ty = y - (iy as f64);
    let omtx = 1.0 - tx;
    let omty = 1.0 - ty;
    let u = omtx * omty;
    let v = tx * omty;
    let s = omtx * ty;
    let t = tx * ty;

    let rgba = m.rgba.as_slice();
    let w4 = m.width * 4;
    let i = iy * w4 + ix * 4;
    let j = i + w4;
    // SAFETY: Interior sampler is only invoked when `0 <= ix < m.width - 1` and `0 <= iy < m.height - 1`,
    // so `j + 8 <= rgba.len()` and all four unaligned 4-byte reads stay in bounds.
    unsafe {
        // Read the four RGBA texels once, as packed little-endian words.
        // This interior sampler is called only with all four in bounds.
        let p0 = u32::from_le(core::ptr::read_unaligned(rgba.as_ptr().add(i).cast::<u32>()));
        let p1 = u32::from_le(core::ptr::read_unaligned(rgba.as_ptr().add(i + 4).cast::<u32>()));
        let p2 = u32::from_le(core::ptr::read_unaligned(rgba.as_ptr().add(j).cast::<u32>()));
        let p3 = u32::from_le(core::ptr::read_unaligned(rgba.as_ptr().add(j + 4).cast::<u32>()));
        let all = p0 | p1 | p2 | p3;
        if all >> 24 == 0 {
            out[3] = 0.0;
            return;
        }
        let a = u * ((p0 >> 24) as f64);
        let b = v * ((p1 >> 24) as f64);
        let c = s * ((p2 >> 24) as f64);
        let d = t * ((p3 >> 24) as f64);
        let alpha = a + b + c + d;
        out[3] = alpha;
        // Pure-black texels have exactly zero premultiplied RGB, regardless
        // of the interpolation weights or opacity. Preserve alpha arithmetic.
        if alpha == 0.0 || all & 0x00ff_ffff == 0 {
            out[0] = 0.0;
            out[1] = 0.0;
            out[2] = 0.0;
            return;
        }
        let mut r_sum = 0.0;
        let mut g_sum = 0.0;
        let mut b_sum = 0.0;
        for (weight, p) in [(a, p0), (b, p1), (c, p2), (d, p3)] {
            if weight != 0.0 {
                r_sum += weight * ((p & 255) as f64);
                g_sum += weight * (((p >> 8) & 255) as f64);
                b_sum += weight * (((p >> 16) & 255) as f64);
            }
        }
        let inv_alpha = 1.0 / alpha;
        out[0] = r_sum * inv_alpha;
        out[1] = g_sum * inv_alpha;
        out[2] = b_sum * inv_alpha;
    }
}

#[inline(always)]
pub fn sample_rgba(m: &SpriteData, x: f64, y: f64, out: &mut [f64; 4]) {
    let w = m.width as isize;
    let h = m.height as isize;
    let ix = x.floor() as isize;
    let iy = y.floor() as isize;
    if ix < -1 || iy < -1 || ix >= w || iy >= h {
        out[3] = 0.0;
        return;
    }
    if ix >= 0 && iy >= 0 && ix + 1 < w && iy + 1 < h {
        sample_rgba_interior(m, x, y, out);
        return;
    }
    let tx = x - (ix as f64);
    let ty = y - (iy as f64);
    let omtx = 1.0 - tx;
    let omty = 1.0 - ty;
    let u = omtx * omty;
    let v = tx * omty;
    let s = omtx * ty;
    let t = tx * ty;

    let rgba = &m.rgba;
    let w4 = m.width * 4;

    let mut a = 0.0;
    let mut b = 0.0;
    let mut c = 0.0;
    let mut d = 0.0;

    let mut r_sum = 0.0;
    let mut g_sum = 0.0;
    let mut b_sum = 0.0;

    if ix >= 0 && iy >= 0 {
        let i = (iy as usize) * w4 + (ix as usize) * 4;
        a = u * (rgba[i + 3] as f64);
        if a != 0.0 {
            r_sum += a * (rgba[i] as f64);
            g_sum += a * (rgba[i + 1] as f64);
            b_sum += a * (rgba[i + 2] as f64);
        }
    }
    if ix + 1 < w && iy >= 0 {
        let i = (iy as usize) * w4 + ((ix + 1) as usize) * 4;
        b = v * (rgba[i + 3] as f64);
        if b != 0.0 {
            r_sum += b * (rgba[i] as f64);
            g_sum += b * (rgba[i + 1] as f64);
            b_sum += b * (rgba[i + 2] as f64);
        }
    }
    if ix >= 0 && iy + 1 < h {
        let j = ((iy + 1) as usize) * w4 + (ix as usize) * 4;
        c = s * (rgba[j + 3] as f64);
        if c != 0.0 {
            r_sum += c * (rgba[j] as f64);
            g_sum += c * (rgba[j + 1] as f64);
            b_sum += c * (rgba[j + 2] as f64);
        }
    }
    if ix + 1 < w && iy + 1 < h {
        let j = ((iy + 1) as usize) * w4 + ((ix + 1) as usize) * 4;
        d = t * (rgba[j + 3] as f64);
        if d != 0.0 {
            r_sum += d * (rgba[j] as f64);
            g_sum += d * (rgba[j + 1] as f64);
            b_sum += d * (rgba[j + 2] as f64);
        }
    }

    let alpha = a + b + c + d;
    out[3] = alpha;
    if alpha == 0.0 {
        out[0] = 0.0;
        out[1] = 0.0;
        out[2] = 0.0;
        return;
    }
    let inv_alpha = 1.0 / alpha;
    out[0] = r_sum * inv_alpha;
    out[1] = g_sum * inv_alpha;
    out[2] = b_sum * inv_alpha;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::geometry::SpriteGeom;

    #[test]
    fn sample_rgba_interpolates_interior_and_clamps_outside() {
        let sprite = SpriteData {
            width: 2,
            height: 2,
            origin_x: 0.0,
            origin_y: 0.0,
            rgba: vec![
                100, 0, 0, 255, 200, 0, 0, 255, // row 0
                100, 0, 0, 255, 200, 0, 0, 255, // row 1
            ],
            opaque_bounds: (-1.0, 2.0, -1.0, 2.0),
            geom: SpriteGeom::empty(),
        };
        let mut out = [0.0; 4];
        sample_rgba(&sprite, 0.5, 0.5, &mut out);
        assert!((out[0] - 150.0).abs() < 1e-6);
        assert!((out[3] - 255.0).abs() < 1e-6);

        sample_rgba(&sprite, 5.0, 5.0, &mut out);
        assert_eq!(out[3], 0.0);
    }
}
