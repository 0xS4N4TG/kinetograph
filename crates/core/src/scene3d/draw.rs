//! From a resolved scene to the draw list the compositor renders: the camera
//! matrix, the lights, and one item per mesh with its world matrix and
//! material, opaque ones in document order and translucent ones after them,
//! farthest first.
//!
//! The meshes of text and extruded paths are built on the CPU here, from the
//! scene's fonts, and kept by their spec; glTF models and textures are read
//! when the renderer reads the scene's other files and held by `src`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use glam::{DMat4, DVec3, DVec4, Mat3, Mat4, Vec3};

use super::environment::Environment;
use super::mesh::{MeshData, primitive};
use super::model::{Model, PoseDeform};
use super::{
    Content3d, FogKind3d, MAX_LIGHTS, Resolved3d, ResolvedCamera3d, ResolvedLight3d,
    ResolvedMaterial3d, Shadow3d, ToneMapping3d,
};
use crate::error::{Error, Result};
use crate::text::TextEngine;

/// An image file as a texture: straight-alpha sRGB, 8 bits a channel.
#[derive(Debug)]
pub struct Texture {
    /// What the compositor keys its GPU copy by (`MeshData::id`).
    pub id: u64,
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
    /// Whether any texel is not opaque.
    pub translucent: bool,
}

impl Texture {
    pub fn new(width: u32, height: u32, rgba: Vec<u8>) -> Texture {
        assert_eq!(rgba.len(), (width * height * 4) as usize);
        Texture {
            id: super::mesh::next_id(),
            width,
            height,
            translucent: rgba.chunks(4).any(|p| p[3] != 255),
            rgba,
        }
    }

    pub fn open(base_dir: &Path, src: &str) -> Result<Texture> {
        let path = base_dir.join(src);
        let image = image::open(&path)
            .map_err(|e| Error::Render(format!("cannot read texture {}: {e}", path.display())))?
            .to_rgba8();
        Ok(Texture::new(
            image.width(),
            image.height(),
            image.into_raw(),
        ))
    }

    /// The mip chain, level 0 first, each level the box-filtered average of
    /// 2x2 texels of the one before. `srgb` colours are averaged in linear
    /// light; data (a normal map, metallic and roughness) is averaged as it is.
    pub fn mips(&self, srgb: bool) -> Vec<(u32, u32, Vec<u8>)> {
        let to_linear = |v: u8| {
            let v = f32::from(v) / 255.0;
            if !srgb {
                v
            } else if v <= 0.04045 {
                v / 12.92
            } else {
                ((v + 0.055) / 1.055).powf(2.4)
            }
        };
        let to_srgb = |v: f32| {
            let v = if !srgb {
                v
            } else if v <= 0.003_130_8 {
                v * 12.92
            } else {
                1.055 * v.powf(1.0 / 2.4) - 0.055
            };
            (v * 255.0).round().clamp(0.0, 255.0) as u8
        };
        let mut levels = vec![(self.width, self.height, self.rgba.clone())];
        while let Some((w, h, data)) = levels.last() {
            if *w == 1 && *h == 1 {
                break;
            }
            let (nw, nh) = ((w / 2).max(1), (h / 2).max(1));
            let mut next = Vec::with_capacity((nw * nh * 4) as usize);
            for y in 0..nh {
                for x in 0..nw {
                    let mut sum = [0.0_f32; 4];
                    let mut count = 0.0;
                    for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                        let (sx, sy) = ((2 * x + dx).min(w - 1), (2 * y + dy).min(h - 1));
                        let i = ((sy * w + sx) * 4) as usize;
                        for c in 0..3 {
                            sum[c] += to_linear(data[i + c]);
                        }
                        sum[3] += f32::from(data[i + 3]) / 255.0;
                        count += 1.0;
                    }
                    next.extend([
                        to_srgb(sum[0] / count),
                        to_srgb(sum[1] / count),
                        to_srgb(sum[2] / count),
                        (sum[3] / count * 255.0).round() as u8,
                    ]);
                }
            }
            levels.push((nw, nh, next));
        }
        levels
    }
}

/// A material as the shader reads it.
#[derive(Clone, Debug, PartialEq)]
pub struct Material {
    /// Linear light, straight alpha.
    pub color: [f32; 4],
    pub emissive: [f32; 3],
    pub metallic: f32,
    pub roughness: f32,
    pub unlit: bool,
    pub double_sided: bool,
    /// How far a normal map tilts the normal (glTF's `scale`); 1 when there is none.
    pub normal_scale: f32,
    /// How much an occlusion map darkens the light from all around (glTF's
    /// `strength`): 0 not at all, 1 fully; 1 when there is none.
    pub occlusion_strength: f32,
}

