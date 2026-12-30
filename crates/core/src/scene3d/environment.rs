//! Environment maps: the picture of the surroundings that lights a scene
//! (`Environment3d`), read from an equirectangular image file.
//!
//! A Radiance `.hdr` or an OpenEXR `.exr` is read as linear light as it is; any
//! other image (`.png`, `.jpg`) is sRGB and is decoded to linear light, so it
//! cannot hold a light brighter than white. The texels are kept as 16-bit floats, which is
//! what the compositor uploads; it makes the maps the lighting is read from
//! (`compositor/environment.rs`) once per environment and keeps them.

use std::path::Path;

use half::f16;
use image::DynamicImage;

use super::mesh::next_id;
use crate::error::{Error, Result};

#[derive(Debug)]
pub struct Environment {
    /// What the compositor keys its GPU maps by (`MeshData::id`).
    pub id: u64,
    pub width: u32,
    pub height: u32,
    /// RGBA, 16-bit floats, little-endian, linear light, rows from the top.
    pub texels: Vec<u8>,
}

impl Environment {
    pub fn open(base_dir: &Path, src: &str) -> Result<Environment> {
        let path = base_dir.join(src);
        if path.extension().is_some_and(|e| e.eq_ignore_ascii_case("exr")) {
            return open_exr(&path);
        }
        let image = image::open(&path).map_err(|e| {
            Error::Render(format!("cannot read environment {}: {e}", path.display()))
        })?;
        if image.width() < 2 || image.height() < 2 {
            return Err(Error::Render(format!(
                "environment {}: the picture must be at least 2 x 2",
                path.display()
            )));
        }
        Ok(Environment::new(&image))
    }

    pub fn new(image: &DynamicImage) -> Environment {
        // Float pictures (`.hdr`) are linear light already.
        let linear = matches!(
            image,
            DynamicImage::ImageRgb32F(_) | DynamicImage::ImageRgba32F(_)
        );
        let rgb = image.to_rgb32f();
        let decode = |c: f32| if linear { c } else { srgb_to_linear(c) };
        Environment::from_linear(
            image.width(),
            image.height(),
            rgb.pixels().map(|p| p.0.map(decode)),
        )
    }

    /// From linear light, row by row from the top.
    fn from_linear(width: u32, height: u32, pixels: impl Iterator<Item = [f32; 3]>) -> Environment {
        let mut texels = Vec::with_capacity(width as usize * height as usize * 8);
        for p in pixels {
            for c in p {
                // A finite half is the most a texel can hold, and no light is less than none. A file's
                // not-a-number is no light either.
                let c = if c.is_nan() { 0.0 } else { c };
                let half = f16::from_f32(c.clamp(0.0, f16::MAX.to_f32()));
                texels.extend(half.to_le_bytes());
            }
            texels.extend(f16::ONE.to_le_bytes());
        }
        Environment {
            id: next_id(),
            width,
            height,
            texels,
        }
    }
}

/// An OpenEXR picture: the R, G and B channels of the file's first layer that has them, as linear light. Half,
/// float and integer samples, scan lines and tiles are read; the alpha channel, if any, is left out.
fn open_exr(path: &Path) -> Result<Environment> {
    let bad = |what: String| Error::Render(format!("cannot read environment {}: {what}", path.display()));
    let image = exr::prelude::read_first_rgba_layer_from_file(
        path,
        |size, _| (size.width(), vec![[0.0_f32; 3]; size.area()]),
        |(width, pixels): &mut (usize, Vec<[f32; 3]>), at, (r, g, b, _): (f32, f32, f32, f32)| {
            pixels[at.y() * *width + at.x()] = [r, g, b];
        },
    )
    .map_err(|e| bad(e.to_string()))?;
    let size = image.layer_data.size;
    if size.width() < 2 || size.height() < 2 {
        return Err(Error::Render(format!(
            "environment {}: the picture must be at least 2 x 2",
            path.display()
        )));
    }
    let (Ok(width), Ok(height)) = (u32::try_from(size.width()), u32::try_from(size.height())) else {
        return Err(bad("the picture is too big".into()));
    };
    let (_, pixels) = image.layer_data.channel_data.pixels;
    Ok(Environment::from_linear(width, height, pixels.into_iter()))
}

fn srgb_to_linear(v: f32) -> f32 {
    if v <= 0.04045 {
        v / 12.92
    } else {
        ((v + 0.055) / 1.055).powf(2.4)
    }
}

#[cfg(test)]
mod tests {
    use image::{ImageBuffer, Rgb, Rgb32FImage, RgbImage};

    use super::*;

    fn texel(e: &Environment, x: u32, y: u32) -> [f32; 4] {
        let at = ((y * e.width + x) * 8) as usize;
        std::array::from_fn(|c| {
            f16::from_le_bytes([e.texels[at + 2 * c], e.texels[at + 2 * c + 1]]).to_f32()
        })
    }

