//! An element that clips its overflow does not clip its own outline (#219): only what is inside it is cut. The
//! overflow of an ancestor still cuts it.

mod paintkit;

use paintkit::compare;

const RING: [u8; 3] = [128, 0, 128];

/// The box (x, y, width, height) of the pixels of `color` in our picture of `body`, 260 x 260.
fn box_of(name: &str, body: &str, color: [u8; 3]) -> Option<(u32, u32, u32, u32)> {
    let (out, frame, diff) = compare(name, body, 260, 260);
    assert!(out.unsupported.is_empty(), "{name}: {:?}", out.unsupported);
    if let Some(d) = diff {
        // Every rounded edge is anti-aliased a little differently from Chrome's, clipped or not (at most 95 of 255 on
        // this one); a missing or misplaced ring differs by 255.
        let (share, max) = if body.contains("border-radius") { (0.004, 110) } else { (0.001, 255) };
        assert!(d.bad_share < share && d.max <= max, "{name}: {d:?}");
    }
    let mut found: Option<(u32, u32, u32, u32)> = None;
    for (i, px) in frame.rgba.chunks(4).enumerate() {
        if px[..3] == color {
            let (x, y) = (i as u32 % frame.width, i as u32 / frame.width);
            let (l, t, r, b) = found.unwrap_or((x, y, x, y));
            found = Some((l.min(x), t.min(y), r.max(x), b.max(y)));
        }
    }
    found.map(|(l, t, r, b)| (l, t, r - l + 1, b - t + 1))
}

const OUTLINED: &str = "width:100px;height:100px;outline:4px solid purple;outline-offset:6px;overflow:hidden";
const CHILD: &str = "<div style=\"width:150px;height:50px;background:#0a0\"></div>";

#[test]
fn a_box_that_clips_draws_its_own_outline() {
    let at = "position:absolute;left:80px;top:80px";
    for (name, body) in [
        ("empty", format!("<div style=\"{at};{OUTLINED}\"></div>")),
        ("child", format!("<div style=\"{at};{OUTLINED}\">{CHILD}</div>")),
        ("clip", format!("<div style=\"{at};{OUTLINED};overflow:clip\">{CHILD}</div>")),
        ("radius", format!("<div style=\"{at};{OUTLINED};border-radius:30px\">{CHILD}</div>")),
        ("context", format!("<div style=\"{at};{OUTLINED};z-index:1\">{CHILD}</div>")),
        ("block", format!("<div style=\"padding:80px\"><div style=\"{OUTLINED}\">{CHILD}</div><div style=\"height:20px;background:#0a0\"></div></div>")),
        ("float", format!("<div style=\"padding:80px\"><div style=\"float:left;{OUTLINED}\">{CHILD}</div></div>")),
        ("flex", format!("<div style=\"padding:80px;display:flex\"><div style=\"{OUTLINED}\">{CHILD}</div></div>")),
        ("inline-block", format!("<div style=\"padding:80px;font-size:0\"><div style=\"display:inline-block;{OUTLINED}\">{CHILD}</div></div>")),
    ] {
        assert_eq!(
            box_of(&format!("outline-clip-{name}"), &body, RING),
            Some((70, 70, 120, 120)),
            "{name}"
        );
    }
}

#[test]
fn the_overflow_of_an_ancestor_still_cuts_the_outline() {
    let body = format!(
        "<div style=\"position:absolute;left:30px;top:30px;width:145px;height:200px;overflow:hidden;background:#ddd\"><div style=\"margin:50px;{OUTLINED}\">{CHILD}</div></div>"
    );
    // The ring would reach 190; the ancestor ends at 175.
    assert_eq!(box_of("outline-clip-ancestor", &body, RING), Some((70, 70, 105, 120)));
}

/// With a negative offset the outline lies over the content, under what is positioned.
#[test]
fn an_inset_outline_is_over_the_content_and_under_what_is_positioned() {
    let inset = format!("position:absolute;left:80px;top:80px;{OUTLINED};outline-offset:-20px");
    let over = format!("<div style=\"{inset}\">{CHILD}</div>");
    assert_eq!(box_of("outline-clip-inset", &over, RING), Some((96, 96, 68, 68)));
    let under = format!(
        "<div style=\"{inset}\">{}</div>",
        CHILD.replace("style=\"", "style=\"position:absolute;left:0;top:0;")
    );
    assert_eq!(box_of("outline-clip-inset-under", &under, RING), Some((96, 130, 68, 34)));
}
