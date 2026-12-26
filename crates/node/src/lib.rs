//! The Node-API addon (`@kinetographdev/native`): the Rust core as a Node
//! module. Scenes cross as JSON strings and pixels stay in Rust. The JS API
//! is specified in `packages/cli/skills/kinetograph-markup/references/AUTHORING.md` §3.
//!
//! The functions that need no GPU (`validateScene`, `inspect`, `layoutText`,
//! `parseRange`, `probeMedia`, `probeStreams`, `scanStreams`, `decodeAudio`, `modelUnsupported`, `riveFrame`, `riveInfo`, `track`,
//! `mattingSupport`, `matteVideo`, `version`) never open a device; `new Renderer()` does, once, and every scene given to it afterwards reuses that
//! setup.
//!
//! Every call is synchronous and runs on the JS thread. A thrown error is an
//! `Error` whose `code` is one of `error::Code`.

mod bench;
mod canvas;
#[cfg(windows)]
mod crash_report;
mod dom;
mod dom_verify;
mod error;
mod layout;
mod matte;
mod media;
mod preview;
mod rive;
mod stored;
pub mod streams;
pub mod track;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use kinetograph_cli::encode::{AudioPcm as Pcm, Codec, Pix, Settings};
use kinetograph_cli::hdr::Hdr;
use kinetograph_cli::render::{
    SceneRequest, VideoWriter as Writer, parse_range as parse_frame_range, render_scene,
};
use kinetograph_core::scene3d::model::Model;
use kinetograph_core::{Error as CoreError, Scene};
use napi::bindgen_prelude::{Buffer, Float32Array};
use napi_derive::napi;
use serde_json::Value;

use crate::error::{Code, Result, count, error, from_core, from_render, invalid};

/// The version of the addon, which is the workspace version.
#[napi]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Windows: reports a fatal exception (where, in which module, the stack) on stderr when `KINETOGRAPH_CRASH_REPORT` is
/// set, as the addon loads (`crash_report.rs`).
#[cfg(windows)]
#[napi_derive::module_init]
fn install_crash_report() {
    crash_report::install_if_asked();
}

/// `baseDir`, or the current directory.
fn resolve_base(base_dir: Option<String>) -> PathBuf {
    match base_dir {
        Some(dir) => PathBuf::from(dir),
        None => std::env::current_dir().unwrap_or_default(),
    }
}

fn parse_scene(scene_json: &str, base_dir: &Path) -> Result<Scene> {
    Scene::from_json(scene_json, base_dir.to_path_buf()).map_err(from_core)
}

/// `parse_scene` for what draws frames in the order the host made them (the starter and pusher threads, `still`, `preview` and `rgba`): the
/// pictures stored from before the ones the scene names are let go (`kinetograph_core::stored_pixels`), so that a sequence of stills holds
/// one picture per canvas, not one per frame.
fn parse_frame_scene(scene_json: &str, base_dir: &Path) -> Result<Scene> {
    kinetograph_core::stored_pixels::begin_scene();
    let scene = parse_scene(scene_json, base_dir);
    kinetograph_core::stored_pixels::end_scene();
    scene
}

// ---- CPU only ----

#[napi(object)]
pub struct SceneInfo {
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub duration_in_frames: u32,
    pub margin: u32,
}

/// Parses and validates scene JSON; asset paths resolve against `baseDir`
/// (default: the current directory).
///
/// Beyond what loading a scene checks, the files it names (fonts, images,
/// tables, Lottie files) are checked to exist, without reading them.
#[napi]
pub fn validate_scene(scene_json: String, base_dir: Option<String>) -> Result<SceneInfo> {
    let base = resolve_base(base_dir);
    let scene = parse_scene(&scene_json, &base)?;
    check_files(&scene_json, &base)?;
    Ok(SceneInfo {
        width: scene.width,
        height: scene.height,
        fps: scene.fps,
        duration_in_frames: scene.duration_in_frames,
        margin: scene.margin(),
    })
}

/// The JSON path of each key in a scene file that the format does not read
/// (`layers[0].opacty`): serde skips such a key, so it is said here instead.
#[napi]
pub fn scene_unknown_keys(scene_json: String) -> Vec<String> {
    kinetograph_core::scene_keys::unknown_keys(&scene_json)
}

/// Fails with `IO` for the first file the scene names that is not there. It
/// reads the JSON rather than the loaded scene, so a file-valued field a
/// later phase adds (any layer's `src`) is covered without a change here.
fn check_files(scene_json: &str, base: &Path) -> Result<()> {
    let doc: Value = serde_json::from_str(scene_json)
        .map_err(|e| error(Code::SceneInvalid, format!("invalid scene: {e}")))?;
    let mut files = Vec::new();
    if let Some(fonts) = doc.get("fonts").and_then(Value::as_object) {
        files.extend(fonts.values().filter_map(Value::as_str));
    }
    fn layers<'a>(list: &'a Value, files: &mut Vec<&'a str>) {
        for layer in list.as_array().into_iter().flatten() {
            if let Some(src) = layer.get("src").and_then(Value::as_str) {
                files.push(src);
            }
            for effect in layer
                .get("effects")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                if let Some(src) = effect.get("src").and_then(Value::as_str) {
                    files.push(src);
                }
            }
            if let Some(children) = layer.get("children") {
                layers(children, files);
            }
            if let Some(frames) = layer.get("motionBlur").and_then(|m| m.get("frames")) {
                layers(frames, files);
            }
        }
    }
    if let Some(list) = doc.get("layers") {
        layers(list, &mut files);
    }
    // A `data:` URL is the picture itself (an SVG `<image>` of the DOM painter's), not a file.
    for file in files.into_iter().filter(|f| !f.starts_with("data:")) {
        let path = base.join(file);
        if let Err(source) = std::fs::metadata(&path) {
            return Err(from_core(CoreError::Io { path, source }));
        }
    }
    Ok(())
}

/// The scene resolved at `frame`, as an `InspectResult` JSON string.
#[napi]
pub fn inspect(scene_json: String, frame: f64, base_dir: Option<String>) -> Result<String> {
    let frame = count("frame", frame)?;
    let scene = parse_scene(&scene_json, &resolve_base(base_dir))?;
    let result = kinetograph_core::inspect::inspect(&scene, frame).map_err(from_core)?;
    serde_json::to_string(&result).map_err(|e| error(Code::Render, format!("inspect: {e}")))
}

#[napi(object)]
pub struct TextLayoutRequest {
    pub text: String,
    pub font: String,
    pub size: f64,
    pub line_height: Option<f64>,
    pub max_width: Option<f64>,
    /// `left`, `center` or `right`.
    pub align: Option<String>,
    /// Family key -> font file, as a scene's `fonts`.
    pub fonts: std::collections::HashMap<String, String>,
    pub base_dir: Option<String>,
}

