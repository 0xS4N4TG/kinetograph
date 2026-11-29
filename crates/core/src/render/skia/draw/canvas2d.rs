//! Canvas 2D commands (`crate::canvas`) drawn with Skia, onto the same canvas the other layers go to. It draws the recorded commands
//! (`canvas.rs` holds their types): fills, strokes (caps, joins, dashes), text as
//! glyph outlines, `drawImage`, gradients, patterns (also for strokes and text), the composite operations, clips,
//! shadows and `filter` lists (as image filters of a layer).

use super::*;
use crate::canvas::{
    CanvasBlend, CanvasCap, CanvasJoin, CanvasOp, CanvasOps, CanvasPaint, CanvasSource, CanvasTextAlign, CanvasBaseline, DrawState,
    FillOp, FilterFn, ImageOp, LineStyle, StrokeOp, TextOp,
};

fn sk_composite(b: CanvasBlend) -> SkBlend {
    match b {
        CanvasBlend::SourceOver => SkBlend::SrcOver,
        CanvasBlend::SourceIn => SkBlend::SrcIn,
        CanvasBlend::SourceOut => SkBlend::SrcOut,
        CanvasBlend::SourceAtop => SkBlend::SrcATop,
        CanvasBlend::DestinationOver => SkBlend::DstOver,
        CanvasBlend::DestinationIn => SkBlend::DstIn,
        CanvasBlend::DestinationOut => SkBlend::DstOut,
        CanvasBlend::DestinationAtop => SkBlend::DstATop,
        CanvasBlend::Lighter => SkBlend::Plus,
        CanvasBlend::Copy => SkBlend::Src,
        CanvasBlend::Xor => SkBlend::Xor,
        CanvasBlend::Multiply => SkBlend::Multiply,
        CanvasBlend::Screen => SkBlend::Screen,
        CanvasBlend::Overlay => SkBlend::Overlay,
        CanvasBlend::Darken => SkBlend::Darken,
        CanvasBlend::Lighten => SkBlend::Lighten,
        CanvasBlend::ColorDodge => SkBlend::ColorDodge,
        CanvasBlend::ColorBurn => SkBlend::ColorBurn,
        CanvasBlend::HardLight => SkBlend::HardLight,
        CanvasBlend::SoftLight => SkBlend::SoftLight,
        CanvasBlend::Difference => SkBlend::Difference,
        CanvasBlend::Exclusion => SkBlend::Exclusion,
        CanvasBlend::Hue => SkBlend::Hue,
        CanvasBlend::Saturation => SkBlend::Saturation,
        CanvasBlend::Color => SkBlend::Color,
        CanvasBlend::Luminosity => SkBlend::Luminosity,
        CanvasBlend::Clear => SkBlend::Clear,
    }
}

fn state_of(op: &CanvasOp) -> Option<&DrawState> {
    op.state()
}

/// Whether any command changes pixels by a composite operation: the canvas is then drawn in a layer of its own, so the
/// operation sees the canvas's pixels and not the page behind it.
fn uses_composite(ops: &[CanvasOp]) -> bool {
    ops.iter().any(|op| state_of(op).is_some_and(|s| s.blend != CanvasBlend::SourceOver))
}

/// Whether a canvas's commands come out the same pixels from a recorded picture as drawn straight, whatever matrix the picture
/// is drawn under. Clips are left out (Skia anti-aliases a clip edge under a skewed or rotated matrix differently when it
/// is replayed from a picture: a few edge pixels, by up to 70 levels) and so are shadows and filters, whose layers are
/// bounded by the device the commands are drawn on; both are drawn straight, as they always were.
fn replayable(ops: &[CanvasOp]) -> bool {
    ops.iter().all(|op| {
        if matches!(op, CanvasOp::Clip(_) | CanvasOp::Unclip) {
            return false;
        }
        let nested = |source: &CanvasSource| match source {
            CanvasSource::Canvas { commands, .. } => replayable(commands),
            _ => true,
        };
        let source_ok = match op {
            CanvasOp::Image(i) => nested(&i.source),
            CanvasOp::Fill(FillOp { paint, .. }) | CanvasOp::Stroke(StrokeOp { paint, .. }) | CanvasOp::Text(TextOp { paint, .. }) => {
                !matches!(paint, CanvasPaint::Pattern { source, .. } if !nested(source))
            }
            CanvasOp::Clip(_) | CanvasOp::Unclip => false,
        };
        source_ok && !state_of(op).is_some_and(DrawState::has_effects)
    })
}

