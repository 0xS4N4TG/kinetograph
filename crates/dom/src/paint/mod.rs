//! The painter (packages/cli/skills/kinetograph-markup/references/ENGINE.md §4): a styled, laid-out Blitz document
//! walked in CSS paint order and written as scene layers.
//!
//! Layout is Blitz's (Stylo styles, taffy boxes, Parley lines); everything
//! here is reading that result and emitting `packages/cli/skills/kinetograph-markup/references/SCENE.md` layers:
//!
//! - `walk` is CSS 2.1 Appendix E: each stacking context collects its
//!   descendants' backgrounds, floats, inline content, outlines, normal-flow
//!   layers and positioned layers in separate lists (`Phases`) and writes
//!   them in order.
//! - `deco` draws one box (shadows, background, border, outline), `text` the
//!   glyph runs of an inline formatting context, `effects` the stacking
//!   context properties (transform, opacity, filter, clip-path, mask, blend).
//!
//! Anything that cannot be drawn as Chrome would is reported through
//! `Painter::unsupported`, never drawn wrongly.

mod audit;
mod background;
mod border;
mod border_image;
mod clip;
mod deco;
mod effects;
mod ellipsis;
mod fonts;
mod geom;
mod gradient;
mod grade;
mod images;
mod mat;
mod opt;
mod replaced;
mod retain;
mod shadow;
mod shim;
pub mod svg;
mod table;
mod text;
mod text_stroke;
mod util;

pub use fonts::register_font_path;
pub use shim::{kg_properties, register_properties, shim_css};
pub(crate) use util::{current_color, rgba};

use blitz_dom::{BaseDocument, Node, local_name};
use blitz_traits::node_id::NodeId;
use serde_json::Value;
use style::computed_values::position::T as Position;
use style::computed_values::visibility::T as Visibility;
use style::values::computed::Float;
use style::values::specified::box_::{DisplayInside, DisplayOutside};

use crate::request::{IslandOutput, IslandRequest, Unsupported};

pub use retain::Fragments;

/// Paints a document that `resolve` has styled and laid out.
pub fn paint(doc: &BaseDocument, request: &IslandRequest) -> IslandOutput {
    let mut painter = Painter::new(doc, request);
    let layers = painter.paint_root();
    painter.output(layers)
}

/// A paint that replayed what it could of the last one.
pub struct Retained {
    pub output: IslandOutput,
    /// The fragments of this paint, for the next.
    pub fragments: Fragments,
    /// How many stacking contexts' contents it replayed and how many it painted.
    pub replayed: u64,
    pub painted: u64,
}

/// [`paint`], replaying the stacking contexts of `kept` (the fragments of the
/// last paint of the same document) that `dirty` (what changed in it since,
/// None if that is not known) leaves as they were.
pub fn paint_retaining(
    doc: &BaseDocument,
    request: &IslandRequest,
    kept: Fragments,
    dirty: Option<&crate::dirty::Dirty>,
) -> Retained {
    let mut painter = Painter::new(doc, request);
    painter.retain = Some(retain::Retain::new(kept, dirty));
    let layers = painter.paint_root();
    let retain = painter.retain.take().expect("retaining");
    Retained {
        replayed: retain.replayed,
        painted: retain.painted,
        output: painter.output(layers),
        fragments: retain.into_made(),
    }
}

/// The lists a stacking context (or an element painted as one) collects before
/// writing them out in CSS paint order (CSS 2.1 Appendix E, steps 4 to 7, with
/// Chrome's normal-flow layers).
#[derive(Default)]
struct Phases {
    /// Backgrounds and borders of in-flow, non-positioned blocks (step 4).
    blocks: Vec<Value>,
    /// Floats, each painted as an atomic unit (step 5).
    floats: Vec<Value>,
    /// Inline content, flex and grid items, replaced content (steps 6 and 7).
    inline: Vec<Value>,
    /// Outlines (step 10).
    outlines: Vec<Value>,
    /// Blocks that clip their overflow: painted after the parent's own
    /// content, in tree order, like Chrome's normal-flow paint layers.
    normal: Vec<Value>,
}

impl Phases {
    fn flatten(self) -> Vec<Value> {
        let mut out = self.blocks;
        out.extend(self.floats);
        out.extend(self.inline);
        out.extend(self.normal);
        out.extend(self.outlines);
        out
    }
}