#[napi(object)]
pub struct TextLine {
    pub top: f64,
    pub bottom: f64,
    pub baseline: f64,
    /// Code point indices of the line's first character and one past its last.
    pub start: u32,
    pub end: u32,
}

#[napi(object)]
pub struct TextGlyph {
    /// Index of the glyph's first code point in the text (`chars` index).
    pub char_index: u32,
    pub line: u32,
    /// The glyph origin's x and its baseline, in text-box pixels.
    pub x: f64,
    pub y: f64,
    pub advance: f64,
}

#[napi(object)]
pub struct TextLayout {
    pub width: f64,
    pub height: f64,
    pub lines: Vec<TextLine>,
    pub glyphs: Vec<TextGlyph>,
}

/// Shapes text with the renderer's text engine. Engines are cached per
/// `fonts` map.
#[napi]
pub fn layout_text(request: TextLayoutRequest) -> Result<TextLayout> {
    layout::layout_text(&request)
}

/// `"10..40"` or `"10..=40"` -> `[first, last]`, inclusive.
#[napi]
pub fn parse_range(range: String, duration_in_frames: f64) -> Result<Vec<u32>> {
    let duration = count("durationInFrames", duration_in_frames)?;
    let (first, last) = parse_frame_range(&range, duration).map_err(invalid)?;
    Ok(vec![first, last])
}

/// What `probeMedia` reads from a video's or GIF's header (packages/cli/skills/kinetograph-markup/references/AUTHORING.md §11.2).
#[napi(object)]
pub struct MediaInfo {
    /// `video` or `gif`.
    pub kind: String,
    pub width: u32,
    pub height: u32,
    pub duration_in_seconds: f64,
    /// A video stream's average frame rate; `null` for a GIF.
    pub fps: Option<f64>,
    /// The container's picture count, if it has one; a GIF's picture count.
    pub frames: Option<u32>,
    pub has_audio: bool,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
}

/// Reads a video's or GIF's header, without decoding a picture.
#[napi]
pub fn probe_media(path: String, base_dir: Option<String>) -> Result<MediaInfo> {
    media::probe_media(&resolve_base(base_dir).join(path))
}

/// The first audio stream of a file, decoded and resampled to `sampleRate`;
/// `null` when the file has none.
#[napi]
pub fn decode_audio(
    path: String,
    sample_rate: f64,
    base_dir: Option<String>,
) -> Result<Option<AudioPcm>> {
    let sample_rate = count("sampleRate", sample_rate)?;
    media::decode_audio(&resolve_base(base_dir).join(path), sample_rate)
}

/// A glTF feature a model file uses that the 3D layer does not read.
#[napi(object)]
pub struct ModelUnsupported {
    pub feature: String,
    pub reason: String,
}

/// Reads a glTF or GLB model and lists what it uses that the 3D layer does not
/// read (packages/cli/skills/kinetograph-markup/references/SCENE.md, "scene3d"); a file that cannot be read is an error.
#[napi]
pub fn model_unsupported(src: String, base_dir: Option<String>) -> Result<Vec<ModelUnsupported>> {
    // Only the glTF's JSON and buffers are read: the pictures are not decoded.
    let unsupported =
        Model::unsupported_features(&resolve_base(base_dir), &src).map_err(from_core)?;
    Ok(unsupported
        .into_iter()
        .map(|u| ModelUnsupported {
            feature: u.feature,
            reason: u.reason,
        })
        .collect())
}

/// CSS block and flex layout of one DOM island: a
/// `DomLayoutRequest` as JSON in, a `DomLayoutBox` as JSON out.
#[napi]
pub fn layout_dom(request_json: String) -> Result<String> {
    dom::layout_dom(&request_json)
}

/// One DOM island at one frame (packages/cli/skills/kinetograph-markup/references/ENGINE.md §2): an `IslandRequest` as
/// JSON in, an `IslandOutput` (`layers`, `unsupported`, `camera`) as JSON out.
/// Styled and laid out by Stylo, taffy and Parley through Blitz's DOM, then
/// painted as scene layers. CPU only.
///
/// `pass` numbers the renders of one frame (its motion-blur samples included); `base` is the pass of the layers of
/// this island the caller kept from an earlier render. When the addon kept the same ones, the layers come back as
/// changes from them and the output says `"delta": base`.
///
/// With `probes` (host-tree paths), the output's `probes` has, for each, the size `getBoundingClientRect` gives and the
/// computed `overflow-x` and `overflow-y` of the element, from the layout the render draws.
#[napi]
pub fn render_dom_island(
    request_json: String,
    pass: Option<u32>,
    base: Option<u32>,
    probes: Option<Vec<String>>,
) -> Result<String> {
    dom::render_dom_island(
        &request_json,
        pass.map(u64::from),
        base.map(u64::from),
        probes.unwrap_or_default(),
    )
}

/// `renderDomIsland` without waiting: queues the render on the calling
/// thread's island thread, after the renders queued before it, and returns a
/// ticket for `finishDomIsland`, which gives its output once it is done.
#[napi]
pub fn start_dom_island(request_json: String, pass: Option<u32>, base: Option<u32>) -> Result<u32> {
    dom::start_island(&request_json, pass.map(u64::from), base.map(u64::from))
}

/// The output of a render `startDomIsland` queued, waiting for it if it is not
/// done yet.
#[napi]
pub fn finish_dom_island(ticket: u32) -> Result<String> {
    dom::finish_island(ticket)
}

/// The boxes of every element of a DOM island (packages/cli/skills/kinetograph-markup/references/ENGINE.md §2): an
/// `IslandRequest` as JSON in, `{ [path]: { x, y, width, height, rect, client,
/// scroll } }` as JSON out. `x`..`height` are the border box where layout put
/// it, `rect` the transformed bounding box `getBoundingClientRect` gives.
///
/// `pass` is the frame's pass (`renderDomIsland`), when the scripts of the frame being drawn read it: the boxes are
/// those of the document the frame's render then draws. With `paths`, only the boxes of those elements are given (a
/// path the island does not have is left out).
#[napi]
pub fn dom_layout_boxes(
    request_json: String,
    pass: Option<u32>,
    paths: Option<Vec<String>>,
) -> Result<String> {
    dom::dom_layout_boxes(&request_json, pass.map(u64::from), paths)
}

/// The version of the island edits `domLayoutBoxes` and `domComputedStyle` take in place of a request (1): a request
/// numbered by the caller as `{"stamp":N,"request":REQUEST}`, then the changes since a numbered state as
/// `{"stamp":M,"base":N,"path","time","set":[{"path","attrs"?,"style"?,"texts"?:[[index,text]]}]}`
/// (packages/cli/skills/kinetograph-markup/references/ENGINE.md §2). Edits to a state the addon no longer holds fail with
/// `STALE_BASE`, and the caller sends the whole request.
#[napi]
pub fn dom_island_edits() -> u32 {
    1
}