fn stroke_style(p: &mut Paint, l: &LineStyle) {
    p.set_style(PaintStyle::Stroke);
    p.set_stroke_width(l.width as f32);
    p.set_stroke_cap(match l.cap {
        CanvasCap::Butt => PaintCap::Butt,
        CanvasCap::Round => PaintCap::Round,
        CanvasCap::Square => PaintCap::Square,
    });
    p.set_stroke_join(match l.join {
        CanvasJoin::Miter => PaintJoin::Miter,
        CanvasJoin::Round => PaintJoin::Round,
        CanvasJoin::Bevel => PaintJoin::Bevel,
    });
    p.set_stroke_miter(l.miter_limit as f32);
    if !l.dash.is_empty() {
        let mut d: Vec<f32> = l.dash.iter().map(|v| *v as f32).collect();
        if d.len() % 2 == 1 {
            let c = d.clone();
            d.extend(c);
        }
        p.set_path_effect(PathEffect::dash(&d, l.dash_offset as f32));
    }
}

impl Translator {
    /// Draws a canvas layer's commands in the box `(0, 0, width, height)` of the current space.
    pub(super) fn draw_canvas_layer(&mut self, canvas: &Canvas, size: (f64, f64), ops: &[CanvasOp]) {
        // The commands blend in sRGB-encoded values, as a browser blends them, even on a surface of linear light.
        let srgb_layer = self.linear();
        let isolate = srgb_layer || uses_composite(ops);
        if isolate {
            let b = Rect::new(0.0, 0.0, size.0 as f32, size.1 as f32);
            if srgb_layer {
                self.stats.save_layers += 1;
                let cs = skia_safe::ColorSpace::new_srgb();
                canvas.save_layer(&skia_safe::canvas::SaveLayerRec::default().bounds(&b).color_space(&cs));
            } else {
                self.save_layer(canvas, Some(b), &Paint::default(), None);
            }
        }
        self.canvas_ops(canvas, size, ops);
        if isolate {
            canvas.restore();
        }
        // What the layer recorded is for the layer: a canvas that is drawn again in the next one is its own commands.
        self.canvas_pictures.clear();
        self.pixel_keys.clear();
    }

    /// Another canvas drawn into this one (a pattern tile, `drawImage` of a canvas): as a whole, with `alpha`.
    fn canvas_nested(&mut self, canvas: &Canvas, size: (f64, f64), commands: &CanvasOps, alpha: f32, blend: SkBlend) {
        let ops: &[CanvasOp] = commands;
        let layer = alpha < 1.0 || blend != SkBlend::SrcOver || uses_composite(ops);
        if layer {
            let mut p = Paint::default();
            p.set_alpha_f(alpha);
            p.set_blend_mode(blend);
            let b = Rect::new(0.0, 0.0, size.0 as f32, size.1 as f32);
            self.save_layer(canvas, Some(b), &p, None);
        }
        match self.shared_picture(commands, size) {
            Some(picture) => {
                canvas.draw_picture(&picture, None, None);
            }
            None => self.canvas_ops(canvas, size, ops),
        }
        if layer {
            canvas.restore();
        }
    }

    /// The picture of a canvas that the layer draws more than once: its commands recorded the first time and replayed by every
    /// command that draws it, under that command's own clip and transform. A canvas drawn once (its commands held by one
    /// command only) is drawn straight, as before. Nothing but where the commands are held decides which: the same
    /// pixels come out either way.
    fn shared_picture(&mut self, commands: &CanvasOps, size: (f64, f64)) -> Option<skia_safe::Picture> {
        if Arc::strong_count(&commands.0) < 2 {
            return None;
        }
        let key = Arc::as_ptr(&commands.0) as usize;
        if let Some((_, picture)) = self.canvas_pictures.get(&key) {
            return picture.clone();
        }
        let picture = if replayable(commands) {
            let bounds = Rect::new(0.0, 0.0, size.0 as f32, size.1 as f32);
            let mut recorder = skia_safe::PictureRecorder::new();
            let tile = recorder.begin_recording(bounds, false);
            self.canvas_ops(tile, size, commands);
            recorder.finish_recording_as_picture(Some(&bounds))
        } else {
            None
        };
        self.canvas_pictures.insert(key, (commands.clone(), picture.clone()));
        picture
    }

    fn canvas_ops(&mut self, canvas: &Canvas, size: (f64, f64), ops: &[CanvasOp]) {
        canvas.save();
        canvas.clip_rect(Rect::new(0.0, 0.0, size.0 as f32, size.1 as f32), ClipOp::Intersect, true);
        let mut open = 0_usize;
        for op in ops {
            match op {
                CanvasOp::Clip(c) => {
                    canvas.save();
                    open += 1;
                    match self.svg_path(&c.path, c.rule == crate::canvas::CanvasRule::EvenOdd) {
                        Some(path) => {
                            let moved = path.make_transform(&mat(Affine::new(c.m)));
                            canvas.clip_path(&moved, ClipOp::Intersect, true);
                        }
                        None => {
                            canvas.clip_rect(Rect::new(0.0, 0.0, 0.0, 0.0), ClipOp::Intersect, false);
                        }
                    }
                }
                CanvasOp::Unclip => {
                    if open > 0 {
                        canvas.restore();
                        open -= 1;
                    }
                }
                _ => {
                    let state = state_of(op).expect("a command that is not a clip has a state");
                    self.canvas_command(canvas, size, op, state);
                }
            }
        }
        for _ in 0..open {
            canvas.restore();
        }
        canvas.restore();
    }