pub(crate) struct Painter<'a> {
    pub doc: &'a BaseDocument,
    pub req: &'a IslandRequest,
    pub unsupported: Vec<Unsupported>,
    unsupported_seen: retain::Ledger<String>,
    ids: retain::Ledger<String>,
    pub camera: Option<Value>,
    /// The node whose background went to the canvas.
    pub canvas_node: Option<NodeId>,
    /// The farthest a blur reaches past its layer, for the scene's margin.
    pub margin_reach: f64,
    /// Nodes `audit` has looked at.
    audited: retain::Ledger<u64>,
    /// The mode (`alpha` or `luminance`) of each mask source group, by id.
    pub mask_modes: std::collections::HashMap<String, &'static str>,
    /// The stacking contexts' contents to replay and to keep (`retain`).
    retain: Option<retain::Retain<'a>>,
}

/// Where a box's border-box top-left corner is in the current frame.
type Origin = (f64, f64);

impl<'a> Painter<'a> {
    fn new(doc: &'a BaseDocument, req: &'a IslandRequest) -> Painter<'a> {
        Painter {
            doc,
            req,
            unsupported: Vec::new(),
            unsupported_seen: Default::default(),
            ids: Default::default(),
            camera: None,
            canvas_node: None,
            margin_reach: 0.0,
            audited: Default::default(),
            mask_modes: Default::default(),
            retain: None,
        }
    }

    /// The island's output for its painted `layers`.
    fn output(self, layers: Vec<Value>) -> IslandOutput {
        IslandOutput {
            layers: opt::optimize(layers),
            unsupported: self.unsupported,
            camera: self.camera,
            margin: (self.margin_reach > 0.0).then(|| self.margin_reach.ceil() as u32),
            blend_space: "srgb",
            probes: Default::default(),
        }
    }

    pub fn node(&self, id: NodeId) -> &'a Node {
        self.doc.get_node(id).expect("a node of the document")
    }

    // ---- identity ----

    /// The value of a `--kg-*` mirror property (`shim`) on `node`, if the
    /// element declared it.
    pub fn kg_value(&self, node: &Node, name: &str) -> Option<String> {
        let v = self.doc.resolved_style_value(node.id, name);
        let v = v.trim();
        (!v.is_empty() && v != "initial").then(|| v.to_string())
    }

    /// The element's host-tree path (`$0.2`): the `data-kg-path` attribute the
    /// front half sets. A node without one (an anonymous block, a pseudo-element,
    /// text) is named by where it sits under the nearest ancestor that has one,
    /// not by its id: Blitz gives a node made again by a restyle a new id, and
    /// the layers of a document edited from the frame before would not be the
    /// layers of one built afresh (the layer cache finds layers by id).
    pub fn path_of(&self, node: &Node) -> String {
        if let Some(path) = attr(node, "data-kg-path") {
            return path.to_string();
        }
        self.path_below_a_path(node)
            .unwrap_or_else(|| format!("n{}", node.id.as_u64()))
    }

    fn path_below_a_path(&self, node: &Node) -> Option<String> {
        let mut slots = Vec::new();
        let mut cur = node;
        loop {
            let parent = self.doc.get_node(cur.parent.or(cur.layout_parent.get())?)?;
            let at = if let Some(i) = parent.children.iter().position(|c| *c == cur.id) {
                format!("c{i}")
            } else if parent.before() == Some(cur.id) {
                "before".to_string()
            } else if parent.after() == Some(cur.id) {
                "after".to_string()
            } else if let Some(i) = parent.anonymous_blocks.iter().position(|c| *c == cur.id) {
                format!("a{i}")
            } else {
                let layout = parent.layout_children.borrow();
                let i = layout.as_ref()?.iter().position(|c| *c == cur.id)?;
                format!("l{i}")
            };
            slots.push(at);
            if let Some(path) = attr(parent, "data-kg-path") {
                slots.reverse();
                return Some(format!("{path}!{}", slots.join(".")));
            }
            cur = parent;
        }
    }

    pub fn tag_of(&self, node: &Node) -> String {
        node.element_data()
            .map(|e| e.name.local.to_string())
            .unwrap_or_else(|| "#text".to_string())
    }

    /// A layer id for `node` and `suffix`: the node's explicit `id` attribute
    /// if it is usable, else its path; unique in the island.
    pub fn layer_id(&mut self, node: &Node, suffix: &str) -> String {
        let explicit =
            attr(node, "id").filter(|id| !id.is_empty() && !id.contains(char::is_whitespace));
        let base = match explicit {
            Some(id) if !suffix.is_empty() || !self.ids.contains(&id.to_string()) => id.to_string(),
            _ => self.path_of(node),
        };
        let mut id = if suffix.is_empty() {
            base.clone()
        } else {
            format!("{base}.{suffix}")
        };
        let mut n = 1;
        while !self.ids.insert(id.clone()) {
            n += 1;
            id = if suffix.is_empty() {
                format!("{base}~{n}")
            } else {
                format!("{base}.{suffix}~{n}")
            };
        }
        id
    }

    /// Reports something that cannot be drawn as Chrome would (once per
    /// element, property and reason).
    pub fn report(&mut self, node: &Node, property: &str, value: impl ToString, reason: &str) {
        let tag = self.tag_of(node);
        let path = format!("{} <{}>", self.path_of(node), tag);
        let value = value.to_string();
        let key = format!("{path}\0{property}\0{reason}\0{value}");
        if !self.unsupported_seen.insert(key) {
            return;
        }
        self.unsupported.push(Unsupported {
            path,
            element: tag,
            property: Some(property.to_string()),
            value: Some(value),
            reason: reason.to_string(),
        });
    }

    /// An element that is not drawn at all.
    pub fn report_element(&mut self, node: &Node, reason: &str) {
        let tag = self.tag_of(node);
        let path = format!("{} <{}>", self.path_of(node), tag);
        let key = format!("{path}\0\0{reason}");
        if !self.unsupported_seen.insert(key) {
            return;
        }
        self.unsupported.push(Unsupported {
            path,
            element: tag,
            property: None,
            value: None,
            reason: reason.to_string(),
        });
    }

    // ---- the root ----

    fn paint_root(&mut self) -> Vec<Value> {
        let root = self.doc.root_element();
        let mut out = Vec::new();
        // The canvas takes the background of the root element, or of the body
        // when the root has none (CSS Backgrounds 3, section 2.11.2).
        let viewport = (self.req.viewport.width, self.req.viewport.height);
        let body = self.body_of(root);
        if let Some((source, _from_body)) = self.canvas_background(root, body) {
            out.extend(self.canvas_layers(source, viewport));
        }
        out.extend(self.retained_content(root));
        out
    }

    fn body_of(&self, root: &'a Node) -> Option<&'a Node> {
        root.children
            .iter()
            .map(|id| self.node(*id))
            .find(|n| n.data.is_element_with_tag_name(&local_name!("body")))
    }

    // ---- stacking contexts ----

    /// The layers inside the frame of the stacking context rooted at `sc`
    /// (origin: its border-box corner): its own box, negative z-index
    /// contexts, then the in-flow phases, then the positioned and positive
    /// z-index ones.
    fn sc_content(&mut self, sc: &'a Node) -> Vec<Value> {
        let mut out = Vec::new();
        let mut flow = Vec::new();
        let mut ph = Phases::default();
        let mut pos: Vec<Value> = Vec::new();
        out.extend(self.decoration(sc, (0.0, 0.0), true));
        if let Some(ctx) = sc.stacking_context.as_ref() {
            for hc in ctx.neg_z_hoisted_children() {
                flow.extend(self.hoisted(sc, hc));
            }
        }
        self.walk(sc, (0.0, 0.0), &mut ph, &mut pos);
        flow.extend(ph.flatten());
        if let Some(ctx) = sc.stacking_context.as_ref() {
            for hc in ctx.pos_z_hoisted_children() {
                pos.extend(self.hoisted(sc, hc));
            }
        }
        // A stacking context that clips its overflow cuts its content (not
        // its own box). The root's overflow is the viewport's.
        if self.clips_overflow(sc) {
            let clips = sc.id != self.doc.root_element().id;
            out.extend(self.clipped_content(sc, (0.0, 0.0), flow, pos, clips));
        } else {
            out.extend(flow);
            out.extend(pos);
        }
        out
    }

    /// A z-indexed context hoisted into `sc`: painted at its place in `sc`'s
    /// frame.
    fn hoisted(&mut self, sc: &'a Node, hc: &blitz_dom::HoistedPaintChild) -> Vec<Value> {
        let child = self.node(hc.node_id);
        let offset = hc.position(self.doc.tree(), sc.id);
        let loc = child.final_layout().location;
        let at = (f64::from(offset.x + loc.x), f64::from(offset.y + loc.y));
        let layers = self.paint_context(child, at);
        self.clip_by_containing_blocks(sc, child, layers)
    }

    /// A box hoisted into `sc`'s frame is still cut by the overflow of the
    /// boxes it is contained in (the chain of its containing blocks up to
    /// `sc`): each clipping one wraps it in a clip group, outermost last.
    fn clip_by_containing_blocks(
        &mut self,
        sc: &'a Node,
        child: &'a Node,
        mut layers: Vec<Value>,
    ) -> Vec<Value> {
        // The containing blocks from the child's up to (not including) `sc`.
        let mut chain: Vec<&'a Node> = Vec::new();
        let mut cur = child.containing_block();
        while let Some(id) = cur {
            if id == sc.id {
                break;
            }
            let n = self.node(id);
            chain.push(n);
            cur = n.containing_block();
        }
        if cur.is_none() {
            // `sc` is not above the child in the chain: nothing to say.
            return layers;
        }
        // Positions in `sc`'s frame, from the top of the chain down.
        let mut origins = Vec::with_capacity(chain.len());
        let mut at = (0.0, 0.0);
        for n in chain.iter().rev() {
            let l = n.final_layout().location;
            at = (at.0 + f64::from(l.x), at.1 + f64::from(l.y));
            origins.push(at);
        }
        origins.reverse();
        for (n, origin) in chain.iter().zip(origins) {
            if !self.clips_overflow(n) {
                continue;
            }
            let Some(clip) = self.overflow_clip(n, origin) else {
                continue;
            };
            let id = self.layer_id(n, "clipped");
            layers = vec![util::group(&id, layers).set("clip", clip).build()];
        }
        layers
    }

    /// An element that makes a stacking context, as a group at `at` in its
    /// parent's frame.
    fn paint_context(&mut self, node: &'a Node, at: Origin) -> Vec<Value> {
        let id = self.layer_id(node, "");
        let children = self.retained_content(node);
        match self.context_group(node, &id, at, children) {
            Some(group) => flatten_plain_group(group),
            None => Vec::new(),
        }
    }

    // ---- the walk (CSS 2.1 Appendix E) ----

    /// Collects what `node` (a block-level box or the root of an element
    /// painted atomically) holds into `ph`, and positioned descendants into
    /// `pos`. `origin` is `node`'s border-box corner in the frame.
    fn walk(&mut self, node: &'a Node, origin: Origin, ph: &mut Phases, pos: &mut Vec<Value>) {
        let parent_flex = node
            .primary_styles()
            .map(|s| {
                matches!(
                    s.clone_display().inside(),
                    DisplayInside::Flex | DisplayInside::Grid
                )
            })
            .unwrap_or(false);

        if node.flags.is_inline_root() {
            self.paint_inline_root(node, origin, ph, pos);
        }
        // Replaced content (an image, a video) of this box.
        if node.element_data().is_some() && self.is_replaced(node) {
            let layers = self.replaced_content(node, origin);
            ph.inline.extend(layers);
        }
        // List markers.
        if node
            .element_data()
            .is_some_and(|e| e.list_item_data.is_some())
        {
            let layers = self.list_marker(node, origin);
            ph.inline.extend(layers);
        }

        let children: Vec<NodeId> = node
            .paint_children
            .borrow()
            .as_ref()
            .map(|c| c.iter().copied().collect())
            .unwrap_or_default();
        for cid in children {
            let child = self.node(cid);
            let loc = child.final_layout().location;
            let at = (origin.0 + f64::from(loc.x), origin.1 + f64::from(loc.y));
            if child.is_anonymous() && !is_pseudo_element(node, child) {
                // A box Blitz made to hold inline content among blocks: no box
                // of its own to paint. (A `::before` or `::after` is built as an
                // anonymous node too, but it is a box with a style of its own.)
                self.walk(child, at, ph, pos);
                continue;
            }
            let Some(style) = child.primary_styles() else {
                // An anonymous block: no box of its own.
                self.walk(child, at, ph, pos);
                continue;
            };
            let display = style.clone_display();
            let position = style.clone_position();
            let floated = style.clone_float() != Float::None;
            if display.inside() == DisplayInside::TableCell && self.is_visible(child) {
                // Column, row group and row backgrounds go under the cell's own.
                ph.blocks.extend(self.table_cell_backgrounds(child, at));
            }
            let positioned = !matches!(position, Position::Static);
            let is_sc = self.is_sc(child, parent_flex);
            // An inline that holds a block (`<span><p>..</p></span>`) is laid out as a block.
            let inline_level =
                display.outside() == DisplayOutside::Inline && !child.is_or_contains_block();
            // An atomic inline box of this box's lines (not floated, not out
            // of flow) is painted from the lines (`paint_inline_root`), a
            // stacking context or positioned one too: not again here.
            let out_of_flow = matches!(position, Position::Absolute | Position::Fixed);
            let in_line = node.flags.is_inline_root()
                && inline_level
                && !parent_flex
                && !floated
                && !out_of_flow;
            drop(style);

            if in_line && (is_sc || positioned) {
                // Painted by `paint_inline_root` above.
            } else if is_sc {
                // z-index 0 / auto contexts (non-zero ones were hoisted).
                let layers = self.paint_context(child, at);
                pos.extend(layers);
            } else if positioned {
                let mark = pos.len();
                let layers = self.paint_atomic(child, at, pos);
                let tail = pos.split_off(mark);
                pos.extend(layers);
                pos.extend(tail);
            } else if floated {
                let layers = self.paint_atomic(child, at, pos);
                ph.floats.extend(layers);
            } else if inline_level && !parent_flex {
                // Atomic inline-level boxes are painted from the inline root's
                // lines, in the order the line has them.
            } else if parent_flex {
                let layers = self.paint_atomic(child, at, pos);
                ph.inline.extend(layers);
            } else if self.clips_overflow(child) {
                let layers = self.paint_atomic(child, at, pos);
                ph.normal.extend(layers);
            } else {
                // A block-level box in flow.
                if self.is_visible(child) {
                    ph.blocks.extend(self.decoration(child, at, false));
                }
                self.walk(child, at, ph, pos);
            }
        }
        if node.flags.is_table_root() && self.is_visible(node) {
            ph.blocks.extend(self.collapsed_borders(node, origin));
        }
        // Outline of the box itself (steps 10). The one of a box that clips its overflow is not cut by its own clip:
        // `clipped_content` puts it.
        if node.element_data().is_some() && !self.clips_overflow(node) {
            let outline = self.outline(node, origin);
            ph.outlines.extend(outline);
        }
    }

    /// An element painted as one unit (a float, an inline-block, a flex item,
    /// a positioned box, a block that clips): its own box, then its content in
    /// phases. Positioned descendants go to `pos`, the enclosing stacking
    /// context's list.
    fn paint_atomic(&mut self, node: &'a Node, at: Origin, pos: &mut Vec<Value>) -> Vec<Value> {
        let mut out = Vec::new();
        if self.is_visible(node) {
            out.extend(self.decoration(node, at, false));
        }
        let mut ph = Phases::default();
        if self.clips_overflow(node) {
            // Positioned descendants stay inside the clip (their containing block
            // is in here, and so is the clip); they go last, over the rest.
            let mut local_pos: Vec<Value> = Vec::new();
            self.walk(node, at, &mut ph, &mut local_pos);
            out.extend(self.clipped_content(node, at, ph.flatten(), local_pos, true));
        } else {
            self.walk(node, at, &mut ph, pos);
            out.extend(ph.flatten());
        }
        out
    }

    /// What a box that clips its overflow holds (`flow`, then the `positioned`
    /// over it), cut to the box when `clips`, with the box's own outline: only
    /// the content is cut, never the outline. CSS paints the outline between
    /// the two, which shows when a negative `outline-offset` puts it over the
    /// content; then each is a clip group of its own.
    fn clipped_content(
        &mut self,
        node: &'a Node,
        at: Origin,
        mut flow: Vec<Value>,
        mut positioned: Vec<Value>,
        clips: bool,
    ) -> Vec<Value> {
        let outline = self.outline(node, at);
        let inset = node
            .primary_styles()
            .is_some_and(|s| s.get_outline().outline_offset.to_f32_px() < 0.0);
        if outline.is_empty() || !inset {
            flow.append(&mut positioned);
        }
        let mut out = self.cut_to_box(node, at, flow, clips);
        out.extend(outline);
        out.extend(self.cut_to_box(node, at, positioned, clips));
        out
    }

    /// `content` as a group cut to `node`'s overflow clip (as it is when it is
    /// empty or not `clips`).
    fn cut_to_box(&mut self, node: &'a Node, at: Origin, content: Vec<Value>, clips: bool) -> Vec<Value> {
        if content.is_empty() || !clips {
            return content;
        }
        let id = self.layer_id(node, "content");
        let clip = self.overflow_clip(node, at);
        let group = util::group(&id, content);
        let group = match clip {
            Some(clip) => group.set("clip", clip),
            None => group,
        };
        vec![group.build()]
    }

    // ---- small queries ----

    /// Whether `node` makes a stacking context: Blitz's rule (`is_stacking_context_root`,
    /// which also sorts and hoists) plus what it cannot see (a `url()` filter,
    /// a graded picture).
    pub fn is_sc(&self, node: &Node, parent_flex: bool) -> bool {
        if node.is_stacking_context_root(parent_flex) {
            return true;
        }
        // A `filter` of `url()` references alone is not in Stylo's filter
        // list (the shim mirrors it into `--kg-filter`), but still makes a
        // stacking context.
        if node.is_element()
            && self
                .kg_value(node, "--kg-filter")
                .is_some_and(|f| f != "none")
        {
            return true;
        }
        // A graded picture (HyperFrames' `data-color-grading`) is a group, so the grade covers all of it.
        if node.is_element() && attr(node, grade::GRADE_ATTR).is_some() {
            return true;
        }
        false
    }

    pub fn is_visible(&self, node: &Node) -> bool {
        node.primary_styles()
            .map(|s| s.clone_visibility() == Visibility::Visible)
            .unwrap_or(true)
    }

    pub fn is_replaced(&self, node: &Node) -> bool {
        let Some(e) = node.element_data() else {
            return false;
        };
        let t = &e.name.local;
        *t == local_name!("img")
            || *t == local_name!("video")
            || *t == local_name!("canvas")
            || *t == local_name!("svg")
            || &**t == "kg-native"
    }

    fn clips_overflow(&self, node: &Node) -> bool {
        node.primary_styles().is_some_and(|s| {
            use style::computed_values::overflow_x::T as Overflow;
            let b = s.get_box();
            b.overflow_x != Overflow::Visible || b.overflow_y != Overflow::Visible
        })
    }
}