/// `getComputedStyle` of the element at `path` in a DOM island: the resolved
/// value of each property (CSS or camelCase names), `""` for an unknown one. `pass` as for `domLayoutBoxes`.
#[napi]
pub fn dom_computed_style(
    request_json: String,
    path: String,
    properties: Vec<String>,
    pass: Option<u32>,
) -> Result<Vec<String>> {
    dom::dom_computed_style(&request_json, &path, &properties, pass.map(u64::from))
}

/// A Rive file (`.riv`) played to a time, as the commands of a canvas layer
/// (packages/cli/skills/kinetograph-markup/references/AUTHORING.md §7.6): `{ src, baseDir, artboard, animation, stateMachine,
/// inputs, assets, time, width, height, fit, alignment }` as JSON in, the commands as a JSON
/// array out. `inputs` are `[{ time, name, value }]` set as the state machine plays; `assets` are the bytes (base64)
/// of assets outside the file, by file name. CPU only; the file is read once.
#[napi]
pub fn rive_frame(request_json: String) -> Result<String> {
    rive::rive_frame(&request_json)
}

/// `{ src, baseDir, assets }` in; the file's artboards (with their animations, state machines and inputs) and assets
/// (in the file, given, or missing) out, as JSON.
#[napi]
pub fn rive_info(request_json: String) -> Result<String> {
    rive::rive_info(&request_json)
}

// ---- GPU ----

/// A Canvas 2D context's commands drawn on a transparent canvas (packages/cli/skills/kinetograph-markup/references/SCENE.md,
/// "canvas"): `{ width, height, commands, fonts, baseDir, format }` as JSON in,
/// straight-alpha RGBA (`format: "rgba"`, the default) or a PNG out. For
/// `getImageData` and `toDataURL`; opens the GPU for each call.
#[napi]
pub fn render_canvas(request_json: String) -> Result<Buffer> {
    canvas::render_canvas(&request_json)
}

/// Keeps the read-back of a GPU canvas as bytes, not text: `bytes` (rows of `rowBytes`, RGBA8 or, with `bgra`, BGRA8) as version `version`
/// of the canvas `key`, with `alpha` `opaque`, `premultiplied` or `straight`. A canvas layer's commands name it as the source
/// `{ "kind": "stored", "key", "version" }` and the painter takes the bytes as they are. Returns false, keeping nothing, when the
/// newest version of `key` is the same picture: the caller keeps using that version.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn put_canvas_pixels(
    key: String,
    version: f64,
    width: u32,
    height: u32,
    row_bytes: u32,
    bgra: bool,
    alpha: String,
    bytes: Buffer,
) -> Result<bool> {
    stored::put(&key, version, width, height, row_bytes, bgra, &alpha, &bytes)
}

/// The rows of version `version` of the canvas `key` as `putCanvasPixels` was given them, or `null` when that version is gone.
#[napi]
pub fn get_canvas_pixels(key: String, version: f64) -> Option<Buffer> {
    stored::pixels(&key, version)
}

/// Forgets every version of the canvas `key` that `putCanvasPixels` kept.
#[napi]
pub fn release_canvas_pixels(key: String) {
    stored::release(&key);
}

/// The pixels of part of a canvas that holds one decoded picture, read on the CPU
/// (packages/cli/skills/kinetograph-markup/references/SCENE.md, "canvas"): `{ width, height, commands, baseDir, rect: { x, y,
/// width, height } }` as JSON in; straight-alpha RGBA of `rect` out when the commands are one plain `drawImage` of a
/// picture file or a video frame, `null` when only `renderCanvas` can draw them. Does not open the GPU.
#[napi]
pub fn read_canvas_picture(request_json: String) -> Result<Option<Buffer>> {
    canvas::read_canvas_picture(&request_json)
}

/// The compressed texture extensions (`WEBGL_compressed_texture_s3tc`, ...) the ANGLE WebGL replay takes on this machine; empty
/// unless ANGLE is the WebGL replay. The recorder advertises only these, so a page falls back by itself for the rest.
#[napi]
pub fn webgl_compressed_formats() -> Vec<String> {
    kinetograph_core::webgl_compressed_formats()
        .into_iter()
        .map(String::from)
        .collect()
}

#[napi(object)]
pub struct WebglBackend {
    pub backend: String,
    pub device: Option<String>,
    pub why: String,
}

/// What WebGL has here: `angle` with the ANGLE device (`Metal`, `Vulkan`, `D3D11`, `SwiftShader`) and why, or `none` with what
/// failed when ANGLE cannot start (a page's WebGL is then an error). Loads and starts ANGLE (once per process).
#[napi]
pub fn webgl_backend() -> WebglBackend {
    let (backend, device, why) = kinetograph_core::webgl_backend();
    WebglBackend {
        backend: backend.into(),
        device: device.map(String::from),
        why,
    }
}

/// Destroys the ANGLE contexts this thread drew WebGL with. A worker thread that rendered calls it before it ends: left to
/// the thread's end, they are destroyed under Windows' loader lock, where a call into ANGLE can wait forever.
#[napi]
pub fn webgl_release_thread() {
    kinetograph_core::webgl_release_thread();
}

#[napi(object)]
pub struct RendererOptions {
    /// Default true.
    pub layer_cache: Option<bool>,
}

#[napi(object)]
#[derive(Clone, Copy)]
pub struct Stats {
    pub mean: f64,
    pub min: f64,
    pub max: f64,
}

#[napi(object)]
pub struct BenchStages {
    /// Parsing and validating the JSON and swapping it into the renderer.
    pub handoff: Stats,
    pub resolve: Stats,
    pub raster: Stats,
    pub composite: Stats,
    pub readback: Stats,
    pub total: Stats,
}

#[napi(object)]
pub struct BenchFrame {
    pub frame: u32,
    pub total_ms: f64,
    pub layers_reused: u32,
    pub layers_drawn: u32,
}

#[napi(object)]
pub struct BenchResult {
    pub frame: Option<u32>,
    pub runs: u32,
    pub stages: BenchStages,
    pub frames: Option<Vec<BenchFrame>>,
}

#[napi(object)]
pub struct BenchOptions {
    pub frame: Option<f64>,
    pub runs: Option<f64>,
    pub range: Option<String>,
}

#[napi(object)]
pub struct AudioPcm {
    pub sample_rate: u32,
    /// One array per channel, equal lengths, samples in -1..1.
    pub channels: Vec<Float32Array>,
}

