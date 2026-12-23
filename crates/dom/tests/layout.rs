//! Building an island and laying it out: block, flex, grid and inline layout,
//! the containing box and the UA stylesheet.

mod common;

use common::*;
use serde_json::json;

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() < 0.01
}

#[test]
fn island_is_laid_out_in_the_viewport_sized_box() {
    // An absolutely positioned root with `inset: 0` fills the composition.
    let root = el(
        "div",
        "$0",
        "position: absolute; inset: 0",
        vec![el("div", "$0.0", "width: 50%; height: 25%", vec![])],
    );
    let island = resolve(&request(root));
    assert_eq!(bounds(&island, "$0"), (0.0, 0.0, 1000.0, 500.0));
    assert_eq!(bounds(&island, "$0.0"), (0.0, 0.0, 500.0, 125.0));
}

#[test]
fn block_root_takes_the_composition_width_and_margins_are_zero_on_body() {
    let root = el("div", "$0", "height: 40px", vec![]);
    let island = resolve(&request(root));
    // body has no margin, so the root sits at the origin and fills the line.
    assert_eq!(bounds(&island, "$0"), (0.0, 0.0, 1000.0, 40.0));
}

#[test]
fn flex_layout() {
    let root = el(
        "div",
        "$0",
        "display: flex; gap: 10px; width: 400px",
        vec![
            el("div", "$0.0", "flex: 1; height: 20px", vec![]),
            el("div", "$0.1", "width: 100px; height: 30px", vec![]),
            el("div", "$0.2", "flex: 2; height: 10px", vec![]),
        ],
    );
    let island = resolve(&request(root));
    // 400 - 100 - 2 * 10 = 280 shared 1:2.
    let (x0, _, w0, _) = bounds(&island, "$0.0");
    let (x1, _, w1, _) = bounds(&island, "$0.1");
    let (x2, _, w2, _) = bounds(&island, "$0.2");
    assert!(close(x0, 0.0) && close(w0, 280.0 / 3.0), "{x0} {w0}");
    assert!(close(x1, w0 + 10.0) && close(w1, 100.0));
    assert!(close(x2, x1 + 110.0) && close(w2, 560.0 / 3.0), "{x2} {w2}");
}

#[test]
fn grid_layout_with_place_items_and_calc() {
    let root = el(
        "div",
        "$0",
        "display: grid; grid-template-columns: 100px 1fr 2fr; grid-template-rows: 60px 40px; \
         width: calc(100px + 300px); place-items: center; column-gap: 0",
        vec![
            el("div", "$0.0", "width: 20px; height: 20px", vec![]),
            el(
                "div",
                "$0.1",
                "grid-column: span 2; width: 40px; height: 10px",
                vec![],
            ),
            el(
                "div",
                "$0.2",
                "grid-column: 2; grid-row: 2; width: 10px; height: 10px",
                vec![],
            ),
        ],
    );
    let island = resolve(&request(root));
    // Columns: 100, 100, 200. Item 0 centred in the 100 x 60 cell.
    assert_eq!(bounds(&island, "$0.0"), (40.0, 20.0, 20.0, 20.0));
    // Item 1 spans columns 2 and 3 (100..400), centred.
    assert_eq!(bounds(&island, "$0.1"), (100.0 + 130.0, 25.0, 40.0, 10.0));
    // Item 2 in column 2, row 2 (y 60..100).
    assert_eq!(bounds(&island, "$0.2"), (145.0, 75.0, 10.0, 10.0));
}

#[test]
fn inline_layout_wraps_text_and_places_inline_blocks() {
    let root = el(
        "div",
        "$0",
        "width: 300px; font-family: 'DM Sans'; font-size: 20px; line-height: 30px",
        vec![
            text("alpha "),
            el(
                "span",
                "$0.1",
                "display: inline-block; width: 50px; height: 10px",
                vec![],
            ),
            text(" beta gamma delta epsilon zeta eta theta iota kappa lambda"),
        ],
    );
    let island = resolve(&request(root));
    let (x, _, w, _) = bounds(&island, "$0.1");
    assert!(x > 0.0 && close(w, 50.0), "inline-block at x={x} w={w}");
    let (_, _, bw, bh) = bounds(&island, "$0");
    assert_eq!(bw, 300.0);
    // Several 30px lines.
    assert!(bh >= 60.0 && (bh / 30.0).fract() < 0.001, "height {bh}");
}

