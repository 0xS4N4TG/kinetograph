//! The 3D layer's pixels: what a few small scenes must draw (the goldens in
//! `golden.rs` cover the looks; these pin the rules).

use std::path::Path;

use kinetograph_core::{Error, Frame, Renderer, Scene, render_still};

const BACKGROUND: [u8; 4] = [0x20, 0x30, 0x40, 0xff];

/// A 100x100 canvas with one 3D layer of the same size, from the layer's
/// `body` (the JSON after its `type`).
fn scene(body: &str) -> Scene {
    let json = format!(
        r##"{{"blendSpace": "linear", "width": 100, "height": 100, "fps": 30, "durationInFrames": 30,
             "background": "#203040",
             "fonts": {{"DM Sans": "../../../../assets/fonts/DMSans-Medium.ttf"}},
             "layers": [{{"id": "s", "type": "scene3d", "width": 100, "height": 100, {body}}}]}}"##
    );
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/scenes");
    Scene::from_json(&json, base).unwrap_or_else(|e| panic!("{e}\n{json}"))
}

fn render(body: &str) -> Frame {
    render_still(scene(body), 0).unwrap()
}

fn px(frame: &Frame, x: usize, y: usize) -> [u8; 4] {
    let i = (y * frame.width as usize + x) * 4;
    frame.rgba[i..i + 4].try_into().unwrap()
}

/// An orthographic camera over a 10 x 10 view, looking down -z from z = 5.
const ORTHO: &str = r#""camera": {"type": "orthographic", "height": 10, "position": [0, 0, 5]}"#;

/// A square of side `side` at depth `z`, unlit.
fn quad(color: &str, side: f64, z: f64, extra: &str) -> String {
    format!(
        r##"{{"type": "mesh", "geometry": {{"kind": "plane", "width": {side}, "height": {side}}},
             "material": {{"color": "{color}", "unlit": true {extra}}}, "position": [0, 0, {z}]}}"##
    )
}

#[test]
fn an_empty_scene_leaves_the_background() {
    let frame = render(r#""objects": []"#);
    assert!(frame.rgba.chunks(4).all(|p| p == BACKGROUND));
}

#[test]
fn an_unlit_object_shows_its_colour_and_the_scene_is_transparent_around_it() {
    let frame = render(&format!(
        r#"{ORTHO}, "objects": [{}]"#,
        quad("#ff8000", 4.0, 0.0, "")
    ));
    assert_eq!(px(&frame, 50, 50), [255, 128, 0, 255]);
    // Outside the square (4 of 10 units: 30..70) the 2D background shows.
    assert_eq!(px(&frame, 10, 50), BACKGROUND);
    assert_eq!(px(&frame, 50, 90), BACKGROUND);
}

#[test]
fn depth_decides_what_is_in_front_not_document_order() {
    let near = quad("#ff0000", 4.0, 1.0, "");
    let far = quad("#0000ff", 6.0, -1.0, "");
    let one = render(&format!(r#"{ORTHO}, "objects": [{near}, {far}]"#));
    let two = render(&format!(r#"{ORTHO}, "objects": [{far}, {near}]"#));
    assert_eq!(one.rgba, two.rgba);
    assert_eq!(px(&one, 50, 50), [255, 0, 0, 255], "the near square");
    assert_eq!(px(&one, 25, 50), [0, 0, 255, 255], "the far one around it");
}

#[test]
fn translucent_objects_blend_farthest_first_in_any_order() {
    let near = quad("#ff0000", 6.0, 1.0, r#", "opacity": 0.5"#);
    let far = quad("#0000ff", 6.0, -1.0, r#", "opacity": 0.5"#);
    let one = render(&format!(r#"{ORTHO}, "objects": [{near}, {far}]"#));
    let two = render(&format!(r#"{ORTHO}, "objects": [{far}, {near}]"#));
    assert_eq!(one.rgba, two.rgba);
    let p = px(&one, 50, 50);
    // Red over blue over the background: more red than blue.
    assert!(p[0] > p[2] + 30, "{p:?}");
    // And one translucent layer over the background mixes with it.
    let half = render(&format!(
        r#"{ORTHO}, "objects": [{}]"#,
        quad("#ffffff", 6.0, 0.0, r#", "opacity": 0.5"#)
    ));
    let p = px(&half, 50, 50);
    // Half white over #203040 in linear light, back in sRGB.
    for (got, bg) in p.iter().zip(BACKGROUND).take(3) {
        assert!(*got > bg && *got < 255, "{p:?}");
    }
    assert!((i32::from(p[0]) - 189).abs() <= 1, "{p:?}");
}

#[test]
fn back_faces_are_culled_unless_the_material_is_double_sided() {
    let turned = |extra: &str| {
        format!(
            r##"{ORTHO}, "objects": [{{"type": "mesh", "geometry": {{"kind": "plane", "width": 4, "height": 4}},
                "material": {{"color": "#ffffff", "unlit": true {extra}}}, "rotation": [0, 180, 0]}}]"##
        )
    };
    let culled = render(&turned(""));
    assert!(culled.rgba.chunks(4).all(|p| p == BACKGROUND));
    let both = render(&turned(r#", "doubleSided": true"#));
    assert_eq!(px(&both, 50, 50), [255, 255, 255, 255]);
}

#[test]
fn a_mirrored_object_is_not_taken_for_its_own_back() {
    // A negative scale turns the triangles inside out on screen; the shader
    // undoes it, so the plane still shows its front.
    let frame = render(&format!(
        r##"{ORTHO}, "objects": [{{"type": "mesh", "geometry": {{"kind": "plane", "width": 4, "height": 4}},
            "material": {{"color": "#ffffff", "unlit": true}}, "scale": [-1, 1, 1]}}]"##
    ));
    assert_eq!(px(&frame, 50, 50), [255, 255, 255, 255]);
}

#[test]
fn msaa_smooths_edges_and_one_sample_does_not() {
    let sphere = |msaa: u32| {
        render(&format!(
            r##""msaa": {msaa}, {ORTHO}, "objects": [{{"type": "mesh", "geometry": {{"kind": "sphere", "radius": 3}},
                "material": {{"color": "#ffffff", "unlit": true}}}}]"##
        ))
    };
    let distinct = |f: &Frame| {
        let mut colours: Vec<[u8; 4]> = f.rgba.chunks(4).map(|p| p.try_into().unwrap()).collect();
        colours.sort();
        colours.dedup();
        colours.len()
    };
    assert_eq!(distinct(&sphere(1)), 2, "the background and the sphere");
    assert!(distinct(&sphere(4)) > 2, "edge pixels in between");
}

#[test]
fn the_layer_box_cuts_the_scene() {
    // A 4x4 box at the middle of the canvas, a scene much bigger than it.
    let json = r##"{"width": 100, "height": 100, "fps": 30, "durationInFrames": 1, "background": "#203040",
        "layers": [{"id": "s", "type": "scene3d", "width": 40, "height": 40,
          "transform": {"x": 30, "y": 30},
          "camera": {"type": "orthographic", "height": 4, "position": [0, 0, 5]},
          "objects": [{"type": "mesh", "geometry": {"kind": "plane", "width": 50, "height": 50},
                       "material": {"color": "#ffffff", "unlit": true}}]}]}"##;
    let frame = render_still(Scene::from_json(json, ".".into()).unwrap(), 0).unwrap();
    assert_eq!(px(&frame, 50, 50), [255, 255, 255, 255]);
    assert_eq!(px(&frame, 31, 31), [255, 255, 255, 255]);
    assert_eq!(px(&frame, 28, 50), BACKGROUND);
    assert_eq!(px(&frame, 50, 72), BACKGROUND);
}

#[test]
fn a_rotated_layer_is_cut_along_its_own_edges() {
    let json = r##"{"width": 100, "height": 100, "fps": 30, "durationInFrames": 1, "background": "#203040",
        "layers": [{"id": "s", "type": "scene3d", "width": 60, "height": 20,
          "transform": {"x": 50, "y": 50, "anchorX": 30, "anchorY": 10, "rotation": 90},
          "camera": {"type": "orthographic", "height": 4, "position": [0, 0, 5]},
          "objects": [{"type": "mesh", "geometry": {"kind": "plane", "width": 50, "height": 50},
                       "material": {"color": "#ffffff", "unlit": true}}]}]}"##;
    let frame = render_still(Scene::from_json(json, ".".into()).unwrap(), 0).unwrap();
    // Turned a quarter, the 60 x 20 box is 20 wide and 60 tall.
    assert_eq!(px(&frame, 50, 25), [255, 255, 255, 255]);
    assert_eq!(px(&frame, 50, 75), [255, 255, 255, 255]);
    assert_eq!(px(&frame, 30, 50), BACKGROUND);
    assert_eq!(px(&frame, 70, 50), BACKGROUND);
}

#[test]
fn lights_obey_lambert_ambient_and_the_inverse_square() {
    let lit = |lights: &str, y: f64| {
        // A rough, non-metal plane, facing +z, seen head on.
        let frame = render(&format!(
            r##"{ORTHO}, "lights": [{lights}], "objects": [{{"type": "mesh",
                "geometry": {{"kind": "plane", "width": 6, "height": 6}},
                "material": {{"color": "#808080", "roughness": 1}}, "position": [0, {y}, 0]}}]"##
        ));
        px(&frame, 50, 50)
    };
    let linear = |v: u8| {
        let v = f64::from(v) / 255.0;
        if v <= 0.04045 {
            v / 12.92
        } else {
            ((v + 0.055) / 1.055).powf(2.4)
        }
    };
    // Ambient light of 1 on a #808080 surface: its own colour back.
    let ambient = lit(r#"{"type": "ambient", "intensity": 1}"#, 0.0);
    assert!((i32::from(ambient[0]) - 128).abs() <= 1, "{ambient:?}");
    // A directional light's Lambert term is the cosine of the angle: 60
    // degrees off the normal gives half of head-on (the little specular of a
    // rough surface aside).
    let head_on = lit(
        r#"{"type": "directional", "direction": [0, 0, -1], "intensity": 1}"#,
        0.0,
    );
    let slanted = lit(
        r#"{"type": "directional", "direction": [0, -0.866025, -0.5], "intensity": 1}"#,
        0.0,
    );
    let ratio = linear(slanted[0]) / linear(head_on[0]);
    assert!(
        (ratio - 0.5).abs() < 0.05,
        "{ratio} ({head_on:?} {slanted:?})"
    );
    // A point light four times as far gives a sixteenth of the light.
    let at = |z: f64| {
        lit(
            &format!(r#"{{"type": "point", "position": [0, 0, {z}], "intensity": 4}}"#),
            0.0,
        )
    };
    let (near, far) = (at(2.0), at(8.0));
    let ratio = linear(far[0]) / linear(near[0]);
    assert!(
        (ratio - 1.0 / 16.0).abs() < 0.01,
        "{ratio} ({near:?} {far:?})"
    );
}

#[test]
fn emission_shows_without_any_light() {
    let frame = render(&format!(
        r##"{ORTHO}, "objects": [{{"type": "mesh", "geometry": {{"kind": "plane", "width": 6, "height": 6}},
            "material": {{"color": "#000000", "emissive": "#00ff00"}}}}]"##
    ));
    assert_eq!(px(&frame, 50, 50), [0, 255, 0, 255]);
}