    /// One drawing command, with its composite operation, shadow and filter.
    fn canvas_command(&mut self, canvas: &Canvas, size: (f64, f64), op: &CanvasOp, state: &DrawState) {
        let whole = state.blend.reaches_whole_canvas();
        if whole {
            // `source-in` and the like change pixels the shape does not cover: applied over the whole canvas.
            let mut p = Paint::default();
            p.set_blend_mode(sk_composite(state.blend));
            let b = Rect::new(0.0, 0.0, size.0 as f32, size.1 as f32);
            self.save_layer(canvas, Some(b), &p, None);
        }
        let blend = if whole { SkBlend::SrcOver } else { sk_composite(state.blend) };
        let comp = Comp { alpha: state.a, blend };
        if state.has_effects() {
            self.canvas_with_effects(canvas, size, op, state, comp);
        } else {
            self.canvas_emit(canvas, size, op, state, comp);
        }
        if whole {
            canvas.restore();
        }
    }

    /// The shadow first (the shape's filtered picture blurred, moved and tinted), then the shape; each takes the
    /// command's alpha and composite operation, as the canvas does.
    fn canvas_with_effects(&mut self, canvas: &Canvas, size: (f64, f64), op: &CanvasOp, state: &DrawState, comp: Comp) {
        let b = Rect::new(0.0, 0.0, size.0 as f32, size.1 as f32);
        let filter = self.canvas_filter(&state.filter, size);
        if let Some(sh) = &state.shadow {
            let sg = (sh.blur / 2.0).clamp(0.0, crate::scene::MAX_SHADOW_SIZE) as f32;
            let f = image_filters::drop_shadow_only((sh.x as f32, sh.y as f32), (sg, sg), color4(sh.color), None, filter.clone(), None);
            let mut p = Paint::default();
            p.set_alpha_f(comp.alpha);
            p.set_blend_mode(comp.blend);
            p.set_image_filter(f);
            self.save_layer(canvas, Some(b), &p, None);
            self.canvas_emit(canvas, size, op, state, Comp { alpha: 1.0, blend: SkBlend::SrcOver });
            canvas.restore();
        }
        if filter.is_none() {
            self.canvas_emit(canvas, size, op, state, comp);
        } else {
            let mut p = Paint::default();
            p.set_alpha_f(comp.alpha);
            p.set_blend_mode(comp.blend);
            p.set_image_filter(filter);
            self.save_layer(canvas, Some(b), &p, None);
            self.canvas_emit(canvas, size, op, state, Comp { alpha: 1.0, blend: SkBlend::SrcOver });
            canvas.restore();
        }
    }

    /// A `filter` list as one image filter, in the pixels of the space the canvas is drawn in: `size` is the canvas's,
    /// the box an SVG filter's `objectBoundingBox` units are fractions of.
    fn canvas_filter(&mut self, filter: &[FilterFn], size: (f64, f64)) -> Option<ImageFilter> {
        let mut out: Option<ImageFilter> = None;
        for f in filter {
            if let FilterFn::Url { url } = f {
                self.stats.no(&format!("canvas filter {url} (no such <filter> in the document)"));
            }
        }
        for e in crate::canvas::filter_effects(filter, Affine::IDENTITY) {
            match e {
                ResolvedEffect::Blur { radius } => {
                    if radius > 0.0 {
                        out = image_filters::blur((radius, radius), TileMode::Decal, out.take(), None);
                    }
                }
                ResolvedEffect::ColorMatrix(cm) => {
                    let m = &cm.0;
                    let f = color_filters::matrix_row_major(
                        &[
                            m[0][0] as f32, m[0][1] as f32, m[0][2] as f32, m[0][3] as f32, m[0][4] as f32,
                            m[1][0] as f32, m[1][1] as f32, m[1][2] as f32, m[1][3] as f32, m[1][4] as f32,
                            m[2][0] as f32, m[2][1] as f32, m[2][2] as f32, m[2][3] as f32, m[2][4] as f32,
                            m[3][0] as f32, m[3][1] as f32, m[3][2] as f32, m[3][3] as f32, m[3][4] as f32,
                        ],
                        None,
                    );
                    out = image_filters::color_filter(self.in_srgb(f), out.take(), None);
                }
                ResolvedEffect::DropShadow(sh) => {
                    let input = out.take();
                    let shadow = image_filters::drop_shadow_only((sh.x, sh.y), (sh.blur, sh.blur), color4(sh.color), None, input.clone(), None);
                    out = image_filters::merge([shadow, input], None);
                }
                ResolvedEffect::FilterGraph(g) => {
                    let canvas_box = Rect::new(0.0, 0.0, size.0 as f32, size.1 as f32);
                    out = self.filter_graph(&g, out.take(), 1.0, Some(canvas_box));
                }
                other => self.stats.no(&format!("canvas filter {}", effect_name(&other))),
            }
        }
        out
    }