#[test]
fn ua_stylesheet_gives_chromes_heading_and_paragraph_defaults() {
    let root = el(
        "div",
        "$0",
        "font-family: 'DM Sans'",
        vec![
            el("h1", "$0.0", "", vec![text("Title")]),
            el("p", "$0.1", "", vec![text("body")]),
        ],
    );
    let island = resolve(&request(root));
    let (_, y, _, h) = bounds(&island, "$0.0");
    // h1 is 2em = 32px with 0.67em = 21.44px margins; the first margin collapses
    // through the root into the container (position: relative, no padding).
    assert!(close(y, 21.44), "h1 y {y}");
    assert!(h > 32.0 && h < 50.0, "h1 height {h}");
    let (_, py, _, _) = bounds(&island, "$0.1");
    // 21.44 collapses with the paragraph's 16px margin: the larger wins.
    assert!(close(py, y + h + 21.44), "p y {py}");
}

#[test]
fn native_nodes_are_boxes_of_their_given_size() {
    let root = el(
        "div",
        "$0",
        "padding: 5px",
        vec![
            json!({ "kind": "native", "path": "$0.0", "width": 120.0, "height": 40.0 }),
            json!({ "kind": "native", "path": "$0.1" }),
        ],
    );
    let island = resolve(&request(root));
    assert_eq!(bounds(&island, "$0.0"), (5.0, 5.0, 120.0, 40.0));
    assert_eq!(bounds(&island, "$0.1"), (5.0, 45.0, 0.0, 0.0));
}

/// An `<Img>` of a plain size is a native image, laid out as the `img` it is in Remotion (#220): the same boxes as a
/// real `img` in the same place, whatever the parent.
#[test]
fn a_native_img_is_laid_out_as_an_img() {
    let img = |path: &str, native: bool| {
        if native {
            json!({ "kind": "native", "path": path, "width": 100.0, "height": 80.0, "img": true })
        } else {
            el_attrs("img", path, json!({ "src": "tests/assets/tile.png" }), "width: 100px; height: 80px", vec![])
        }
    };
    let layout = |style: &str, sheet: &str, before: &str, count: usize, native: bool| {
        let mut children = vec![text(before)];
        children.extend((0..count).map(|i| img(&format!("$0.0.{i}"), native)));
        children.push(el("p", "$0.0.9", "margin: 0; height: 10px", vec![]));
        let mut req = request(el("div", "$0", "font-family: DM Sans", vec![el("div", "$0.0", style, children)]));
        req["stylesheets"] = json!([sheet]);
        let island = resolve(&req);
        let mut boxes = vec![bounds(&island, "$0.0"), bounds(&island, "$0.0.9")];
        boxes.extend((0..count).map(|i| bounds(&island, &format!("$0.0.{i}"))));
        boxes
    };
    for (style, sheet, before, count) in [
        ("width: 400px; text-align: center", "", "", 1),
        ("width: 400px; text-align: right", "", "", 1),
        ("width: 400px; text-align: center", "", "beside", 1),
        ("width: 400px", "", "", 3),
        ("width: 250px", "", "", 3),
        ("width: 400px; line-height: 0; text-align: center", "", "", 1),
        ("width: 400px; display: flex; justify-content: center", "", "", 2),
        ("width: 400px; height: 300px; display: flex; flex-direction: column; align-items: center", "", "", 2),
        ("width: 400px; display: grid; grid-template-columns: 1fr 1fr; place-items: center", "", "", 2),
        ("position: absolute; left: 30px; top: 20px", "", "", 1),
        // A sheet's rules for `img` reach it (Tailwind's preflight makes every one a block).
        ("width: 400px; text-align: center", "img { display: block; vertical-align: middle }", "", 2),
        ("width: 400px", "img { margin: 5px auto; display: block }", "", 1),
        ("width: 400px", "img { position: absolute; right: 0; bottom: 0 }", "", 1),
    ] {
        assert_eq!(
            layout(style, sheet, before, count, true),
            layout(style, sheet, before, count, false),
            "{style:?} {sheet:?} {before:?} x{count}"
        );
    }
    let centred = layout("width: 400px; text-align: center", "", "", 1, true);
    assert_eq!(centred[2], (150.0, 0.0, 100.0, 80.0));
    // The line's descent is under the image, which sits on the baseline.
    assert!(centred[0].3 > 90.0, "{:?}", centred[0]);
}

