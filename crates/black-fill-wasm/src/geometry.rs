use crate::compositor::PoseData;

pub const ORIGINAL_DECO_MIN_SCALE: f64 = 0.001;
pub const ORIGINAL_DECO_MAX_SCALE: f64 = 5.0;

#[derive(Clone, Copy)]
pub struct FullPose {
    pub sprite_id: usize,
    pub x: f64,
    pub y: f64,
    pub sx: f64,
    pub sy: f64,
    pub deg: f64,
    pub cos: f64,
    pub sin: f64,
}

impl FullPose {
    #[inline(always)]
    pub fn as_pose_data(&self) -> PoseData {
        PoseData {
            sprite_id: self.sprite_id,
            x: self.x,
            y: self.y,
            sx: self.sx,
            sy: self.sy,
            cos: self.cos,
            sin: self.sin,
        }
    }
}

pub struct SpriteGeom {
    pub core_x: f64,
    pub core_y: f64,
    pub area: f64,
    /// Interleaved [x0, y0, x1, y1, ...]
    pub hull: Vec<f64>,
}

impl SpriteGeom {
    pub fn empty() -> Self {
        Self {
            core_x: 0.0,
            core_y: 0.0,
            area: 0.0,
            hull: Vec::new(),
        }
    }
}

pub struct ShapeGeom {
    pub range: f64,
    /// Interleaved [x0, y0, x1, y1, ...]
    pub polygon: Vec<f64>,
    /// Interleaved [minX, minY, maxX, maxY, ...]
    pub edges: Vec<f64>,
    pub poly_min_x: f64,
    pub poly_min_y: f64,
    pub poly_max_x: f64,
    pub poly_max_y: f64,
}

impl ShapeGeom {
    pub fn empty() -> Self {
        Self {
            range: 0.0,
            polygon: Vec::new(),
            edges: Vec::new(),
            poly_min_x: 0.0,
            poly_min_y: 0.0,
            poly_max_x: 0.0,
            poly_max_y: 0.0,
        }
    }

    pub fn from_parts(range: f64, polygon: Vec<f64>, edges: Vec<f64>) -> Self {
        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        let n = polygon.len() / 2;
        for i in 0..n {
            let x = polygon[i * 2];
            let y = polygon[i * 2 + 1];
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
        Self {
            range,
            polygon,
            edges,
            poly_min_x: min_x,
            poly_min_y: min_y,
            poly_max_x: max_x,
            poly_max_y: max_y,
        }
    }
}

#[inline(always)]
pub fn js_round(v: f64) -> f64 {
    (v + 0.5).floor()
}

#[inline(always)]
pub fn round_dec(value: f64, factor: f64) -> f64 {
    js_round(value * factor) / factor
}

#[inline(always)]
pub fn normalize_rotation_degrees(radians: f64) -> f64 {
    let deg = (radians * 180.0) / core::f64::consts::PI;
    let wrapped = ((deg % 360.0) + 360.0) % 360.0;
    round_dec(wrapped, 1000.0)
}

#[inline(always)]
pub fn to_world(p: &FullPose, qx: f64, qy: f64) -> (f64, f64) {
    (
        p.x + p.cos * p.sx * qx - p.sin * p.sy * qy,
        p.y + p.sin * p.sx * qx + p.cos * p.sy * qy,
    )
}

#[inline(always)]
pub fn place(
    sprite_id: usize,
    pivot_x: f64,
    pivot_y: f64,
    at_x: f64,
    at_y: f64,
    sx_in: f64,
    sy_in: f64,
    rad: f64,
) -> FullPose {
    let deg = normalize_rotation_degrees(rad);
    let ang = deg * core::f64::consts::PI / 180.0;
    let cos = ang.cos();
    let sin = ang.sin();
    let sx = round_dec(sx_in, 10000.0);
    let sy = round_dec(sy_in, 10000.0);
    let x = round_dec(at_x - pivot_x * sx * cos + pivot_y * sy * sin, 1000.0);
    let y = round_dec(at_y - pivot_x * sx * sin - pivot_y * sy * cos, 1000.0);
    FullPose {
        sprite_id,
        x,
        y,
        sx,
        sy,
        deg,
        cos,
        sin,
    }
}

#[inline(always)]
pub fn transformed(p: &FullPose, geom: &SpriteGeom, dx: f64, dy: f64, rot: f64, mult: f64) -> FullPose {
    let (cx, cy) = to_world(p, geom.core_x, geom.core_y);
    place(
        p.sprite_id,
        geom.core_x,
        geom.core_y,
        cx + dx,
        cy + dy,
        p.sx * mult,
        p.sy * mult,
        p.deg * core::f64::consts::PI / 180.0 + rot,
    )
}

#[inline(always)]
fn point_in_polygon(x: f64, y: f64, poly: &[f64]) -> bool {
    let n = poly.len() / 2;
    if n < 3 {
        return false;
    }
    let mut inside = false;
    let mut j = n - 1;
    for i in 0..n {
        let xi = poly[i * 2];
        let yi = poly[i * 2 + 1];
        let xj = poly[j * 2];
        let yj = poly[j * 2 + 1];
        let intersects = ((yi > y) != (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi);
        if intersects {
            inside = !inside;
        }
        j = i;
    }
    inside
}

#[inline(always)]
fn point_on_segment(px: f64, py: f64, ax: f64, ay: f64, bx: f64, by: f64, eps: f64) -> bool {
    px >= ax.min(bx) - eps
        && px <= ax.max(bx) + eps
        && py >= ay.min(by) - eps
        && py <= ay.max(by) + eps
}

#[inline(always)]
fn segments_intersect_or_touch(
    ax: f64,
    ay: f64,
    bx: f64,
    by: f64,
    cx: f64,
    cy: f64,
    dx: f64,
    dy: f64,
) -> bool {
    let eps = 1e-6;
    let d1 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    let d2 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
    let d3 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
    let d4 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);

    if ((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps))
        && ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps))
    {
        return true;
    }
    if d1.abs() <= eps && point_on_segment(cx, cy, ax, ay, bx, by, eps) {
        return true;
    }
    if d2.abs() <= eps && point_on_segment(dx, dy, ax, ay, bx, by, eps) {
        return true;
    }
    if d3.abs() <= eps && point_on_segment(ax, ay, cx, cy, dx, dy, eps) {
        return true;
    }
    if d4.abs() <= eps && point_on_segment(bx, by, cx, cy, dx, dy, eps) {
        return true;
    }
    false
}