    /// Draws the command's shape, text or picture with `comp`, in the space of its matrix.
    fn canvas_emit(&mut self, canvas: &Canvas, size: (f64, f64), op: &CanvasOp, state: &DrawState, comp: Comp) {
        canvas.save();
        canvas.concat(&mat(Affine::new(state.m)));
        match op {
            CanvasOp::Fill(FillOp { path, rule, paint, .. }) => {
                if let Some(p) = self.svg_path(path, *rule == crate::canvas::CanvasRule::EvenOdd) {
                    self.canvas_paint_path(canvas, &p, None, paint, comp);
                }
            }
            CanvasOp::Stroke(StrokeOp { path, paint, line, .. }) => {
                if let Some(p) = self.svg_path(path, false) {
                    self.canvas_paint_path(canvas, &p, Some(line), paint, comp);
                }
            }
            CanvasOp::Text(t) => self.canvas_text(canvas, t, comp),
            CanvasOp::Image(i) => self.canvas_image(canvas, i, comp),
            CanvasOp::Clip(_) | CanvasOp::Unclip => {}
        }
        let _ = size;
        canvas.restore();
    }

    /// Fills `path`, or strokes it with `line`, in `paint`.
    fn canvas_paint_path(&mut self, canvas: &Canvas, path: &Path, line: Option<&LineStyle>, paint: &CanvasPaint, comp: Comp) {
        let mut p = Self::base_paint(comp);
        if let Some(l) = line {
            stroke_style(&mut p, l);
        }
        if !self.canvas_ink(&mut p, paint) {
            return;
        }
        canvas.draw_path(path, &p);
        self.stats.draws += 1;
    }

    /// Sets the colour or shader of `p` for `paint`; false when nothing is to be drawn.
    fn canvas_ink(&mut self, p: &mut Paint, paint: &CanvasPaint) -> bool {
        let linear = self.linear();
        let gradient = |geometry: ResolvedGradientGeometry, stops: &[(f64, crate::color::Color)]| -> Option<Shader> {
            if stops.is_empty() {
                return None;
            }
            let g = ResolvedGradient { geometry, stops: stops.to_vec(), extend: Extend::Pad, units: Units::User, transform: Affine::IDENTITY, unpremultiplied: true, tile: None };
            gradient_shader_for(&g, None, linear)
        };
        let shader = match paint {
            CanvasPaint::Color { color } => {
                let c = color4(*color);
                let a = p.alpha_f();
                p.set_color4f(Color4f::new(c.r, c.g, c.b, c.a * a), None);
                return true;
            }
            CanvasPaint::Linear { x0, y0, x1, y1, stops } => {
                gradient(ResolvedGradientGeometry::Linear { x0: *x0, y0: *y0, x1: *x1, y1: *y1 }, stops)
            }
            CanvasPaint::Radial { x0, y0, r0, x1, y1, r1, stops } => gradient(
                ResolvedGradientGeometry::FocalRadial { cx: *x1, cy: *y1, r: *r1, fx: *x0, fy: *y0, fr: *r0 },
                stops,
            ),
            // The scene's conic angle runs from 12 o'clock, the canvas's from 3.
            CanvasPaint::Conic { x, y, angle, stops } => {
                gradient(ResolvedGradientGeometry::Conic { cx: *x, cy: *y, angle: angle.to_degrees() + 90.0 }, stops)
            }
            CanvasPaint::Pattern { source: source @ (CanvasSource::Canvas { .. } | CanvasSource::Layer { .. }), repeat_x, repeat_y, m } => {
                self.picture_pattern(source, (*repeat_x, *repeat_y), m.map_or(Affine::IDENTITY, Affine::new))
            }
            CanvasPaint::Pattern { source, repeat_x, repeat_y, m } => {
                let img = self.canvas_picture(source);
                img.and_then(|img| {
                    // Outside a pattern that does not repeat the canvas draws nothing.
                    let tile = |r: bool| if r { TileMode::Repeat } else { TileMode::Decal };
                    let local = mat(m.map_or(Affine::IDENTITY, Affine::new));
                    img.to_shader(
                        (tile(*repeat_x), tile(*repeat_y)),
                        SamplingOptions::new(skia_safe::FilterMode::Linear, skia_safe::MipmapMode::None),
                        &local,
                    )
                })
            }
        };
        match shader {
            Some(s) => {
                p.set_shader(s);
                true
            }
            None => false,
        }
    }