#[test]
fn overlay_natives_leave_the_flow_for_the_corner_of_their_containing_block() {
    // A flow box first, then an overlay: the overlay takes no room and sits at the corner of the positioned root,
    // over the flow box, where an ordinary native would have been placed below it.
    let root = el(
        "div",
        "$0",
        "position: relative; padding: 5px",
        vec![
            el("div", "$0.0", "height: 30px", vec![]),
            json!({ "kind": "native", "path": "$0.1", "width": 120.0, "height": 40.0, "overlay": true }),
            json!({ "kind": "native", "path": "$0.2", "width": 10.0, "height": 10.0 }),
        ],
    );
    let island = resolve(&request(root));
    assert_eq!(bounds(&island, "$0.1"), (0.0, 0.0, 120.0, 40.0));
    // The overlay takes no part in the flow: the next flow box follows the 30 px div directly.
    assert_eq!(bounds(&island, "$0.2"), (5.0, 35.0, 10.0, 10.0));
}

#[test]
fn stylesheets_and_style_elements_apply_in_document_order() {
    let mut req = request(el_attrs(
        "div",
        "$0",
        json!({ "class": "box" }),
        "",
        vec![el(
            "style",
            "$0.0",
            "",
            vec![text(".box { height: 70px } .x::after { content: '&' }")],
        )],
    ));
    req["stylesheets"] = json!([".box { height: 30px; width: 90px }"]);
    let island = resolve(&req);
    // The tree's <style> comes after the imported sheet and wins on height.
    assert_eq!(bounds(&island, "$0"), (0.0, 0.0, 90.0, 70.0));
}

#[test]
fn selectors_chrome_has_and_stylo_ships_off_work() {
    // :has(), :nth-child(of S), @media on the viewport, @supports, @layer order.
    let mut req = request(el(
        "div",
        "$0",
        "",
        vec![
            el_attrs("p", "$0.0", json!({ "class": "a" }), "", vec![]),
            el_attrs("p", "$0.1", json!({ "class": "b" }), "", vec![]),
            el_attrs("p", "$0.2", json!({ "class": "a" }), "", vec![]),
        ],
    ));
    req["stylesheets"] = json!([
        "p { margin: 0; height: 10px } p.b { height: 20px }
         p:has(+ p.b) { height: 30px }
         p:nth-child(2 of .a) { width: 77px }
         @media (min-width: 900px) { p.b { width: 55px } }
         @media (min-width: 1100px) { p.b { width: 11px } }
         @supports (display: grid) { p.b { margin-left: 3px } }
         @layer base, over; @layer over { p.b { height: 25px } } @layer base { p.b { height: 99px !important } }"
    ]);
    let island = resolve(&req);
    assert_eq!(bounds(&island, "$0.0").3, 30.0, ":has");
    assert_eq!(bounds(&island, "$0.2").2, 77.0, ":nth-child(2 of .a)");
    let b = bounds(&island, "$0.1");
    assert_eq!(
        (b.0, b.2),
        (3.0, 55.0),
        "@media on the 1000px viewport, @supports"
    );
    // `!important` in an earlier layer beats a later layer.
    assert_eq!(b.3, 99.0, "@layer");
}

#[test]
fn svg_elements_are_in_the_svg_namespace() {
    use blitz_dom::{local_name, ns};
    let root = el_attrs(
        "svg",
        "$0",
        json!({ "viewBox": "0 0 10 10", "width": "100", "height": "50" }),
        "",
        vec![el_attrs(
            "rect",
            "$0.0",
            json!({ "width": "5", "height": "5" }),
            "",
            vec![],
        )],
    );
    let island = resolve(&request(root));
    let svg = island.doc.get_node(island.node("$0").unwrap()).unwrap();
    let data = svg.element_data().unwrap();
    assert_eq!(data.name.ns, ns!(svg));
    assert_eq!(data.name.local, local_name!("svg"));
    assert_eq!(
        data.attr(local_name!("viewbox"))
            .or(data.attr(local_name!("viewBox"))),
        Some("0 0 10 10")
    );
    let rect = island.doc.get_node(island.node("$0.0").unwrap()).unwrap();
    assert_eq!(rect.element_data().unwrap().name.ns, ns!(svg));
    // A replaced box of the given size.
    assert_eq!(bounds(&island, "$0"), (0.0, 0.0, 100.0, 50.0));
}
