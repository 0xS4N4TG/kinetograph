//! `@kinetographdev/skia`: the optional addon that draws React Native Skia scene
//! trees with Skia's CPU rasteriser (packages/cli/skills/kinetograph-markup/references/AUTHORING.md §7.7). It is separate from
//! `@kinetographdev/native` so that nothing else links Skia. Every call is
//! synchronous and takes and returns JSON strings.

use std::cell::RefCell;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use kinetograph_skia::{Assets, Error as SkiaError};
use napi::{Error, Result};
use napi_derive::napi;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use skia_safe::{AlphaType, ColorType, Data, ImageInfo, images, png_encoder};

thread_local! {
    /// Fonts and pictures read for one frame are kept for the next.
    static ASSETS: RefCell<Assets> = RefCell::new(Assets::default());
}

/// Counts the pictures written by this process, on every thread: a temporary file's name carries it.
static WRITES: AtomicU64 = AtomicU64::new(0);

fn failed(error: impl std::fmt::Display) -> Error {
    Error::from_reason(error.to_string())
}

fn parse(json: &str, call: &str) -> Result<Value> {
    serde_json::from_str(json).map_err(|e| failed(format!("{call}: {e}")))
}

/// `{ width, height, nodes, baseDir, outDir }` in; the nodes drawn into a PNG file under `outDir` named by its pixels'
/// hash, and `{ path, width, height, unsupported }` out. A frame is a pure function of the tree and the files it names.
#[napi]
pub fn render_skia(request_json: String) -> Result<String> {
    let request = parse(&request_json, "renderSkia")?;
    let side = |key: &str| {
        request[key]
            .as_u64()
            .filter(|n| (1..=16384).contains(n))
            .map(|n| n as u32)
            .ok_or_else(|| {
                failed(format!(
                    "renderSkia: {key} must be a whole number of pixels"
                ))
            })
    };
    let (width, height) = (side("width")?, side("height")?);
    let nodes = request["nodes"]
        .as_array()
        .ok_or_else(|| failed("renderSkia: nodes must be a list"))?;
    let base_dir = PathBuf::from(request["baseDir"].as_str().unwrap_or_default());
    let out_dir = request["outDir"]
        .as_str()
        .map(PathBuf::from)
        .ok_or_else(|| failed("renderSkia: outDir is required"))?;

    let output = ASSETS
        .with(|assets| {
            kinetograph_skia::render(width, height, nodes, &mut assets.borrow_mut(), base_dir)
        })
        .map_err(failed)?;
    let path = write_png(&output.rgba, width, height, &out_dir)?;
    let unsupported: Vec<Value> = output
        .unsupported
        .iter()
        .map(|u| json!({ "element": u.element, "property": u.property, "reason": u.reason }))
        .collect();
    Ok(
        json!({ "path": path, "width": width, "height": height, "unsupported": unsupported })
            .to_string(),
    )
}

/// The picture as a PNG named by the hash of its pixels, so equal frames share a file and a file never changes.
/// Written with the cheapest compression: it is read back once, by the compositor.
fn write_png(rgba: &[u8], width: u32, height: u32, dir: &Path) -> Result<String> {
    let mut hash = Sha256::new();
    hash.update(width.to_le_bytes());
    hash.update(height.to_le_bytes());
    hash.update(rgba);
    let name: String = hash
        .finalize()
        .iter()
        .take(16)
        .map(|b| format!("{b:02x}"))
        .collect();
    let path = dir.join(format!("{name}.png"));
    if !path.exists() {
        let info = ImageInfo::new(
            (width as i32, height as i32),
            ColorType::RGBA8888,
            AlphaType::Unpremul,
            None,
        );
        let image = images::raster_from_data(&info, Data::new_copy(rgba), width as usize * 4)
            .ok_or_else(|| failed("renderSkia: the picture could not be wrapped"))?;
        let mut options = png_encoder::Options::default();
        options.z_lib_level = 1;
        options.filter_flags = png_encoder::FilterFlag::NONE;
        let png = png_encoder::encode_image(None, &image, &options)
            .ok_or_else(|| failed("renderSkia: the picture could not be encoded"))?;
        fs::create_dir_all(dir).map_err(|e| failed(format!("{}: {e}", dir.display())))?;
        // Written under another name and renamed, so that a render running in parallel never reads half a file.
        // Render workers are threads of one process and draw the same first frame, so the name is each write's own.
        let partial = dir.join(format!(
            "{name}.{}.{}.part",
            std::process::id(),
            WRITES.fetch_add(1, Ordering::Relaxed)
        ));
        fs::write(&partial, png.as_bytes())
            .map_err(|e| failed(format!("{}: {e}", partial.display())))?;
        if let Err(e) = fs::rename(&partial, &path) {
            // Windows refuses to replace a file another writer has open; that writer's file has the same pixels.
            let _ = fs::remove_file(&partial);
            if !path.exists() {
                return Err(failed(format!("{}: {e}", path.display())));
            }
        }
        prune(dir);
    }
    Ok(path.to_string_lossy().into_owned())
}