    /// The picture of video file `src` that a canvas's `drawImage` of a `<video>` or an `onVideoFrame` picture names
    /// (`VideoInfo::media_time`): decoded by the same decoder, and kept the same way, as a video layer's.
    fn canvas_video(&mut self, src: &str, time: f64, end: Option<f64>) -> Option<Image> {
        if !self.videos.contains_key(src) {
            crate::video::init();
            let path = self.base_dir.join(src);
            let info = crate::video::probe(&path).ok()?;
            let decoder = crate::video::VideoDecoder::open(&path, info).ok()?;
            self.videos.insert(src.to_string(), decoder);
        }
        let info = self.videos.get(src)?.info().clone();
        if !time.is_finite() {
            return None;
        }
        let at = info.media_time(time.max(0.0), end.unwrap_or(info.duration));
        self.video_image(src, at.ts)
    }

    /// The picture a host put in `stored_pixels` (the read-back of a GPU canvas), as an image with the alpha and the byte order it
    /// was put with, so the bytes are taken as they are. Made once for each version of a key.
    fn stored_image(&mut self, key: &Arc<str>, version: u64, held: &crate::stored_pixels::Held) -> Option<Image> {
        if let Some((v, img)) = self.stored_last.get(key)
            && *v == version
        {
            return img.clone();
        }
        let timer = crate::profile::start();
        let img = held.0.as_ref().and_then(|p| {
            use crate::stored_pixels::StoredAlpha;
            let color = if p.bgra { skia_safe::ColorType::BGRA8888 } else { skia_safe::ColorType::RGBA8888 };
            let alpha = match p.alpha {
                StoredAlpha::Opaque => skia_safe::AlphaType::Opaque,
                StoredAlpha::Premul => skia_safe::AlphaType::Premul,
                StoredAlpha::Unpremul => skia_safe::AlphaType::Unpremul,
            };
            let info = skia_safe::ImageInfo::new((p.width as i32, p.height as i32), color, alpha, None);
            images::raster_from_data(&info, Data::new_copy(&p.bytes), p.row_bytes)
        });
        let img = match (&self.upload, img) {
            (Some(up), Some(i)) => up(&i),
            (_, i) => i,
        };
        crate::profile::add_since("cv_stored", timer);
        insert_bounded(&mut self.stored_last, STORED_IMAGES_KEPT, key.clone(), (version, img.clone()));
        img
    }

    /// The pixels behind a picture source (a canvas is drawn, not sampled).
    fn canvas_picture(&mut self, source: &CanvasSource) -> Option<Image> {
        match source {
            CanvasSource::Src { src } => self.image(src),
            CanvasSource::Video { src, time, end } => self.canvas_video(src, *time, *end),
            CanvasSource::Stored { key, version, held } => self.stored_image(key, *version, held),
            CanvasSource::Pixels { width, height, data } => {
                use std::hash::{Hash, Hasher};
                let timer = crate::profile::start();
                let at = Arc::as_ptr(data) as *const u8 as usize;
                let key = match self.pixel_keys.get(&at) {
                    Some((_, key)) => key.clone(),
                    None => {
                        let mut h = std::collections::hash_map::DefaultHasher::new();
                        data.hash(&mut h);
                        let key = format!("pixels:{width}x{height}:{:x}", h.finish());
                        self.pixel_keys.insert(at, (data.clone(), key.clone()));
                        key
                    }
                };
                if let Some(i) = self.pixel_images.get(&key) {
                    return i.clone();
                }
                let img = crate::canvas::pixels(*width, *height, data).ok().and_then(|d| {
                    let info = skia_safe::ImageInfo::new(
                        (*width as i32, *height as i32),
                        skia_safe::ColorType::RGBA8888,
                        skia_safe::AlphaType::Unpremul,
                        None,
                    );
                    images::raster_from_data(&info, Data::new_copy(d.data.data()), *width as usize * 4)
                });
                let img = match (&self.upload, img) {
                    (Some(up), Some(i)) => up(&i),
                    (_, i) => i,
                };
                let bytes = *width as usize * *height as usize * 4;
                if self.pixel_image_bytes + bytes > PIXEL_IMAGE_BYTES {
                    self.pixel_images.clear();
                    self.pixel_image_bytes = 0;
                }
                self.pixel_images.insert(key, img.clone());
                self.pixel_image_bytes += bytes;
                crate::profile::add_since("cv_pixels", timer);
                img
            }
            // A canvas is drawn, not sampled, and a canvas pass's child is drawn through `draw_layer_picture` (a pattern
            // of either is a picture shader, `picture_pattern`).
            CanvasSource::Layer { .. } | CanvasSource::Canvas { .. } | CanvasSource::Ref { .. } => None,
        }
    }

