use crate::geometry::{ShapeGeom, SpriteGeom};

pub struct SpriteData {
    pub width: usize,
    pub height: usize,
    pub origin_x: f64,
    pub origin_y: f64,
    pub rgba: Vec<u8>,
    /// Conservative bilinear sampling bounds: (u_min, u_max, v_min, v_max)
    pub opaque_bounds: (f64, f64, f64, f64),
    pub geom: SpriteGeom,
}

pub struct GridData {
    pub x: f64,
    pub y: f64,
    pub step: f64,
    pub width: usize,
    pub height: usize,
    pub total: f64,
    pub zone: Vec<u8>,
    /// Per-row inclusive-exclusive x span of `zone[i] == 1` pixels: (min_x, max_x)
    pub zone_row_span: Vec<(usize, usize)>,
    pub distance: Vec<f32>,
    pub contrast: Vec<f32>,
    pub backdrop_rgba: Vec<f32>,
    pub has_backdrop: bool,
    pub geom: ShapeGeom,
}

#[derive(Clone, Copy)]
pub struct PoseData {
    pub sprite_id: usize,
    pub x: f64,
    pub y: f64,
    pub sx: f64,
    pub sy: f64,
    pub cos: f64,
    pub sin: f64,
}

pub fn compute_opaque_bounds(rgba: &[u8], width: usize, height: usize) -> (f64, f64, f64, f64) {
    let mut min_x = width;
    let mut min_y = height;
    let mut max_x = 0usize;
    let mut max_y = 0usize;
    let mut found = false;
    for y in 0..height {
        let row = y * width * 4;
        for x in 0..width {
            if rgba[row + x * 4 + 3] != 0 {
                found = true;
                if x < min_x {
                    min_x = x;
                }
                if y < min_y {
                    min_y = y;
                }
                if x > max_x {
                    max_x = x;
                }
                if y > max_y {
                    max_y = y;
                }
            }
        }
    }
    if !found {
        return (1.0, 0.0, 1.0, 0.0);
    }
    // 1-pixel padding for bilinear sampling taps outside opaque texels.
    let u_min = (min_x as f64 - 1.0).max(-1.0);
    let u_max = (max_x as f64 + 1.0).min(width as f64);
    let v_min = (min_y as f64 - 1.0).max(-1.0);
    let v_max = (max_y as f64 + 1.0).min(height as f64);
    (u_min, u_max, v_min, v_max)
}

pub fn compute_zone_row_span(zone: &[u8], width: usize, height: usize) -> Vec<(usize, usize)> {
    let mut spans = Vec::with_capacity(height);
    for y in 0..height {
        let row = y * width;
        let mut lo = width;
        let mut hi = 0usize;
        for x in 0..width {
            if zone[row + x] == 1 {
                if x < lo {
                    lo = x;
                }
                hi = x + 1;
            }
        }
        if lo < hi {
            spans.push((lo, hi));
        } else {
            spans.push((0, 0));
        }
    }
    spans
}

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

/// Conservatively clip integer `col` in `[0, count)` to the interval where `lo <= base + col * slope <= hi`.
#[inline(always)]
fn clip_range_conservative_inv(base: f64, slope: f64, inv_slope: f64, lo: f64, hi: f64, count: usize) -> (usize, usize) {
    if count == 0 {
        return (0, 0);
    }
    if slope == 0.0 {
        return if base >= lo && base <= hi {
            (0, count)
        } else {
            (0, 0)
        };
    }
    let t0 = (lo - base) * inv_slope;
    let t1 = (hi - base) * inv_slope;
    let (a, b) = if slope > 0.0 { (t0, t1) } else { (t1, t0) };
    let start = (a.floor() - 1.0).max(0.0) as isize;
    let end = (b.ceil() + 2.0).min(count as f64).max(0.0) as isize;
    if start >= end {
        (0, 0)
    } else {
        (start as usize, end as usize)
    }
}