#[test]
fn a_perspective_camera_shrinks_distant_things_and_an_orthographic_one_does_not() {
    let width_at = |camera: &str, z: f64| {
        let frame = render(&format!(
            r#"{camera}, "objects": [{}]"#,
            quad("#ffffff", 2.0, z, "")
        ));
        (0..100)
            .filter(|&x| px(&frame, x, 50) != BACKGROUND)
            .count()
    };
    let ortho = r#""camera": {"type": "orthographic", "height": 10, "position": [0, 0, 10]}"#;
    let persp = r#""camera": {"fov": 40, "position": [0, 0, 10]}"#;
    assert_eq!(width_at(ortho, 0.0), width_at(ortho, -20.0));
    assert!(
        width_at(persp, -10.0) * 3 < width_at(persp, 5.0) * 2,
        "farther is smaller"
    );
}

#[test]
fn camera_and_objects_animate_with_the_frame() {
    let scene = scene(
        r##""camera": {"type": "orthographic", "height": 10, "position": [[{"frame": 0, "value": 0}, {"frame": 10, "value": 4}], 0, 5],
                       "target": [[{"frame": 0, "value": 0}, {"frame": 10, "value": 4}], 0, 0]},
           "objects": [{"type": "mesh", "geometry": {"kind": "plane", "width": 2, "height": 2},
                        "material": {"color": "#ffffff", "unlit": true}}]"##,
    );
    let mut renderer = Renderer::new(scene).unwrap();
    let start = renderer.render_frame(0).unwrap();
    let moved = renderer.render_frame(10).unwrap();
    assert_eq!(px(&start, 50, 50), [255, 255, 255, 255]);
    // The camera moved 4 units right, so the square is 40 pixels left.
    assert_eq!(px(&moved, 50, 50), BACKGROUND);
    assert_eq!(px(&moved, 10, 50), [255, 255, 255, 255]);
}

#[test]
fn rendering_is_a_pure_function_of_the_frame() {
    let body = r##""camera": {"fov": 40, "position": [0, 1, 7]},
        "lights": [{"type": "ambient", "intensity": 0.3}, {"type": "directional", "direction": [-1, -1, -1]}],
        "objects": [{"type": "mesh", "geometry": {"kind": "torus"}, "material": {"color": "#c77dff", "metallic": 0.4},
                     "rotation": [[{"frame": 0, "value": 0}, {"frame": 29, "value": 200}], 30, 0]},
                    {"type": "text", "text": "Hi", "font": "DM Sans", "position": [0, -1.5, 0]}]"##;
    let a = render_still(scene(body), 7).unwrap().rgba;
    let b = render_still(scene(body), 7).unwrap().rgba;
    assert_eq!(a, b);
    let mut renderer = Renderer::new(scene(body)).unwrap();
    let c = renderer.render_frame(7).unwrap().rgba;
    let other = renderer.render_frame(20).unwrap().rgba;
    let d = renderer.render_frame(7).unwrap().rgba;
    assert_eq!(a, c);
    assert_eq!(c, d);
    assert_ne!(c, other);
}

#[test]
fn a_model_and_a_texture_are_read_from_their_files() {
    let frame = render(
        r##""camera": {"fov": 40, "position": [0, 0.5, 6]},
            "lights": [{"type": "ambient", "intensity": 1}],
            "objects": [{"type": "model", "src": "media/gem.glb"}]"##,
    );
    assert!(
        frame.rgba.chunks(4).any(|p| p != BACKGROUND),
        "the gem is drawn"
    );
}