    /// The child `id` of a canvas pass, over the source rectangle `src` of its picture (the pass's space), under the
    /// current matrix. The picture is the child as the compositor drew it, so it is cut to the pass's box and to the
    /// pixels the child has.
    fn draw_layer_picture(&mut self, canvas: &Canvas, id: &str, src: Rect, paint: &Paint, sampling: SamplingOptions) {
        let Some(pics) = &self.layer_pics else {
            self.stats.no("canvas layer picture (outside a canvas pass)");
            return;
        };
        let Some((img, has, origin)) = pics.images.get(id) else {
            // A child with nothing drawn, or one that could not be wrapped (noted when it was).
            return;
        };
        let to_picture = pics.from_canvas * Affine::translate((f64::from(origin[0]), f64::from(origin[1])));
        let (img, has) = (img.clone(), *has);
        canvas.save();
        canvas.clip_rect(src, ClipOp::Intersect, true);
        canvas.concat(&mat(to_picture));
        canvas.draw_image_rect_with_sampling_options(&img, Some((&has, skia_safe::canvas::SrcRectConstraint::Strict)), has, sampling, paint);
        canvas.restore();
        self.stats.draws += 1;
    }

    /// A pattern of another canvas or of a canvas pass's child, as a picture shader: the tile is recorded once (the
    /// canvas's commands, or the child's picture) and Skia repeats it as far as the shape reaches, however many
    /// tiles that is. `m` takes the pattern's space to the command's.
    fn picture_pattern(&mut self, source: &CanvasSource, (repeat_x, repeat_y): (bool, bool), m: Affine) -> Option<Shader> {
        let (width, height) = match source {
            CanvasSource::Canvas { width, height, .. } => (*width, *height),
            CanvasSource::Layer { .. } => match &self.layer_pics {
                Some(p) => p.size,
                None => {
                    self.stats.no("canvas layer picture (outside a canvas pass)");
                    return None;
                }
            },
            CanvasSource::Src { .. } | CanvasSource::Pixels { .. } | CanvasSource::Stored { .. } | CanvasSource::Video { .. } | CanvasSource::Ref { .. } => return None,
        };
        if !(width > 0.0 && height > 0.0 && width.is_finite() && height.is_finite()) {
            return None;
        }
        let det = m.determinant();
        if det == 0.0 || !det.is_finite() {
            return None;
        }
        let bounds = Rect::new(0.0, 0.0, width as f32, height as f32);
        let mut recorder = skia_safe::PictureRecorder::new();
        let tile = recorder.begin_recording(bounds, false);
        match source {
            CanvasSource::Canvas { commands, .. } => self.canvas_nested(tile, (width, height), commands, 1.0, SkBlend::SrcOver),
            CanvasSource::Layer { id, .. } => {
                let sampling = SamplingOptions::new(skia_safe::FilterMode::Linear, skia_safe::MipmapMode::None);
                self.draw_layer_picture(tile, id, bounds, &Paint::default(), sampling);
            }
            CanvasSource::Src { .. } | CanvasSource::Pixels { .. } | CanvasSource::Stored { .. } | CanvasSource::Video { .. } | CanvasSource::Ref { .. } => {}
        }
        let picture = recorder.finish_recording_as_picture(Some(&bounds))?;
        // Outside a pattern that does not repeat the canvas draws nothing.
        let mode = |r: bool| if r { TileMode::Repeat } else { TileMode::Decal };
        Some(picture.to_shader((mode(repeat_x), mode(repeat_y)), skia_safe::FilterMode::Linear, Some(&mat(m)), Some(&bounds)))
    }