    #[test]
    fn float_pictures_are_linear_light_and_may_exceed_one() {
        let hdr: Rgb32FImage = ImageBuffer::from_pixel(2, 2, Rgb([0.25, 8.0, 0.0]));
        let e = Environment::new(&DynamicImage::ImageRgb32F(hdr));
        assert_eq!((e.width, e.height, e.texels.len()), (2, 2, 32));
        assert_eq!(texel(&e, 1, 1), [0.25, 8.0, 0.0, 1.0]);
    }

    #[test]
    fn other_pictures_are_srgb_and_become_linear() {
        let ldr: RgbImage = ImageBuffer::from_pixel(2, 2, Rgb([255, 128, 0]));
        let e = Environment::new(&DynamicImage::ImageRgb8(ldr));
        let [r, g, b, a] = texel(&e, 0, 1);
        // sRGB 128 is 0.2158605 in linear light.
        assert_eq!((r, b, a), (1.0, 0.0, 1.0));
        assert!((g - 0.215_860_5).abs() < 1e-3, "{g}");
    }

    #[test]
    fn a_light_brighter_than_a_half_can_hold_is_held_at_the_most() {
        let hdr: Rgb32FImage = ImageBuffer::from_pixel(2, 2, Rgb([1e9, 1.0, 1.0]));
        let e = Environment::new(&DynamicImage::ImageRgb32F(hdr));
        assert_eq!(texel(&e, 0, 0)[0], 65504.0);
    }

    fn media(name: &str) -> Environment {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/scenes/media");
        Environment::open(&dir, name).unwrap()
    }

    #[test]
    fn an_openexr_picture_is_linear_light() {
        // 32-bit floats in tiles of 6 x 6, with an alpha channel (`make_env.py`): red x / 4, green y / 2, blue 2 to
        // the power x - 4. Every one of them is a value a half holds exactly.
        let e = media("tiles.exr");
        assert_eq!((e.width, e.height, e.texels.len()), (16, 8, 16 * 8 * 8));
        for y in 0..8 {
            for x in 0..16 {
                if (x, y) == (15, 7) || (x, y) == (0, 7) {
                    continue;
                }
                let want = [x as f32 / 4.0, y as f32 / 2.0, 2.0_f32.powi(x as i32 - 4), 1.0];
                assert_eq!(texel(&e, x, y), want, "({x}, {y})");
            }
        }
        // A light no half can hold is held at the most; the file's alpha (0.5) is not kept.
        assert_eq!(texel(&e, 15, 7), [65504.0, 3.5, 2048.0, 1.0]);
        // No light is less than none.
        assert_eq!(texel(&e, 0, 7), [0.0, 0.0, 0.0625, 1.0]);
    }

    #[test]
    fn an_openexr_picture_is_the_radiance_one_before_its_rounding() {
        // The same picture in half floats and scan lines, and as `.hdr`, whose three colours share one exponent: a
        // colour of it is cut to a 256th of the next power of two above the brightest of the three.
        let (exr, hdr) = (media("studio.exr"), media("studio.hdr"));
        assert_eq!((exr.width, exr.height), (hdr.width, hdr.height));
        let mut brightest = 0.0_f32;
        for y in 0..exr.height {
            for x in 0..exr.width {
                let (a, b) = (texel(&exr, x, y), texel(&hdr, x, y));
                let top = a[0].max(a[1]).max(a[2]);
                brightest = brightest.max(top);
                for c in 0..3 {
                    assert!((a[c] - b[c]).abs() <= top / 128.0 + 1e-4, "({x}, {y}): {a:?} {b:?}");
                }
                assert_eq!(a[3], 1.0);
            }
        }
        // The key light, 14 times white.
        assert!(brightest > 13.9 && brightest < 14.1, "{brightest}");
    }

    #[test]
    fn an_openexr_picture_is_known_by_its_extension_in_any_case() {
        let dir = std::env::temp_dir().join(format!("kinetograph-exr-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/scenes/media/tiles.exr");
        std::fs::copy(source, dir.join("SKY.EXR")).unwrap();
        let e = Environment::open(&dir, "SKY.EXR").unwrap();
        assert_eq!(texel(&e, 4, 2), [1.0, 1.0, 1.0, 1.0]);
        // A file with the name and not the contents is an error naming it.
        std::fs::write(dir.join("not.exr"), b"#?RADIANCE\n").unwrap();
        let err = Environment::open(&dir, "not.exr").err().unwrap().to_string();
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(err.contains("cannot read environment") && err.contains("not.exr"), "{err}");
    }

    #[test]
    fn a_missing_file_is_an_error_naming_it() {
        let err = Environment::open(Path::new("/nonexistent"), "sky.hdr")
            .err()
            .unwrap();
        assert!(err.to_string().contains("sky.hdr"), "{err}");
        let err = Environment::open(Path::new("/nonexistent"), "sky.exr")
            .err()
            .unwrap();
        assert!(err.to_string().contains("sky.exr"), "{err}");
    }
}