/// `render`'s export options (packages/cli/skills/kinetograph-markup/references/AUTHORING.md §9); everything left out takes its default.
#[napi(object)]
pub struct ExportOptions {
    /// `h264` (default; `vp9` for `.webm` and `gif` for `.gif` paths), `h265`, `prores`, `vp9` or `gif`.
    pub codec: Option<String>,
    /// An ffmpeg encoder name.
    pub encoder: Option<String>,
    /// Constant quality, lower is better. Not with `videoBitrate`.
    pub crf: Option<f64>,
    /// libx264's and libx265's preset: `ultrafast` to `placebo` (default `veryfast`).
    pub x264_preset: Option<String>,
    /// Bits per second.
    pub video_bitrate: Option<f64>,
    /// `yuv420p`, `yuv422p`, `yuv444p`, `yuv420p10le`, `yuv422p10le`, `yuv444p10le`, or with alpha `yuva444p10le` (ProRes 4444) or `yuva420p` (VP9).
    pub pixel_format: Option<String>,
    /// `proxy`, `light`, `standard`, `hq`, `4444` or `4444-xq`.
    pub prores_profile: Option<String>,
    /// `aac`, `opus` or `pcm`.
    pub audio_codec: Option<String>,
    /// Bits per second.
    pub audio_bitrate: Option<f64>,
    /// GIF only: the frames given are every nth of the composition's, and play at the frame rate over n.
    pub every_nth_frame: Option<f64>,
    /// `pq` or `hlg`: write an HDR file (BT.2020, 10-bit; `h265`, `prores` or `vp9`) with that transfer curve.
    pub hdr: Option<String>,
    /// With `hdr`: the light of the picture's white in nits (default 203; 1 to 10000 for `pq`, 1 to 1000 for `hlg`).
    pub hdr_white: Option<f64>,
}

/// What `resolveExport` decided.
#[napi(object)]
pub struct ExportPlan {
    pub codec: String,
    pub encoder: String,
    /// The container: `mp4`, `mov`, `webm` or `gif`.
    pub container: String,
    /// The pixel format of the file.
    pub pixel_format: String,
    /// The format `rgbaToYuv` has to convert to for this encoder (it differs from `pixelFormat` for hardware ProRes).
    pub convert_format: String,
    /// `aac`, `opus` or `pcm`; absent for a GIF.
    pub audio_codec: Option<String>,
    /// `pq` or `hlg` for an HDR file; absent for SDR. `rgbaToYuv` takes it, with `hdrWhite`.
    pub hdr: Option<String>,
    /// The light of the picture's white in nits, for an HDR file.
    pub hdr_white: Option<f64>,
}

#[napi(object)]
pub struct VideoOptions {
    pub width: f64,
    pub height: f64,
    pub fps: f64,
    pub encoder: Option<String>,
    pub export: Option<ExportOptions>,
}

#[napi(object)]
pub struct RenderOptions {
    pub range: Option<String>,
    pub encoder: Option<String>,
    pub export: Option<ExportOptions>,
    pub audio: Option<AudioPcm>,
    pub base_dir: Option<String>,
}

#[napi(object)]
pub struct RenderSummary {
    pub output: String,
    pub encoder: String,
    pub codec: String,
    pub pixel_format: String,
    /// `pq` or `hlg` for an HDR file; absent for SDR.
    pub hdr: Option<String>,
    /// The light of the picture's white in nits, for an HDR file.
    pub hdr_white: Option<f64>,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub frames: u32,
    pub first: u32,
    pub last: u32,
    pub ms: f64,
    pub ms_per_frame: f64,
    pub audio: bool,
    /// Frames not drawn because they were the same as the frame before
    /// (`KINETOGRAPH_NO_REUSE=1` turns that off).
    pub repeated: u32,
}

#[napi(object)]
pub struct RgbaFrame {
    pub width: u32,
    pub height: u32,
    /// Straight-alpha sRGB RGBA8, `width * height * 4` bytes.
    pub data: Buffer,
    /// `finishFrame`: the frame was not drawn because it is the same as the
    /// frame started before it, so `data` is that frame's.
    pub repeated: bool,
}

#[napi(object)]
#[derive(Default)]
pub struct PreviewOptions {
    /// 0 < scale <= 1, default 1.
    pub scale: Option<f64>,
    /// `jpeg` (default) or `png`.
    pub format: Option<String>,
    /// JPEG quality 1..=100, default 80.
    pub quality: Option<f64>,
}

#[napi(object)]
pub struct PreviewImage {
    pub width: u32,
    pub height: u32,
    /// `image/jpeg` or `image/png`.
    pub mime: String,
    pub data: Buffer,
}

impl From<kinetograph_cli::render::RenderSummary> for RenderSummary {
    fn from(s: kinetograph_cli::render::RenderSummary) -> Self {
        RenderSummary {
            output: s.output.to_string_lossy().into_owned(),
            encoder: s.encoder,
            codec: s.codec.to_string(),
            pixel_format: s.pixel_format.to_string(),
            hdr: s.hdr.map(|h| h.curve.name().to_string()),
            hdr_white: s.hdr.map(|h| h.white),
            width: s.width,
            height: s.height,
            fps: s.fps,
            frames: s.frames,
            first: s.first,
            last: s.last,
            ms: s.ms,
            ms_per_frame: s.ms_per_frame,
            audio: s.audio,
            repeated: s.repeated,
        }
    }
}

/// The channels of `audio` as slices, for the encoder.
fn channels(audio: &AudioPcm) -> Vec<&[f32]> {
    audio.channels.iter().map(|c| &**c).collect()
}

/// Tells the encoder where the separate GPL `ffmpeg` program is (the platform package's `bin/ffmpeg`), which has the
/// encoders the linked LGPL ffmpeg lacks (libx264, libx265). `KINETOGRAPH_FFMPEG` takes precedence. `null` forgets it.
#[napi]
pub fn set_ffmpeg_path(path: Option<String>) {
    kinetograph_cli::external::set_path(
        path.filter(|p| !p.is_empty()).map(std::path::PathBuf::from),
    );
}

/// The planes (Y, U, V for `yuv420p`, the default; rows packed) the encoder
/// would make of a straight-alpha RGBA8 frame, converted on the calling
/// thread. A render worker converts its own frames so that one encoder thread
/// only sends them (`VideoWriter.pushYuv`). `pixelFormat` is the plan's
/// `convertFormat` (`resolveExport`). For an HDR file, `hdr` and `hdrWhite`
/// are the plan's too, and the planes hold the picture as that HDR signal.
#[napi]
pub fn rgba_to_yuv(
    rgba: Buffer,
    width: f64,
    height: f64,
    pixel_format: Option<String>,
    hdr: Option<String>,
    hdr_white: Option<f64>,
) -> Result<Buffer> {
    let (width, height) = (count("width", width)?, count("height", height)?);
    let pix = match pixel_format {
        Some(name) => Pix::parse(&name).map_err(invalid)?,
        None => Pix::Yuv420p,
    };
    let hdr = match (hdr, hdr_white) {
        (Some(name), white) => Some(Hdr::parse(&name, white).map_err(invalid)?),
        (None, Some(_)) => return Err(invalid("hdrWhite needs hdr (pq or hlg)")),
        (None, None) => None,
    };
    kinetograph_cli::encode::rgba_to_planes_hdr(&rgba, width, height, pix, hdr)
        .map(Buffer::from)
        .map_err(invalid)
}