    fn canvas_image(&mut self, canvas: &Canvas, op: &ImageOp, comp: Comp) {
        let (nw, nh) = match &op.source {
            CanvasSource::Layer { .. } => match &self.layer_pics {
                Some(p) => p.size,
                None => {
                    self.stats.no("canvas layer picture (outside a canvas pass)");
                    return;
                }
            },
            CanvasSource::Ref { .. } => return,
            CanvasSource::Src { .. } | CanvasSource::Pixels { .. } | CanvasSource::Stored { .. } | CanvasSource::Video { .. } => match self.canvas_picture(&op.source) {
                Some(i) => (i.width() as f64, i.height() as f64),
                None => {
                    self.stats.no(if matches!(op.source, CanvasSource::Video { .. }) { "canvas video picture (decode failed)" } else { "canvas image (file)" });
                    return;
                }
            },
            CanvasSource::Canvas { width, height, .. } => (*width, *height),
        };
        let (sx, sy) = (op.sx.unwrap_or(0.0), op.sy.unwrap_or(0.0));
        let (sw, sh) = (op.sw.unwrap_or(nw), op.sh.unwrap_or(nh));
        if !(sw > 0.0 && sh > 0.0 && op.dw != 0.0 && op.dh != 0.0 && nw > 0.0 && nh > 0.0) {
            return;
        }
        // The source rectangle onto the destination one; a negative `dw` or `dh` flips.
        let to_dest = Affine::translate((op.dx, op.dy)) * Affine::scale_non_uniform(op.dw / sw, op.dh / sh) * Affine::translate((-sx, -sy));
        let src = Rect::new(sx as f32, sy as f32, (sx + sw) as f32, (sy + sh) as f32);
        canvas.save();
        canvas.concat(&mat(to_dest));
        match &op.source {
            CanvasSource::Canvas { width, height, commands } => {
                canvas.clip_rect(src, ClipOp::Intersect, true);
                self.canvas_nested(canvas, (*width, *height), commands, comp.alpha, comp.blend);
            }
            CanvasSource::Layer { id, .. } => {
                let p = Self::base_paint(comp);
                let filter = if op.smooth { skia_safe::FilterMode::Linear } else { skia_safe::FilterMode::Nearest };
                self.draw_layer_picture(canvas, id, src, &p, SamplingOptions::new(filter, skia_safe::MipmapMode::None));
            }
            source => {
                if let Some(img) = self.canvas_picture(source) {
                    let p = Self::base_paint(comp);
                    let sampling = if op.smooth {
                        SamplingOptions::new(skia_safe::FilterMode::Linear, skia_safe::MipmapMode::None)
                    } else {
                        SamplingOptions::new(skia_safe::FilterMode::Nearest, skia_safe::MipmapMode::None)
                    };
                    canvas.draw_image_rect_with_sampling_options(&img, Some((&src, skia_safe::canvas::SrcRectConstraint::Strict)), src, sampling, &p);
                    self.stats.draws += 1;
                }
            }
        }
        canvas.restore();
    }