#[test]
fn missing_files_are_reported_by_name_when_the_renderer_is_built() {
    let missing = |object: &str| {
        let s = scene(&format!(r#""objects": [{object}]"#));
        match Renderer::new(s) {
            Err(e) => e.to_string(),
            Ok(_) => panic!("a missing file must fail"),
        }
    };
    assert!(missing(r#"{"type": "model", "src": "media/nope.glb"}"#).contains("nope.glb"));
    assert!(
        missing(r#"{"type": "mesh", "geometry": {"kind": "box"}, "material": {"texture": "media/nope.png"}}"#)
            .contains("nope.png")
    );
}

#[test]
fn bad_scenes_fail_when_they_load() {
    let json = r##"{"width": 10, "height": 10, "fps": 30, "durationInFrames": 1,
        "layers": [{"id": "s", "type": "scene3d", "width": 10, "height": 10,
          "objects": [{"type": "text", "text": "x", "font": "Nope"}]}]}"##;
    match Scene::from_json(json, ".".into()) {
        Err(Error::Scene(msg)) => assert!(msg.contains("Nope"), "{msg}"),
        other => panic!("expected a scene error, got {:?}", other.err()),
    }
}

// ---- shadows ----

/// A top-down view (10 x 10 units on the 100 x 100 canvas, +x to the right,
/// -z up) of a ground plane and a 2-unit box standing on it, under a light
/// that travels along (1, -1, 0): the box's shadow lies to its right, from
/// x = 1 to x = 3 on the ground. `light` is added to the light's fields,
/// `boxed` and `ground` to the two objects'.
fn shadow_scene(light: &str, boxed: &str, ground: &str) -> Frame {
    render(&format!(
        r##""camera": {{"type": "orthographic", "height": 10, "position": [0, 10, 0], "up": [0, 0, -1]}},
           "lights": [{{"type": "ambient", "intensity": 0.2}},
                      {{"type": "directional", "direction": [1, -1, 0], "intensity": 1 {light}}}],
           "objects": [
             {{"type": "mesh", "geometry": {{"kind": "plane", "width": 12, "height": 12}},
               "material": {{"color": "#ffffff", "roughness": 1}}, "rotation": [-90, 0, 0] {ground}}},
             {{"type": "mesh", "geometry": {{"kind": "box", "width": 2, "height": 2, "depth": 2}},
               "material": {{"color": "#ffffff", "roughness": 1}}, "position": [0, 1, 0] {boxed}}}]"##
    ))
}

const LIGHT_CASTS: &str = r#", "castShadow": true"#;
const CASTS: &str = r#", "castShadow": true"#;
const RECEIVES: &str = r#", "receiveShadow": true"#;

#[test]
fn a_shadow_falls_where_the_light_is_blocked() {
    let frame = shadow_scene(LIGHT_CASTS, CASTS, RECEIVES);
    let off = shadow_scene("", CASTS, RECEIVES);
    // Ground at x = -3 is in the open; at x = 2 it is behind the box.
    let (open, shaded) = (px(&frame, 20, 50), px(&frame, 70, 50));
    assert_eq!(
        open,
        px(&off, 20, 50),
        "the open ground is as lit as without"
    );
    assert!(open[0] > 150, "{open:?}");
    // Left with the ambient light only: 0.2 of white, sRGB 124.
    assert!((i32::from(shaded[0]) - 124).abs() <= 3, "{shaded:?}");
    assert_eq!(
        px(&off, 70, 50),
        open,
        "without a shadow map the ground is lit"
    );
    // Beyond the shadow's end (x = 3, pixel 80) the ground is lit again.
    assert_eq!(px(&frame, 90, 50), open);
}

#[test]
fn the_filter_softens_a_shadows_edge_by_its_radius() {
    let edge = |settings: &str| -> Vec<i32> {
        let light = format!(r#", "castShadow": true, "shadow": {settings}"#);
        let frame = shadow_scene(&light, CASTS, RECEIVES);
        (72..90).map(|x| i32::from(px(&frame, x, 50)[0])).collect()
    };
    let between = |row: &[i32]| row.iter().filter(|&&v| v > 130 && v < 235).count();
    // A coarse map (1.2 pixels a texel) and a wide filter: a soft edge.
    let soft = edge(r#"{"mapSize": 64, "radius": 3}"#);
    let sharp = edge(r#"{"mapSize": 64, "radius": 0}"#);
    assert!(between(&soft) >= 4, "{soft:?}");
    assert!(between(&sharp) < between(&soft), "{sharp:?} {soft:?}");
}

#[test]
fn shadows_need_a_caster_a_receiver_and_a_light_that_casts() {
    let shaded = |light, boxed, ground| px(&shadow_scene(light, boxed, ground), 70, 50)[0];
    assert!(shaded(LIGHT_CASTS, CASTS, RECEIVES) < 130);
    assert!(shaded(LIGHT_CASTS, "", RECEIVES) > 150, "nothing casts");
    assert!(
        shaded(LIGHT_CASTS, CASTS, "") > 150,
        "the ground does not receive"
    );
    assert!(shaded("", CASTS, RECEIVES) > 150, "the light casts none");
}

#[test]
fn a_caster_does_not_shade_itself() {
    let both = format!("{CASTS}{RECEIVES}");
    let frame = shadow_scene(LIGHT_CASTS, &both, RECEIVES);
    let unshadowed = shadow_scene("", "", "");
    // The box's top face seen from above, in the middle of the picture.
    assert_eq!(px(&frame, 50, 50), px(&unshadowed, 50, 50));
}

#[test]
fn shadow_maps_are_deterministic_and_follow_the_frame() {
    let body = r##""camera": {"type": "orthographic", "height": 10, "position": [0, 10, 0], "up": [0, 0, -1]},
        "lights": [{"type": "directional", "direction": [1, -1, 0], "castShadow": true,
                    "shadow": {"mapSize": 512, "radius": 2}}],
        "objects": [
          {"type": "mesh", "geometry": {"kind": "plane", "width": 12, "height": 12},
           "material": {"roughness": 1}, "rotation": [-90, 0, 0], "receiveShadow": true},
          {"type": "mesh", "geometry": {"kind": "sphere", "radius": 1}, "castShadow": true,
           "position": [[{"frame": 0, "value": -3}, {"frame": 29, "value": 0}], 1, 0]}]"##;
    let a = render_still(scene(body), 5).unwrap().rgba;
    assert_eq!(a, render_still(scene(body), 5).unwrap().rgba);
    assert_ne!(a, render_still(scene(body), 20).unwrap().rgba);
}

#[test]
fn a_spot_light_casts_shadows_within_its_cone() {
    // Top-down orthographic view (10 x 10 units on 100 x 100 canvas, +x right, -z up).
    // Spot light at (-1, 5, 0) pointing toward (1, -2.5, 0), angle 35 deg:
    // the 1x1x1 box at (0, 0.5, 0) throws a shadow on the ground at x = 0.5..0.875 (pixel 55..58, y = 50),
    // while ground at (-0.8, 0, 0) (pixel 42, 50) is inside the cone in the open,
    // and ground at (-4.5, 0, 0) (pixel 5, 50) is outside the cone.
    let spot_shadow_scene = |cast: bool| {
        let cast_field = if cast { r#", "castShadow": true"# } else { "" };
        render(&format!(
            r##""camera": {{"type": "orthographic", "height": 10, "position": [0, 10, 0], "up": [0, 0, -1]}},
               "lights": [{{"type": "ambient", "intensity": 0.2}},
                          {{"type": "spot", "position": [-1, 5, 0], "direction": [1, -2.5, 0],
                            "angle": 35, "penumbra": 0.1, "intensity": 20 {cast_field}}}],
               "objects": [
                 {{"type": "mesh", "geometry": {{"kind": "plane", "width": 12, "height": 12}},
                   "material": {{"color": "#ffffff", "roughness": 1}}, "rotation": [-90, 0, 0], "receiveShadow": true}},
                 {{"type": "mesh", "geometry": {{"kind": "box", "width": 1, "height": 1, "depth": 1}},
                   "material": {{"color": "#ffffff", "roughness": 1}}, "position": [0, 0.5, 0], "castShadow": true}}]"##
        ))
    };
    let on = spot_shadow_scene(true);
    let off = spot_shadow_scene(false);
    // In the box's shadow (x = 0.7, pixel 57): only ambient (0.2 -> sRGB ~124).
    let shaded = px(&on, 57, 50);
    assert!((i32::from(shaded[0]) - 124).abs() <= 3, "{shaded:?}");
    assert!(
        px(&off, 57, 50)[0] > 160,
        "lit when castShadow is off: {:?}",
        px(&off, 57, 50)
    );
    // Open ground inside the cone (x = -0.8, pixel 42): lit and identical to castShadow off.
    let open = px(&on, 42, 50);
    assert!(open[0] > 180, "{open:?}");
    assert_eq!(open, px(&off, 42, 50));
    // Outside the cone (x = -4.5, pixel 5): unaffected (only ambient).
    let outside = px(&on, 5, 50);
    assert!((i32::from(outside[0]) - 124).abs() <= 3, "{outside:?}");
    assert_eq!(outside, px(&off, 5, 50));
}

#[test]
fn seven_lights_cast_shadows_and_each_map_keeps_its_own_size() {
    // Before the shadow scene's light: a point light and five directional
    // ones that cast (11 maps) and give no light, at other map sizes.
    let others = |size: u32| {
        let mut lights = vec![format!(
            r#"{{"type": "point", "position": [0, 5, 0], "intensity": 0, "castShadow": true, "shadow": {{"mapSize": {size}}}}}"#
        )];
        lights.extend((0..5).map(|i| {
            format!(
                r#"{{"type": "directional", "direction": [{i}, -1, 1], "intensity": 0, "castShadow": true, "shadow": {{"mapSize": {size}}}}}"#
            )
        }));
        lights.join(",")
    };
    let frame = |own: u32, size: u32| {
        render(&format!(
            r##""camera": {{"type": "orthographic", "height": 10, "position": [0, 10, 0], "up": [0, 0, -1]}},
               "lights": [{{"type": "ambient", "intensity": 0.2}}, {others},
                          {{"type": "directional", "direction": [1, -1, 0], "intensity": 1, "castShadow": true,
                            "shadow": {{"mapSize": {own}}}}}],
               "objects": [
                 {{"type": "mesh", "geometry": {{"kind": "plane", "width": 12, "height": 12}},
                   "material": {{"color": "#ffffff", "roughness": 1}}, "rotation": [-90, 0, 0], "receiveShadow": true}},
                 {{"type": "mesh", "geometry": {{"kind": "box", "width": 2, "height": 2, "depth": 2}},
                   "material": {{"color": "#ffffff", "roughness": 1}}, "position": [0, 1, 0], "castShadow": true}}]"##,
            others = others(size)
        ))
    };
    // The eighth light's map is its twelfth: drawn as the light alone draws it.
    let alone = shadow_scene(LIGHT_CASTS, CASTS, RECEIVES);
    let crowded = frame(2048, 512);
    for x in [20, 70, 90] {
        assert_eq!(px(&crowded, x, 50), px(&alone, x, 50), "x = {x}");
    }
    // A small map among bigger ones (a corner of its layer) is read as the
    // same map alone.
    let small_alone = shadow_scene(
        r#", "castShadow": true, "shadow": {"mapSize": 512}"#,
        CASTS,
        RECEIVES,
    );
    let small_crowded = frame(512, 2048);
    for x in [20, 60, 70, 75, 90] {
        let (a, b) = (px(&small_crowded, x, 50), px(&small_alone, x, 50));
        assert!(
            (i32::from(a[0]) - i32::from(b[0])).abs() <= 1,
            "x = {x}: {a:?} {b:?}"
        );
    }
}

#[test]
fn a_point_light_casts_shadows_across_cube_faces() {
    // Top-down orthographic view (10 x 10 units on 100 x 100 canvas, +x right, -z up).
    // Point light at (-1, 5, 0) above a 1x1x1 box at (0, 0.5, 0) over a ground plane at y = 0:
    // the box casts a shadow onto the ground at x = 0.5..0.875 (pixel 57, 50), while open
    // ground at (-0.8, 0, 0) (pixel 42, 50) is lit as with castShadow off (-Y face).
    let top_down = |cast: bool| {
        let cast_field = if cast { r#", "castShadow": true"# } else { "" };
        render(&format!(
            r##""camera": {{"type": "orthographic", "height": 10, "position": [0, 10, 0], "up": [0, 0, -1]}},
               "lights": [{{"type": "ambient", "intensity": 0.2}},
                          {{"type": "point", "position": [-1, 5, 0], "intensity": 20 {cast_field}}}],
               "objects": [
                 {{"type": "mesh", "geometry": {{"kind": "plane", "width": 12, "height": 12}},
                   "material": {{"color": "#ffffff", "roughness": 1}}, "rotation": [-90, 0, 0], "receiveShadow": true}},
                 {{"type": "mesh", "geometry": {{"kind": "box", "width": 1, "height": 1, "depth": 1}},
                   "material": {{"color": "#ffffff", "roughness": 1}}, "position": [0, 0.5, 0], "castShadow": true}}]"##
        ))
    };
    let on = top_down(true);
    let off = top_down(false);
    let shaded = px(&on, 57, 50);
    assert!((i32::from(shaded[0]) - 124).abs() <= 3, "{shaded:?}");
    assert!(
        px(&off, 57, 50)[0] > 160,
        "lit when castShadow is off: {:?}",
        px(&off, 57, 50)
    );
    let open = px(&on, 42, 50);
    assert!(open[0] > 180, "{open:?}");
    assert_eq!(open, px(&off, 42, 50));

    // A point light at (-2, 1, 0) beside a box at (0, 1, 0) casts a shadow sideways
    // along +x (+X face) onto a vertical wall at x = 3 facing -x.
    let sideways = |cast: bool| {
        let cast_field = if cast { r#", "castShadow": true"# } else { "" };
        render(&format!(
            r##""camera": {{"type": "orthographic", "height": 10, "position": [-5, 1, 0], "target": [3, 1, 0]}},
               "lights": [{{"type": "ambient", "intensity": 0.2}},
                          {{"type": "point", "position": [-2, 1, 0], "intensity": 30 {cast_field}}}],
               "objects": [
                 {{"type": "mesh", "geometry": {{"kind": "plane", "width": 10, "height": 10}},
                   "material": {{"color": "#ffffff", "roughness": 1}}, "position": [3, 1, 0], "rotation": [0, -90, 0], "receiveShadow": true}},
                 {{"type": "mesh", "geometry": {{"kind": "box", "width": 1, "height": 1, "depth": 1}},
                   "material": {{"color": "#ffffff", "roughness": 1}}, "position": [0, 1, 0], "castShadow": true}}]"##
        ))
    };
    let wall_on = sideways(true);
    let wall_off = sideways(false);
    // At y = 2.0 (z = 0), pixel (50, 40) is on the wall inside the box's shadow (y in -0.25..2.25),
    // but above the box itself (y in 0.5..1.5).
    let wall_shaded = px(&wall_on, 50, 40);
    assert!(
        (i32::from(wall_shaded[0]) - 124).abs() <= 3,
        "{wall_shaded:?}"
    );
    assert!(
        px(&wall_off, 50, 40)[0] > 160,
        "wall lit when castShadow is off: {:?}",
        px(&wall_off, 50, 40)
    );
    // At y = 4.0 (z = 0), pixel (50, 20) is on the wall outside the box's shadow: lit as with castShadow off.
    let wall_open = px(&wall_on, 50, 20);
    assert!(wall_open[0] > 150, "{wall_open:?}");
    assert_eq!(wall_open, px(&wall_off, 50, 20));
}

#[test]
fn bad_shadow_settings_name_the_problem() {
    let err = |light: &str| {
        let json = format!(
            r##"{{"width": 10, "height": 10, "fps": 30, "durationInFrames": 1,
                "layers": [{{"id": "s", "type": "scene3d", "width": 10, "height": 10,
                  "lights": [{light}]}}]}}"##
        );
        match Scene::from_json(&json, ".".into()) {
            Err(Error::Scene(msg)) => msg,
            other => panic!("expected a scene error, got {:?}", other.err()),
        }
    };
    let cast = r#"{"type": "directional", "castShadow": true"#;
    assert!(err(&format!(r#"{cast}, "shadow": {{"mapSize": 8192}}}}"#)).contains("mapSize"));
    assert!(err(&format!(r#"{cast}, "shadow": {{"bias": -1}}}}"#)).contains("bias"));
    let spot_cast = r#"{"type": "spot", "position": [0, 5, 0], "castShadow": true"#;
    assert!(err(&format!(r#"{spot_cast}, "shadow": {{"mapSize": 8192}}}}"#)).contains("mapSize"));
    // Every light may cast: eight point lights are 48 maps, which fit at the
    // default 2048 (768 MiB) and not at 4096 (3 GiB).
    let point_cast = r#"{"type": "point", "position": [0, 5, 0], "castShadow": true"#;
    let points = |size: u32| {
        vec![format!(r#"{point_cast}, "shadow": {{"mapSize": {size}}}}}"#); 8].join(",")
    };
    scene(&format!(r#""lights": [{}]"#, points(2048)));
    let msg = err(&points(4096));
    assert!(
        msg.contains("layer \"s\"")
            && msg.contains("48 shadow maps of 4096 x 4096")
            && msg.contains("lower a mapSize"),
        "{msg}"
    );
    // The largest map sets every map's size: one at 4096 among small ones counts as 4096.
    let mixed = vec![format!(r#"{point_cast}, "shadow": {{"mapSize": 512}}}}"#); 7]
        .into_iter()
        .chain([format!(r#"{cast}, "shadow": {{"mapSize": 4096}}}}"#)])
        .collect::<Vec<_>>()
        .join(",");
    assert!(err(&mixed).contains("43 shadow maps of 4096"));
    let five = vec![format!("{cast}}}"); 4]
        .into_iter()
        .chain([format!("{spot_cast}}}")])
        .collect::<Vec<_>>()
        .join(",");
    scene(&format!(r#""lights": [{five}]"#));
}

// ---- environment maps ----

/// A sphere of radius 3 (pixels 20 to 80 of the 100 x 100 view) lit by
/// `environment`, a JSON object, alone.
fn env_sphere(environment: &str, material: &str) -> Frame {
    render(&format!(
        r##"{ORTHO}, "environment": {environment},
            "objects": [{{"type": "mesh", "geometry": {{"kind": "sphere", "radius": 3, "segments": 64, "rings": 32}},
                          "material": {material}}}]"##
    ))
}

/// The picture `src` turned `rotation` degrees, with nothing in the scene:
/// what the background shows when the camera looks down -z.
fn env_background(src: &str, extra: &str) -> Frame {
    render(&format!(
        r##""camera": {{"fov": 40, "position": [0, 0, 5]}},
           "environment": {{"src": "media/{src}", "background": true {extra}}}"##
    ))
}

/// The bands picture's colours, toward -x, -z, +x and +z.
const RED: [u8; 3] = [230, 40, 40];
const GREEN: [u8; 3] = [40, 200, 60];
const BLUE: [u8; 3] = [50, 80, 235];
const YELLOW: [u8; 3] = [240, 220, 50];

fn near(got: [u8; 4], want: [u8; 3], tolerance: i32) {
    for c in 0..3 {
        assert!(
            (i32::from(got[c]) - i32::from(want[c])).abs() <= tolerance,
            "{got:?} is not {want:?} within {tolerance}"
        );
    }
}

#[test]
fn a_white_furnace_lights_a_white_surface_to_its_own_colour() {
    let sphere = |intensity: f64| {
        env_sphere(
            &format!(r#"{{"src": "media/flat.png", "intensity": {intensity}}}"#),
            r##"{"color": "#ffffff", "roughness": 1}"##,
        )
    };
    // Energy is kept: what the diffuse and specular terms give together is
    // within a few percent of 1.
    let p = px(&sphere(1.0), 50, 50);
    assert!((244..=255).contains(&p[0]), "{p:?}");
    // The intensity scales it, in linear light: 0.5 is sRGB 188.
    let half = px(&sphere(0.5), 50, 50);
    assert!((i32::from(half[0]) - 187).abs() <= 5, "{half:?}");
    // None is no light.
    assert_eq!(px(&sphere(0.0), 50, 50), [0, 0, 0, 255]);
}

#[test]
fn a_mirror_shows_the_environment_in_the_direction_it_reflects() {
    let mirror = |extra: &str| {
        env_sphere(
            &format!(r#"{{"src": "media/bands.png" {extra}}}"#),
            r##"{"color": "#ffffff", "metallic": 1, "roughness": 0}"##,
        )
    };
    // Seen from +z: the middle reflects +z, the left -x and the right +x.
    let frame = mirror("");
    near(px(&frame, 50, 50), YELLOW, 25);
    near(px(&frame, 35, 50), RED, 25);
    near(px(&frame, 65, 50), BLUE, 25);
    // The picture turns counter-clockwise seen from above: its red, which
    // was toward -x, is now toward +z, and its yellow toward +x.
    let turned = mirror(r#", "rotation": 90"#);
    near(px(&turned, 50, 50), RED, 25);
    near(px(&turned, 65, 50), YELLOW, 25);
}

#[test]
fn a_rough_surface_sees_a_blurred_environment() {
    let at = |roughness: f64, x: usize| {
        let frame = env_sphere(
            r#"{"src": "media/bands.png"}"#,
            &format!(r##"{{"color": "#ffffff", "metallic": 1, "roughness": {roughness}}}"##),
        );
        px(&frame, x, 50)
    };
    // Between the bands the mirror is one colour or the other; the rough
    // metal mixes them: its red and blue are nearer each other.
    let spread = |p: [u8; 4]| i32::from(p[0]) - i32::from(p[2]);
    let (left_mirror, left_rough) = (at(0.0, 35), at(0.9, 35));
    let (right_mirror, right_rough) = (at(0.0, 65), at(0.9, 65));
    let gap = |a: [u8; 4], b: [u8; 4]| (spread(a) - spread(b)).abs();
    assert!(
        gap(left_rough, right_rough) < gap(left_mirror, right_mirror) * 3 / 4,
        "{left_mirror:?} {right_mirror:?} {left_rough:?} {right_rough:?}"
    );
}

#[test]
fn an_environment_does_not_touch_unlit_surfaces() {
    let frame = env_sphere(
        r#"{"src": "media/bands.png"}"#,
        r##"{"color": "#ff8000", "unlit": true}"##,
    );
    assert_eq!(px(&frame, 50, 50), [255, 128, 0, 255]);
}

#[test]
fn the_background_is_the_environment_seen_through_each_pixel() {
    // The camera looks down -z, which the bands picture paints green; the
    // layer is opaque over its box.
    let frame = env_background("bands.png", "");
    near(px(&frame, 50, 50), GREEN, 6);
    // Across the field of view (40 degrees) it stays within the one band.
    near(px(&frame, 5, 50), GREEN, 6);
    near(px(&frame, 95, 95), GREEN, 6);
    // Turned by 90 degrees the picture's +x, blue, is toward -z.
    near(
        px(&env_background("bands.png", r#", "rotation": 90"#), 50, 50),
        BLUE,
        6,
    );
    // With no `background`, the environment only lights: nothing is drawn.
    let none = render(r#""environment": {"src": "media/bands.png"}"#);
    assert!(none.rgba.chunks(4).all(|p| p == BACKGROUND));
}

#[test]
fn the_background_has_an_intensity_and_a_blur() {
    let half = px(
        &env_background("bands.png", r#", "backgroundIntensity": 0.5"#),
        50,
        50,
    );
    // Green's 200 is linear 0.578; half of it is sRGB 146.
    assert!((i32::from(half[1]) - 146).abs() <= 4, "{half:?}");
    // Blurred all the way it is the average of the sky: the four bands mix
    // into something that leans to no one colour.
    let blurred = px(
        &env_background("bands.png", r#", "backgroundBlur": 1"#),
        50,
        50,
    );
    let spread = blurred[..3].iter().max().unwrap() - blurred[..3].iter().min().unwrap();
    assert!(spread < 100, "{blurred:?}");
}

#[test]
fn objects_are_drawn_over_the_background() {
    let frame = render(&format!(
        r##"{ORTHO}, "environment": {{"src": "media/bands.png", "background": true}},
            "objects": [{}]"##,
        quad("#ff00ff", 4.0, 0.0, "")
    ));
    assert_eq!(px(&frame, 50, 50), [255, 0, 255, 255]);
    near(px(&frame, 10, 10), GREEN, 40);
}

#[test]
fn an_hdr_picture_can_be_brighter_than_white() {
    // The studio's key light is 14 times white: a mirror reflecting it is
    // white, a surface lit only by the sky is not.
    let frame = env_sphere(
        r#"{"src": "media/studio.hdr"}"#,
        r##"{"color": "#ffffff", "metallic": 1, "roughness": 0.05}"##,
    );
    assert!(
        frame.rgba.chunks(4).any(|p| p[..3] == [255, 255, 255]),
        "the key light shows white"
    );
    // And the diffuse, rough side of the same picture is not white anywhere.
    let rough = env_sphere(
        r#"{"src": "media/studio.hdr", "intensity": 0.2}"#,
        r##"{"color": "#808080", "roughness": 1}"##,
    );
    assert!(rough.rgba.chunks(4).all(|p| p[0] < 255));
}

#[test]
fn environments_are_deterministic_and_animate() {
    let body = r##""camera": {"fov": 40, "position": [0, 0, 7]},
        "environment": {"src": "media/studio.hdr", "background": true,
                        "rotation": [{"frame": 0, "value": 0}, {"frame": 29, "value": 120}]},
        "objects": [{"type": "mesh", "geometry": {"kind": "sphere"},
                     "material": {"color": "#c0c0d0", "metallic": 1, "roughness": 0.2}}]"##;
    let a = render_still(scene(body), 6).unwrap().rgba;
    assert_eq!(a, render_still(scene(body), 6).unwrap().rgba);
    let mut renderer = Renderer::new(scene(body)).unwrap();
    let c = renderer.render_frame(6).unwrap().rgba;
    let other = renderer.render_frame(25).unwrap().rgba;
    assert_eq!(a, renderer.render_frame(6).unwrap().rgba);
    assert_eq!(a, c);
    assert_ne!(c, other);
}

#[test]
fn a_bad_environment_is_reported_by_name_when_the_renderer_is_built() {
    let build = |src: &str| {
        let s = scene(&format!(r#""environment": {{"src": "{src}"}}"#));
        match Renderer::new(s) {
            Err(e) => e.to_string(),
            Ok(_) => panic!("{src} must fail"),
        }
    };
    assert!(build("media/nope.hdr").contains("nope.hdr"));
    // Not a picture.
    assert!(build("media/make_env.py").contains("make_env.py"));
}

// ---- glTF animation, morph targets and skins ----

/// `src` in the 100 x 100 orthographic view (10 pixels a unit, the origin at
/// (50, 50), y up), lit by a full ambient light, with `extra` in the model's
/// fields.
fn model_frame(src: &str, extra: &str, frame: u32) -> Frame {
    let body = format!(
        r##"{ORTHO}, "lights": [{{"type": "ambient", "intensity": 1}}],
            "objects": [{{"type": "model", "src": "media/{src}" {extra}}}]"##
    );
    render_still(scene(&body), frame).unwrap()
}

fn drawn(frame: &Frame, x: usize, y: usize) -> bool {
    px(frame, x, y) != BACKGROUND
}

#[test]
fn a_model_without_a_clip_stands_as_the_file_has_it() {
    let frame = model_frame("animated.glb", "", 0);
    // "mover" is a unit cube at the origin, "cubic" one at (0, 2, 0).
    assert!(drawn(&frame, 50, 50) && drawn(&frame, 50, 30));
    assert!(!drawn(&frame, 70, 50) && !drawn(&frame, 60, 30));
    // The time does not matter when there is no clip.
    assert_eq!(frame.rgba, model_frame("animated.glb", "", 20).rgba);
}

#[test]
fn a_clip_moves_the_nodes_it_targets_at_the_time_it_is_given() {
    // One second in, held there: "mover" is two units right, "cubic" is at x = 1.
    let frame = model_frame(
        "animated.glb",
        r#", "animation": "move", "time": 1, "loop": false"#,
        0,
    );
    assert!(drawn(&frame, 70, 50) && !drawn(&frame, 50, 50));
    assert!(drawn(&frame, 60, 30) && !drawn(&frame, 48, 30));
    // The clip can be named by its position in the file.
    let by_index = model_frame(
        "animated.glb",
        r#", "animation": 0, "time": 1, "loop": false"#,
        0,
    );
    assert_eq!(frame.rgba, by_index.rgba);
}

#[test]
fn without_a_time_a_clip_plays_at_the_scenes_own_clock() {
    // The scene runs at 30 fps: frame 15 is half a second in, when "mover"
    // has gone one unit and its STEP scale has doubled it (x from 0 to 2).
    let clip = r#", "animation": "move""#;
    let at_15 = model_frame("animated.glb", clip, 15);
    assert!(drawn(&at_15, 65, 50), "the scaled cube reaches x = 1.5");
    assert!(!drawn(&model_frame("animated.glb", clip, 0), 65, 50));
    // A time of its own, keyframed in frames, is the same clip: frame 15 of
    // a time that runs from 0 to 1 s over 30 frames is 0.5 s.
    let keyed = model_frame(
        "animated.glb",
        r#", "animation": "move", "time": [{"frame": 0, "value": 0}, {"frame": 30, "value": 1}]"#,
        15,
    );
    assert_eq!(at_15.rgba, keyed.rgba);
}

#[test]
fn a_clip_loops_or_holds_its_last_pose() {
    let at = |time: &str, looping: &str| {
        model_frame(
            "animated.glb",
            &format!(r#", "animation": "move", "time": {time} {looping}"#),
            0,
        )
        .rgba
    };
    // 2.25 s into a 1 s clip is 0.25 s into it again, or the clip's end.
    assert_eq!(at("2.25", ""), at("0.25", ""));
    assert_eq!(
        at("2.25", r#", "loop": false"#),
        at("1", r#", "loop": false"#)
    );
    assert_ne!(at("2.25", ""), at("2.25", r#", "loop": false"#));
    // A looping clip is back at its start at its own length.
    assert_eq!(at("1", ""), at("0", ""));
}

#[test]
fn an_unknown_clip_is_an_error_that_names_the_clips_the_file_has() {
    let body =
        r##""objects": [{"type": "model", "src": "media/animated.glb", "animation": "run"}]"##;
    let err = render_still(scene(body), 0)
        .err()
        .expect("no clip called run");
    let text = err.to_string();
    assert!(
        text.contains("\"run\"") && text.contains("move, spin") && text.contains("animated.glb"),
        "{text}"
    );
}

#[test]
fn morph_target_weights_reshape_the_mesh() {
    // The quad's top corners move +x by the weight: at weight 1 the point
    // (1.2, 0.9) is inside it, at weight 0 it is not.
    let at = |time: f64| {
        let clip = format!(r#", "animation": "grow", "time": {time}, "loop": false"#);
        model_frame("morph.glb", &clip, 0)
    };
    assert!(!drawn(&at(0.0), 62, 41));
    assert!(drawn(&at(1.0), 62, 41));
    // Without a clip the mesh's own weight (0.5) applies: the corner is at 1.0.
    let rest = model_frame("morph.glb", "", 0);
    assert!(drawn(&rest, 57, 41) && !drawn(&rest, 62, 41));
}

#[test]
fn a_skinned_mesh_bends_with_its_joints() {
    let at = |time: f64| {
        let clip = format!(r#", "animation": "bend", "time": {time}, "loop": false"#);
        model_frame("skin.glb", &clip, 0)
    };
    let straight = at(0.0);
    let bent = at(1.0);
    // Straight, the bar stands from y = 0 to 2 at x = 0 (rows 50 to 30).
    assert!(drawn(&straight, 50, 32) && !drawn(&straight, 42, 40));
    // Bent 90 degrees about its middle: the upper half lies to the left.
    assert!(drawn(&bent, 42, 40) && !drawn(&bent, 50, 32));
    // Its lower half stays where it was.
    assert!(drawn(&bent, 50, 45));
}

#[test]
fn animated_models_are_a_pure_function_of_the_frame() {
    let body = r##""camera": {"type": "orthographic", "height": 10, "position": [0, 0, 5]},
        "lights": [{"type": "ambient", "intensity": 1}],
        "objects": [{"type": "model", "src": "media/skin.glb", "animation": "bend"},
                    {"type": "model", "src": "media/morph.glb", "animation": "grow", "position": [3, 0, 0]},
                    {"type": "model", "src": "media/animated.glb", "animation": "move", "position": [-3, 0, 0]}]"##;
    let mut renderer = Renderer::new(scene(body)).unwrap();
    let first = renderer.render_frame(9).unwrap().rgba;
    let other = renderer.render_frame(24).unwrap().rgba;
    let again = renderer.render_frame(9).unwrap().rgba;
    assert_eq!(first, again);
    assert_ne!(first, other);
    assert_eq!(first, render_still(scene(body), 9).unwrap().rgba);
}

/// `maps.glb` (four quads in a grid, see `make_anim.py`) under one directional
/// light travelling along `direction`.
fn maps_frame(direction: &str) -> Frame {
    render(&format!(
        r##"{ORTHO}, "lights": [{{"type": "directional", "direction": {direction}, "intensity": 1}}],
            "objects": [{{"type": "model", "src": "media/maps.glb"}}]"##
    ))
}

fn luma(p: [u8; 4]) -> i32 {
    i32::from(p[0]) + i32::from(p[1]) + i32::from(p[2])
}

#[test]
fn a_normal_map_tilts_the_surface_the_light_meets() {
    // The map leans toward +x and +y, so a light that comes from there meets a
    // surface turned toward it, and one from the other side a surface turned away.
    let (map, flat) = ((20, 20), (80, 20));
    // Travelling along -z a little off to -x: the light comes from +x.
    for (direction, brighter) in [
        ("[-1, 0, -0.3]", true),
        ("[0, -1, -0.3]", true),
        ("[1, 0, -0.3]", false),
        ("[0, 1, -0.3]", false),
    ] {
        let frame = maps_frame(direction);
        let (m, f) = (
            luma(px(&frame, map.0, map.1)),
            luma(px(&frame, flat.0, flat.1)),
        );
        assert_eq!(m > f, brighter, "{direction}: mapped {m}, flat {f}");
        assert_ne!(m, f, "{direction}");
    }
    // Head on, the flat quad is the brightest it can be and the mapped one is not.
    let frame = maps_frame("[0, 0, -1]");
    assert!(luma(px(&frame, 20, 20)) < luma(px(&frame, 80, 20)));
}

#[test]
fn a_metallic_roughness_texture_scales_the_factors() {
    let frame = maps_frame("[0, 0, -1]");
    let (dielectric, scaled, metal) = (px(&frame, 80, 20), px(&frame, 20, 80), px(&frame, 80, 80));
    // Metallic 1 times a texture that holds 0 is a dielectric.
    assert_eq!(scaled, dielectric);
    // Metallic 1 with no texture is not: it has no diffuse light.
    assert_ne!(metal, dielectric);
}

/// `occlusion.glb` (the grid of `maps.glb`, with occlusion and emissive
/// textures) under `lights`.
fn occlusion_frame(lights: &str) -> Frame {
    render(&format!(
        r##"{ORTHO}, "lights": [{lights}], "objects": [{{"type": "model", "src": "media/occlusion.glb"}}]"##
    ))
}

#[test]
fn an_occlusion_map_darkens_the_light_from_all_around_by_its_strength() {
    let frame = occlusion_frame(r#"{"type": "ambient", "intensity": 1}"#);
    // No map: white under white ambient light. Occlusion 0 at strength 1:
    // none of it. At strength 0.5: half, which is sRGB 188.
    assert_eq!(px(&frame, 80, 80), [255, 255, 255, 255]);
    assert_eq!(px(&frame, 20, 20), [0, 0, 0, 255]);
    let half = px(&frame, 80, 20);
    for c in &half[..3] {
        assert!((i32::from(*c) - 188).abs() <= 1, "{half:?}");
    }
    // A light with a direction is not occluded.
    let lit =
        occlusion_frame(r#"{"type": "directional", "direction": [0, 0, -1], "intensity": 1}"#);
    assert_eq!(px(&lit, 20, 20), px(&lit, 80, 80));
    // The environment is, as the ambient light is.
    let env = render(&format!(
        r##"{ORTHO}, "environment": {{"src": "media/flat.png"}},
            "objects": [{{"type": "model", "src": "media/occlusion.glb"}}]"##
    ));
    assert_eq!(px(&env, 20, 20), [0, 0, 0, 255]);
    assert!(luma(px(&env, 80, 80)) > 300);
}

#[test]
fn an_emissive_map_colours_the_emission() {
    // A black surface with no light shows only what it emits: the red map
    // times a white factor.
    let frame = occlusion_frame(r#"{"type": "ambient", "intensity": 0}"#);
    assert_eq!(px(&frame, 20, 80), [255, 0, 0, 255]);
    // The quads that emit nothing are black.
    assert_eq!(px(&frame, 80, 80), [0, 0, 0, 255]);
}

#[test]
fn a_spot_light_lights_inside_its_cone_and_matches_a_point_light_at_the_axis() {
    let spot = render(&format!(
        r##"{ORTHO}, "lights": [{{"type": "spot", "position": [0, 0, 2], "direction": [0, 0, -1],
            "angle": 15, "penumbra": 0.2, "color": "#ff8040", "intensity": 4}}],
            "objects": [{{"type": "mesh", "geometry": {{"kind": "plane", "width": 10, "height": 10}},
                "material": {{"color": "#ffffff", "roughness": 1}}}}]"##
    ));
    let point = render(&format!(
        r##"{ORTHO}, "lights": [{{"type": "point", "position": [0, 0, 2],
            "color": "#ff8040", "intensity": 4}}],
            "objects": [{{"type": "mesh", "geometry": {{"kind": "plane", "width": 10, "height": 10}},
                "material": {{"color": "#ffffff", "roughness": 1}}}}]"##
    ));
    let (spot_centre, point_centre) = (px(&spot, 50, 50), px(&point, 50, 50));
    assert!(spot_centre[0] > 100, "{spot_centre:?}");
    for c in 0..3 {
        assert!(
            (i32::from(spot_centre[c]) - i32::from(point_centre[c])).abs() <= 2,
            "spot {spot_centre:?} vs point {point_centre:?}"
        );
    }
    // Outside the 15-degree cone (at z = 0 from z = 2, radius is 2 * tan(15°) ≈ 0.54 units;
    // pixel (10, 50) is at x = -4 units): dark.
    assert_eq!(px(&spot, 10, 50), [0, 0, 0, 255]);
}

#[test]
fn fog_blends_by_distance_and_zero_density_changes_nothing() {
    // Orthographic camera at (0, 0, 5): a plane at z has distance 5 - z at (0, 0, z).
    let linear_at = |z: f64| {
        let frame = render(&format!(
            r##"{ORTHO}, "fog": {{"color": "#00ff00", "near": 2, "far": 8}},
                "objects": [{}]"##,
            quad("#ff0000", 10.0, z, "")
        ));
        px(&frame, 50, 50)
    };
    // dist = 1 <= near (2): object's own colour.
    assert_eq!(linear_at(4.0), [255, 0, 0, 255]);
    // dist = 9 >= far (8): fog colour.
    assert_eq!(linear_at(-4.0), [0, 255, 0, 255]);
    // dist = 5 (midway between 2 and 8): strictly between.
    let mid = linear_at(0.0);
    assert!(
        mid[0] > 0 && mid[0] < 255 && mid[1] > 0 && mid[1] < 255 && mid[2] == 0,
        "{mid:?}"
    );

    // Exp2 fog with density 0 changes nothing; positive density fades toward fog colour.
    let plain = render(&format!(
        r##"{ORTHO}, "objects": [{}]"##,
        quad("#ff0000", 10.0, 0.0, "")
    ));
    let zero_exp2 = render(&format!(
        r##"{ORTHO}, "fog": {{"color": "#00ff00", "density": 0}}, "objects": [{}]"##,
        quad("#ff0000", 10.0, 0.0, "")
    ));
    assert_eq!(plain.rgba, zero_exp2.rgba);
    let dense_exp2 = render(&format!(
        r##"{ORTHO}, "fog": {{"color": "#00ff00", "density": 0.2}}, "objects": [{}]"##,
        quad("#ff0000", 10.0, 0.0, "")
    ));
    let p = px(&dense_exp2, 50, 50);
    assert!(p[0] > 0 && p[0] < 255 && p[1] > 0 && p[1] < 255, "{p:?}");
}

/// A white, rough plane under ambient light of `light`, with `extra` on the
/// layer: the middle pixel, whose light before any tone mapping is `light`.
fn white_under(light: f64, extra: &str) -> [u8; 4] {
    let frame = render(&format!(
        r##"{ORTHO}, {extra} "lights": [{{"type": "ambient", "intensity": {light}}}],
            "objects": [{{"type": "mesh", "geometry": {{"kind": "plane", "width": 6, "height": 6}},
            "material": {{"color": "#ffffff", "roughness": 1}}}}]"##
    ));
    px(&frame, 50, 50)
}

fn grey(p: [u8; 4], want: i32, within: i32) {
    for c in &p[..3] {
        assert!((i32::from(*c) - want).abs() <= within, "{p:?}, want {want}");
    }
    assert_eq!(p[3], 255);
}

#[test]
fn without_tone_mapping_light_above_white_clips() {
    assert_eq!(white_under(1.0, ""), [255, 255, 255, 255]);
    assert_eq!(white_under(4.0, ""), [255, 255, 255, 255]);
    // `none` is the default, and an exposure of 1 changes nothing.
    assert_eq!(
        white_under(0.4, r#""toneMapping": "none", "exposure": 1,"#),
        white_under(0.4, "")
    );
}

#[test]
fn tone_mapping_rolls_off_what_would_clip() {
    // Reinhard is c / (1 + c): 1 gives a half and 4 gives four fifths, which are 188 and 231 in sRGB.
    let reinhard = r#""toneMapping": "reinhard","#;
    grey(white_under(1.0, reinhard), 188, 1);
    grey(white_under(4.0, reinhard), 231, 1);
    // ACES and AgX: the values the curves give for 0.18, 1 and 4, worked out from their definitions.
    let aces = r#""toneMapping": "aces","#;
    grey(white_under(0.18, aces), 127, 2);
    grey(white_under(1.0, aces), 226, 2);
    grey(white_under(4.0, aces), 250, 2);
    let agx = r#""toneMapping": "agx","#;
    grey(white_under(0.18, agx), 128, 2);
    grey(white_under(1.0, agx), 202, 2);
    grey(white_under(4.0, agx), 239, 2);
    // Each keeps apart what clipped to one white, and darker stays darker.
    for curve in [reinhard, aces, agx] {
        let (one, two, four) = (
            white_under(1.0, curve)[0],
            white_under(2.0, curve)[0],
            white_under(4.0, curve)[0],
        );
        assert!(
            one < two && two < four && four < 255,
            "{curve} {one} {two} {four}"
        );
    }
}

#[test]
fn exposure_multiplies_the_light_before_the_curve() {
    // Three times the exposure is three times the light.
    let reinhard = |light: f64, exposure: f64| {
        white_under(
            light,
            &format!(r#""toneMapping": "reinhard", "exposure": {exposure},"#),
        )
    };
    assert_eq!(reinhard(1.0, 3.0), reinhard(3.0, 1.0));
    grey(reinhard(1.0, 3.0), 225, 1);
    // With no curve it still scales the light: half of white is 188 in sRGB.
    grey(white_under(1.0, r#""exposure": 0.5,"#), 188, 1);
    assert_eq!(white_under(1.0, r#""exposure": 0,"#), [0, 0, 0, 255]);
    // And it follows the frame.
    let body = format!(
        r##"{ORTHO}, "toneMapping": "reinhard",
            "exposure": [{{"frame": 0, "value": 1}}, {{"frame": 10, "value": 4}}],
            "lights": [{{"type": "ambient", "intensity": 1}}],
            "objects": [{{"type": "mesh", "geometry": {{"kind": "plane", "width": 6, "height": 6}},
            "material": {{"color": "#ffffff", "roughness": 1}}}}]"##
    );
    grey(px(&render_still(scene(&body), 0).unwrap(), 50, 50), 188, 1);
    grey(px(&render_still(scene(&body), 10).unwrap(), 50, 50), 231, 1);
}

#[test]
fn tone_mapping_covers_unlit_colours_and_the_background_but_not_fog() {
    let reinhard = r#""toneMapping": "reinhard","#;
    // An unlit white is light of 1, like a lit one.
    let unlit = render(&format!(
        r##"{ORTHO}, {reinhard} "objects": [{}]"##,
        quad("#ffffff", 6.0, 0.0, "")
    ));
    grey(px(&unlit, 50, 50), 188, 1);
    // The environment drawn as the background is the scene's light too.
    let plain = px(&env_background("flat.png", ""), 50, 50);
    let mapped = render(&format!(
        r##"{ORTHO}, {reinhard} "environment": {{"src": "media/flat.png", "background": true}}"##
    ));
    let mapped = px(&mapped, 50, 50);
    assert!(
        mapped[0] < plain[0] && mapped[3] == 255,
        "{mapped:?} {plain:?}"
    );
    // Fog is a colour of the picture, mixed in after the curve: an object past `far` is that colour exactly.
    let fogged = render(&format!(
        r##"{ORTHO}, {reinhard} "exposure": 3, "fog": {{"color": "#00ff00", "near": 2, "far": 8}},
            "objects": [{}]"##,
        quad("#ff0000", 10.0, -4.0, "")
    ));
    assert_eq!(px(&fogged, 50, 50), [0, 255, 0, 255]);
}

#[test]
fn tone_mapping_keeps_the_alpha_of_a_translucent_object() {
    let translucent = |extra: &str| {
        let frame = render(&format!(
            r##"{ORTHO}, {extra} "objects": [{}]"##,
            quad("#ffffff80", 6.0, 0.0, "")
        ));
        px(&frame, 50, 50)
    };
    // Half-covering white over the canvas: with the curve it is a dimmer white, covering as much.
    let (plain, mapped) = (
        translucent(""),
        translucent(r#""toneMapping": "reinhard","#),
    );
    assert!(
        mapped[0] < plain[0] && mapped[0] > BACKGROUND[0],
        "{mapped:?} {plain:?}"
    );
    assert_eq!(mapped[3], 255);
}

#[test]
fn bad_spot_light_and_fog_parameters_are_rejected_at_load() {
    let err = |extra: &str| {
        let json = format!(
            r##"{{"width": 10, "height": 10, "fps": 30, "durationInFrames": 1,
                "layers": [{{"id": "my_layer", "type": "scene3d", "width": 10, "height": 10, {extra}}}]}}"##
        );
        match Scene::from_json(&json, ".".into()) {
            Err(Error::Scene(msg)) => msg,
            other => panic!("expected a scene error, got {:?}", other.err()),
        }
    };
    for bad in [
        r#""lights": [{"type": "spot", "position": [0, 0, 0], "angle": 95}]"#,
        r#""lights": [{"type": "spot", "position": [0, 0, 0], "angle": -1}]"#,
        r#""lights": [{"type": "spot", "position": [0, 0, 0], "penumbra": 1.2}]"#,
        r##""fog": {"color": "#ffffff", "near": 10, "far": 5}"##,
        r##""fog": {"color": "#ffffff", "near": -1, "far": 5}"##,
        r##""fog": {"color": "#ffffff", "density": -0.5}"##,
    ] {
        let msg = err(bad);
        assert!(msg.contains("my_layer"), "{bad} -> {msg}");
    }
}

/// A 64 x 64 canvas with a cream background and a group 30 px past it on every side holding a 124 x 124 `scene3d`
/// layer of one unlit orange square that fills it, blurred by `radius` (not at all if 0).
fn overhanging_scene3d(radius: u32) -> Scene {
    let effects = if radius > 0 {
        format!(r#""effects": [{{"type": "blur", "radius": {radius}}}],"#)
    } else {
        String::new()
    };
    let json = format!(
        r##"{{"width": 64, "height": 64, "fps": 30, "durationInFrames": 1, "background": "#f6d9c3",
            "layers": [{{"id": "over", "type": "group", {effects} "transform": {{"x": -30, "y": -30}}, "children": [
              {{"id": "s", "type": "scene3d", "width": 124, "height": 124, {ORTHO},
                "objects": [{}]}}]}}]}}"##,
        quad("#ff8000", 12.0, 0.0, "")
    );
    Scene::from_json(&json, Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/scenes")).unwrap()
}

#[test]
fn a_blurred_scene3d_layer_past_the_canvas_stays_opaque_at_the_edges() {
    // Issue 91: what the wgpu path draws was cut at the canvas before the blur, which faded the frame's edges.
    let sharp = render_still(overhanging_scene3d(0), 0).unwrap();
    let blurred = render_still(overhanging_scene3d(6), 0).unwrap();
    for (x, y) in [(0, 32), (1, 32), (32, 0), (32, 63), (63, 32), (0, 0), (63, 63)] {
        let (a, b) = (px(&sharp, x, y), px(&blurred, x, y));
        for c in 0..3 {
            assert!(a[c].abs_diff(b[c]) <= 5, "({x}, {y}): {a:?} vs {b:?}");
        }
    }
}