/// The textures of a material besides its base colour. All but `emissive`
/// are data, read as they are, not as sRGB.
#[derive(Clone, Debug, Default)]
pub struct Maps {
    /// Tangent-space normals (OpenGL convention: green up), 0..1 for -1..1.
    pub normal: Option<Arc<Texture>>,
    /// Roughness in green and metallic in blue, which multiply the factors.
    pub metallic_roughness: Option<Arc<Texture>>,
    /// Ambient occlusion in red: the share of the light from all around (the
    /// ambient light and the environment) that reaches the surface.
    pub occlusion: Option<Arc<Texture>>,
    /// The emitted colour, sRGB, multiplied by the emissive factor.
    pub emissive: Option<Arc<Texture>>,
}

impl From<&ResolvedMaterial3d> for Material {
    fn from(m: &ResolvedMaterial3d) -> Material {
        Material {
            color: m.color.map(|c| c as f32),
            emissive: m.emissive.map(|c| c as f32),
            metallic: m.metallic as f32,
            roughness: m.roughness as f32,
            unlit: m.unlit,
            double_sided: m.double_sided,
            normal_scale: 1.0,
            occlusion_strength: 1.0,
        }
    }
}

pub struct DrawItem {
    /// The mesh, or a deformed mesh's vertices before `deform`.
    pub mesh: Arc<MeshData>,
    /// What moves the mesh's vertices in this frame's pose (a model's morph
    /// targets and skin), which the GPU applies before it draws.
    pub deform: Option<PoseDeform>,
    pub model: Mat4,
    /// The model matrix mirrors (a negative scale), which turns the faces
    /// inside out as seen on screen.
    pub mirrored: bool,
    /// The inverse transpose of the model matrix's 3x3 part.
    pub normal: Mat3,
    pub material: Material,
    pub texture: Option<Arc<Texture>>,
    pub maps: Maps,
    pub cast_shadow: bool,
    pub receive_shadow: bool,
}