    /// Text as glyph outlines (so a frame stays a pure function of its commands), filled or, with a line style,
    /// stroked.
    fn canvas_text(&mut self, canvas: &Canvas, op: &TextOp, comp: Comp) {
        if op.text.is_empty() || op.size.is_nan() || op.size <= 0.0 {
            return;
        }
        let laid = self.text.layout(&op.text, &op.font, op.size, None, None, crate::scene::TextAlign::Left);
        let Some(line) = laid.lines.first() else { return };
        let spaced = op.letter_spacing != 0.0 || op.word_spacing != 0.0;
        let mut spaces_before = Vec::new();
        let width = if spaced {
            let mut spaces = 0_u32;
            for c in op.text.chars() {
                spaces_before.push(spaces);
                if c == ' ' {
                    spaces += 1;
                }
            }
            spaces_before.push(spaces);
            let chars = (spaces_before.len() - 1) as f64;
            (f64::from(laid.width) + op.letter_spacing * chars + op.word_spacing * f64::from(spaces)).max(0.0)
        } else {
            f64::from(laid.width)
        };
        // `maxWidth` squeezes wider text to fit.
        let squeeze = match op.max_width {
            Some(max) if max > 0.0 && width > max => max / width,
            Some(max) if max <= 0.0 => return,
            _ => 1.0,
        };
        let left = match op.align {
            CanvasTextAlign::Start | CanvasTextAlign::Left => 0.0,
            CanvasTextAlign::Center => -width / 2.0,
            CanvasTextAlign::End | CanvasTextAlign::Right => -width,
        };
        let (ascent, descent) = (f64::from(line.ascent), f64::from(line.descent));
        let down = match op.baseline {
            CanvasBaseline::Alphabetic => 0.0,
            CanvasBaseline::Top => ascent,
            CanvasBaseline::Hanging => ascent * 0.8,
            CanvasBaseline::Middle => (ascent - descent) / 2.0,
            CanvasBaseline::Ideographic | CanvasBaseline::Bottom => -descent,
        };
        let origin = Affine::translate((op.x, op.y + down))
            * Affine::scale_non_uniform(squeeze, 1.0)
            * Affine::translate((left, -f64::from(line.baseline)));
        let mut pb = PathBuilder::new();
        for run in &laid.runs {
            if run.glyphs.is_empty() {
                continue;
            }
            let Some(tf) = self.typeface(run) else {
                self.stats.no("font (typeface)");
                continue;
            };
            let face = tf.unique_id();
            let mut f = Font::from_typeface(tf, run.font_size);
            f.set_subpixel(true);
            f.set_hinting(skia_safe::FontHinting::None);
            f.set_edging(skia_safe::font::Edging::AntiAlias);
            f.set_linear_metrics(true);
            if run.skew != 0.0 {
                f.set_skew_x(-run.skew.to_radians().tan());
            }
            if run.embolden > 0.0 {
                f.set_embolden(true);
            }
            for g in &run.glyphs {
                let x = if spaced {
                    let k = g.char_index as usize;
                    let w = spaces_before.get(k).copied().unwrap_or(0);
                    (f64::from(g.x) + op.letter_spacing * (k as f64) + op.word_spacing * f64::from(w)) as f32
                } else {
                    g.x
                };
                let key = (face, run.font_size.to_bits(), run.skew.to_bits(), run.embolden > 0.0, g.id as u16);
                let outline = self.glyph_paths.entry(key).or_insert_with(|| f.get_path(g.id as u16)).clone();
                if let Some(outline) = outline {
                    pb.add_path_with_offset(&outline, (x, g.y), None);
                }
            }
        }
        let path = pb.detach().make_transform(&mat(origin));
        self.canvas_paint_path(canvas, &path, op.line.as_ref(), &op.paint, comp);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ops(json: &str) -> Vec<CanvasOp> {
        serde_json::from_str(json).expect("commands parse")
    }

    #[test]
    fn only_commands_without_clips_or_effects_are_recorded_once_and_replayed() {
        let plain = r##"{"op": "fill", "path": "M0 0H4V4H0Z", "paint": {"type": "color", "color": "#ff0000"}, "a": 0.5, "blend": "multiply"}"##;
        assert!(replayable(&ops(&format!("[{plain}]"))));
        assert!(!replayable(&ops(&format!(r##"[{{"op": "clip", "path": "M0 0H2V2H0Z"}}, {plain}, {{"op": "unclip"}}]"##))));
        let shadowed = r##"{"op": "fill", "path": "M0 0H4V4H0Z", "paint": {"type": "color", "color": "#ff0000"}, "shadow": {"color": "#000000", "blur": 2}}"##;
        assert!(!replayable(&ops(&format!("[{shadowed}]"))));
        // A canvas inside it, drawn or as a pattern, has to be replayable too.
        let inner = |commands: &str| format!(r##"{{"kind": "canvas", "width": 4, "height": 4, "commands": [{commands}]}}"##);
        let drawn = |source: &str| format!(r##"[{{"op": "image", "source": {source}, "dx": 0, "dy": 0, "dw": 4, "dh": 4}}]"##);
        assert!(replayable(&ops(&drawn(&inner(plain)))));
        assert!(!replayable(&ops(&drawn(&inner(shadowed)))));
        let tiled = |source: &str| format!(r##"[{{"op": "fill", "path": "M0 0H4V4H0Z", "paint": {{"type": "pattern", "source": {source}}}}}]"##);
        assert!(replayable(&ops(&tiled(&inner(plain)))));
        assert!(!replayable(&ops(&tiled(&inner(shadowed)))));
    }
}

/// The images of stored pictures a translator keeps, one per canvas key: a cache of what is cheap to make again, so it is emptied
/// when a long-lived renderer has seen more canvases than any scene draws at once (a Studio that opens project after project).
const STORED_IMAGES_KEPT: usize = 256;

/// `map.insert`, after emptying `map` when it holds `cap` entries and `key` is not one of them.
fn insert_bounded<K: std::hash::Hash + Eq, V>(map: &mut HashMap<K, V>, cap: usize, key: K, value: V) {
    if map.len() >= cap && !map.contains_key(&key) {
        map.clear();
    }
    map.insert(key, value);
}

#[cfg(test)]
mod bounded_tests {
    use super::*;

    /// A canvas that puts new pixels every frame (generative noise) leaves the cache bounded, not one picture per frame.
    #[test]
    fn the_image_data_cache_stays_within_its_budget() {
        use base64::Engine;
        let scene = Scene::from_json(r#"{"width": 20, "height": 20, "fps": 30, "durationInFrames": 1, "layers": []}"#, PathBuf::new()).unwrap();
        let mut tr = Translator::new(&scene);
        let (width, height) = (512u32, 512u32);
        let frames = 3 * PIXEL_IMAGE_BYTES / (width as usize * height as usize * 4);
        for frame in 0..frames {
            let bytes: Vec<u8> = (0..width * height * 4).map(|i| (i as usize + frame) as u8).collect();
            let data: Arc<str> = base64::engine::general_purpose::STANDARD.encode(&bytes).into();
            assert!(tr.canvas_picture(&CanvasSource::Pixels { width, height, data }).is_some());
            let kept: usize = tr.pixel_images.values().flatten().map(|i| i.width() as usize * i.height() as usize * 4).sum();
            assert!(kept <= PIXEL_IMAGE_BYTES && kept == tr.pixel_image_bytes, "{kept} bytes kept after frame {frame}");
        }
    }

    #[test]
    fn a_cache_keyed_by_canvas_does_not_grow_without_bound() {
        let mut map = HashMap::new();
        for key in 0..10_000u32 {
            insert_bounded(&mut map, 256, key, key);
            assert!(map.len() <= 256);
        }
        // A key that is already there is replaced, not a reason to empty the map.
        let before = map.len();
        let key = *map.keys().next().unwrap();
        insert_bounded(&mut map, 256, key, 0);
        assert_eq!(map.len(), before);
    }
}