/// Strictly safe interior clip: every integer `col` in returned `[start, end)` satisfies
/// `lo <= base + col * slope <= hi` with inward rounding margin.
#[inline(always)]
fn clip_range_strict_inv(base: f64, slope: f64, inv_slope: f64, lo: f64, hi: f64, count: usize) -> (usize, usize) {
    if count == 0 || lo > hi {
        return (0, 0);
    }
    if slope == 0.0 {
        return if base >= lo && base <= hi {
            (0, count)
        } else {
            (0, 0)
        };
    }
    let t0 = (lo - base) * inv_slope;
    let t1 = (hi - base) * inv_slope;
    let (a, b) = if slope > 0.0 { (t0, t1) } else { (t1, t0) };
    let start = (a.ceil() + 1.0).max(0.0) as isize;
    let end = b.floor().min(count as f64).max(0.0) as isize;
    if start >= end {
        (0, 0)
    } else {
        (start as usize, end as usize)
    }
}

#[inline(always)]
pub fn footprint_bounds(p: &PoseData, m: &SpriteData, g: &GridData) -> Option<(usize, usize, usize, usize)> {
    let qx = m.origin_x + (m.width as f64) * 0.5;
    let qy = m.origin_y + (m.height as f64) * 0.5;
    let cx = p.x + p.cos * p.sx * qx - p.sin * p.sy * qy;
    let cy = p.y + p.sin * p.sx * qx + p.cos * p.sy * qy;

    let hw = ((m.width as f64) + 1.0) * p.sx.abs() * 0.5;
    let hh = ((m.height as f64) + 1.0) * p.sy.abs() * 0.5;
    let rx = p.cos.abs() * hw + p.sin.abs() * hh;
    let ry = p.sin.abs() * hw + p.cos.abs() * hh;

    let x0 = ((cx - rx - g.x) / g.step).floor().max(0.0) as isize;
    let x1 = ((cx + rx - g.x) / g.step).ceil().min(g.width as f64).max(0.0) as isize;
    let y0 = ((cy - ry - g.y) / g.step).floor().max(0.0) as isize;
    let y1 = ((cy + ry - g.y) / g.step).ceil().min(g.height as f64).max(0.0) as isize;
    if x0 >= x1 || y0 >= y1 {
        return None;
    }
    Some((x0 as usize, x1 as usize, y0 as usize, y1 as usize))
}

