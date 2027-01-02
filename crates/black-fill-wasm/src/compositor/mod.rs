mod blend;
mod footprint;
mod sample;
mod types;

pub(crate) use blend::composite_pixel;
pub use blend::{composite_stack, composite_stack_with_proof, score_pose_rim};
pub use footprint::{for_each_footprint_xy, footprint_bounds};
pub use types::{compute_opaque_bounds, compute_zone_row_span, GridData, PoseData, SpriteData};
