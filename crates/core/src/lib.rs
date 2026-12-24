//! Scene graph and GPU compositor for Kinetograph.

mod angle;
pub use angle::{
    backend_report as webgl_backend, compressed_formats as webgl_compressed_formats,
    release_thread as webgl_release_thread,
};
mod angle_select;
mod angle_replay;
pub mod anim;
pub mod blur;
pub mod bounds;
pub mod bsp;
pub mod box_shadow;
pub mod cache;
pub mod datamosh;
pub mod canvas;
pub mod color;
pub mod compositor;
pub mod dom_layout;
pub mod error;
pub mod fallback_fonts;
pub mod filter;
pub mod generic_fonts;
pub mod gif;
pub mod glsl;
mod glsl_blocks;
pub mod grade;
#[cfg(test)]
mod hash;
pub mod inspect;
mod layout;
pub mod lottie;
pub mod lut;
pub mod mesh;
pub mod pass_timer;
pub mod picture_read;
pub mod pool;
pub mod profile;
pub mod render;
pub mod resolve;
pub mod reuse;
pub mod scene;
pub mod scene_keys;
pub mod scene3d;
pub mod shader;
mod software;
pub mod stored_pixels;
pub mod svg_picture;
pub mod text;
pub mod trace;
pub mod turbulence;
pub mod uniforms;
pub mod video;
pub mod warp;
pub mod webgpu;

#[cfg(test)]
mod tests;

pub use error::{Error, Result};
pub use render::{Frame, LeftOut, PendingFrame, Renderer, Timings, render_still};
pub use scene::Scene;