#[inline(always)]
pub fn for_each_footprint_xy<const ZONE_ONLY: bool, const ABOVE_STRIDE: usize, F: FnMut(usize, usize, usize, &[f64; 4])>(
    p: &PoseData,
    m: &SpriteData,
    g: &GridData,
    opaque_above: Option<&[f32]>,
    mut visit: F,
) {
    // The optimizer stores premultiplied RGBA (stride 4); White sink
    // screening passes one opacity scalar per pixel (stride 1).
    if opaque_above.is_some_and(|above| above.len() < g.zone.len().saturating_mul(ABOVE_STRIDE)) {
        return;
    }
    let (u_min, u_max, v_min, v_max) = m.opaque_bounds;
    if u_min > u_max || v_min > v_max {
        return;
    }
    let (x0, x1, y0, y1) = match footprint_bounds(p, m, g) {
        Some(b) => b,
        None => return,
    };

    let inv_sx = 1.0 / p.sx;
    let inv_sy = 1.0 / p.sy;
    let u_bias = m.origin_x + 0.5;
    let v_bias = m.origin_y + 0.5;
    let du_dx = g.step * p.cos * inv_sx;
    let dv_dx = -g.step * p.sin * inv_sy;
    let inv_du_dx = if du_dx != 0.0 { 1.0 / du_dx } else { 0.0 };
    let inv_dv_dx = if dv_dx != 0.0 { 1.0 / dv_dx } else { 0.0 };
    let dx_start = g.x + (x0 as f64 + 0.5) * g.step - p.x;
    let u_base_dx = dx_start * p.cos;
    let v_base_dx = -dx_start * p.sin;
    let zone = g.zone.as_slice();
    let spans = g.zone_row_span.as_slice();
    let int_u_hi = if m.width > 1 { (m.width - 1) as f64 - 1e-7 } else { -1.0 };
    let int_v_hi = if m.height > 1 { (m.height - 1) as f64 - 1e-7 } else { -1.0 };
    let mut rgba = [0.0_f64; 4];

    for y in y0..y1 {
        let (rx0, rx1) = if ZONE_ONLY {
            // SAFETY: `y` iterates within `y0..y1` where `y1 <= g.height == spans.len()`.
            let (s_lo, s_hi) = unsafe { *spans.get_unchecked(y) };
            let a = x0.max(s_lo);
            let b = x1.min(s_hi);
            if a >= b {
                continue;
            }
            (a, b)
        } else {
            (x0, x1)
        };

        let dy = g.y + (y as f64 + 0.5) * g.step - p.y;
        let row_off = y * g.width;
        let u_row = (u_base_dx + dy * p.sin) * inv_sx - u_bias;
        let v_row = (v_base_dx + dy * p.cos) * inv_sy - v_bias;

        let base_col = rx0 - x0;
        let count = rx1 - rx0;
        let u_start = u_row + (base_col as f64) * du_dx;
        let v_start = v_row + (base_col as f64) * dv_dx;

        // Clip to conservative opaque bounds intersection.
        let (ua, ub) = clip_range_conservative_inv(u_start, du_dx, inv_du_dx, u_min, u_max, count);
        if ua >= ub {
            continue;
        }
        let (va, vb) = clip_range_conservative_inv(v_start, dv_dx, inv_dv_dx, v_min, v_max, count);
        let c_lo = ua.max(va);
        let c_hi = ub.min(vb);
        if c_lo >= c_hi {
            continue;
        }

        // Split [c_lo, c_hi) into [left border | zero-branch interior | right border].
        let (mut in_lo, mut in_hi) = if c_hi - c_lo >= 4 {
            let (iua, iub) = clip_range_strict_inv(u_start, du_dx, inv_du_dx, 1e-7, int_u_hi, count);
            let (iva, ivb) = clip_range_strict_inv(v_start, dv_dx, inv_dv_dx, 1e-7, int_v_hi, count);
            (iua.max(iva).max(c_lo), iub.min(ivb).min(c_hi))
        } else {
            (c_hi, c_hi)
        };
        if in_lo >= in_hi {
            in_lo = c_hi;
            in_hi = c_hi;
        }

        visit_span::<ZONE_ONLY, ABOVE_STRIDE, false, _>(
            c_lo..in_lo,
            rx0,
            row_off,
            y,
            base_col,
            u_row,
            v_row,
            du_dx,
            dv_dx,
            zone,
            opaque_above,
            m,
            &mut rgba,
            &mut visit,
        );
        visit_span::<ZONE_ONLY, ABOVE_STRIDE, true, _>(
            in_lo..in_hi,
            rx0,
            row_off,
            y,
            base_col,
            u_row,
            v_row,
            du_dx,
            dv_dx,
            zone,
            opaque_above,
            m,
            &mut rgba,
            &mut visit,
        );
        visit_span::<ZONE_ONLY, ABOVE_STRIDE, false, _>(
            in_hi..c_hi,
            rx0,
            row_off,
            y,
            base_col,
            u_row,
            v_row,
            du_dx,
            dv_dx,
            zone,
            opaque_above,
            m,
            &mut rgba,
            &mut visit,
        );
    }
}

#[inline(always)]
#[allow(clippy::too_many_arguments)]
fn visit_span<const ZONE_ONLY: bool, const ABOVE_STRIDE: usize, const INTERIOR: bool, F>(
    range: core::ops::Range<usize>,
    rx0: usize,
    row_off: usize,
    y: usize,
    base_col: usize,
    u_row: f64,
    v_row: f64,
    du_dx: f64,
    dv_dx: f64,
    zone: &[u8],
    opaque_above: Option<&[f32]>,
    m: &SpriteData,
    rgba: &mut [f64; 4],
    visit: &mut F,
) where
    F: FnMut(usize, usize, usize, &[f64; 4]),
{
    for c in range {
        let x = rx0 + c;
        let i = row_off + x;
        // SAFETY: `i = y * g.width + x < g.width * g.height == zone.len()`, and when `opaque_above` is `Some`,
        // `above.len() == g.width * g.height * ABOVE_STRIDE`.
        if ZONE_ONLY && unsafe { *zone.get_unchecked(i) } != 1 {
            continue;
        }
        if let Some(above) = opaque_above {
            // SAFETY: `i * ABOVE_STRIDE + ABOVE_STRIDE - 1 < above.len()` by grid invariant above.
            if unsafe { *above.get_unchecked(i * ABOVE_STRIDE + ABOVE_STRIDE - 1) } == 1.0 {
                continue;
            }
        }
        let cf = (base_col + c) as f64;
        if INTERIOR {
            sample_rgba_interior(m, u_row + cf * du_dx, v_row + cf * dv_dx, rgba);
        } else {
            sample_rgba(m, u_row + cf * du_dx, v_row + cf * dv_dx, rgba);
        }
        if rgba[3] > 1.02 {
            visit(i, x, y, rgba);
        }
    }
}

