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