/// The pictures kept: a frame's file is read once, when its scene loads, so only the newest are worth keeping. Past
/// `KEEP_MAX` files the oldest are removed down to `KEEP_MIN`; the one just written is the newest and stays.
const KEEP_MAX: usize = 600;
const KEEP_MIN: usize = 400;

fn prune(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let files: Vec<_> = entries
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "png"))
        .collect();
    if files.len() <= KEEP_MAX {
        return;
    }
    let mut dated: Vec<_> = files
        .iter()
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    dated.sort();
    for (_, path) in dated.iter().take(dated.len().saturating_sub(KEEP_MIN)) {
        let _ = fs::remove_file(path);
    }
}

/// What `Skia.RuntimeEffect.Make` tells a project about SkSL: `{ uniforms: [[name, floats]], children: [name] }`, or an
/// error with Skia's message.
#[napi]
pub fn compile_effect(sksl: String) -> Result<String> {
    let info = kinetograph_skia::compile_effect(&sksl).map_err(failed)?;
    Ok(json!({ "uniforms": info.uniforms, "children": info.children }).to_string())
}

/// `{ font: { file, size }, text, baseDir }` in; `{ width, bounds, metrics, glyphIds, glyphWidths }` out.
#[napi]
pub fn measure_text(request_json: String) -> Result<String> {
    let request = parse(&request_json, "measureText")?;
    let base = PathBuf::from(request["baseDir"].as_str().unwrap_or_default());
    let text = request["text"].as_str().unwrap_or_default();
    let measured = ASSETS
        .with(|assets| {
            kinetograph_skia::measure_text(&mut assets.borrow_mut(), &base, &request["font"], text)
        })
        .map_err(|e: SkiaError| failed(e))?;
    Ok(json!({
        "width": measured.width,
        "bounds": measured.bounds,
        "metrics": { "ascent": measured.metrics.ascent, "descent": measured.metrics.descent, "leading": measured.metrics.leading },
        "glyphIds": measured.glyph_ids,
        "glyphWidths": measured.glyph_widths,
    })
    .to_string())
}

/// `{ call, path, ... }` in (see `paths.rs`); `{ d, fillType, bounds }` out.
#[napi]
pub fn path_call(request_json: String) -> Result<String> {
    let request = parse(&request_json, "pathCall")?;
    Ok(kinetograph_skia::path_call(&request)
        .map_err(failed)?
        .to_string())
}

/// `{ src, baseDir }` in; the picture's `{ width, height }` out (what `useImage` reports).
#[napi]
pub fn image_size(request_json: String) -> Result<String> {
    let request = parse(&request_json, "imageSize")?;
    let base = PathBuf::from(request["baseDir"].as_str().unwrap_or_default());
    let src = request["src"]
        .as_str()
        .ok_or_else(|| failed("imageSize: src is required"))?;
    let image = ASSETS
        .with(|assets| assets.borrow_mut().image(&base.join(src)))
        .map_err(failed)?;
    Ok(json!({ "width": image.width(), "height": image.height() }).to_string())
}

/// Keeps `bytes` (an encoded picture, a font, raw pixels) and answers the name a tree uses for them: content-addressed,
/// so the same bytes always get the same name.
#[napi]
pub fn put_data(bytes: napi::bindgen_prelude::Buffer) -> String {
    ASSETS.with(|assets| assets.borrow_mut().put_data(&bytes))
}