#[inline(always)]
pub(crate) fn composite_pixel(dst: &mut [u8], off: usize, src: &[f64; 4]) {
    // An exactly opaque sample overwrites the destination. Keep
    // the same half-up rounding as the general source-over path.
    let a = src[3] / 255.0;
    // Common pure-black over black: RGB remains exactly zero,
    // while alpha uses the same source-over rounding.
    if src[0] == 0.0 && src[1] == 0.0 && src[2] == 0.0 {
        if a == 1.0 {
            dst[off..off + 4].copy_from_slice(&[0, 0, 0, 255]);
            return;
        }
        if dst[off + 3] == 0 || (dst[off] | dst[off + 1] | dst[off + 2]) == 0 {
            let behind = (dst[off + 3] as f64) / 255.0 * (1.0 - a);
            let alpha = a + behind;
            let va = (255.0 * alpha + 0.5).floor().clamp(0.0, 255.0) as u8;
            dst[off..off + 4].copy_from_slice(&[0, 0, 0, va]);
            return;
        }
    }
    if a == 1.0 {
        dst[off] = (src[0] + 0.5).floor().clamp(0.0, 255.0) as u8;
        dst[off + 1] = (src[1] + 0.5).floor().clamp(0.0, 255.0) as u8;
        dst[off + 2] = (src[2] + 0.5).floor().clamp(0.0, 255.0) as u8;
        dst[off + 3] = 255;
        return;
    }
    let behind = (dst[off + 3] as f64) / 255.0 * (1.0 - a);
    let alpha = a + behind;
    let inv_alpha = 1.0 / alpha;
    let r = ((src[0] * a + (dst[off] as f64) * behind) * inv_alpha + 0.5).floor();
    let gr = ((src[1] * a + (dst[off + 1] as f64) * behind) * inv_alpha + 0.5).floor();
    let b = ((src[2] * a + (dst[off + 2] as f64) * behind) * inv_alpha + 0.5).floor();
    dst[off] = r.clamp(0.0, 255.0) as u8;
    dst[off + 1] = gr.clamp(0.0, 255.0) as u8;
    dst[off + 2] = b.clamp(0.0, 255.0) as u8;
    let va = (255.0 * alpha + 0.5).floor();
    dst[off + 3] = va.clamp(0.0, 255.0) as u8;
}

pub fn composite_stack(
    poses: &[PoseData],
    sprites: &[SpriteData],
    g: &GridData,
    dst: &mut [u8],
) {
    for p in poses {
        let m = &sprites[p.sprite_id];
        for_each_footprint_xy::<false, 4, _>(p, m, g, None, |i, _x, _y, src| {
            composite_pixel(dst, i * 4, src);
        });
    }
}

/// Prove a pixel remains solid white for ANY additional paint below the
/// unchanged upper stack. Track a conservative lower bound for all RGB
/// channels. Source-over gives the destination a weight in [0, 1-a],
/// independent of its initial alpha. Monotone byte rounding preserves
/// the bound; a small downward margin protects floating-point ties.
pub fn composite_stack_with_proof(
    poses: &[PoseData],
    sprites: &[SpriteData],
    g: &GridData,
    dst: &mut [u8],
    prior: Option<&[u8]>,
    proof: &mut [u8],
    white_floor: u8,
    skip_scratch: &mut Vec<f32>,
) {
    let skip = prior.map(|mask| {
        if skip_scratch.len() < mask.len() {
            skip_scratch.resize(mask.len(), 0.0);
        }
        let buf = &mut skip_scratch[..mask.len()];
        for (dst_v, &v) in buf.iter_mut().zip(mask.iter()) {
            *dst_v = if v != 0 { 1.0_f32 } else { 0.0 };
        }
        buf as &[f32]
    });
    proof.fill(0);
    for p in poses {
        let m = &sprites[p.sprite_id];
        for_each_footprint_xy::<false, 1, _>(p, m, g, skip, |i, _x, _y, src| {
            let a = (src[3] / 255.0).clamp(0.0, 1.0);
            let lo = src[0].min(src[1]).min(src[2]);
            let blended = lo * a + (proof[i] as f64) * (1.0 - a);
            proof[i] = (lo.min(blended) + 0.5 - 1e-9).floor().clamp(0.0, 255.0) as u8;
            composite_pixel(dst, i * 4, src);
        });
    }
    for i in 0..proof.len() {
        // The transparent-start replay is a lower bound on final alpha.
        // Only solid-white classification (not RGBA equality) is cached.
        proof[i] = if prior.is_some_and(|mask| mask[i] != 0) ||
            ((g.zone[i] == 1 || g.zone[i] == 3) && dst[i*4+3] >= 245 && proof[i] >= white_floor) { 1 } else { 0 };
    }
}