pub fn contained(
    p: &FullPose,
    sprite_geom: &SpriteGeom,
    shape_geom: &ShapeGeom,
    world_hull_scratch: &mut Vec<f64>,
) -> bool {
    let a = p.sx.abs();
    let b = p.sy.abs();
    if !(a.min(b) >= ORIGINAL_DECO_MIN_SCALE
        && a.max(b) <= ORIGINAL_DECO_MAX_SCALE
        && a <= 5.0 * b
        && b <= 5.0 * a
        && p.x.hypot(p.y) <= shape_geom.range)
    {
        return false;
    }

    let m = sprite_geom.hull.len() / 2;
    let n = shape_geom.polygon.len() / 2;
    if m < 3 || n < 3 {
        return false;
    }

    // Pass 1: transform hull vertices and reject immediately if any vertex is outside polygon AABB.
    world_hull_scratch.clear();
    world_hull_scratch.reserve(m * 2);

    let mut h_min_x = f64::INFINITY;
    let mut h_min_y = f64::INFINITY;
    let mut h_max_x = f64::NEG_INFINITY;
    let mut h_max_y = f64::NEG_INFINITY;

    let p_min_x = shape_geom.poly_min_x;
    let p_min_y = shape_geom.poly_min_y;
    let p_max_x = shape_geom.poly_max_x;
    let p_max_y = shape_geom.poly_max_y;

    for i in 0..m {
        let lx = sprite_geom.hull[i * 2] * p.sx;
        let ly = sprite_geom.hull[i * 2 + 1] * p.sy;
        let vx = p.x + (p.cos * lx - p.sin * ly);
        let vy = p.y + (p.sin * lx + p.cos * ly);
        if !vx.is_finite() || !vy.is_finite() {
            return false;
        }
        if vx < p_min_x || vx > p_max_x || vy < p_min_y || vy > p_max_y {
            return false;
        }
        if vx < h_min_x {
            h_min_x = vx;
        }
        if vy < h_min_y {
            h_min_y = vy;
        }
        if vx > h_max_x {
            h_max_x = vx;
        }
        if vy > h_max_y {
            h_max_y = vy;
        }
        world_hull_scratch.push(vx);
        world_hull_scratch.push(vy);
    }

    // Pass 2: exact point-in-polygon check for every hull vertex.
    let poly = &shape_geom.polygon;
    for i in 0..m {
        let vx = world_hull_scratch[i * 2];
        let vy = world_hull_scratch[i * 2 + 1];
        if !point_in_polygon(vx, vy, poly) {
            return false;
        }
    }

    // Pass 3: exact edge intersection check against polygon edges overlapping hull AABB.
    let edges = &shape_geom.edges;
    for j in 0..n {
        let eb = j * 4;
        let pb_min_x = edges[eb];
        let pb_min_y = edges[eb + 1];
        let pb_max_x = edges[eb + 2];
        let pb_max_y = edges[eb + 3];
        if pb_max_x < h_min_x || pb_min_x > h_max_x || pb_max_y < h_min_y || pb_min_y > h_max_y {
            continue;
        }
        let p0x = poly[j * 2];
        let p0y = poly[j * 2 + 1];
        let j1 = if j + 1 < n { j + 1 } else { 0 };
        let p1x = poly[j1 * 2];
        let p1y = poly[j1 * 2 + 1];

        for i in 0..m {
            let h0x = world_hull_scratch[i * 2];
            let h0y = world_hull_scratch[i * 2 + 1];
            let i1 = if i + 1 < m { i + 1 } else { 0 };
            let h1x = world_hull_scratch[i1 * 2];
            let h1y = world_hull_scratch[i1 * 2 + 1];
            let e_min_x = h0x.min(h1x);
            let e_max_x = h0x.max(h1x);
            let e_min_y = h0y.min(h1y);
            let e_max_y = h0y.max(h1y);
            if pb_max_x < e_min_x || pb_min_x > e_max_x || pb_max_y < e_min_y || pb_min_y > e_max_y
            {
                continue;
            }
            if segments_intersect_or_touch(h0x, h0y, h1x, h1y, p0x, p0y, p1x, p1y) {
                return false;
            }
        }
    }

    true
}
