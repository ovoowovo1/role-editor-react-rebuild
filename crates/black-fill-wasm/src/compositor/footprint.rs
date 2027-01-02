use super::sample::{sample_rgba, sample_rgba_interior};
use super::types::{GridData, PoseData, SpriteData};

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