/// Bit-exact Rust implementation of edgeBands.ts `score()` rim gain evaluation.
pub fn score_pose_rim(
    m: &SpriteData,
    px: f64,
    py: f64,
    sx: f64,
    sy: f64,
    cos: f64,
    sin: f64,
    gx: f64,
    gy: f64,
    step: f64,
    gw: usize,
    gh: usize,
    cells: &[u8],
    white: bool,
    threshold: f64,
    cyan_limit: f64,
) -> f64 {
    if cells.len() < gw * gh {
        return 0.0;
    }
    let qx = m.origin_x + (m.width as f64) * 0.5;
    let qy = m.origin_y + (m.height as f64) * 0.5;
    let cx = px + qx * sx * cos - qy * sy * sin;
    let cy = py + qx * sx * sin + qy * sy * cos;
    let mw1 = (m.width as f64) + 1.0;
    let mh1 = (m.height as f64) + 1.0;
    let w = (mw1 * sx * cos.abs() + mh1 * sy * sin.abs()) * 0.5;
    let h = (mw1 * sx * sin.abs() + mh1 * sy * cos.abs()) * 0.5;

    let x0 = ((cx - w - gx) / step).floor().max(0.0) as usize;
    let x1 = ((cx + w - gx) / step).ceil().min(gw as f64).max(0.0) as usize;
    let y0 = ((cy - h - gy) / step).floor().max(0.0) as usize;
    let y1 = ((cy + h - gy) / step).ceil().min(gh as f64).max(0.0) as usize;
    if x0 >= x1 || y0 >= y1 {
        return 0.0;
    }

    let area = ((x1 - x0) * (y1 - y0)) as f64;
    let stride = ((area / 50000.0).sqrt().floor() as usize).max(1);
    let white_chroma = threshold.max(8.0) + 2.0;
    let cyan_cap = cyan_limit * 255.0;
    let err_cap = threshold + 2.0;
    let mut rgba = [0.0_f64; 4];
    let mut gain = 0.0_f64;

    let mut row = y0;
    while row < y1 {
        let dy = gy + (row as f64 + 0.5) * step - py;
        let row_off = row * gw;
        let mut col = x0;
        while col < x1 {
            let c = cells[row_off + col];
            if c == 1 || c == 4 {
                let dx = gx + (col as f64 + 0.5) * step - px;
                sample_rgba(
                    m,
                    (dx * cos + dy * sin) / sx - m.origin_x - 0.5,
                    (dy * cos - dx * sin) / sy - m.origin_y - 0.5,
                    &mut rgba,
                );
                if rgba[3] >= 8.0 {
                    if white && cyan_limit > 0.0 && (rgba[1].min(rgba[2]) - rgba[0]) * rgba[3] > cyan_cap {
                        return 0.0;
                    }
                    let lo = rgba[0].min(rgba[1]).min(rgba[2]);
                    let hi = rgba[0].max(rgba[1]).max(rgba[2]);
                    let err = if white { 255.0 - lo } else { hi };
                    if err > err_cap || (white && hi - lo > white_chroma) {
                        return 0.0;
                    }
                    gain += rgba[3] / 255.0;
                }
            }
            col += stride;
        }
        row += stride;
    }

    gain * ((stride * stride) as f64)
}
