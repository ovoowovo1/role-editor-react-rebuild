mod engine;
mod grid;
mod optimizer;
mod validate;

pub use engine::*;
pub use grid::*;
pub use optimizer::*;
pub use validate::*;

use crate::compositor::PoseData;
use crate::geometry::FullPose;
use wasm_ffi_common::{slice_from_raw, slice_from_raw_mut};

#[inline(always)]
pub(super) unsafe fn read_poses_into(out: &mut Vec<PoseData>, poses_ptr: *const f64, count: usize) {
    out.clear();
    if count == 0 || poses_ptr.is_null() {
        return;
    }
    let raw = slice_from_raw(poses_ptr, count * 7);
    if out.capacity() < count {
        out.reserve(count - out.capacity());
    }
    for i in 0..count {
        let b = i * 7;
        out.push(PoseData {
            sprite_id: raw[b] as usize,
            x: raw[b + 1],
            y: raw[b + 2],
            sx: raw[b + 3],
            sy: raw[b + 4],
            cos: raw[b + 5],
            sin: raw[b + 6],
        });
    }
}

#[inline(always)]
pub(super) unsafe fn write_out_pose(out_pose_ptr: *mut f64, pose: &FullPose) {
    let out = slice_from_raw_mut(out_pose_ptr, 7);
    out[0] = pose.x;
    out[1] = pose.y;
    out[2] = pose.sx;
    out[3] = pose.sy;
    out[4] = pose.deg;
    out[5] = pose.cos;
    out[6] = pose.sin;
}