/// Stage times in ms since the last call, for profiling (off unless `KINETOGRAPH_PROFILE` is set, then empty): this
/// thread's stages, emptied by the call, and with `shared` also the encoder thread's totals so far.
#[napi]
pub fn take_profile(shared: Option<bool>) -> std::collections::HashMap<String, f64> {
    let mut out: std::collections::HashMap<String, f64> = kinetograph_core::profile::take_local()
        .into_iter()
        .map(|(k, v)| (k.to_string(), v))
        .collect();
    if shared == Some(true) {
        out.extend(
            kinetograph_core::profile::shared()
                .into_iter()
                .map(|(k, v)| (k.to_string(), v)),
        );
    }
    out
}

/// The settings of `options` (and the older `encoder`) as the encoder takes them.
fn settings_of(encoder: Option<String>, export: Option<ExportOptions>) -> Result<Settings> {
    let mut settings = Settings {
        encoder,
        ..Settings::default()
    };
    if let Some(e) = export {
        settings.codec = e
            .codec
            .as_deref()
            .map(Codec::parse)
            .transpose()
            .map_err(invalid)?;
        if e.encoder.is_some() {
            settings.encoder = e.encoder;
        }
        settings.crf = e.crf;
        settings.x264_preset = e.x264_preset;
        settings.video_bitrate = e
            .video_bitrate
            .map(|b| count("videoBitrate", b).map(|b| b as usize))
            .transpose()?;
        settings.pixel_format = e.pixel_format;
        settings.prores_profile = e.prores_profile;
        settings.audio_codec = e.audio_codec;
        settings.audio_bitrate = e
            .audio_bitrate
            .map(|b| count("audioBitrate", b).map(|b| b as usize))
            .transpose()?;
        settings.every_nth_frame = e
            .every_nth_frame
            .map(|n| count("everyNthFrame", n))
            .transpose()?;
        settings.hdr = e.hdr;
        settings.hdr_white = e.hdr_white;
    }
    Ok(settings)
}

/// Checks the export options against the output path and this machine's ffmpeg, and says what will be written:
/// the codec, the encoder, the container and the pixel format. Throws `INVALID_ARG` with what to change.
#[napi]
pub fn resolve_export(output: String, options: Option<ExportOptions>) -> Result<ExportPlan> {
    let settings = settings_of(None, options)?;
    let plan = kinetograph_cli::encode::resolve(
        &settings,
        Path::new(&output),
        cfg!(target_os = "macos"),
        kinetograph_cli::encode::has_encoder,
    )
    .map_err(invalid)?;
    Ok(ExportPlan {
        codec: plan.codec.name().to_string(),
        encoder: plan.encoder,
        container: plan.container.to_string(),
        pixel_format: plan.pix.file_name().to_string(),
        convert_format: plan.pix.name().to_string(),
        audio_codec: plan.audio_codec.map(|a| a.name().to_string()),
        hdr: plan.hdr.map(|h| h.curve.name().to_string()),
        hdr_white: plan.hdr.map(|h| h.white),
    })
}

/// A scene that opens the GPU and nothing else: `new Renderer()` has no scene
/// yet, and the renderer is made with one.
const EMPTY_SCENE: &str =
    r#"{ "width": 16, "height": 16, "fps": 30, "durationInFrames": 1, "layers": [] }"#;

/// What a `Renderer` and the `VideoWriter`s it makes share.
struct Shared {
    gpu: Mutex<kinetograph_core::Renderer>,
    /// A video is being written: the renderer is busy with its frames, which
    /// are collected one call late, so nothing else may draw until it ends.
    video_open: AtomicBool,
    /// What the frames drawn since `takeLeftOut` left out or approximated, by frame number. A frame drawn again
    /// replaces its entry, so this holds at most one per frame of the film.
    left_out: Mutex<std::collections::BTreeMap<u32, kinetograph_core::LeftOut>>,
}

impl Shared {
    /// Keeps what `gpu` says the frame it started last (`frame`) left out, for `takeLeftOut`.
    fn note_left_out(&self, frame: u32, gpu: &kinetograph_core::Renderer) {
        let left = gpu.left_out();
        let mut kept = self.left_out.lock().unwrap_or_else(|e| e.into_inner());
        if left.is_empty() {
            kept.remove(&frame);
        } else {
            kept.insert(frame, left.clone());
        }
    }

    fn lock(&self) -> MutexGuard<'_, kinetograph_core::Renderer> {
        self.gpu.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The renderer, for a call of the `Renderer` itself.
    fn idle(&self) -> Result<MutexGuard<'_, kinetograph_core::Renderer>> {
        if self.video_open.load(Ordering::SeqCst) {
            return Err(invalid(
                "a video is being written (beginVideo): finish or abort it first",
            ));
        }
        Ok(self.lock())
    }
}

/// What one frame's drawing left out or approximated (`Renderer.takeLeftOut`).
#[napi(object)]
pub struct FrameLeftOut {
    pub frame: u32,
    /// What was not drawn: "SVG picture text (left out: ...)", "video layer (decode failed)", ...
    pub unsupported: Vec<String>,
    /// What was drawn, another way than asked: "synthetic bold (Skia's own amount)", ...
    pub approximated: Vec<String>,
}

/// One GPU setup, reused for every scene and frame given to it.
#[napi]
pub struct Renderer {
    shared: Arc<Shared>,
    layer_cache: bool,
    /// Frames `startFrame` queued that `finishFrame` has not collected, oldest first: what each will send when the
    /// frame is started.
    started: std::collections::VecDeque<
        std::sync::mpsc::Receiver<Result<kinetograph_core::PendingFrame>>,
    >,
    /// The thread that starts frames (parses their scene, builds and submits their GPU work) while the caller
    /// goes on to the JS of the next one; started with the first frame.
    starter: Option<std::sync::mpsc::Sender<StartJob>>,
    /// Milliseconds `finishFrame` has waited for the GPU to finish frames, since `takeGpuWaitMs`.
    gpu_wait_ms: f64,
}

/// Whether `startFrame` waits for the frame to be started (`KINETOGRAPH_SYNC_START=1`).
fn sync_start() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| std::env::var_os("KINETOGRAPH_SYNC_START").is_some())
}

/// What the starter thread does, in the order it is given.
enum StartJob {
    Start {
        scene_json: String,
        frame: u32,
        base_dir: PathBuf,
        done: std::sync::mpsc::Sender<Result<kinetograph_core::PendingFrame>>,
        caller: String,
    },
    Forget,
}

/// Releases this thread's ANGLE contexts when dropped: when a worker thread's loop ends, or as a panic in a job unwinds
/// it. Not left to the thread's thread-local destructors (`webgl_release_thread`).
struct ReleaseWebgl;