impl DrawItem {
    fn translucent(&self) -> bool {
        self.material.color[3] < 1.0 || self.texture.as_ref().is_some_and(|t| t.translucent)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Light {
    /// A direction (toward the light) or a position.
    pub vector: [f32; 3],
    /// 0 for directional, 1 for point, 2 for spot.
    pub kind: u8,
    pub color: [f32; 3],
    pub range: f32,
    /// For a spot light: unit direction the light points.
    pub spot_dir: [f32; 3],
    pub cos_outer: f32,
    pub cos_inner: f32,
    /// The light's shadow maps: empty when it casts none or no object does,
    /// one for a directional or spot light, six (+X, -X, +Y, -Y, +Z, -Z) for
    /// a point light.
    pub shadows: Vec<Shadow>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Fog {
    pub color: [f32; 3],
    /// 1 for linear (`near`, `far`), 2 for exp2 (`density` in `near`).
    pub mode: u8,
    pub near: f32,
    pub far: f32,
}

/// A directional light's shadow map: an orthographic view along the light
/// that fits the objects that cast shadows.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Shadow {
    /// World space to the map's clip space: x and y in -1..1, depth in 0..1.
    pub view_proj: Mat4,
    /// Texels along each side.
    pub map_size: u32,
    /// In depth units: subtracted from a surface's depth before the compare.
    pub bias: f32,
    /// In world units: how far a surface is moved along its normal (times
    /// the sine of its angle to the light) before the lookup.
    pub normal_bias: f32,
    /// Half the filter's width, in texels.
    pub radius: f32,
}

impl Shadow {
    /// The map of a light travelling along `forward`, fitted to the world
    /// space `corners` of the casters' boxes (`None` when there are none).
    fn fit(forward: DVec3, config: &Shadow3d, corners: &[DVec3]) -> Option<Shadow> {
        let extent = |points: Vec<DVec3>| {
            let first = *points.first()?;
            Some(
                points
                    .iter()
                    .fold((first, first), |(lo, hi), p| (lo.min(*p), hi.max(*p))),
            )
        };
        let (lo, hi) = extent(corners.to_vec())?;
        let up = if forward.y.abs() < 0.99 {
            DVec3::Y
        } else {
            DVec3::Z
        };
        let view = look((lo + hi) / 2.0, forward, up);
        let (lo, hi) = extent(corners.iter().map(|p| view.transform_point3(*p)).collect())?;
        // A square map, with a margin of the filter's reach plus two texels
        // so that the filter never reads past the casters.
        let map = f64::from(config.map_size);
        let margin = config.radius.ceil() + 2.0;
        let half = ((hi.x - lo.x).max(hi.y - lo.y) / 2.0).max(1e-6) * map / (map - 2.0 * margin);
        let (cx, cy) = ((lo.x + hi.x) / 2.0, (lo.y + hi.y) / 2.0);
        let texel = 2.0 * half / map;
        // View space looks down -z: depth is -z. The pad keeps the casters
        // inside the depth range after the biases.
        let pad = (config.bias + config.normal_bias + 2.0) * texel;
        let (near, far) = (-hi.z - pad, -lo.z + pad);
        // Centre the view on the casters' box, then project.
        let centred = DMat4::from_translation(DVec3::new(-cx, -cy, 0.0)) * view;
        Some(Shadow {
            view_proj: (orthographic(half, half, near, far) * centred).as_mat4(),
            map_size: config.map_size,
            bias: (config.bias * texel / (far - near)) as f32,
            normal_bias: (config.normal_bias * texel) as f32,
            radius: config.radius as f32,
        })
    }

    /// The perspective shadow map of a spot light at `position` pointing along
    /// unit `forward` with outer cone cosine `cos_outer`, fitted in depth to
    /// the casters' world-space `corners`.
    fn fit_spot(
        position: DVec3,
        forward: DVec3,
        cos_outer: f64,
        config: &Shadow3d,
        corners: &[DVec3],
    ) -> Option<Shadow> {
        let up = if forward.y.abs() < 0.99 {
            DVec3::Y
        } else {
            DVec3::Z
        };
        let view = look(position, forward, up);
        let mut min_depth = f64::INFINITY;
        let mut max_depth = f64::NEG_INFINITY;
        for p in corners {
            let depth = -view.transform_point3(*p).z;
            if depth > 0.0 {
                min_depth = min_depth.min(depth);
                max_depth = max_depth.max(depth);
            }
        }
        if !min_depth.is_finite() {
            return None;
        }
        let map = f64::from(config.map_size);
        let fov = 2.0 * cos_outer.clamp(-1.0, 1.0).acos();
        let half_tan = (fov / 2.0).tan().max(1e-4);
        let fov_extra = 2.0 * ((config.radius.ceil() + 2.0) * 2.0 * half_tan / map).atan();
        let full_fov = (fov + fov_extra).min(170.0_f64.to_radians());
        let mid_depth = (min_depth + max_depth) / 2.0;
        let texel = 2.0 * (full_fov / 2.0).tan() * mid_depth / map;
        let pad = (config.bias + config.normal_bias + 2.0) * texel;
        let far = (max_depth + pad).max(1e-3);
        let near = (min_depth - pad).max(0.05 * far);
        let f = 1.0 / (full_fov / 2.0).tan();
        let depth = near - far;
        let proj = DMat4::from_cols(
            DVec4::new(f, 0.0, 0.0, 0.0),
            DVec4::new(0.0, f, 0.0, 0.0),
            DVec4::new(0.0, 0.0, far / depth, -1.0),
            DVec4::new(0.0, 0.0, near * far / depth, 0.0),
        );
        Some(Shadow {
            view_proj: (proj * view).as_mat4(),
            map_size: config.map_size,
            bias: (config.bias * 1e-3) as f32,
            normal_bias: (config.normal_bias * texel) as f32,
            radius: config.radius as f32,
        })
    }

    /// The six perspective shadow maps of a point light at `position`, one per
    /// cube face in the order +X, -X, +Y, -Y, +Z, -Z (empty when there are no
    /// caster `corners`).
    fn fit_point(position: DVec3, config: &Shadow3d, corners: &[DVec3]) -> Vec<Shadow> {
        if corners.is_empty() {
            return Vec::new();
        }
        let max_dist = corners
            .iter()
            .map(|p| (*p - position).length())
            .fold(0.0_f64, f64::max)
            .max(1e-3);
        let map = f64::from(config.map_size);
        let fov = std::f64::consts::FRAC_PI_2;
        let half_tan = 1.0_f64;
        let fov_extra = 2.0 * ((config.radius.ceil() + 2.0) * 2.0 * half_tan / map).atan();
        let full_fov = (fov + fov_extra).min(170.0_f64.to_radians());
        let mid_depth = max_dist / 2.0;
        let texel = 2.0 * (full_fov / 2.0).tan() * mid_depth / map;
        let pad = (config.bias + config.normal_bias + 2.0) * texel;
        let far = (max_dist + pad).max(1e-3);
        let near = (0.01 * far).max(0.01).min(far * 0.5);
        let f = 1.0 / (full_fov / 2.0).tan();
        let depth = near - far;
        let proj = DMat4::from_cols(
            DVec4::new(f, 0.0, 0.0, 0.0),
            DVec4::new(0.0, f, 0.0, 0.0),
            DVec4::new(0.0, 0.0, far / depth, -1.0),
            DVec4::new(0.0, 0.0, near * far / depth, 0.0),
        );
        // Up is +Y for the horizontal faces (+X, -X, +Z, -Z) and +Z for +Y/-Y,
        // so `forward` is never parallel to `up` in `look()`.
        let faces = [
            (DVec3::X, DVec3::Y),
            (DVec3::NEG_X, DVec3::Y),
            (DVec3::Y, DVec3::Z),
            (DVec3::NEG_Y, DVec3::Z),
            (DVec3::Z, DVec3::Y),
            (DVec3::NEG_Z, DVec3::Y),
        ];
        faces
            .into_iter()
            .map(|(forward, up)| {
                let view = look(position, forward, up);
                Shadow {
                    view_proj: (proj * view).as_mat4(),
                    map_size: config.map_size,
                    bias: (config.bias * 1e-3) as f32,
                    normal_bias: (config.normal_bias * texel) as f32,
                    radius: config.radius as f32,
                }
            })
            .collect()
    }
}

pub struct DrawScene {
    /// The layer's box, in layer pixels.
    pub size: (f64, f64),
    pub msaa: u32,
    /// World to clip space.
    pub view_proj: Mat4,
    pub eye: Vec3,
    pub ambient: [f32; 3],
    /// Directional, point and spot lights, at most `MAX_LIGHTS`.
    pub lights: Vec<Light>,
    /// Opaque items, then translucent ones farthest first; the first
    /// `opaque` are the opaque ones.
    pub items: Vec<DrawItem>,
    pub opaque: usize,
    pub environment: Option<EnvironmentDraw>,
    pub fog: Option<Fog>,
    pub tone_mapping: ToneMapping3d,
    /// What the scene's light is multiplied by before `tone_mapping`.
    pub exposure: f32,
}

/// The environment map as the pass reads it.
pub struct EnvironmentDraw {
    pub map: Arc<Environment>,
    /// What the lighting from the map is multiplied by.
    pub intensity: f32,
    /// World directions to the map's: the picture's turn, undone.
    pub rotation: Mat3,
    /// Drawn behind the objects when there is one.
    pub background: Option<Background>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Background {
    pub intensity: f32,
    /// 0 to 1.
    pub blur: f32,
}

impl DrawScene {
    /// The shadow maps of the lights, with their consecutive slots in order of
    /// lights then faces.
    pub fn shadows(&self) -> impl Iterator<Item = (usize, &Shadow)> {
        self.lights
            .iter()
            .flat_map(|l| l.shadows.iter())
            .enumerate()
    }
}

/// The view matrix of an eye at `eye` looking along the unit vector
/// `forward`, with `up` pointing up on screen.
fn look(eye: DVec3, forward: DVec3, up: DVec3) -> DMat4 {
    let side = forward.cross(up).normalize();
    let up = side.cross(forward);
    DMat4::from_cols(
        DVec4::new(side.x, up.x, -forward.x, 0.0),
        DVec4::new(side.y, up.y, -forward.y, 0.0),
        DVec4::new(side.z, up.z, -forward.z, 0.0),
        DVec4::new(-side.dot(eye), -up.dot(eye), forward.dot(eye), 1.0),
    )
}

/// The orthographic projection of a view `half_width` and `half_height`
/// around the axis, with depth 0 at `near` and 1 at `far`.
fn orthographic(half_width: f64, half_height: f64, near: f64, far: f64) -> DMat4 {
    let depth = near - far;
    DMat4::from_cols(
        DVec4::new(1.0 / half_width, 0.0, 0.0, 0.0),
        DVec4::new(0.0, 1.0 / half_height, 0.0, 0.0),
        DVec4::new(0.0, 0.0, 1.0 / depth, 0.0),
        DVec4::new(0.0, 0.0, near / depth, 1.0),
    )
}

/// The camera as a view matrix and a projection matrix for a layer box of
/// aspect `aspect`. Clip space is wgpu's: x and y in -w..w, y up, z in 0..w.
pub fn view_projection(c: &ResolvedCamera3d, aspect: f64) -> (DMat4, DMat4) {
    let view = look(c.position, (c.target - c.position).normalize(), c.up);
    let depth = c.near - c.far;
    let projection = if c.orthographic {
        orthographic(c.lens / 2.0 * aspect, c.lens / 2.0, c.near, c.far)
    } else {
        let f = 1.0 / (c.lens.to_radians() / 2.0).tan();
        DMat4::from_cols(
            DVec4::new(f / aspect, 0.0, 0.0, 0.0),
            DVec4::new(0.0, f, 0.0, 0.0),
            DVec4::new(0.0, 0.0, c.far / depth, -1.0),
            DVec4::new(0.0, 0.0, c.near * c.far / depth, 0.0),
        )
    };
    (view, projection)
}

/// What the renderer holds for 3D layers besides what the compositor does.
#[derive(Default)]
pub struct Assets3d {
    models: HashMap<String, Arc<Model>>,
    textures: HashMap<String, Arc<Texture>>,
    environments: HashMap<String, Arc<Environment>>,
    /// The meshes of primitives, text and paths, by the spec's `Debug` text.
    meshes: HashMap<String, Arc<MeshData>>,
}

impl Assets3d {
    pub fn insert_model(&mut self, src: String, model: Model) {
        self.models.insert(src, Arc::new(model));
    }

    pub fn insert_texture(&mut self, src: String, texture: Texture) {
        self.textures.insert(src, Arc::new(texture));
    }

    pub fn insert_environment(&mut self, src: String, environment: Environment) {
        self.environments.insert(src, Arc::new(environment));
    }

    pub fn is_empty(&self) -> bool {
        self.models.is_empty() && self.textures.is_empty() && self.environments.is_empty()
    }

    /// Forgets the meshes built from fonts: they are out of date when a
    /// font changes.
    pub fn forget_text(&mut self) {
        self.meshes
            .retain(|key, _| !key.starts_with("Text(") && !key.starts_with("Extrude("));
    }

    fn mesh(&mut self, content: &Content3d, text: &mut TextEngine) -> Result<Arc<MeshData>> {
        let key = format!("{content:?}");
        if let Some(mesh) = self.meshes.get(&key) {
            return Ok(mesh.clone());
        }
        let mesh = match content {
            Content3d::Primitive(g) => primitive(g),
            Content3d::Text(spec) => super::extrude::text(spec, text)?,
            Content3d::Extrude(spec) => super::extrude::path(spec)?,
            Content3d::Model { .. } => unreachable!("models are not built from a spec"),
        };
        let mesh = Arc::new(mesh);
        self.meshes.insert(key, mesh.clone());
        Ok(mesh)
    }

    fn texture(&self, layer: &str, src: &str) -> Result<Arc<Texture>> {
        self.textures.get(src).cloned().ok_or_else(|| {
            Error::Render(format!("layer {layer:?}: texture {src:?} was not loaded"))
        })
    }

    /// The draw list of `scene` for a layer box of `size`.
    pub fn draw_scene(
        &mut self,
        layer: &str,
        scene: &Resolved3d,
        size: (f64, f64),
        text: &mut TextEngine,
    ) -> Result<DrawScene> {
        let (view, projection) = view_projection(&scene.camera, size.0 / size.1);
        let mut ambient = [0.0_f32; 3];
        let mut lights = Vec::new();
        enum ShadowKind {
            Directional {
                direction: DVec3,
                config: Shadow3d,
            },
            Point {
                position: DVec3,
                config: Shadow3d,
            },
            Spot {
                position: DVec3,
                direction: DVec3,
                cos_outer: f64,
                config: Shadow3d,
            },
        }
        // The lights that cast shadows: their index in `lights` and their
        // parameters.
        let mut shadow_lights = Vec::new();
        for light in &scene.lights {
            match light {
                ResolvedLight3d::Ambient { color } => {
                    for (sum, c) in ambient.iter_mut().zip(color) {
                        *sum += *c as f32;
                    }
                }
                ResolvedLight3d::Directional {
                    direction,
                    color,
                    shadow,
                } => {
                    if let Some(config) = shadow {
                        shadow_lights.push((
                            lights.len(),
                            ShadowKind::Directional {
                                direction: *direction,
                                config: *config,
                            },
                        ));
                    }
                    lights.push(Light {
                        vector: (-*direction).as_vec3().to_array(),
                        kind: 0,
                        color: color.map(|c| c as f32),
                        range: 0.0,
                        spot_dir: [0.0; 3],
                        cos_outer: 0.0,
                        cos_inner: 0.0,
                        shadows: Vec::new(),
                    });
                }
                ResolvedLight3d::Point {
                    position,
                    color,
                    range,
                    shadow,
                } => {
                    if let Some(config) = shadow {
                        shadow_lights.push((
                            lights.len(),
                            ShadowKind::Point {
                                position: *position,
                                config: *config,
                            },
                        ));
                    }
                    lights.push(Light {
                        vector: position.as_vec3().to_array(),
                        kind: 1,
                        color: color.map(|c| c as f32),
                        range: *range as f32,
                        spot_dir: [0.0; 3],
                        cos_outer: 0.0,
                        cos_inner: 0.0,
                        shadows: Vec::new(),
                    });
                }
                ResolvedLight3d::Spot {
                    position,
                    direction,
                    cos_outer,
                    cos_inner,
                    color,
                    range,
                    shadow,
                } => {
                    if let Some(config) = shadow {
                        shadow_lights.push((
                            lights.len(),
                            ShadowKind::Spot {
                                position: *position,
                                direction: *direction,
                                cos_outer: *cos_outer,
                                config: *config,
                            },
                        ));
                    }
                    lights.push(Light {
                        vector: position.as_vec3().to_array(),
                        kind: 2,
                        color: color.map(|c| c as f32),
                        range: *range as f32,
                        spot_dir: direction.as_vec3().to_array(),
                        cos_outer: *cos_outer as f32,
                        cos_inner: *cos_inner as f32,
                        shadows: Vec::new(),
                    });
                }
            }
        }
        lights.truncate(MAX_LIGHTS);

        // (item, view-space depth of the middle of its mesh)
        let mut opaque = Vec::new();
        let mut translucent = Vec::new();
        // The corners, in world space, of the boxes of what casts shadows.
        let mut casters = Vec::new();
        for object in &scene.objects {
            let mut add = |mesh: Arc<MeshData>,
                           deform: Option<PoseDeform>,
                           local: &DMat4,
                           material: Material,
                           texture: Option<Arc<Texture>>,
                           maps: Maps| {
                let world = object.world * *local;
                let model = world.as_mat4();
                let linear = Mat3::from_mat4(model);
                // A flattened object has no normals to speak of.
                if linear.determinant().abs() < 1e-12 {
                    return;
                }
                // A deformed mesh's vertices are made on the GPU: its box is
                // one they are sure to be inside.
                let bounds = match &deform {
                    Some(d) => Some(d.bounds),
                    None => mesh.bounds(),
                };
                let centre = bounds.map_or(Vec3::ZERO, |(lo, hi)| (lo + hi) / 2.0);
                let depth = (view * world).transform_point3(centre.as_dvec3()).z;
                if let (true, Some((lo, hi))) = (object.shadowing.cast_shadow, bounds) {
                    casters.extend((0..8).map(|i| {
                        let pick =
                            |bit, a: f32, b: f32| f64::from(if i & bit == 0 { a } else { b });
                        world.transform_point3(DVec3::new(
                            pick(1, lo.x, hi.x),
                            pick(2, lo.y, hi.y),
                            pick(4, lo.z, hi.z),
                        ))
                    }));
                }
                let item = DrawItem {
                    mesh,
                    deform,
                    model,
                    mirrored: linear.determinant() < 0.0,
                    normal: linear.inverse().transpose(),
                    material,
                    texture,
                    maps,
                    cast_shadow: object.shadowing.cast_shadow,
                    receive_shadow: object.shadowing.receive_shadow,
                };
                if item.translucent() {
                    translucent.push((item, depth));
                } else {
                    opaque.push((item, depth));
                }
            };
            let own = object.material.as_ref();
            let own_texture = own
                .and_then(|m| m.texture.as_deref())
                .map(|src| self.texture(layer, src))
                .transpose()?;
            match &object.content {
                Content3d::Model { src, animation } => {
                    let model = self.models.get(src).cloned().ok_or_else(|| {
                        Error::Render(format!("layer {layer:?}: model {src:?} was not loaded"))
                    })?;
                    let at = animation
                        .as_ref()
                        .map(|a| model.playback(&a.clip, a.time, a.looping))
                        .transpose()
                        .map_err(|msg| {
                            Error::Render(format!("layer {layer:?}: model {src:?} {msg}"))
                        })?;
                    let pose = model.pose(at);
                    for placed in model.placed(&pose) {
                        let part = placed.part;
                        match own {
                            Some(m) => add(
                                placed.mesh,
                                placed.deform,
                                &placed.local,
                                m.into(),
                                own_texture.clone(),
                                Maps::default(),
                            ),
                            None => add(
                                placed.mesh,
                                placed.deform,
                                &placed.local,
                                part.material.clone(),
                                part.texture.clone(),
                                part.maps.clone(),
                            ),
                        }
                    }
                }
                content => {
                    let mesh = self.mesh(content, text)?;
                    let material = own
                        .map(Material::from)
                        .unwrap_or_else(|| unreachable!("every object but a model has a material"));
                    add(
                        mesh,
                        None,
                        &DMat4::IDENTITY,
                        material,
                        own_texture,
                        Maps::default(),
                    );
                }
            }
        }
        for (index, kind) in shadow_lights {
            if let Some(light) = lights.get_mut(index) {
                light.shadows = match kind {
                    ShadowKind::Directional { direction, config } => {
                        Shadow::fit(direction, &config, &casters)
                            .into_iter()
                            .collect()
                    }
                    ShadowKind::Point { position, config } => {
                        Shadow::fit_point(position, &config, &casters)
                    }
                    ShadowKind::Spot {
                        position,
                        direction,
                        cos_outer,
                        config,
                    } => Shadow::fit_spot(position, direction, cos_outer, &config, &casters)
                        .into_iter()
                        .collect(),
                };
            }
        }
        // Farthest first: the most negative view-space z.
        translucent.sort_by(|a, b| a.1.total_cmp(&b.1));
        let opaque_count = opaque.len();
        let items = opaque
            .into_iter()
            .chain(translucent)
            .map(|(item, _)| item)
            .collect();
        let environment = scene
            .environment
            .as_ref()
            .map(|e| {
                let map = self.environments.get(&e.src).cloned().ok_or_else(|| {
                    Error::Render(format!(
                        "layer {layer:?}: environment {:?} was not loaded",
                        e.src
                    ))
                })?;
                Ok(EnvironmentDraw {
                    map,
                    intensity: e.intensity as f32,
                    rotation: Mat3::from_rotation_y(-e.rotation as f32),
                    background: e.background.map(|b| Background {
                        intensity: b.intensity as f32,
                        blur: b.blur as f32,
                    }),
                })
            })
            .transpose()?;
        let fog = scene.fog.map(|f| {
            let (mode, near, far) = match f.kind {
                FogKind3d::Linear { near, far } => (1, near as f32, far as f32),
                FogKind3d::Exp2 { density } => (2, density as f32, 0.0),
            };
            Fog {
                color: f.color.map(|c| c as f32),
                mode,
                near,
                far,
            }
        });
        Ok(DrawScene {
            size,
            msaa: scene.msaa,
            view_proj: (projection * view).as_mat4(),
            eye: scene.camera.position.as_vec3(),
            ambient,
            lights,
            items,
            opaque: opaque_count,
            environment,
            fog,
            tone_mapping: scene.tone_mapping,
            exposure: scene.exposure as f32,
        })
    }
}

#[cfg(test)]
mod tests {
    use glam::DVec3;

    use super::*;

    fn camera(orthographic: bool) -> ResolvedCamera3d {
        ResolvedCamera3d {
            orthographic,
            lens: if orthographic { 4.0 } else { 90.0 },
            near: 1.0,
            far: 11.0,
            position: DVec3::new(0.0, 0.0, 5.0),
            target: DVec3::ZERO,
            up: DVec3::Y,
        }
    }

    fn ndc(c: &ResolvedCamera3d, aspect: f64, p: DVec3) -> DVec3 {
        let (v, pr) = view_projection(c, aspect);
        let clip = pr * v * p.extend(1.0);
        clip.truncate() / clip.w
    }

    #[test]
    fn a_perspective_camera_maps_the_frustum_to_wgpu_clip_space() {
        let c = camera(false);
        // 90 degrees: at distance 5 the view is 5 high each way from the axis.
        let top = ndc(&c, 1.0, DVec3::new(0.0, 5.0, 0.0));
        assert!(
            (top - DVec3::new(0.0, 1.0, top.z)).length() < 1e-12,
            "{top:?}"
        );
        let right = ndc(&c, 2.0, DVec3::new(5.0, 0.0, 0.0));
        assert!(
            (right.x - 0.5).abs() < 1e-12,
            "wider boxes see more sideways"
        );
        // Depth is 0 on the near plane and 1 on the far plane.
        assert!(ndc(&c, 1.0, DVec3::new(0.0, 0.0, 4.0)).z.abs() < 1e-12);
        assert!((ndc(&c, 1.0, DVec3::new(0.0, 0.0, -6.0)).z - 1.0).abs() < 1e-12);
        // Things to the camera's right are on the right, whatever the up.
        assert!(ndc(&c, 1.0, DVec3::new(1.0, 0.0, 0.0)).x > 0.0);
    }

    #[test]
    fn an_orthographic_camera_does_not_shrink_with_distance() {
        let c = camera(true);
        let near = ndc(&c, 1.0, DVec3::new(1.0, 1.0, 3.0));
        let far = ndc(&c, 1.0, DVec3::new(1.0, 1.0, -3.0));
        assert!((near.x - 0.5).abs() < 1e-12 && (near.y - 0.5).abs() < 1e-12);
        assert!((far.x - 0.5).abs() < 1e-12 && (far.y - 0.5).abs() < 1e-12);
        assert!(near.z < far.z);
        assert!(ndc(&c, 1.0, DVec3::new(0.0, 0.0, 4.0)).z.abs() < 1e-12);
        assert!((ndc(&c, 1.0, DVec3::new(0.0, 0.0, -6.0)).z - 1.0).abs() < 1e-12);
    }

    #[test]
    fn mips_halve_down_to_one_texel_and_average_in_linear_light() {
        // A 2x2 of black and white averages to sRGB 188 (linear 0.5), not 128.
        let t = Texture::new(
            2,
            2,
            vec![
                0, 0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255,
            ],
        );
        let mips = t.mips(true);
        assert_eq!(mips.len(), 2);
        assert_eq!((mips[1].0, mips[1].1), (1, 1));
        assert!(
            (i32::from(mips[1].2[0]) - 188).abs() <= 1,
            "{:?}",
            mips[1].2
        );
        assert_eq!(mips[1].2[3], 255);
        let wide = Texture::new(4, 1, vec![255; 16]);
        let sizes: Vec<_> = wide.mips(true).iter().map(|m| (m.0, m.1)).collect();
        assert_eq!(sizes, [(4, 1), (2, 1), (1, 1)]);
    }

    #[test]
    fn translucent_textures_are_noticed() {
        assert!(!Texture::new(1, 1, vec![1, 2, 3, 255]).translucent);
        assert!(Texture::new(1, 1, vec![1, 2, 3, 254]).translucent);
    }

    /// The corners of the box `lo` to `hi`.
    fn corners(lo: DVec3, hi: DVec3) -> Vec<DVec3> {
        (0..8)
            .map(|i| {
                let pick = |bit, a: f64, b: f64| if i & bit == 0 { a } else { b };
                DVec3::new(
                    pick(1, lo.x, hi.x),
                    pick(2, lo.y, hi.y),
                    pick(4, lo.z, hi.z),
                )
            })
            .collect()
    }

    #[test]
    fn a_shadow_map_fits_the_casters_with_a_margin() {
        let casters = corners(DVec3::new(-1.0, 0.0, -1.0), DVec3::new(1.0, 2.0, 1.0));
        let config = Shadow3d::default();
        let forward = DVec3::new(1.0, -1.0, 0.0).normalize();
        let shadow = Shadow::fit(forward, &config, &casters).unwrap();
        let (mut lo, mut hi) = (Vec3::splat(f32::MAX), Vec3::splat(f32::MIN));
        for p in &casters {
            let clip = shadow.view_proj.project_point3(p.as_vec3());
            lo = lo.min(clip);
            hi = hi.max(clip);
        }
        // Inside the map on x and y, with the room the filter's margin
        // asks for (3 texels of 2048: more than 0.2% a side), and inside
        // the depth range.
        assert!(
            lo.x > -1.0 && lo.y > -1.0 && hi.x < 1.0 && hi.y < 1.0,
            "{lo} {hi}"
        );
        assert!(
            lo.min_element() < -0.99 || hi.max_element() > 0.99,
            "{lo} {hi}"
        );
        assert!(lo.z > 0.0 && hi.z < 1.0, "{lo} {hi}");
        // A point on the light's side of a caster has a smaller depth.
        let toward_light = |p: DVec3| shadow.view_proj.project_point3(p.as_vec3()).z;
        let at = DVec3::new(0.0, 1.0, 0.0);
        assert!(toward_light(at - forward) < toward_light(at));
        assert!(Shadow::fit(forward, &config, &[]).is_none());
    }

    #[test]
    fn a_spot_shadow_map_fits_casters_in_its_perspective_cone() {
        let casters = corners(DVec3::new(-0.5, 0.5, -0.5), DVec3::new(0.5, 1.5, 0.5));
        let config = Shadow3d::default();
        let position = DVec3::new(0.0, 5.0, 0.0);
        let forward = DVec3::NEG_Y;
        let cos_outer = 30.0_f64.to_radians().cos();
        let shadow = Shadow::fit_spot(position, forward, cos_outer, &config, &casters).unwrap();
        for p in &casters {
            let clip = shadow.view_proj * p.as_vec3().extend(1.0);
            assert!(clip.w > 0.0, "{clip}");
            let ndc = clip.truncate() / clip.w;
            assert!(
                ndc.x > -1.0 && ndc.x < 1.0 && ndc.y > -1.0 && ndc.y < 1.0,
                "{ndc}"
            );
            assert!(ndc.z > 0.0 && ndc.z < 1.0, "{ndc}");
        }
        let behind = corners(DVec3::new(-1.0, 6.0, -1.0), DVec3::new(1.0, 8.0, 1.0));
        assert!(Shadow::fit_spot(position, forward, cos_outer, &config, &behind).is_none());
        assert!(Shadow::fit_spot(position, forward, cos_outer, &config, &[]).is_none());
    }

    #[test]
    fn a_point_light_fits_six_cube_face_shadow_maps() {
        let casters = corners(DVec3::splat(-2.0), DVec3::splat(2.0));
        let config = Shadow3d::default();
        let position = DVec3::new(1.0, 2.0, -3.0);
        let shadows = Shadow::fit_point(position, &config, &casters);
        assert_eq!(shadows.len(), 6);
        let dirs = [
            DVec3::X,
            DVec3::NEG_X,
            DVec3::Y,
            DVec3::NEG_Y,
            DVec3::Z,
            DVec3::NEG_Z,
        ];
        for (shadow, dir) in shadows.iter().zip(dirs) {
            let p = (position + dir * 1.5).as_vec3();
            let clip = shadow.view_proj * p.extend(1.0);
            assert!(clip.w > 0.0, "{dir}: {clip}");
            let ndc = clip.truncate() / clip.w;
            assert!(ndc.x.abs() < 1e-5 && ndc.y.abs() < 1e-5, "{dir}: {ndc}");
            assert!(ndc.z > 0.0 && ndc.z < 1.0, "{dir}: {ndc}");
        }
        assert!(Shadow::fit_point(position, &config, &[]).is_empty());
    }

    #[test]
    fn a_light_straight_down_gets_a_map_too() {
        let casters = corners(DVec3::splat(-1.0), DVec3::splat(1.0));
        let shadow = Shadow::fit(DVec3::NEG_Y, &Shadow3d::default(), &casters).unwrap();
        let clip = shadow.view_proj.project_point3(Vec3::ZERO);
        assert!(clip.x.abs() < 1e-6 && clip.y.abs() < 1e-6, "{clip}");
    }

    #[test]
    fn biases_are_in_texels_of_the_fitted_map() {
        let small = corners(DVec3::splat(-1.0), DVec3::splat(1.0));
        let big = corners(DVec3::splat(-10.0), DVec3::splat(10.0));
        let config = Shadow3d::default();
        let a = Shadow::fit(DVec3::NEG_Y, &config, &small).unwrap();
        let b = Shadow::fit(DVec3::NEG_Y, &config, &big).unwrap();
        // Ten times the scene, ten times the world size of a texel.
        assert!((b.normal_bias / a.normal_bias - 10.0).abs() < 1e-3);
        assert!(
            (b.bias - a.bias).abs() < 1e-6,
            "depth is a fraction of the range"
        );
    }
}