/// Keeps a picture's bytes for the frame being drawn (a video's, `useVideo`): only the last few are kept, so a long
/// video does not fill memory.
#[napi]
pub fn put_frame_data(bytes: napi::bindgen_prelude::Buffer) -> String {
    ASSETS.with(|assets| assets.borrow_mut().put_frame_data(&bytes))
}

/// `{ dataBytes, data, frames }`: what the addon keeps of what was put in it.
#[napi]
pub fn skia_kept() -> String {
    let (bytes, pieces, frames) = ASSETS.with(|assets| assets.borrow().kept());
    json!({ "dataBytes": bytes, "data": pieces, "frames": frames }).to_string()
}

/// `{ paragraph, width, ranges?, points? }` in; what `SkParagraph` answers after `layout(width)` out: `height`,
/// `maxWidth`, `longestLine`, the intrinsic widths, the baselines, `didExceedMaxLines`, `lines` (the line metrics),
/// `ranges` (the boxes of each `[start, end]`) and `points` (the glyph position at each `{ x, y }`).
#[napi]
pub fn measure_paragraph(request_json: String) -> Result<String> {
    let request = parse(&request_json, "measureParagraph")?;
    let base = PathBuf::from(request["baseDir"].as_str().unwrap_or_default());
    let measured = ASSETS
        .with(|assets| {
            kinetograph_skia::measure_paragraph(&mut assets.borrow_mut(), &base, &request)
        })
        .map_err(failed)?;
    Ok(measured.to_string())
}

/// `{ image, baseDir, call }` in; for `call` `size`, the picture's `{ width, height }`, and for `frames`, an animated
/// picture's `{ count, durations }` out.
#[napi]
pub fn image_call(request_json: String) -> Result<String> {
    let request = parse(&request_json, "imageCall")?;
    let base = PathBuf::from(request["baseDir"].as_str().unwrap_or_default());
    ASSETS
        .with(|assets| kinetograph_skia::image_call(&mut assets.borrow_mut(), base, &request))
        .map(|v| v.to_string())
        .map_err(failed)
}

/// `{ image, baseDir, format }` in; the picture's bytes out: `rgba` (straight alpha, row after row) or `png`.
#[napi]
pub fn image_bytes(request_json: String) -> Result<napi::bindgen_prelude::Buffer> {
    let request = parse(&request_json, "imageBytes")?;
    let base = PathBuf::from(request["baseDir"].as_str().unwrap_or_default());
    ASSETS
        .with(|assets| kinetograph_skia::image_bytes(&mut assets.borrow_mut(), base, &request))
        .map(Into::into)
        .map_err(failed)
}

/// `{ svg }` in; the SVG's own `{ width, height }` out (what `Skia.SVG.MakeFromString(...).width()` reports), or an
/// error when it does not parse.
#[napi]
pub fn svg_size(request_json: String) -> Result<String> {
    let request = parse(&request_json, "svgSize")?;
    let svg = request["svg"]
        .as_str()
        .ok_or_else(|| failed("svgSize: svg is required"))?;
    let (width, height) = kinetograph_skia::svg_size(svg).map_err(failed)?;
    Ok(json!({ "width": width, "height": height }).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    /// Render workers are threads of one process, and each draws the same first frame at the same moment.
    #[test]
    fn threads_writing_the_same_picture_all_succeed() {
        let dir = std::env::temp_dir().join(format!("kg-skia-node-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        const THREADS: usize = 8;
        for round in 0..200u32 {
            // A new picture each round, so every round starts with no file.
            let rgba: Vec<u8> = (0..64 * 64 * 4).map(|i| (i as u32 ^ round) as u8).collect();
            let barrier = Arc::new(Barrier::new(THREADS));
            let writers: Vec<_> = (0..THREADS)
                .map(|_| {
                    let (dir, rgba, barrier) = (dir.clone(), rgba.clone(), barrier.clone());
                    std::thread::spawn(move || {
                        barrier.wait();
                        write_png(&rgba, 64, 64, &dir).map_err(|e| e.to_string())
                    })
                })
                .collect();
            for writer in writers {
                let path = writer.join().unwrap().expect("every writer has the picture");
                assert!(fs::read(path).unwrap().starts_with(b"\x89PNG"));
            }
        }
        let left: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x == "part"))
            .collect();
        assert!(left.is_empty(), "temporary files left: {left:?}");
        let _ = fs::remove_dir_all(&dir);
    }
}