impl Drop for ReleaseWebgl {
    fn drop(&mut self) {
        kinetograph_core::webgl_release_thread();
    }
}

/// The starter thread of a renderer: it ends when the renderer's sender is dropped.
fn spawn_starter(shared: Arc<Shared>) -> std::sync::mpsc::Sender<StartJob> {
    let (jobs, queue) = std::sync::mpsc::channel::<StartJob>();
    std::thread::Builder::new()
        .name("kinetograph-start".to_string())
        .spawn(move || {
            let _release = ReleaseWebgl;
            for job in queue {
                match job {
                    StartJob::Start {
                        scene_json,
                        frame,
                        base_dir,
                        done,
                        caller,
                    } => {
                        let started = (|| {
                            let timer = kinetograph_core::profile::start();
                            let scene = parse_frame_scene(&scene_json, &base_dir)?;
                            kinetograph_core::profile::add_since("parse", timer);
                            let mut gpu = shared.idle()?;
                            let timer = kinetograph_core::profile::start();
                            gpu.set_scene(scene).map_err(from_core)?;
                            kinetograph_core::profile::add_since("set_scene", timer);
                            let pending = gpu.start_frame(frame).map_err(from_core)?;
                            shared.note_left_out(frame, &gpu);
                            Ok(pending)
                        })();
                        kinetograph_core::profile::forward(&caller);
                        let _ = done.send(started);
                    }
                    StartJob::Forget => shared.lock().forget_frame(),
                }
            }
        })
        .expect("cannot start the frame starter thread");
    jobs
}

#[napi]
impl Renderer {
    /// Opens the GPU and builds the pipelines, once.
    #[napi(constructor)]
    pub fn new(options: Option<RendererOptions>) -> Result<Self> {
        let layer_cache = options.and_then(|o| o.layer_cache).unwrap_or(true);
        let scene = Scene::from_json(EMPTY_SCENE, PathBuf::new()).map_err(from_core)?;
        let mut gpu = kinetograph_core::Renderer::new(scene).map_err(from_core)?;
        gpu.set_layer_cache(layer_cache);
        // Frames one after the other, as the layer cache is for: one that is
        // the same as the last is not drawn again (`KINETOGRAPH_NO_REUSE=1`
        // turns that off).
        gpu.set_frame_reuse(layer_cache && kinetograph_core::reuse::allowed_by_env());
        Ok(Renderer {
            shared: Arc::new(Shared {
                gpu: Mutex::new(gpu),
                video_open: AtomicBool::new(false),
                left_out: Mutex::new(std::collections::BTreeMap::new()),
            }),
            layer_cache,
            started: std::collections::VecDeque::new(),
            starter: None,
            gpu_wait_ms: 0.0,
        })
    }

    /// Which renderer draws: "Skia GPU (Metal)", "Skia CPU (no GPU found)" or "Skia CPU (KINETOGRAPH_SKIA_CPU=1)".
    #[napi]
    pub fn backend(&self) -> Result<String> {
        Ok(self.shared.lock().backend_description())
    }

    /// Why Skia draws on the CPU when the GPU could not be used: the device, the driver and what it lacks. `null`
    /// when it draws on the GPU, or the CPU was chosen with KINETOGRAPH_SKIA_CPU=1.
    #[napi]
    pub fn backend_reason(&self) -> Result<Option<String>> {
        Ok(self.shared.lock().backend_fallback_reason())
    }

    /// One frame as a PNG.
    #[napi]
    pub fn still(
        &mut self,
        scene_json: String,
        frame: f64,
        base_dir: Option<String>,
    ) -> Result<Buffer> {
        let frame = count("frame", frame)?;
        let scene = parse_frame_scene(&scene_json, &resolve_base(base_dir))?;
        let mut gpu = self.shared.idle()?;
        gpu.set_scene(scene).map_err(from_core)?;
        let rendered = gpu.render_frame(frame).map_err(from_core)?;
        self.shared.note_left_out(frame, &gpu);
        let png = rendered.encode_png().map_err(from_core)?;
        Ok(Buffer::from(png))
    }

    /// One frame rendered at full size, box-filtered down to `scale` and
    /// encoded as JPEG or PNG, for the studio's preview.
    #[napi]
    pub fn preview(
        &mut self,
        scene_json: String,
        frame: f64,
        options: Option<PreviewOptions>,
        base_dir: Option<String>,
    ) -> Result<PreviewImage> {
        let frame = count("frame", frame)?;
        let options = options.unwrap_or_default();
        let scene = parse_frame_scene(&scene_json, &resolve_base(base_dir))?;
        let mut gpu = self.shared.idle()?;
        gpu.set_scene(scene).map_err(from_core)?;
        let rendered = gpu.render_frame(frame).map_err(from_core)?;
        self.shared.note_left_out(frame, &gpu);
        preview::preview(&rendered.rgba, rendered.width, rendered.height, &options)
    }

    /// One frame as straight-alpha sRGB RGBA8.
    #[napi]
    pub fn rgba(
        &mut self,
        scene_json: String,
        frame: f64,
        base_dir: Option<String>,
    ) -> Result<RgbaFrame> {
        let frame = count("frame", frame)?;
        let scene = parse_frame_scene(&scene_json, &resolve_base(base_dir))?;
        let mut gpu = self.shared.idle()?;
        gpu.set_scene(scene).map_err(from_core)?;
        let rendered = gpu.render_frame(frame).map_err(from_core)?;
        self.shared.note_left_out(frame, &gpu);
        Ok(RgbaFrame {
            width: rendered.width,
            height: rendered.height,
            data: Buffer::from(rendered.rgba),
            repeated: false,
        })
    }

    /// Starts drawing a frame without waiting for it: a thread of its own parses the scene and starts the GPU
    /// on it while the caller does other things (the JS of the next frame), and `finishFrame` collects the
    /// frames in the order they were started. A scene that cannot be drawn is reported by the `finishFrame` of
    /// its frame. Call `finishFrame` for the frame before starting the next, or the two wait for each other's
    /// use of the GPU renderer.
    #[napi]
    pub fn start_frame(
        &mut self,
        scene_json: String,
        frame: f64,
        base_dir: Option<String>,
    ) -> Result<()> {
        let frame = count("frame", frame)?;
        let base_dir = resolve_base(base_dir);
        let shared = self.shared.clone();
        let starter = self.starter.get_or_insert_with(|| spawn_starter(shared));
        let (done, result) = std::sync::mpsc::channel();
        starter
            .send(StartJob::Start {
                scene_json,
                frame,
                base_dir,
                done,
                caller: kinetograph_core::profile::caller(),
            })
            .map_err(|_| error(Code::Render, "the frame starter thread has stopped"))?;
        if sync_start() {
            // The frame is started before this call returns (`KINETOGRAPH_SYNC_START=1`, for comparing).
            let started = result
                .recv()
                .map_err(|_| error(Code::Render, "the frame starter thread has stopped"))?;
            let (done, ready) = std::sync::mpsc::channel();
            let _ = done.send(started);
            self.started.push_back(ready);
        } else {
            self.started.push_back(result);
        }
        Ok(())
    }