/// Whether a layer or anything in it blends with, or reads, what is behind
/// it: such layers need the group they are in to stay a buffer of its own.
fn reads_backdrop(layer: &Value) -> bool {
    let blends = layer
        .get("blendMode")
        .and_then(Value::as_str)
        .is_some_and(|m| m != "normal");
    let backdrop = layer
        .get("effects")
        .and_then(Value::as_array)
        .is_some_and(|e| e.iter().any(|e| e["type"] == "backdropBlur"));
    blends
        || backdrop
        || layer
            .get("children")
            .and_then(Value::as_array)
            .is_some_and(|c| c.iter().any(reads_backdrop))
}

/// A stacking context that only has a place (no transform but a move, no
/// opacity, filter, blend, clip, mask or matte) and holds nothing that
/// blends with the backdrop paints as its children would without it, so its
/// children go to its parent, moved: one group fewer.
fn flatten_plain_group(group: Value) -> Vec<Value> {
    let Some(obj) = group.as_object() else {
        return vec![group];
    };
    let plain = obj
        .keys()
        .all(|k| matches!(k.as_str(), "id" | "type" | "children" | "transform"))
        && obj.get("transform").is_none_or(|t| {
            t.as_object()
                .is_some_and(|t| t.keys().all(|k| k == "x" || k == "y"))
        });
    let children = obj.get("children").and_then(Value::as_array);
    if !plain || children.is_none_or(|c| c.iter().any(reads_backdrop)) {
        return vec![group];
    }
    let (dx, dy) = (
        obj.get("transform")
            .and_then(|t| t["x"].as_f64())
            .unwrap_or(0.0),
        obj.get("transform")
            .and_then(|t| t["y"].as_f64())
            .unwrap_or(0.0),
    );
    let mut out = children.cloned().unwrap_or_default();
    for l in &mut out {
        util::shift(l, dx, dy);
    }
    out
}

/// Whether `child` is the `::before` or `::after` of `parent`.
fn is_pseudo_element(parent: &Node, child: &Node) -> bool {
    parent.before() == Some(child.id) || parent.after() == Some(child.id)
}

/// An attribute of an element, by name.
pub fn attr<'n>(node: &'n Node, name: &str) -> Option<&'n str> {
    node.element_data()?
        .attrs()
        .iter()
        .find(|a| &*a.name.local == name)
        .map(|a| &*a.value)
}

/// The border-box size of a laid-out node.
pub fn box_size(node: &Node) -> (f64, f64) {
    let l = node.final_layout();
    (f64::from(l.size.width), f64::from(l.size.height))
}
