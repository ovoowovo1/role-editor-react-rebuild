mod leak;
mod stack;
mod tile;

pub use stack::{validate_stack, validate_white_stack};
pub use tile::{accumulate_tile_redundancy, eval_precision_tile};

pub(crate) const WHITE_CHROMA_MIN: i32 = 8;
pub(crate) const LEAK_CHROMA_PAD: i32 = 4;
pub(crate) const LEAK_BRIGHTNESS_PAD: i32 = 8;
pub(crate) const LEAK_MIN_ALPHA: u8 = 24;

pub(super) const MAX_LEAK: f64 = 0.0002;
pub(super) const MAX_PATCH: f64 = 0.04;
pub(super) const BLACK_CHROMA_LIMIT: i32 = 8;
pub(super) const LEAK_CHROMA_LIMIT: i32 = 12;

pub(super) const BLACK: u8 = 1;
pub(super) const EXPOSED: u8 = 2;
pub(super) const LEAK: u8 = 4;
pub(super) const VISIBLE: u8 = 8;

#[derive(Default)]
pub struct ValidateScratch {
    pub pixels: Vec<u8>,
    pub patches: Vec<u8>,
    pub queue: Vec<usize>,
    pub vertical: Vec<usize>,
    pub proof_skip: Vec<f32>,
}

#[derive(Default)]
pub struct RedundancyScratch {
    pub solid_count: Vec<u16>,
    pub sole_solid_owner: Vec<i32>,
    pub semi_remain: Vec<f32>,
    pub semi_count: Vec<u16>,
    pub sole_semi_owner: Vec<i32>,
    pub highest_color: Vec<i32>,
    pub solid_above_color: Vec<u16>,
    pub sole_mask_owner: Vec<i32>,
}