    /// The oldest frame `startFrame` began, as straight-alpha sRGB RGBA8.
    #[napi]
    pub fn finish_frame(&mut self) -> Result<RgbaFrame> {
        let result = self
            .started
            .pop_front()
            .ok_or_else(|| invalid("no frame was started (startFrame)"))?;
        let pending = result
            .recv()
            .map_err(|_| error(Code::Render, "the frame starter thread has stopped"))??;
        let mut gpu = self.shared.idle()?;
        let repeated = pending.is_repeat();
        let waited = std::time::Instant::now();
        let rendered = gpu.finish_frame(pending).map_err(from_core)?;
        self.gpu_wait_ms += waited.elapsed().as_secs_f64() * 1000.0;
        Ok(RgbaFrame {
            width: rendered.width,
            height: rendered.height,
            data: Buffer::from(rendered.rgba),
            repeated,
        })
    }

    /// The milliseconds `finishFrame` has waited for the GPU to finish frames and read them back since the last call,
    /// emptied: a render worker reports it, to say whether the workers are held up by the GPU they share. It only
    /// times the wait; it changes nothing drawn.
    #[napi]
    pub fn take_gpu_wait_ms(&mut self) -> f64 {
        std::mem::take(&mut self.gpu_wait_ms)
    }

    /// What the frames drawn since the last call left out or approximated, emptied: one entry for each frame
    /// that did, by frame number, whichever call drew it (`still`, `preview`, `rgba`, `startFrame`, a video's
    /// `pushFrame`). A frame's entry is there once the call that draws it has returned (`finishFrame` for
    /// `startFrame`; `finish` for the last frames `pushFrame` queued). A frame's own, whatever was drawn before.
    #[napi]
    pub fn take_left_out(&self) -> Vec<FrameLeftOut> {
        let kept = std::mem::take(&mut *self.shared.left_out.lock().unwrap_or_else(|e| e.into_inner()));
        kept.into_iter()
            .map(|(frame, left)| FrameLeftOut {
                frame,
                unsupported: left.unsupported.into_keys().collect(),
                approximated: left.approximated.into_keys().collect(),
            })
            .collect()
    }

    /// Makes the next frame `startFrame` begins be drawn, whatever the frame
    /// before it was: a frame is only taken from a frame started after this.
    /// A render worker calls it at the start of each run of frames.
    #[napi]
    pub fn forget_frame(&mut self) -> Result<()> {
        match &self.starter {
            // After the frames already queued, which it must not forget the other way round.
            Some(starter) => starter
                .send(StartJob::Forget)
                .map_err(|_| error(Code::Render, "the frame starter thread has stopped")),
            None => {
                self.shared.idle()?.forget_frame();
                Ok(())
            }
        }
    }

    /// With `on`, `finishFrame` returns the frames `startFrame` begins after this as yuv420p planes (Y, U, V, rows
    /// packed), converted on the GPU byte for byte as `rgbaToYuv(rgba, w, h, 'yuv420p')` converts their RGBA. The
    /// frames' sides must be even, as the encoder's are. Set it before starting frames, not between.
    #[napi]
    pub fn set_yuv420(&mut self, on: bool) -> Result<()> {
        self.shared.idle()?.set_yuv420(on);
        Ok(())
    }

    /// Times one frame or successive frames, as the Rust `bench`.
    #[napi]
    pub fn bench(
        &mut self,
        scene_json: String,
        options: BenchOptions,
        base_dir: Option<String>,
    ) -> Result<BenchResult> {
        let base = resolve_base(base_dir);
        let mut gpu = self.shared.idle()?;
        bench::bench(&mut gpu, &scene_json, &options, &base, self.layer_cache)
    }

    /// A whole JSON scene to a video, as the Rust `render`.
    #[napi]
    pub fn render(
        &mut self,
        scene_json: String,
        output: String,
        options: Option<RenderOptions>,
    ) -> Result<RenderSummary> {
        let (range, settings, audio, base) = match options {
            Some(o) => (
                o.range,
                settings_of(o.encoder, o.export)?,
                o.audio,
                resolve_base(o.base_dir),
            ),
            None => (None, Settings::default(), None, resolve_base(None)),
        };
        let scene = parse_scene(&scene_json, &base)?;
        let chans = audio.as_ref().map(channels);
        let request = SceneRequest {
            output: Path::new(&output),
            range: range.as_deref(),
            settings: &settings,
            audio: audio.as_ref().zip(chans.as_deref()).map(|(a, c)| Pcm {
                sample_rate: a.sample_rate,
                channels: c,
            }),
        };
        let mut gpu = self.shared.idle()?;
        let summary = render_scene(&mut gpu, scene, &request, |_, _| {}).map_err(from_render)?;
        Ok(summary.into())
    }

    /// A video built frame by frame.
    #[napi]
    pub fn begin_video(&mut self, output: String, options: VideoOptions) -> Result<VideoWriter> {
        let width = count("width", options.width)?;
        let height = count("height", options.height)?;
        let settings = settings_of(options.encoder, options.export)?;
        if self
            .shared
            .video_open
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err(invalid(
                "a video is already being written: finish or abort it first",
            ));
        }
        // The renderer may have drawn before (a still, a render): the video's first frame is not taken from that,
        // which the new encoder never saw.
        self.shared.lock().forget_frame();
        match Writer::open(Path::new(&output), width, height, options.fps, &settings) {
            Ok(writer) => Ok(VideoWriter {
                shared: self.shared.clone(),
                open: true,
                writer: Arc::new(Mutex::new(Some(writer))),
                pusher: None,
                failed: Arc::new(Mutex::new(None)),
                last_pushed: None,
            }),
            Err(e) => {
                self.shared.video_open.store(false, Ordering::SeqCst);
                Err(from_render(e))
            }
        }
    }
}

/// A video being written frame by frame (`Renderer.beginVideo`).
///
/// A failed `pushFrame` ends the video: the partial file is deleted, as
/// `abort` does, and later calls fail. `pushFrame` returns once the frame is queued: a thread of the writer's own
/// parses the scene, draws the frame and hands the one before it to the encoder while the caller goes on to the
/// JS of the next frame, so a frame that fails is reported by a later call (`pushFrame`, `finish`).
#[napi]
pub struct VideoWriter {
    shared: Arc<Shared>,
    /// Until the video is finished, aborted or failed.
    open: bool,
    writer: Arc<Mutex<Option<Writer>>>,
    /// The queue of the thread that draws the frames (started by the first `pushFrame`), and what the first
    /// frame that failed said.
    pusher: Option<std::sync::mpsc::SyncSender<PushJob>>,
    failed: Arc<Mutex<Option<(Code, String)>>>,
    /// The last frame number pushed: frames must come in increasing order, which is checked as they are pushed.
    last_pushed: Option<u32>,
}

/// What a writer's thread does, in order.
enum PushJob {
    Push {
        scene_json: String,
        frame: u32,
        base_dir: PathBuf,
        caller: String,
    },
    /// Answers once the jobs before it are done.
    Sync(std::sync::mpsc::Sender<()>),
}

/// The thread of a `VideoWriter`: it ends when the writer's sender is dropped.
fn spawn_pusher(
    shared: Arc<Shared>,
    writer: Arc<Mutex<Option<Writer>>>,
    failed: Arc<Mutex<Option<(Code, String)>>>,
) -> std::sync::mpsc::SyncSender<PushJob> {
    // A frame or two ahead of the thread, no more: the caller waits when the thread is behind.
    let (jobs, queue) = std::sync::mpsc::sync_channel::<PushJob>(2);
    std::thread::Builder::new()
        .name("kinetograph-write".to_string())
        .spawn(move || {
            let _release = ReleaseWebgl;
            for job in queue {
                match job {
                    PushJob::Push {
                        scene_json,
                        frame,
                        base_dir,
                        caller,
                    } => {
                        if failed.lock().unwrap_or_else(|e| e.into_inner()).is_some() {
                            continue;
                        }
                        let pushed = (|| {
                            let timer = kinetograph_core::profile::start();
                            let scene = parse_frame_scene(&scene_json, &base_dir)?;
                            kinetograph_core::profile::add_since("parse", timer);
                            let mut writer = writer.lock().unwrap_or_else(|e| e.into_inner());
                            let writer = writer.as_mut().ok_or_else(|| {
                                invalid("the video was already finished or aborted")
                            })?;
                            let mut gpu = shared.lock();
                            writer
                                .push_frame(&mut gpu, scene, frame)
                                .map_err(from_render)?;
                            // The frame `push_frame` started last is this one.
                            shared.note_left_out(frame, &gpu);
                            Ok::<(), crate::error::Error>(())
                        })();
                        kinetograph_core::profile::forward(&caller);
                        if let Err(e) = pushed {
                            failed
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .get_or_insert((e.status, e.reason.clone()));
                        }
                    }
                    PushJob::Sync(done) => {
                        let _ = done.send(());
                    }
                }
            }
        })
        .expect("cannot start the video writer thread");
    jobs
}

impl VideoWriter {
    /// Waits for the frames queued so far to be drawn.
    fn sync(&self) {
        if let Some(pusher) = &self.pusher {
            let (done, wait) = std::sync::mpsc::channel();
            if pusher.send(PushJob::Sync(done)).is_ok() {
                let _ = wait.recv();
            }
        }
    }

    /// The first failure of a queued frame, if there was one.
    fn failure(&self) -> Option<crate::error::Error> {
        self.failed
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .map(|(code, message)| error(code, message))
    }

    /// Ends the video, deleting the partial file, and frees the renderer.
    fn close(&mut self) {
        // Frames still queued fail on finding no writer.
        self.pusher = None;
        *self.writer.lock().unwrap_or_else(|e| e.into_inner()) = None;
        if std::mem::replace(&mut self.open, false) {
            // The last frame pushed may have been started and never read back (an abort, a failure): no later frame
            // is taken from it. Once, so that a writer dropped long after it closed forgets nothing of a later render.
            self.shared.lock().forget_frame();
        }
        self.shared.video_open.store(false, Ordering::SeqCst);
    }
}

impl Drop for VideoWriter {
    fn drop(&mut self) {
        self.close();
    }
}

#[napi]
impl VideoWriter {
    /// Queues `frame` of this scene to be rendered and encoded.
    #[napi]
    pub fn push_frame(
        &mut self,
        scene_json: String,
        frame: f64,
        base_dir: Option<String>,
    ) -> Result<()> {
        let queued = (|| {
            if let Some(e) = self.failure() {
                return Err(e);
            }
            if self
                .writer
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_none()
            {
                return Err(invalid("the video was already finished or aborted"));
            }
            let frame = count("frame", frame)?;
            if let Some(last) = self.last_pushed.filter(|&last| frame <= last) {
                return Err(invalid(format!(
                    "frames must come in increasing order: {frame} after {last}"
                )));
            }
            let (shared, writer, failed) = (
                self.shared.clone(),
                self.writer.clone(),
                self.failed.clone(),
            );
            let pusher = self
                .pusher
                .get_or_insert_with(|| spawn_pusher(shared, writer, failed));
            pusher
                .send(PushJob::Push {
                    scene_json,
                    frame,
                    base_dir: resolve_base(base_dir),
                    caller: kinetograph_core::profile::caller(),
                })
                .map_err(|_| error(Code::Render, "the video writer thread has stopped"))?;
            self.last_pushed = Some(frame);
            if sync_start() {
                // The frame is drawn before this call returns (`KINETOGRAPH_SYNC_START=1`, for comparing).
                self.sync();
                if let Some(e) = self.failure() {
                    return Err(e);
                }
            }
            Ok(())
        })();
        if queued.is_err() {
            self.close();
        }
        queued
    }

    /// Queues a frame that `rgbaToYuv` converted (in a render worker).
    #[napi]
    pub fn push_yuv(&mut self, yuv: Buffer, frame: f64) -> Result<()> {
        self.sync();
        let pushed = (|| {
            if let Some(e) = self.failure() {
                return Err(e);
            }
            let frame = count("frame", frame)?;
            self.writer
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_mut()
                .ok_or_else(|| invalid("the video was already finished or aborted"))?
                .push_converted(frame, yuv.to_vec())
                .map_err(from_render)
        })();
        if pushed.is_err() {
            self.close();
        }
        pushed
    }

    /// Flushes, muxes `audio` if given, closes the file.
    #[napi]
    pub fn finish(&mut self, audio: Option<AudioPcm>) -> Result<RenderSummary> {
        self.sync();
        if let Some(e) = self.failure() {
            self.close();
            return Err(e);
        }
        let writer = self
            .writer
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .ok_or_else(|| invalid("the video was already finished or aborted"))?;
        let chans = audio.as_ref().map(channels);
        let pcm = audio.as_ref().zip(chans.as_deref()).map(|(a, c)| Pcm {
            sample_rate: a.sample_rate,
            channels: c,
        });
        let shared = self.shared.clone();
        let summary = writer.finish(&mut shared.lock(), pcm.as_ref());
        self.close();
        summary.map(Into::into).map_err(from_render)
    }

    /// Stops and deletes the partial file.
    #[napi]
    pub fn abort(&mut self) -> Result<()> {
        self.close();
        Ok(())
    }
}
