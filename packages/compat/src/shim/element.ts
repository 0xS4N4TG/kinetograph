// What a React ref to a DOM host element is in compat mode (packages/cli/skills/kinetograph-markup/references/ENGINE.md §1, "Readback"): an object that answers like
// a DOM element for measurement. Its boxes and computed styles come from the addon, for the island's current host tree
// (`Readback`, cached by tree generation). Script changes to `style` and attributes are laid over the props; nothing
// is ever drawn from this object, only read.

import { attributeOf, attributesOf } from '../request/attrs.js';
import { cssPropertyName, styleToCss } from '../request/style.js';
import { resolveDocumentUrl } from '../environment.js';
import { srcsetCandidate } from '../request/srcset.js';
import { isDomElement, isSvgTag } from '../request/tags.js';
import type { DomNode } from '../types.js';
import { addonFunction, hasAddonFunction } from '../addon.js';
import { callHandler } from './event-target.js';
import { MediaPlayer, canPlayType } from './media.js';
import { CANVAS_SOURCE, VIDEO_FRAME, fontKey, type CanvasContext2D, type CanvasPicture, type VideoFrameSource, type WebGLContext } from '@kinetographdev/scene';
import type { GlRecorder } from './canvas.js';
import {
  bitmapSide,
  canvasPictureOf,
  canvasReadCommandsOf,
  canvasToBlob,
  canvasToDataUrl,
  contextOfHost,
  DEFAULT_HEIGHT,
  DEFAULT_WIDTH,
  refuseGlPicture,
  registeredFonts,
  resetCanvasOf,
} from './canvas.js';
import { isKnownCssProperty } from './css-names.js';
import { collectionOf, nodeListOf, type HTMLCollection, type NodeList } from './lists.js';
import { GEOMETRY_TAGS, pathMeasure, shapePath } from './geometry.js';
import { AnimationShim, animationsOf, documentTimeline, KeyframeEffectShim, setAnimationTargetResolver, type AnimationTimelineShim } from './animations.js';
import { animatedRect, SVGMatrixShim, SVGPointShim } from './svg-matrix.js';
import { cssTransformMatrix, IDENTITY, mapBox, mulAffine, parseViewBox, svgLength, viewBoxMatrix, type Affine } from './svg-transform.js';
import { parseHtmlFragment } from '../request/html.js';
import { attributeMapOf, AttrShim, type NamedNodeMapShim } from './attributes.js';
import { bodyHost, pageDocument, pageViewport, effectiveParentOf, headHost, htmlHost, overlayOf, propsWithOverlay, rawParentOf, setRawParent, type BoxInfo, type HostElement, type Readback } from './host.js';
import { matches, queryAll, type SelectorContext } from './selector.js';
import {
  clearChildren,
  cloneHost,
  createHostElement,
  createHostText,
  insertChild,
  isConnectedHost,
  isShellHost,
  oldAttribute,
  readbackOfHost,
  recordAttribute,
  removeChild,
  setText,
  type HostText,
} from './tree.js';

export class DOMRectShim {
  constructor(
    readonly x = 0,
    readonly y = 0,
    readonly width = 0,
    readonly height = 0,
  ) {}
  get top(): number {
    return Math.min(this.y, this.y + this.height);
  }
  get left(): number {
    return Math.min(this.x, this.x + this.width);
  }
  get right(): number {
    return Math.max(this.x, this.x + this.width);
  }
  get bottom(): number {
    return Math.max(this.y, this.y + this.height);
  }
  toJSON(): Record<string, number> {
    return { x: this.x, y: this.y, width: this.width, height: this.height, top: this.top, right: this.right, bottom: this.bottom, left: this.left };
  }
  static fromRect(rect: { x?: number; y?: number; width?: number; height?: number } = {}): DOMRectShim {
    return new DOMRectShim(rect.x, rect.y, rect.width, rect.height);
  }
}

/** An `<AbsoluteFill>` (or the wrapper of a `<Sequence>`): the `div` it is in Remotion, which a script sees as one. */
const isFillLayer = (host: HostElement): boolean => host.type === 'kg-layer' && host.props.domFill !== undefined;

const kebab = (name: string): string => cssPropertyName(name);

const IMPORTANT = /\s*!\s*important\s*$/i;

/**
 * What a script's write is stored as: the individual transform properties' initial value, `none` (GSAP writes it to
 * `translate`, `rotate` and `scale` beside its `transform`), is the same as nothing written.
 */
const written = (property: string, value: string): string => (/^(translate|rotate|scale)$/.test(property) && value.trim() === 'none' ? '' : value);

/**
 * Properties whose value is a length (or a list of them): CSSOM gives a bare `0` back as `0px` (`<div style="width:0">`
 * reads `style.width === '0px'`), and a library that animates the property (anime.js) takes its unit from that read.
 */
const LENGTH_PROPERTY =
  /^(?:(?:min-|max-)?(?:width|height)|top|right|bottom|left|inset(?:-(?:block|inline)(?:-start|-end)?)?|margin(?:-[a-z]+)*|padding(?:-[a-z]+)*|border(?:-(?:top|right|bottom|left))?-width|border(?:-(?:top|bottom)-(?:left|right))?-radius|gap|row-gap|column-gap|font-size|letter-spacing|word-spacing|text-indent|flex-basis|outline-(?:width|offset))$/;

function serialized(property: string, value: string): string {
  if (!LENGTH_PROPERTY.test(property) || value.includes('(')) return value;
  return value
    .split(/\s+/)
    .map((token) => (/^[-+]?0+(?:\.0*)?$/.test(token) ? '0px' : token))
    .join(' ');
}

/** `element.style`: the inline style as React gave it, with what a script wrote on top. Properties read as camelCase. */
function inlineStyle(host: HostElement, readbackOf: () => Readback): CSSStyleDeclarationShim {
  /** The stored text of a property, with its `!important` if it has one. */
  const stored = (property: string): string => {
    const overlay = overlayOf(host, false)?.style.get(property);
    if (overlay !== undefined) return overlay;
    const style = host.props.style;
    if (typeof style !== 'object' || style === null) return '';
    for (const [key, value] of Object.entries(style as Record<string, unknown>)) {
      if (cssPropertyName(key) === property) return styleToCss({ [key]: value }).replace(/^[^:]*:\s*/, '');
    }
    return '';
  };
  const read = (property: string): string => serialized(property, stored(property).replace(IMPORTANT, ''));
  const target = {
    getPropertyValue: read,
    getPropertyPriority: (property: string): string => (IMPORTANT.test(stored(kebab(property))) ? 'important' : ''),
    setProperty(property: string, value: string | null, priority = ''): void {
      const old = oldAttribute(host, 'style');
      const important = value !== null && value !== '' && String(priority).toLowerCase() === 'important' ? ' !important' : '';
      overlayOf(host, true)!.style.set(kebab(property), value === null ? '' : written(kebab(property), String(value)) + important);
      readbackOf().touch(host);
      recordAttribute(host, 'style', old);
    },
    removeProperty(property: string): string {
      const old = read(kebab(property));
      const was = oldAttribute(host, 'style');
      overlayOf(host, true)!.style.set(kebab(property), '');
      readbackOf().touch(host);
      recordAttribute(host, 'style', was);
      return old;
    },
    get cssText(): string {
      return styleToCss({ ...(typeof host.props.style === 'object' ? host.props.style : {}), ...Object.fromEntries(overlayOf(host, false)?.style ?? []) });
    },
    set cssText(text: string) {
      const was = oldAttribute(host, 'style');
      const overlay = overlayOf(host, true)!;
      for (const part of text.split(';')) {
        const colon = part.indexOf(':');
        if (colon > 0) {
          const name = part.slice(0, colon).trim().toLowerCase();
          overlay.style.set(name, written(name, part.slice(colon + 1).trim()));
        }
      }
      readbackOf().touch(host);
      recordAttribute(host, 'style', was);
    },
    item: () => '',
    length: 0,
  };
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (typeof prop === 'symbol' || prop in t) return Reflect.get(t, prop, receiver);
      return t.getPropertyValue(kebab(prop));
    },
    set(t, prop, value, receiver) {
      if (typeof prop === 'symbol' || prop === 'cssText') return Reflect.set(t, prop, value, receiver);
      t.setProperty(kebab(prop), value == null ? '' : String(value));
      return true;
    },
    has: (t, prop) => prop in t || (typeof prop === 'string' && isKnownCssProperty(prop)),
  }) as unknown as CSSStyleDeclarationShim;
}

export interface CSSStyleDeclarationShim {
  [property: string]: any;
  getPropertyValue(property: string): string;
  getPropertyPriority(property: string): string;
  setProperty(property: string, value: string | null, priority?: string): void;
  removeProperty(property: string): string;
  cssText: string;
}

/** `getComputedStyle(el)`: values come from the engine's computed style for the island, read when asked for. */
/** The text properties an SVG element inherits, with what the page says when nothing does. */
const SVG_TEXT_DEFAULTS: Record<string, string> = { 'font-size': '16px', 'font-weight': '400', 'font-style': 'normal', 'font-family': 'serif', 'text-anchor': 'start' };

/** An inherited text property of an SVG element from its own attribute or style, or an ancestor's, when the layout has no answer for it. */
function svgTextProperty(host: HostElement, property: string, readback: Readback): string {
  for (let h: HostElement | null = host; h !== null; h = readback.parent(h)) {
    const props = propsWithOverlay(h);
    const style = typeof props.style === 'object' && props.style !== null ? (props.style as Record<string, unknown>) : {};
    const camel = property.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
    const value = style[camel] ?? style[property] ?? props[camel] ?? props[property];
    if (value !== undefined && value !== null && value !== '') {
      return property === 'font-size' && /^[\d.]+$/.test(String(value)) ? `${value}px` : String(value);
    }
  }
  return SVG_TEXT_DEFAULTS[property] ?? '';
}

export function computedStyleOf(host: HostElement, readback: Readback): CSSStyleDeclarationShim {
  const read = (property: string): string => {
    const answer = readback.computed(host, kebab(property)) ?? '';
    if (answer !== '' || !(kebab(property) in SVG_TEXT_DEFAULTS) || !(isSvgTag(host.type) || readback.parent(host)?.type === 'svg')) return answer;
    return svgTextProperty(host, kebab(property), readback);
  };
  const target = {
    getPropertyValue: read,
    getPropertyPriority: () => '',
    setProperty(): void {
      throw new TypeError('getComputedStyle() returns a read-only style');
    },
    removeProperty(): string {
      throw new TypeError('getComputedStyle() returns a read-only style');
    },
    item: () => '',
    length: 0,
    cssText: '',
  };
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (typeof prop === 'symbol' || prop in t) return Reflect.get(t, prop, receiver);
      return read(prop);
    },
    has: (t, prop) => prop in t || (typeof prop === 'string' && isKnownCssProperty(prop)),
  }) as unknown as CSSStyleDeclarationShim;
}

type Listener = ((event: any) => void) | { handleEvent(event: any): void };

const elements = new WeakMap<HostElement, DomElement>();
const players = new WeakMap<HostElement, MediaPlayer>();
const childLists = new WeakMap<HostElement, NodeList<DomElement | DomText>>();
/** A `<template>`'s content: a fragment of its own. */
const templateContents = new WeakMap<HostElement, HostElement>();
const texts = new WeakMap<HostText, DomText>();

/** The DOM-like object for a text node of the host tree (one per node). */
export function domTextFor(host: HostText): DomText {
  let text = texts.get(host);
  if (text === undefined) {
    text = new DomText(host);
    texts.set(host, text);
  }
  return text;
}

/** The object for a host node, whichever kind it is. */
export function domNodeFor(host: DomNode): DomElement | DomText {
  return host.kind === 'element' ? domElementFor(host) : domTextFor(host);
}

/** The host node behind a shim node. */
export function hostNodeOf(value: unknown): DomNode | null {
  return value instanceof DomElement || value instanceof DomText ? value.host : null;
}

/** How selectors read the host tree of a root. */
export function selectorContextOf(readback: Readback, scope?: HostElement): SelectorContext {
  return {
    parent: (h) => readback.parent(h),
    children: (h) => readback.childNodes(h).filter((n): n is HostElement => n.kind === 'element' && isDomElement(n.type)),
    attribute: (h, name) => domElementFor(h, readback).getAttribute(name),
    ...(scope ? { scope } : {}),
  };
}

/** The DOM-like object for a host element (one per host element). */
export function domElementFor(host: HostElement, _readback?: Readback): DomElement {
  let element = elements.get(host);
  if (element === undefined) {
    element = host.type === FRAGMENT ? new DomFragment(host) : new DomElement(host);
    elements.set(host, element);
  }
  return element;
}

/** The host element behind a shim object, or null. */
export function hostOf(value: unknown): HostElement | null {
  return value instanceof DomElement ? value.host : null;
}

setAnimationTargetResolver(hostOf);

export function isDomElementShim(value: unknown): value is DomElement {
  return value instanceof DomElement;
}

type Positioned = DomElement | DomText;

const POSITION = { DISCONNECTED: 1, PRECEDING: 2, FOLLOWING: 4, CONTAINS: 8, CONTAINED_BY: 16, IMPLEMENTATION_SPECIFIC: 32 } as const;
const detachedOrder = new WeakMap<object, number>();
let detachedCount = 0;

/** `a.compareDocumentPosition(b)`: where `b` is relative to `a`, as the DOM's bitmask. */
function documentPosition(a: Positioned, b: unknown): number {
  const document = (globalThis as { document?: unknown }).document;
  if (b === document && b !== undefined) return POSITION.CONTAINS | POSITION.PRECEDING;
  if (!(b instanceof DomElement) && !(b instanceof DomText)) throw new TypeError("Failed to execute 'compareDocumentPosition': parameter 1 is not of type 'Node'.");
  if (a === b) return 0;
  const chain = (n: Positioned): Positioned[] => {
    const out: Positioned[] = [n];
    for (let p = n.parentElement; p !== null; p = p.parentElement) out.push(p);
    return out;
  };
  const up = chain(a);
  const other = chain(b);
  if (up.at(-1) !== other.at(-1)) {
    // Two trees: which comes first is arbitrary but the same each time, and opposite when asked the other way round.
    const order = (n: Positioned): number => {
      const root = n.host as object;
      if (!detachedOrder.has(root)) detachedOrder.set(root, detachedCount++);
      return detachedOrder.get(root)!;
    };
    return POSITION.DISCONNECTED | POSITION.IMPLEMENTATION_SPECIFIC | (order(up.at(-1)!) < order(other.at(-1)!) ? POSITION.FOLLOWING : POSITION.PRECEDING);
  }
  if (up.includes(b)) return POSITION.CONTAINS | POSITION.PRECEDING;
  if (other.includes(a)) return POSITION.CONTAINED_BY | POSITION.FOLLOWING;
  // The two branches below their closest common ancestor: whichever sits first in that ancestor's children comes first.
  let i = up.length - 1;
  let j = other.length - 1;
  while (i > 0 && j > 0 && up[i - 1] === other[j - 1]) {
    i--;
    j--;
  }
  const ancestor = up[i] as DomElement;
  const kids = ancestor.childNodes;
  return kids.indexOf(other[j - 1]!) < kids.indexOf(up[i - 1]!) ? POSITION.PRECEDING : POSITION.FOLLOWING;
}

const TEXT_TAGS = new Set(['text', 'tspan']);
const VIEWBOX_TAGS = new Set(['svg', 'symbol', 'marker', 'pattern', 'view']);
/** The HTML elements whose IDL attribute of each name reflects the content attribute (HTML, "reflect"). */
const REFLECTED: Record<string, Set<string>> = {
  src: new Set(['img', 'video', 'audio', 'source', 'track', 'script', 'iframe', 'embed', 'input']),
  srcset: new Set(['img', 'source']),
  sizes: new Set(['img', 'source']),
  alt: new Set(['img', 'area', 'input']),
  poster: new Set(['video']),
  href: new Set(['a', 'area', 'link', 'base']),
};
/** The SVG elements whose `href` is an SVGAnimatedString. */
const SVG_HREF_TAGS = new Set(['a', 'image', 'use', 'linearGradient', 'radialGradient', 'pattern', 'textPath', 'feImage', 'filter', 'mpath', 'script']);

/**
 * The registered font that measures text asking for `key`: that one, else the built-in fallback, else whichever is
 * registered, as the painter draws text whose family is not loaded. With no font registered the key goes to the text engine as it is.
 */
function measuringFont(key: string, fonts: Record<string, string>): string {
  if (key in fonts) return key;
  if ('Kinetograph Fallback' in fonts) return 'Kinetograph Fallback';
  return Object.keys(fonts)[0] ?? key;
}
const SVG_NS = 'http://www.w3.org/2000/svg';
const HTML_NS = 'http://www.w3.org/1999/xhtml';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

/** The host type of a `DocumentFragment`: a list of children that belongs to no tree and is never drawn. */
export const FRAGMENT = 'kg-fragment';

/** The document a node belongs to when it was not made by the page's own `document`: a parsed document, or the inert one a `<template>`'s content has. */
const ownerDocuments = new WeakMap<object, unknown>();
/** The document whose `documentElement` a host is. */
const documentOfRoot = new WeakMap<object, unknown>();

export function setOwnerDocument(host: DomNode, doc: unknown): void {
  ownerDocuments.set(host, doc);
}
export function setDocumentRoot(host: HostElement, doc: unknown): void {
  documentOfRoot.set(host, doc);
  ownerDocuments.set(host, doc);
}

/** The document a node belongs to: the one that made it, else the one its tree hangs from, else the page's. */
export function ownerDocumentOf(host: DomNode): unknown {
  const own = ownerDocuments.get(host);
  if (own !== undefined) return own;
  let top: DomNode = host;
  for (let p = rawParentOf(top); p !== null; p = rawParentOf(top)) top = p;
  return ownerDocuments.get(top) ?? (globalThis as { document?: unknown }).document;
}

/**
 * `Node`: what `instanceof Node` asks, and where `nodeType`, `nodeName` and `ownerDocument` live. They are getters on the
 * prototype (as in a browser) because DOMPurify reads them through `Node.prototype` so a page cannot shadow them.
 */
export class DomNodeBase {
  static readonly ELEMENT_NODE = 1;
  static readonly ATTRIBUTE_NODE = 2;
  static readonly TEXT_NODE = 3;
  static readonly CDATA_SECTION_NODE = 4;
  static readonly PROCESSING_INSTRUCTION_NODE = 7;
  static readonly COMMENT_NODE = 8;
  static readonly DOCUMENT_NODE = 9;
  static readonly DOCUMENT_TYPE_NODE = 10;
  static readonly DOCUMENT_FRAGMENT_NODE = 11;
  static readonly DOCUMENT_POSITION_DISCONNECTED = 1;
  static readonly DOCUMENT_POSITION_PRECEDING = 2;
  static readonly DOCUMENT_POSITION_FOLLOWING = 4;
  static readonly DOCUMENT_POSITION_CONTAINS = 8;
  static readonly DOCUMENT_POSITION_CONTAINED_BY = 16;
  static readonly DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC = 32;
  get nodeType(): number {
    const host = (this as unknown as { host: DomNode }).host;
    return host.kind === 'text' ? 3 : host.type === FRAGMENT ? 11 : 1;
  }
  get nodeName(): string {
    const host = (this as unknown as { host: DomNode }).host;
    return host.kind === 'text' ? '#text' : host.type === FRAGMENT ? '#document-fragment' : (this as unknown as DomElement).tagName;
  }
  get nodeValue(): string | null {
    const host = (this as unknown as { host: DomNode }).host;
    return host.kind === 'text' ? host.text : null;
  }
  get ownerDocument(): unknown {
    return ownerDocumentOf((this as unknown as { host: DomNode }).host);
  }
  // The tree links are `Node`'s too: Svelte's runtime takes the `firstChild` and `nextSibling` getters from
  // `Node.prototype` once and calls them on every node. Each kind of node gives its own lists; an XML document's nodes
  // (xml.ts) keep their own links, so these are typed as any `Node`.
  get childNodes(): NodeList<DomNodeBase> {
    return nodeListOf([]);
  }
  get firstChild(): DomNodeBase | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): DomNodeBase | null {
    return this.childNodes.at(-1) ?? null;
  }
  /** The nodes next to this one (its parent's children), itself included; a node in no list has none. */
  protected siblingHosts(): DomNode[] {
    return [];
  }
  get nextSibling(): DomNodeBase | null {
    return this.siblingAt(1);
  }
  get previousSibling(): DomNodeBase | null {
    return this.siblingAt(-1);
  }
  /** The node `offset` places from this one among its parent's children. */
  protected siblingAt(offset: 1 | -1): DomElement | DomText | null {
    const list = this.siblingHosts();
    const at = list.indexOf((this as unknown as { host: DomNode }).host);
    const sibling = at < 0 ? undefined : list[at + offset];
    return sibling === undefined ? null : domNodeFor(sibling);
  }
}

/** The events a page that waits for a user gesture listens for, and the elements that have such a listener (`doctor`). */
const GESTURE_EVENTS = new Set(['click', 'pointerdown', 'mousedown', 'touchstart']);
const gestureListeners = new Set<DomElement>();

/**
 * What hears a `<video>` or `<audio>` element: the page's audio (core, page-audio.ts) is the host; with none, the element
 * plays silently. The element's own player (media.ts) owns `paused` and `currentTime` on the virtual clock; the host is
 * told of what changes so the soundtrack follows.
 */
export interface MediaHost {
  /** Whether the host has no sound running for the element. */
  paused(element: DomElement): boolean;
  seek(element: DomElement, time: number): void;
  play(element: DomElement): void;
  pause(element: DomElement): void;
  /** `volume`, `muted`, `loop` or `playbackRate` is about to become `value` (read before the change). */
  change(element: DomElement, name: 'volume' | 'muted' | 'loop' | 'playbackRate', value: unknown): void;
}
let mediaHost: MediaHost | null = null;
export function setMediaHost(host: MediaHost | null): void {
  mediaHost = host;
}
export function gestureListenerElements(): DomElement[] {
  return [...gestureListeners];
}

export class DomElement extends DomNodeBase {
  private listeners = new Map<string, Set<Listener>>();
  private styleObject: CSSStyleDeclarationShim | null = null;

  constructor(readonly host: HostElement) {
    super();
  }

  /** The root whose tree holds this element (it can change: a script moves nodes), else the detached one. */
  private get readback(): Readback {
    return readbackOfHost(this.host);
  }

  // ---- identity ----

  get inSvg(): boolean {
    if (isSvgTag(this.host.type)) return true;
    // `foreignObject` holds HTML: what is inside it is not in the SVG namespace. The root is found once, not per step.
    const readback = this.readback;
    for (let h: HostElement | null = this.host; h !== null; h = readback.parent(h)) {
      if (h.type === 'svg') return true;
      if (h.type === 'foreignObject' && h !== this.host) return false;
    }
    return false;
  }
  get tagName(): string {
    if (isFillLayer(this.host)) return 'DIV';
    return this.inSvg ? this.host.type : this.host.type.toUpperCase();
  }
  get localName(): string {
    return isFillLayer(this.host) ? 'div' : this.host.type.toLowerCase();
  }
  get namespaceURI(): string {
    return this.inSvg ? SVG_NS : HTML_NS;
  }
  get id(): string {
    return this.getAttribute('id') ?? '';
  }
  set id(value: string) {
    this.setAttribute('id', value);
  }
  get className(): string | { baseVal: string } {
    const value = this.getAttribute('class') ?? '';
    // An SVGAnimatedString: `el.className.baseVal = 'on'` writes the class like `el.className = 'on'` does.
    const element = this;
    return this.inSvg
      ? {
          get baseVal(): string {
            return element.getAttribute('class') ?? '';
          },
          set baseVal(next: string) {
            element.setAttribute('class', next);
          },
        }
      : value;
  }
  set className(value: string) {
    this.setAttribute('class', value);
  }
  get classList() {
    const list = (): string[] => (this.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
    const write = (names: string[]): void => this.setAttribute('class', names.join(' '));
    return {
      contains: (name: string) => list().includes(name),
      add: (...names: string[]) => write([...new Set([...list(), ...names])]),
      remove: (...names: string[]) => write(list().filter((n) => !names.includes(n))),
      toggle: (name: string, force?: boolean) => {
        const has = list().includes(name);
        const want = force ?? !has;
        if (want && !has) write([...list(), name]);
        if (!want && has) write(list().filter((n) => n !== name));
        return want;
      },
      replace: (from: string, to: string) => {
        const names = list();
        if (!names.includes(from)) return false;
        write([...new Set(names.map((n) => (n === from ? to : n)))]);
        return true;
      },
      get value() {
        return list().join(' ');
      },
      set value(next: string) {
        write(next.split(/\s+/).filter(Boolean));
      },
      get length() {
        return list().length;
      },
      item: (i: number) => list()[i] ?? null,
      toString: () => list().join(' '),
      [Symbol.iterator]: () => list()[Symbol.iterator](),
    };
  }

  // ---- attributes ----

  private attrs(): Record<string, string> {
    const props = propsWithOverlay(this.host);
    const attributes = attributesOf(props, this.inSvg);
    // `style` is its own field in the props; as an attribute it is the declarations' text.
    const style = styleToCss(props.style);
    if (style !== '') attributes.style = style;
    return attributes;
  }
  get attributes(): NamedNodeMapShim {
    return attributeMapOf(this.host, this);
  }
  hasAttributes(): boolean {
    return this.getAttributeNames().length > 0;
  }
  getAttributeNode(name: string): AttrShim | null {
    const value = this.getAttribute(String(name));
    return value === null ? null : new AttrShim(this, this.getAttributeNames().find((n) => n === name || n === String(name).toLowerCase()) ?? String(name), value);
  }
  setAttributeNode(attr: AttrShim): AttrShim | null {
    const old = this.getAttributeNode(attr.name);
    this.setAttribute(attr.name, attr.value);
    return old;
  }
  removeAttributeNode(attr: AttrShim): AttrShim {
    if (!this.hasAttribute(attr.name)) throw new DOMExceptionShim("Failed to execute 'removeAttributeNode' on 'Element': The node provided is not an attribute of this element.", 'NotFoundError', 8);
    this.removeAttribute(attr.name);
    return attr;
  }
  get shadowRoot(): null {
    return null;
  }
  getAttribute(name: string): string | null {
    // `attrs()[name] ?? attrs()[name.toLowerCase()]`, reading only the attribute asked for.
    const props = propsWithOverlay(this.host);
    const one = (wanted: string): string | null => {
      if (wanted === 'style') {
        const style = styleToCss(props.style);
        if (style !== '') return style;
      }
      return attributeOf(props, wanted, () => this.inSvg);
    };
    const lower = name.toLowerCase();
    return one(name) ?? (lower !== name ? one(lower) : null);
  }
  hasAttribute(name: string): boolean {
    return this.getAttribute(name) !== null;
  }
  getAttributeNames(): string[] {
    return Object.keys(this.attrs());
  }
  setAttribute(name: string, value: unknown): void {
    const old = oldAttribute(this.host, name);
    overlayOf(this.host, true)!.attrs.set(name, String(value));
    this.readback.touch(this.host);
    recordAttribute(this.host, name, old);
    if (name === 'src' && this.host.type === 'img') this.loadImage(String(value));
    else if (name === 'src' && this.isMedia) this.player!.load();
  }
  removeAttribute(name: string): void {
    const old = oldAttribute(this.host, name);
    if (old === null) return;
    overlayOf(this.host, true)!.attrs.set(name, null);
    this.readback.touch(this.host);
    recordAttribute(this.host, name, old);
  }
  // The namespaced forms keep the qualified name as the attribute's name; `xlink:href` also answers as `href` (what <use> and <image> read).
  setAttributeNS(_ns: string | null, qualifiedName: string, value: unknown): void {
    this.setAttribute(qualifiedName, value);
    if (qualifiedName === 'xlink:href' && this.getAttribute('href') === null) this.setAttribute('href', value);
  }
  getAttributeNS(ns: string | null, localName: string): string | null {
    return this.getAttribute(ns === XLINK_NS ? `xlink:${localName}` : ns === XML_NS ? `xml:${localName}` : localName);
  }
  hasAttributeNS(ns: string | null, localName: string): boolean {
    return this.getAttributeNS(ns, localName) !== null;
  }
  removeAttributeNS(ns: string | null, localName: string): void {
    const name = ns === XLINK_NS ? `xlink:${localName}` : ns === XML_NS ? `xml:${localName}` : localName;
    this.removeAttribute(name);
    if (name === 'xlink:href') this.removeAttribute('href');
  }
  toggleAttribute(name: string, force?: boolean): boolean {
    const want = force ?? !this.hasAttribute(name);
    if (want) this.setAttribute(name, '');
    else this.removeAttribute(name);
    return want;
  }
  get dataset(): Record<string, string> {
    // Reads and writes go to the `data-*` attributes: `el.dataset.state = 'on'` sets `data-state`.
    const attribute = (key: string): string => `data-${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
    const names = (): string[] =>
      Object.keys(this.attrs())
        .filter((name) => name.startsWith('data-'))
        .map((name) => name.slice(5).replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase()));
    return new Proxy({} as Record<string, string>, {
      get: (_t, key) => (typeof key === 'string' ? (this.getAttribute(attribute(key)) ?? undefined) : undefined),
      set: (_t, key, value) => {
        if (typeof key === 'string') this.setAttribute(attribute(key), value);
        return true;
      },
      deleteProperty: (_t, key) => {
        if (typeof key === 'string') this.removeAttribute(attribute(key));
        return true;
      },
      has: (_t, key) => typeof key === 'string' && this.getAttribute(attribute(key)) !== null,
      ownKeys: () => names(),
      getOwnPropertyDescriptor: (_t, key) =>
        typeof key === 'string' && this.getAttribute(attribute(key)) !== null
          ? { value: this.getAttribute(attribute(key)) as string, enumerable: true, configurable: true, writable: true }
          : undefined,
    });
  }
  get style(): CSSStyleDeclarationShim {
    return (this.styleObject ??= inlineStyle(this.host, () => this.readback));
  }

  // ---- the tree ----

  private wrap(node: HostElement | null): DomElement | null {
    return node === null ? null : domElementFor(node);
  }
  /** The element this one hangs from: a DOM element, `body` at the top of a root, `html` above `body` and `head`. */
  private domParent(): HostElement | null {
    if (this.host === htmlHost || this.host === pageDocument()?.html) return null;
    if (this.host === bodyHost || this.host === headHost) return htmlHost;
    const parent = effectiveParentOf(this.host);
    if (parent !== null) return isDomElement(parent.type) || isFillLayer(parent) ? parent : null;
    // At the top of a root's tree (or of a script's detached one).
    return isConnectedHost(this.host) ? bodyHost : null;
  }
  get parentElement(): DomElement | null {
    return this.wrap(this.domParent());
  }
  get parentNode(): DomElement | Document | null {
    if (this.host === htmlHost || this.host === pageDocument()?.html) return (globalThis as { document?: Document }).document ?? null;
    const root = documentOfRoot.get(this.host);
    if (root !== undefined) return root as Document;
    const parent = effectiveParentOf(this.host);
    if (parent !== null && parent.type === FRAGMENT) return domElementFor(parent) as unknown as DomElement;
    return this.parentElement;
  }
  get isConnected(): boolean {
    return isConnectedHost(this.host);
  }
  /** The nodes in this element's own list, `<Sequence>`s replaced by what is inside them. */
  private childHosts(): DomNode[] {
    return this.readback.childNodes(this.host);
  }
  get childNodes(): NodeList<DomElement | DomText> {
    // One list per element, refilled each time it is asked for (a form's `childNodes` is compared with itself to find clobbering).
    let list = childLists.get(this.host);
    const nodes = this.childHosts().map(domNodeFor);
    if (list === undefined) {
      list = nodeListOf(nodes);
      childLists.set(this.host, list);
    } else {
      list.length = 0;
      list.push(...nodes);
    }
    return list as NodeList<DomElement | DomText>;
  }
  get children(): HTMLCollection<DomElement> {
    return collectionOf(this.childNodes.filter((n): n is DomElement => n instanceof DomElement));
  }
  get childElementCount(): number {
    return this.children.length;
  }
  get firstElementChild(): DomElement | null {
    return this.children[0] ?? null;
  }
  get lastElementChild(): DomElement | null {
    return this.children.at(-1) ?? null;
  }
  hasChildNodes(): boolean {
    return this.childHosts().length > 0;
  }
  /** The nodes next to this one (its parent's children), text included. */
  protected override siblingHosts(): DomNode[] {
    const parent = effectiveParentOf(this.host);
    if (parent !== null) return this.readback.childNodes(parent);
    if (this.host === headHost || this.host === bodyHost) return [headHost, bodyHost];
    return this.readback.roots().filter((n) => n.kind === 'text' || isDomElement(n.type));
  }
  override get nextSibling(): DomElement | DomText | null {
    return this.siblingAt(1);
  }
  override get previousSibling(): DomElement | DomText | null {
    return this.siblingAt(-1);
  }
  get nextElementSibling(): DomElement | null {
    const list = this.siblingHosts();
    for (let i = list.indexOf(this.host) + 1; i > 0 && i < list.length; i++) {
      const node = list[i]!;
      if (node.kind === 'element') return domElementFor(node);
    }
    return null;
  }
  get previousElementSibling(): DomElement | null {
    const list = this.siblingHosts();
    for (let i = list.indexOf(this.host) - 1; i >= 0; i--) {
      const node = list[i]!;
      if (node.kind === 'element') return domElementFor(node);
    }
    return null;
  }
  get textContent(): string {
    const text = (nodes: DomNode[]): string =>
      nodes.map((n) => (n.kind === 'text' ? n.text : n.type === 'style' || n.type === 'script' ? '' : text(this.readback.childNodes(n)))).join('');
    return text(this.childHosts());
  }
  set textContent(value: string | null) {
    clearChildren(this.host);
    const text = value === null || value === undefined ? '' : String(value);
    if (text !== '') insertChild(this.host, createHostText(text), null);
  }
  get innerText(): string {
    return this.textContent;
  }
  set innerText(value: string) {
    this.textContent = value;
  }
  compareDocumentPosition(other: unknown): number {
    return documentPosition(this, other);
  }
  contains(other: unknown): boolean {
    const node = hostNodeOf(other);
    if (node === null) return false;
    if (node === this.host) return true;
    if (this.host === bodyHost) {
      // Anything in the document except `html`, `head` and what hangs from `head`.
      let top: DomNode = node;
      for (let p = effectiveParentOf(top); p !== null; p = effectiveParentOf(top)) top = p;
      return top !== htmlHost && top !== headHost && top !== bodyHost && isConnectedHost(node);
    }
    for (let h: DomNode | null = node; h !== null; h = effectiveParentOf(h)) if (h === this.host) return true;
    return false;
  }
  getRootNode(): DomElement | Document | null {
    let node: DomElement = this;
    for (let parent = node.parentElement; parent !== null; parent = node.parentElement) node = parent;
    return node.host === htmlHost ? ((globalThis as { document?: Document }).document ?? node) : node;
  }
  isSameNode(other: unknown): boolean {
    return other === this;
  }

  // ---- changing the tree (tree.ts) ----

  /** The nodes a script passes (nodes or strings) as host nodes; a string is a text node. A node already in a tree is moved. */
  private static hostsOf(nodes: unknown[]): DomNode[] {
    return expandFragments(
      nodes.map((n) => {
        const host = hostNodeOf(n);
        return host ?? createHostText(String(n));
      }),
    );
  }
  private static required(node: unknown, method: string): DomNode {
    const host = hostNodeOf(node);
    if (host === null) throw new TypeError(`Failed to execute '${method}' on 'Node': parameter 1 is not of type 'Node'.`);
    return host;
  }
  /** Merges adjacent text nodes into one and drops empty ones, in this element and everything inside it. */
  normalize(): void {
    const visit = (host: HostElement): void => {
      let previous: HostText | null = null;
      for (const child of [...host.children]) {
        if (child.kind === 'element') {
          previous = null;
          visit(child);
        } else if (child.text === '') {
          removeChild(child);
        } else if (previous !== null) {
          setText(previous, previous.text + child.text);
          removeChild(child);
        } else {
          previous = child;
        }
      }
    };
    visit(this.host);
  }
  appendChild<T>(child: T): T {
    for (const host of expandFragments([DomElement.required(child, 'appendChild')])) insertChild(this.host, host, null);
    this.sourceAdded();
    return child;
  }
  insertBefore<T>(child: T, before: unknown): T {
    const hosts = expandFragments([DomElement.required(child, 'insertBefore')]);
    const anchor = before === null || before === undefined ? null : DomElement.required(before, 'insertBefore');
    for (const host of hosts) insertChild(this.host, host, anchor);
    this.sourceAdded();
    return child;
  }
  /** A `<source>` put into a media element with nothing loaded starts the load (HTML: the resource selection algorithm). */
  private sourceAdded(): void {
    const player = this.player;
    if (player !== null && (player.networkState === 0 || player.networkState === 3)) player.load();
  }
  removeChild<T>(child: T): T {
    const host = DomElement.required(child, 'removeChild');
    if (effectiveParentOf(host) !== this.host && !(this.host === bodyHost && effectiveParentOf(host) === null && isConnectedHost(host))) {
      throw new DOMExceptionShim("Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.", 'NotFoundError', 8);
    }
    removeChild(host);
    return child;
  }
  replaceChild<T>(child: unknown, old: T): T {
    const hosts = expandFragments([DomElement.required(child, 'replaceChild')]);
    const oldHost = DomElement.required(old, 'replaceChild');
    if (effectiveParentOf(oldHost) !== this.host && !(this.host === bodyHost && effectiveParentOf(oldHost) === null)) {
      throw new DOMExceptionShim("Failed to execute 'replaceChild' on 'Node': The node to be replaced is not a child of this node.", 'NotFoundError', 8);
    }
    const after = this.nextHostAfter(oldHost);
    removeChild(oldHost);
    for (const host of hosts) insertChild(this.host, host, after);
    return old;
  }
  /** The node after `host` among this element's children, null at the end. */
  private nextHostAfter(host: DomNode): DomNode | null {
    const list = this.childHosts();
    return list[list.indexOf(host) + 1] ?? null;
  }
  append(...nodes: unknown[]): void {
    for (const host of DomElement.hostsOf(nodes)) insertChild(this.host, host, null);
  }
  prepend(...nodes: unknown[]): void {
    const first = this.childHosts()[0] ?? null;
    for (const host of DomElement.hostsOf(nodes)) insertChild(this.host, host, first);
  }
  replaceChildren(...nodes: unknown[]): void {
    const hosts = DomElement.hostsOf(nodes);
    clearChildren(this.host);
    for (const host of hosts) insertChild(this.host, host, null);
  }
  /** Puts `nodes` in this node's parent, before it. */
  before(...nodes: unknown[]): void {
    const parent = this.domParent();
    if (parent === null) return;
    for (const host of DomElement.hostsOf(nodes)) insertChild(parent, host, this.host);
  }
  after(...nodes: unknown[]): void {
    const parent = this.domParent();
    if (parent === null) return;
    const next = this.nextSibling === null ? null : hostNodeOf(this.nextSibling);
    for (const host of DomElement.hostsOf(nodes)) insertChild(parent, host, next);
  }
  replaceWith(...nodes: unknown[]): void {
    const parent = this.domParent();
    if (parent === null) return;
    const next = this.nextSibling === null ? null : hostNodeOf(this.nextSibling);
    const hosts = DomElement.hostsOf(nodes).filter((h) => h !== this.host);
    removeChild(this.host);
    for (const host of hosts) insertChild(parent, host, next);
  }
  remove(): void {
    removeChild(this.host);
  }
  cloneNode(deep = false): DomElement {
    const copy = cloneHost(this.host, Boolean(deep)) as HostElement;
    // A template's content is not among its children: a deep copy takes it along.
    const content = templateContents.get(this.host);
    if (deep && content !== undefined) for (const child of content.children) insertChild(contentOf(copy), cloneHost(child, true), null);
    return domElementFor(copy);
  }
  /** A `<template>`'s content (a fragment); other elements have none. */
  get content(): DomFragment | undefined {
    return this.host.type === 'template' ? (domElementFor(contentOf(this.host)) as DomFragment) : undefined;
  }
  insertAdjacentElement(where: string, element: unknown): unknown {
    const host = DomElement.required(element, 'insertAdjacentElement');
    this.insertAdjacent(where, expandFragments([host]));
    return element;
  }
  insertAdjacentText(where: string, text: string): void {
    this.insertAdjacent(where, [createHostText(text)]);
  }
  insertAdjacentHTML(where: string, html: string): void {
    this.insertAdjacent(where, parsedNodes(parseHtmlFragment(String(html), this.inSvg)));
  }
  private insertAdjacent(where: string, hosts: DomNode[]): void {
    switch (String(where).toLowerCase()) {
      case 'beforebegin': {
        const parent = this.domParent();
        if (parent !== null) for (const h of hosts) insertChild(parent, h, this.host);
        return;
      }
      case 'afterbegin': {
        const first = this.childHosts()[0] ?? null;
        for (const h of hosts) insertChild(this.host, h, first);
        return;
      }
      case 'beforeend':
        for (const h of hosts) insertChild(this.host, h, null);
        return;
      case 'afterend': {
        const parent = this.domParent();
        const next = this.nextSibling === null ? null : hostNodeOf(this.nextSibling);
        if (parent !== null) for (const h of hosts) insertChild(parent, h, next);
        return;
      }
      default:
        throw new DOMExceptionShim(`Failed to execute 'insertAdjacentElement' on 'Element': The value provided ('${where}') is not one of 'beforeBegin', 'afterBegin', 'beforeEnd', or 'afterEnd'.`, 'SyntaxError', 12);
    }
  }
  /** The markup of this element's children (what the DOM calls `innerHTML`). */
  get innerHTML(): string {
    const content = templateContents.get(this.host);
    return (content !== undefined ? content.children : this.childHosts()).map((n) => serializeHost(n, this.inSvg && this.host.type !== 'foreignObject')).join('');
  }
  set innerHTML(html: string) {
    if (this.host.type === 'template') {
      const content = contentOf(this.host);
      clearChildren(content);
      for (const node of parsedNodes(parseHtmlFragment(String(html), false))) insertChild(content, node, null);
      return;
    }
    clearChildren(this.host);
    for (const node of parsedNodes(parseHtmlFragment(String(html), this.inSvg))) insertChild(this.host, node, null);
  }
  get outerHTML(): string {
    return serializeHost(this.host, this.inSvg);
  }

  /** Selector matching over the host tree. */
  selectorContext(scope?: HostElement): SelectorContext {
    return selectorContextOf(this.readback, scope);
  }
  /** `getComputedStyle(this)`. */
  computedStyle(): CSSStyleDeclarationShim {
    return computedStyleOf(this.host, this.readback);
  }
  private descendants(): HostElement[] {
    const out: HostElement[] = [];
    const visit = (h: HostElement): void => {
      for (const n of this.readback.childNodes(h)) {
        if (n.kind === 'element' && isDomElement(n.type)) {
          out.push(n);
          visit(n);
        }
      }
    };
    visit(this.host);
    return out;
  }
  matches(selector: string): boolean {
    return matches(this.host, selector, this.selectorContext(this.host));
  }
  closest(selector: string): DomElement | null {
    const cx = this.selectorContext(this.host);
    for (let h: HostElement | null = this.host; h !== null; h = this.readback.parent(h)) if (matches(h, selector, cx)) return this.wrap(h);
    return null;
  }
  querySelector(selector: string): DomElement | null {
    return this.wrap(queryAll(this.descendants(), selector, this.selectorContext(this.host), true)[0] ?? null);
  }
  querySelectorAll(selector: string): NodeList<DomElement> {
    return nodeListOf(queryAll(this.descendants(), selector, this.selectorContext(this.host)).map((h) => domElementFor(h, this.readback)));
  }
  getElementsByTagName(tag: string): HTMLCollection<DomElement> {
    return collectionOf(
      this.descendants()
        .filter((h) => tag === '*' || h.type.toLowerCase() === tag.toLowerCase())
        .map((h) => domElementFor(h, this.readback)),
    );
  }
  getElementsByClassName(names: string): HTMLCollection<DomElement> {
    const wanted = names.split(/\s+/).filter(Boolean);
    return collectionOf(
      this.descendants()
        .filter((h) => {
          const have = (domElementFor(h, this.readback).getAttribute('class') ?? '').split(/\s+/);
          return wanted.every((w) => have.includes(w));
        })
        .map((h) => domElementFor(h, this.readback)),
    );
  }

  // ---- layout ----

  private box(): BoxInfo | null {
    // The page: `html` and `body` are as big as the composition.
    if (this.host === htmlHost || this.host === bodyHost) {
      const { width, height } = pageViewport();
      const rect = { x: 0, y: 0, width, height };
      return { ...rect, rect, client: { width, height }, scroll: { width, height } };
    }
    if (this.host === headHost) return null;
    return this.readback.box(this.host);
  }
  getBoundingClientRect(): DOMRectShim {
    const shape = this.svgClientRect();
    if (shape !== null) return shape;
    const box = this.box();
    return box === null ? new DOMRectShim() : new DOMRectShim(box.rect.x, box.rect.y, box.rect.width, box.rect.height);
  }
  getClientRects(): DOMRectShim[] {
    return this.box() === null && this.svgClientRect() === null ? [] : [this.getBoundingClientRect()];
  }
  /**
   * The rect of an SVG element inside an `<svg>` (the layout has no boxes for them), as Chrome's
   * `getBoundingClientRect` gives it: its `getBBox` (geometry only: no stroke, marker or filter) through its
   * transforms, the nested `<svg>` viewports around it and the outer `<svg>`'s `viewBox` and `preserveAspectRatio`,
   * placed at the outer `<svg>`'s box. A box through a rotation is the box around its corners. Null for anything else.
   */
  private svgClientRect(): DOMRectShim | null {
    const m = this.ownerSVGElement === null ? null : this.svgToPage();
    if (m === null) return null;
    const b = this.getBBox();
    const r = mapBox(m, b.x, b.y, b.width, b.height);
    return new DOMRectShim(r.x, r.y, r.width, r.height);
  }
  /** The matrix from this SVG element's user space to the page, or null when no outer `<svg>` is above it. */
  private svgToPage(): Affine | null {
    let m: Affine = IDENTITY;
    let outer: HostElement | null = null;
    for (let h: HostElement | null = this.host; h !== null; h = this.readback.parent(h)) {
      if (h.type === 'svg' && this.svgParentOf(h) === null) {
        outer = h;
        break;
      }
      m = mulAffine(this.svgLocalTransform(h), m);
    }
    if (outer === null) return null;
    const svgElement = domElementFor(outer, this.readback);
    const svg = svgElement.box();
    // An `<svg>` no layout reaches (one a script made to measure text in, and has not shown) is measured in its own
    // user units: where a browser, which lays every element out, would say the same for an `<svg>` with no size.
    if (svg !== null) {
      const view = parseViewBox(svgElement.getAttribute('viewBox'));
      if (view !== null) m = mulAffine(viewBoxMatrix(view, svgElement.getAttribute('preserveAspectRatio'), svg.width, svg.height), m);
      m = mulAffine([1, 0, 0, 1, svg.rect.x, svg.rect.y], m);
    }
    return m;
  }
  /** The nearest `<svg>` above `h`, or null (an outer `<svg>`, or HTML in a `foreignObject`). */
  private svgParentOf(h: HostElement): HostElement | null {
    for (let p = this.readback.parent(h); p !== null; p = this.readback.parent(p)) {
      if (p.type === 'svg') return p;
      if (p.type === 'foreignObject') return null;
    }
    return null;
  }
  /** The size of the viewport an `<svg>` makes: its box for an outer one, else its `width` and `height` (100% by
   *  default) against the user space around it. */
  private svgViewportSize(svg: HostElement): { width: number; height: number } {
    const parent = this.svgParentOf(svg);
    if (parent === null) {
      const box = domElementFor(svg, this.readback).box();
      return { width: box?.width ?? 0, height: box?.height ?? 0 };
    }
    const room = this.svgUserSize(parent);
    const el = domElementFor(svg, this.readback);
    return { width: svgLength(el.getAttribute('width') ?? '100%', room.width), height: svgLength(el.getAttribute('height') ?? '100%', room.height) };
  }
  /** The size of an `<svg>`'s user space: its `viewBox`, else its viewport. */
  private svgUserSize(svg: HostElement): { width: number; height: number } {
    const view = parseViewBox(domElementFor(svg, this.readback).getAttribute('viewBox'));
    return view !== null ? { width: view[2], height: view[3] } : this.svgViewportSize(svg);
  }
  /**
   * The matrix from `h`'s user space to its parent's: a nested `<svg>`'s position and `viewBox`, else the CSS
   * `transform` about its `transform-origin` (with `transform-box` the box percentages are of), which wins over the
   * `transform` attribute, as in a browser.
   */
  private svgLocalTransform(h: HostElement): Affine {
    const el = domElementFor(h, this.readback);
    if (h.type === 'svg') {
      const parent = this.svgParentOf(h);
      if (parent === null) return IDENTITY;
      const room = this.svgUserSize(parent);
      const place: Affine = [1, 0, 0, 1, svgLength(el.getAttribute('x') ?? '0', room.width), svgLength(el.getAttribute('y') ?? '0', room.height)];
      const view = parseViewBox(el.getAttribute('viewBox'));
      if (view === null) return place;
      const size = this.svgViewportSize(h);
      return mulAffine(place, viewBoxMatrix(view, el.getAttribute('preserveAspectRatio'), size.width, size.height));
    }
    const css = this.readback.computed(h, 'transform');
    if (css !== null && css !== 'none' && css !== '') {
      let box = { x: 0, y: 0, width: 0, height: 0 };
      if ((this.readback.computed(h, 'transform-box') ?? '').startsWith('fill-box')) {
        const b = el.getBBox();
        box = { x: b.x, y: b.y, width: b.width, height: b.height };
      } else {
        const viewport = this.svgParentOf(h);
        if (viewport !== null) box = { x: 0, y: 0, ...this.svgUserSize(viewport) };
      }
      const m = cssTransformMatrix(css, this.readback.computed(h, 'transform-origin'), box);
      if (m !== null) return m;
    }
    return affineOf(el.getAttribute('transform'));
  }
  get offsetWidth(): number {
    return Math.round(this.box()?.width ?? 0);
  }
  get offsetHeight(): number {
    return Math.round(this.box()?.height ?? 0);
  }
  /**
   * The nearest ancestor that is not `position: static`, else `body` (the island's origin). As in a browser it is null
   * only for an element with no box, a fixed one, `body` and `html`: a library tells attached from detached by it
   * (GSAP re-parents an element whose `offsetParent` is null, to measure it).
   */
  get offsetParent(): DomElement | null {
    const page = pageDocument();
    if (this.host === htmlHost || this.host === bodyHost || this.host === page?.html || this.host === page?.body || this.box() === null) return null;
    if (this.readback.computed(this.host, 'position') === 'fixed') return null;
    for (let h = this.readback.parent(this.host); h !== null; h = this.readback.parent(h)) {
      const position = this.readback.computed(h, 'position');
      if (position !== null && position !== 'static') return this.wrap(h);
    }
    return this.wrap(pageDocument()?.body ?? bodyHost);
  }
  get offsetLeft(): number {
    const box = this.box();
    if (box === null) return 0;
    const parent = this.offsetParent?.host;
    const origin = parent && parent !== bodyHost && parent !== pageDocument()?.body ? this.readback.box(parent) : null;
    return Math.round(box.x - (origin?.x ?? 0));
  }
  get offsetTop(): number {
    const box = this.box();
    if (box === null) return 0;
    const parent = this.offsetParent?.host;
    const origin = parent && parent !== bodyHost && parent !== pageDocument()?.body ? this.readback.box(parent) : null;
    return Math.round(box.y - (origin?.y ?? 0));
  }
  get clientWidth(): number {
    return Math.round(this.box()?.client.width ?? 0);
  }
  get clientHeight(): number {
    return Math.round(this.box()?.client.height ?? 0);
  }
  get clientLeft(): number {
    return Math.round(parseFloat(this.readback.computed(this.host, 'border-left-width') ?? '0') || 0);
  }
  get clientTop(): number {
    return Math.round(parseFloat(this.readback.computed(this.host, 'border-top-width') ?? '0') || 0);
  }
  get scrollWidth(): number {
    return Math.round(this.box()?.scroll.width ?? 0);
  }
  get scrollHeight(): number {
    return Math.round(this.box()?.scroll.height ?? 0);
  }
  scrollLeft = 0;
  scrollTop = 0;
  scrollIntoView(): void {}
  scrollTo(): void {}
  scroll(): void {}

  // ---- images, canvas ----

  get width(): number {
    if (this.host.type === 'canvas') return bitmapSide(this.getAttribute('width'), DEFAULT_WIDTH);
    const attr = this.getAttribute('width');
    if (attr !== null && Number.isFinite(parseFloat(attr))) return parseFloat(attr);
    // An image that is not rendered (a script's, never attached) is as wide as its file.
    return this.host.type === 'img' && this.box() === null ? this.naturalWidth : this.offsetWidth;
  }
  set width(value: number) {
    this.setAttribute('width', String(Math.max(0, Math.floor(Number(value)) || 0)));
    if (this.host.type === 'canvas') resetCanvasOf(this.host);
  }
  get height(): number {
    if (this.host.type === 'canvas') return bitmapSide(this.getAttribute('height'), DEFAULT_HEIGHT);
    const attr = this.getAttribute('height');
    if (attr !== null && Number.isFinite(parseFloat(attr))) return parseFloat(attr);
    return this.host.type === 'img' && this.box() === null ? this.naturalHeight : this.offsetHeight;
  }
  set height(value: number) {
    this.setAttribute('height', String(Math.max(0, Math.floor(Number(value)) || 0)));
    if (this.host.type === 'canvas') resetCanvasOf(this.host);
  }
  // The IDL attributes a script commonly assigns (`img.src = url`) reflect their content attribute, as in a browser: the
  // property reads and writes the attribute, so what a script sets is drawn like markup. On an element that has no such
  // attribute the name is an ordinary property of the object (`div.src = x` is an expando, not an attribute).
  get src(): string {
    return this.reflectedUrl('src');
  }
  set src(value: string) {
    this.reflect('src', value);
  }
  get srcset(): string {
    return this.reflected('srcset');
  }
  set srcset(value: string) {
    this.reflect('srcset', value);
  }
  get sizes(): string {
    return this.reflected('sizes');
  }
  set sizes(value: string) {
    this.reflect('sizes', value);
  }
  get alt(): string {
    return this.reflected('alt');
  }
  set alt(value: string) {
    this.reflect('alt', value);
  }
  get poster(): string {
    return this.reflectedUrl('poster');
  }
  set poster(value: string) {
    this.reflect('poster', value);
  }
  /** The URL that is drawn: the `srcset` candidate a browser at device pixel ratio 1 takes, else `src`. */
  get currentSrc(): string {
    if (!REFLECTED.src!.has(this.host.type)) return undefined as never;
    const src = this.getAttribute('src') ?? undefined;
    const srcset = this.getAttribute('srcset');
    const sizes = this.getAttribute('sizes') ?? undefined;
    const viewport = { width: Number((globalThis as { innerWidth?: number }).innerWidth) || 1920, height: Number((globalThis as { innerHeight?: number }).innerHeight) || 1080 };
    const chosen = (srcset !== null ? srcsetCandidate(srcset, src, sizes, viewport) : null) ?? src;
    return chosen === undefined ? '' : resolveDocumentUrl(chosen);
  }
  /**
   * `href`: a string on an HTML `<a>`, `<area>`, `<link>`, `<base>`; an SVGAnimatedString on the SVG elements that link
   * (`image.href.baseVal = url`), whose `baseVal` reads `href`, else the older `xlink:href`.
   */
  get href(): string | { baseVal: string; animVal: string } {
    if (this.inSvg && SVG_HREF_TAGS.has(this.host.type)) {
      const element = this;
      const read = (): string => element.getAttribute('href') ?? element.getAttribute('xlink:href') ?? '';
      return {
        get baseVal(): string {
          return read();
        },
        set baseVal(next: string) {
          element.setAttribute('href', next);
        },
        get animVal(): string {
          return read();
        },
      };
    }
    return this.reflectedUrl('href');
  }
  set href(value: string) {
    // An SVGAnimatedString is read-only: only its `baseVal` writes.
    if (this.inSvg && SVG_HREF_TAGS.has(this.host.type)) return;
    this.reflect('href', value);
  }
  // Unset on an element without the attribute it is `undefined`; once set, the own property shadows this accessor.
  private reflected(name: string): string {
    if (!REFLECTED[name]!.has(this.host.type)) return undefined as never;
    return this.getAttribute(name) ?? '';
  }
  /** A URL attribute: '' when absent, else resolved against the document's URL (`getAttribute` keeps it as written). */
  private reflectedUrl(name: string): string {
    if (!REFLECTED[name]!.has(this.host.type)) return undefined as never;
    const value = this.getAttribute(name);
    return value === null ? '' : resolveDocumentUrl(value);
  }
  /** The `src` attribute as written: what the engine reads files by. */
  private get rawSrc(): string {
    return this.getAttribute('src') ?? '';
  }
  private reflect(name: string, value: unknown): void {
    if (REFLECTED[name]!.has(this.host.type)) this.setAttribute(name, value);
    else Object.defineProperty(this, name, { value, writable: true, enumerable: true, configurable: true });
  }
  get naturalWidth(): number {
    return this.host.type === 'img' ? (imageLoads.get(this.host)?.size ?? imageSize(this.rawSrc))?.width ?? 0 : 0;
  }
  get naturalHeight(): number {
    return this.host.type === 'img' ? (imageLoads.get(this.host)?.size ?? imageSize(this.rawSrc))?.height ?? 0 : 0;
  }
  /** A script's `img.src = url` loads the file: false until `load` or `error` has fired for the `src` it set. */
  get complete(): boolean {
    return imageLoads.get(this.host)?.state !== 'loading';
  }
  /**
   * The load a script started by setting `src` (React sets props, not attributes, and has its own events). The file is read
   * at once and `load` or `error` comes after the current task, as `new Image()` does it; a frame waits for it (`pendingImageLoads`).
   */
  private loadImage(src: string): void {
    const load = newImageLoad();
    imageLoads.get(this.host)?.finish('failed', 'The image source changed while it was loading');
    imageLoads.set(this.host, load);
    startImageLoad(src, 'img.src', (result) => {
      if (imageLoads.get(this.host) !== load) return;
      if ('error' in result) load.finish('failed', result.error.message);
      else {
        load.size = result.size;
        load.finish('loaded', '');
      }
      this.fire(load.state === 'loaded' ? 'load' : 'error');
    });
  }
  /** An event the engine fires after the script's task (a load, a media event): a handler or listener that throws is reported, as a browser does, and the rest run. */
  private fire(type: string): void {
    const event = new Event(type);
    Object.defineProperties(event, { target: { value: this }, currentTarget: { value: this } });
    callHandler((this as unknown as Record<string, unknown>)[`on${type}`], this, event);
    for (const listener of [...(this.listeners.get(type) ?? [])]) callHandler(listener, this, event);
  }
  // `<video>` and `<audio>`: a player on the virtual clock (media.ts); the file's header gives the size and duration.
  private get isMedia(): boolean {
    return this.host.type === 'video' || this.host.type === 'audio';
  }
  /** This element's player (made on first use), or null for any other element. */
  get player(): MediaPlayer | null {
    if (!this.isMedia) return null;
    let player = players.get(this.host);
    if (player === undefined) {
      player = new MediaPlayer({
        kind: this.host.type as 'video' | 'audio',
        dispatch: (type) => this.fire(type),
        candidates: () => this.mediaCandidates(),
        resolve: (src) => (/^(https?|wss?|ftp):\/\//i.test(src) ? null : projectFileOf(src)),
        probe: (file) => this.probeFile(file),
        attribute: (name) => this.hasAttribute(name),
      });
      players.set(this.host, player);
    }
    return player;
  }
  private mediaCandidates(): { src: string; type: string }[] {
    const src = this.getAttribute('src');
    if (src !== null && src !== '') return [{ src, type: '' }];
    const out: { src: string; type: string }[] = [];
    for (const child of this.childHosts()) {
      if (child.kind !== 'element' || child.type !== 'source') continue;
      const el = domElementFor(child);
      const s = el.getAttribute('src');
      if (s !== null && s !== '') out.push({ src: s, type: el.getAttribute('type') ?? '' });
    }
    return out;
  }
  private probeFile(file: string): { width: number; height: number; durationInSeconds: number } | null {
    if (hasAddonFunction('probeMedia')) {
      try {
        return addonFunction('probeMedia')(file);
      } catch {
        // No picture to read: an `<audio>` plays a sound file, whose length the container's header gives.
      }
    }
    if (this.host.type !== 'audio' || !hasAddonFunction('probeStreams')) return null;
    try {
      const seconds = addonFunction('probeStreams')(file).durationInSeconds;
      return typeof seconds === 'number' && seconds > 0 ? { width: 0, height: 0, durationInSeconds: seconds } : null;
    } catch {
      return null;
    }
  }
  /** The file and size a frame is read from, also before the player's metadata event (a project that draws at once). */
  private mediaFile(): { file: string; width: number; height: number } | null {
    if (!this.isMedia) return null;
    const known = this.player!.source;
    if (known !== null) return known;
    for (const c of this.mediaCandidates()) {
      const file = projectFileOf(c.src);
      const info = file === null ? null : this.probeFile(file);
      if (file !== null && info !== null) return { file, width: info.width, height: info.height };
    }
    return null;
  }
  private mediaProp<T>(read: (p: MediaPlayer) => T, otherwise: T): T {
    const p = this.player;
    return p === null ? otherwise : read(p);
  }
  /** On an element that is not media a name is an ordinary property. */
  private plain(name: string, value: unknown): void {
    Object.defineProperty(this, name, { value, writable: true, enumerable: true, configurable: true });
  }
  get duration(): number {
    return this.mediaProp((p) => p.duration, NaN);
  }
  get videoWidth(): number {
    return this.mediaProp((p) => p.videoWidth, 0);
  }
  get videoHeight(): number {
    return this.mediaProp((p) => p.videoHeight, 0);
  }
  get readyState(): number {
    return this.mediaProp((p) => p.readyState, 4);
  }
  get networkState(): number {
    return this.mediaProp((p) => p.networkState, 0);
  }
  get error(): unknown {
    return this.mediaProp((p) => p.error, null);
  }
  get paused(): boolean {
    return this.mediaProp((p) => p.paused, true);
  }
  get ended(): boolean {
    return this.mediaProp((p) => p.ended, false);
  }
  get seeking(): boolean {
    return this.mediaProp((p) => p.seeking, false);
  }
  get loop(): boolean {
    return this.mediaProp((p) => p.loop, false);
  }
  set loop(value: boolean) {
    if (this.player === null) this.plain('loop', value);
    else {
      mediaHost?.change(this, 'loop', value);
      this.player.loop = value;
    }
  }
  get autoplay(): boolean {
    return this.mediaProp((p) => p.autoplay, false);
  }
  set autoplay(value: boolean) {
    if (this.player === null) this.plain('autoplay', value);
    else this.player.autoplay = value;
  }
  get muted(): boolean {
    return this.mediaProp((p) => p.muted, false);
  }
  set muted(value: boolean) {
    if (this.player === null) this.plain('muted', value);
    else {
      mediaHost?.change(this, 'muted', value);
      this.player.muted = value;
    }
  }
  get volume(): number {
    return this.mediaProp((p) => p.volume, 1);
  }
  set volume(value: number) {
    if (this.player === null) this.plain('volume', value);
    else {
      mediaHost?.change(this, 'volume', value);
      this.player.volume = value;
    }
  }
  get playbackRate(): number {
    return this.mediaProp((p) => p.playbackRate, 1);
  }
  set playbackRate(value: number) {
    if (this.player === null) this.plain('playbackRate', value);
    else {
      mediaHost?.change(this, 'playbackRate', value);
      this.player.playbackRate = value;
    }
  }
  get defaultPlaybackRate(): number {
    return this.mediaProp((p) => p.defaultPlaybackRate, 1);
  }
  set defaultPlaybackRate(value: number) {
    if (this.player === null) this.plain('defaultPlaybackRate', value);
    else this.player.defaultPlaybackRate = value;
  }
  get currentTime(): number {
    return this.mediaProp((p) => p.currentTime, this.plainTime);
  }
  set currentTime(value: number) {
    if (this.player === null) this.plainTime = value;
    else {
      this.player.currentTime = value;
      mediaHost?.seek(this, this.player.currentTime);
    }
  }
  private plainTime = 0;
  // The player (media.ts) owns where the element is and whether it plays, on the virtual clock. The page's audio
  // (MediaHost, core/page-audio.ts) is told of each play, pause and seek so the soundtrack hears what the element does.
  async play(): Promise<void> {
    if (this.player === null) return;
    await this.player.play();
    if (mediaHost === null) return;
    // Where the player stands (a play from the end starts over), then the sound starts there.
    if (mediaHost.paused(this)) mediaHost.seek(this, this.player.currentTime);
    mediaHost.play(this);
  }
  pause(): void {
    if (this.player === null) return;
    const playing = !this.player.paused;
    this.player.pause();
    if (playing) mediaHost?.pause(this);
  }
  load(): void {
    this.player?.load();
  }
  canPlayType(type: string): string {
    return canPlayType(String(type));
  }
  requestVideoFrameCallback(callback: (now: number, metadata: Record<string, number>) => void): number {
    if (this.host.type !== 'video') throw new TypeError('requestVideoFrameCallback is not a function');
    return this.player!.requestVideoFrameCallback(callback);
  }
  cancelVideoFrameCallback(id: number): void {
    this.player?.cancelVideoFrameCallback(id);
  }
  async decode(): Promise<void> {
    const load = imageLoads.get(this.host);
    if (load === undefined) return;
    await load.settled;
    if (load.state === 'failed') throw new DOMExceptionShim(load.message, 'EncodingError', 0);
  }
  // `<canvas>`: the 2D context records what is drawn, and the painter draws it (packages/cli/skills/kinetograph-markup/references/SCENE.md, "canvas").
  getContext(type: string, attributes?: unknown): CanvasContext2D | GlRecorder | null {
    if (this.host.type !== 'canvas') throw new TypeError(`getContext is not a function: <${this.host.type}> is not a canvas`);
    return contextOfHost(this.host, String(type), () => ({ width: this.width, height: this.height }), this, attributes);
  }
  toDataURL(): string {
    refuseGlPicture(this.host);
    return canvasToDataUrl(canvasReadCommandsOf(this.host), { width: this.width, height: this.height });
  }
  toBlob(callback: (blob: Blob | null) => void): void {
    refuseGlPicture(this.host);
    callback(canvasToBlob(canvasReadCommandsOf(this.host), { width: this.width, height: this.height }));
  }
  /**
   * What `queue.copyExternalImageToTexture` reads of a `<video>`: its file and the instant `currentTime` names, so that the
   * frame is the one for the time the page set (the renderer reads the picture at that time, not at a clock).
   */
  [VIDEO_FRAME](): VideoFrameSource | null {
    if (this.host.type !== 'video') return null;
    const media = this.mediaFile();
    if (media === null) return null;
    return { src: media.file, time: Number.isFinite(this.currentTime) && this.currentTime > 0 ? this.currentTime : 0, width: media.width, height: media.height };
  }
  /** What `drawImage` reads of this element: a canvas's commands, an image's file, a video's frame. */
  [CANVAS_SOURCE](): CanvasPicture | null {
    if (this.host.type === 'canvas') return canvasPictureOf(this.host, { width: this.width, height: this.height });
    if (this.host.type === 'img') return pictureOfImage(this.rawSrc);
    if (this.host.type === 'video') {
      // The frame at `currentTime`, as the renderer's decoder gives it.
      const frame = this[VIDEO_FRAME]();
      return frame === null ? null : { source: { kind: 'video', src: frame.src, time: frame.time }, width: frame.width, height: frame.height };
    }
    return null;
  }

  // ---- SVG ----

  private geometryPath(): string | null {
    const props = propsWithOverlay(this.host);
    return shapePath(this.host.type, (name) => props[name] ?? props[name.toLowerCase()]);
  }
  private requireGeometry(method: string): string {
    if (!GEOMETRY_TAGS.has(this.host.type)) {
      throw new TypeError(`${method} is not a function: <${this.host.type}> is not an SVG geometry element`);
    }
    return this.geometryPath() ?? 'M0 0';
  }
  getTotalLength(): number {
    return pathMeasure().getLength(this.requireGeometry('getTotalLength'));
  }
  getPointAtLength(length: number): SVGPointShim {
    const d = this.requireGeometry('getPointAtLength');
    const total = pathMeasure().getLength(d);
    const clamped = Math.min(Math.max(Number(length) || 0, 0), total);
    const at = pathMeasure().getPointAtLength(d, clamped) ?? { x: 0, y: 0 };
    return new SVGPointShim(at.x, at.y);
  }
  /** `svg.viewBox` of an `<svg>`, `<symbol>`, `<marker>`, `<pattern>` or `<view>`; undefined on other elements. */
  get viewBox(): ReturnType<typeof animatedRect> | undefined {
    return VIEWBOX_TAGS.has(this.host.type) ? animatedRect(parseViewBox(this.getAttribute('viewBox'))) : undefined;
  }
  createSVGPoint(): SVGPointShim {
    return new SVGPointShim();
  }
  createSVGMatrix(): SVGMatrixShim {
    return new SVGMatrixShim();
  }
  /** The element's box in its own user space, before its transform: geometry, or the union of its children's. */
  getBBox(): DOMRectShim {
    if (TEXT_TAGS.has(this.host.type)) {
      const box = this.textBBox();
      if (box !== null) return box;
    }
    const d = this.geometryPath();
    if (d !== null) {
      const b = pathMeasure().getBoundingBox(d);
      return new DOMRectShim(b.x1, b.y1, b.width, b.height);
    }
    // A group, an svg: the union of what is inside, each child's own transform applied to its box.
    let x1 = Infinity;
    let y1 = Infinity;
    let x2 = -Infinity;
    let y2 = -Infinity;
    for (const child of this.children) {
      if (!this.inSvg && child.host.type !== 'svg') continue;
      const b = child.getBBox();
      if (b.width === 0 && b.height === 0 && !GEOMETRY_TAGS.has(child.host.type) && child.children.length === 0) continue;
      const t = this.inSvg ? this.svgLocalTransform(child.host) : affineOf(child.getAttribute('transform'));
      for (const [px, py] of [[b.x, b.y], [b.x + b.width, b.y], [b.x, b.y + b.height], [b.x + b.width, b.y + b.height]] as const) {
        const x = t[0] * px + t[2] * py + t[4];
        const y = t[1] * px + t[3] * py + t[5];
        x1 = Math.min(x1, x);
        y1 = Math.min(y1, y);
        x2 = Math.max(x2, x);
        y2 = Math.max(y2, y);
      }
    }
    if (x1 === Infinity) {
      // Text and other elements the geometry cannot say: the laid-out box, relative to the nearest svg.
      const box = this.box();
      return box === null ? new DOMRectShim() : new DOMRectShim(0, 0, box.width, box.height);
    }
    return new DOMRectShim(x1, y1, x2 - x1, y2 - y1);
  }
  /** The nearest `<svg>` this SVG element is inside (null for the `<svg>` itself and for anything outside SVG). */
  get ownerSVGElement(): DomElement | null {
    if (!this.inSvg) return null;
    for (let h = this.readback.parent(this.host); h !== null; h = this.readback.parent(h)) if (h.type === 'svg') return this.wrap(h);
    return null;
  }
  get viewportElement(): DomElement | null {
    return this.ownerSVGElement;
  }
  /** The element's transform to its `<svg>`'s user space: its own `transform` attribute and its ancestors', up to the `<svg>`. */
  getCTM(): SVGMatrixShim | null {
    if (!this.inSvg) return null;
    let m: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0];
    for (let h: HostElement | null = this.host; h !== null && h.type !== 'svg'; h = this.readback.parent(h)) {
      const t = affineOf(domElementFor(h).getAttribute('transform'));
      m = [
        t[0] * m[0] + t[2] * m[1], t[1] * m[0] + t[3] * m[1],
        t[0] * m[2] + t[2] * m[3], t[1] * m[2] + t[3] * m[3],
        t[0] * m[4] + t[2] * m[5] + t[4], t[1] * m[4] + t[3] * m[5] + t[5],
      ];
    }
    return SVGMatrixShim.of(m);
  }
  /** The element's user space to the page: its transforms, the viewports around it and the outer `<svg>`'s box. */
  getScreenCTM(): SVGMatrixShim | null {
    const m = this.inSvg ? this.svgToPage() : null;
    return m === null ? null : SVGMatrixShim.of(m);
  }
  /** `element.transform.baseVal`: the `transform` attribute as one matrix (`consolidate()`), for libraries that read it. */
  get transform(): { baseVal: { numberOfItems: number; consolidate(): { matrix: Record<string, number> } | null; getItem(index: number): { matrix: Record<string, number> } } } | undefined {
    if (!this.inSvg) return undefined;
    const t = affineOf(this.getAttribute('transform'));
    const matrix = { a: t[0], b: t[1], c: t[2], d: t[3], e: t[4], f: t[5] };
    return { baseVal: { numberOfItems: this.getAttribute('transform') === null ? 0 : 1, consolidate: () => ({ matrix }), getItem: () => ({ matrix }) } };
  }
  getComputedTextLength(): number {
    if (TEXT_TAGS.has(this.host.type)) {
      const advance = this.advanceOf(this.svgText());
      if (advance > 0) return advance;
    }
    return this.box()?.width ?? 0;
  }
  /** The box of an SVG `<text>`/`<tspan>` from the text engine: its advance wide, a line high, at `x`/`y` moved by `text-anchor`. */
  private textBBox(): DOMRectShim | null {
    const text = this.svgText();
    if (text === '') return null;
    const width = this.advanceOf(text);
    if (width <= 0) return null;
    const computed = (property: string): string => this.readback.computed(this.host, property) ?? '';
    const size = parseFloat(computed('font-size')) || parseFloat(svgTextProperty(this.host, 'font-size', this.readback)) || 16;
    let ascent = size * 0.8;
    let height = size * 1.2;
    if (hasAddonFunction('layoutText')) {
      try {
        const family = (computed('font-family') || svgTextProperty(this.host, 'font-family', this.readback)).split(',')[0]!.trim().replace(/^['"]|['"]$/g, '');
        const weight = computed('font-weight') || svgTextProperty(this.host, 'font-weight', this.readback);
        const style = computed('font-style') || svgTextProperty(this.host, 'font-style', this.readback);
        const key = fontKey(family, weight === '' ? undefined : weight, style === 'italic' || style === 'oblique' ? 'italic' : undefined);
        const fonts = registeredFonts();
        const font = measuringFont(key, fonts);
        const line = addonFunction('layoutText')({ text, font, size, fonts }).lines?.[0];
        if (line) {
          ascent = line.baseline - line.top;
          height = line.bottom - line.top;
        }
      } catch {
        // The estimate above stands.
      }
    }
    const x = this.numberList('x')[0] ?? 0;
    const y = this.numberList('y')[0] ?? 0;
    const anchor = svgTextProperty(this.host, 'text-anchor', this.readback);
    const left = anchor === 'middle' ? x - width / 2 : anchor === 'end' ? x - width : x;
    return new DOMRectShim(left, y - ascent, width, height);
  }

  // The characters of an SVG `<text>`: what it says with white space collapsed (SVG's default), and where each starts.
  private svgText(): string {
    return this.textContent.replace(/\s+/g, ' ').trim();
  }
  /** The width of `text` in this element's font, as the text engine lays it out. */
  private advanceOf(text: string): number {
    if (text === '') return 0;
    const computed = (property: string): string => this.readback.computed(this.host, property) ?? '';
    const size = parseFloat(computed('font-size')) || 16;
    const spacing = parseFloat(computed('letter-spacing')) || 0;
    const family = computed('font-family').split(',')[0]!.trim().replace(/^['"]|['"]$/g, '');
    const weight = computed('font-weight');
    const style = computed('font-style');
    const key = fontKey(family, weight === '' ? undefined : weight, style === 'italic' || style === 'oblique' ? 'italic' : undefined);
    let width: number | null = null;
    if (hasAddonFunction('layoutText')) {
      try {
        // Spaces at the ends count: measure between two bars and take their width off.
        const padded = /^\s|\s$/.test(text);
        const fonts = registeredFonts();
        const font = measuringFont(key, fonts);
        const layout = (t: string): number => addonFunction('layoutText')({ text: t, font, size, fonts }).width;
        width = padded ? layout(`|${text}|`) - layout('||') : layout(text);
      } catch {
        width = null;
      }
    }
    if (width === null) {
      // No text engine: the laid-out width shared out by characters.
      const whole = this.svgText().length;
      width = whole === 0 ? 0 : ((this.box()?.width ?? 0) * text.length) / whole;
    }
    return width + spacing * Array.from(text).length;
  }
  /** The numbers of an attribute such as `x="10 20 30"`. */
  private numberList(name: string): number[] {
    return (this.getAttribute(name) ?? '').split(/[\s,]+/).filter(Boolean).map((v) => parseFloat(v)).filter(Number.isFinite);
  }
  getNumberOfChars(): number {
    if (this.host.type !== 'text' && this.host.type !== 'tspan' && this.host.type !== 'textPath') {
      throw new TypeError(`getNumberOfChars is not a function: <${this.host.type}> is not an SVG text content element`);
    }
    return this.svgText().length;
  }
  /** Where character `index` starts, in the text element's user space (its `x`, `y`, `dx` and `dy` and `text-anchor` apply). */
  getStartPositionOfChar(index: number): { x: number; y: number } {
    const count = this.getNumberOfChars();
    const at = Math.floor(Number(index));
    if (!(at >= 0 && at < count)) {
      throw new DOMExceptionShim(`Failed to execute 'getStartPositionOfChar' on 'SVGTextContentElement': The index provided (${index}) is greater than or equal to the maximum index (${count - 1}).`, 'IndexSizeError', 1);
    }
    const text = this.svgText();
    const xs = this.numberList('x');
    const ys = this.numberList('y');
    const dxs = this.numberList('dx');
    const dys = this.numberList('dy');
    // Walk the characters: an `x` or `y` for a character restarts the run there; the others follow the previous advance.
    let runStart = 0;
    let runX = xs[0] ?? 0;
    let y = ys[0] ?? 0;
    let shiftX = 0;
    for (let i = 0; i <= at; i++) {
      if (i > 0 && xs[i] !== undefined) {
        runStart = i;
        runX = xs[i]!;
        shiftX = 0;
      }
      if (ys[i] !== undefined) y = ys[i]!;
      shiftX += dxs[i] ?? 0;
      y += dys[i] ?? 0;
    }
    const anchor = this.readback.computed(this.host, 'text-anchor') ?? this.getAttribute('text-anchor') ?? 'start';
    // The anchor moves the whole run: by its width, all of it up to the next absolute `x`.
    let runEnd = text.length;
    for (let i = runStart + 1; i < text.length; i++) {
      if (xs[i] !== undefined) {
        runEnd = i;
        break;
      }
    }
    const whole = this.advanceOf(text.slice(runStart, runEnd));
    const anchorShift = anchor === 'middle' ? -whole / 2 : anchor === 'end' ? -whole : 0;
    return { x: runX + anchorShift + shiftX + this.advanceOf(text.slice(runStart, at)), y };
  }
  getEndPositionOfChar(index: number): { x: number; y: number } {
    const start = this.getStartPositionOfChar(index);
    const at = Math.floor(Number(index));
    return { x: start.x + this.advanceOf(this.svgText().slice(at, at + 1)), y: start.y };
  }
  getSubStringLength(start: number, length: number): number {
    return this.advanceOf(this.svgText().slice(Math.max(0, start), Math.max(0, start) + Math.max(0, length)));
  }

  // ---- events and actions that mean nothing offline ----

  addEventListener(type: string, listener: Listener | null): void {
    if (listener === null) return;
    let set = this.listeners.get(type);
    if (set === undefined) this.listeners.set(type, (set = new Set()));
    set.add(listener);
    if (GESTURE_EVENTS.has(type)) gestureListeners.add(this);
  }
  removeEventListener(type: string, listener: Listener | null): void {
    if (listener !== null) this.listeners.get(type)?.delete(listener);
  }
  dispatchEvent(event: { type: string }): boolean {
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) {
      if (typeof listener === 'function') listener.call(this, event);
      else listener.handleEvent(event);
    }
    return true;
  }
  focus(): void {}
  blur(): void {}
  click(): void {}
  /** The Web Animations API on the virtual clock (animations.ts): a `KeyframeEffect` on this element, played. */
  animate(keyframes: unknown, options?: number | (Record<string, unknown> & { id?: string; timeline?: AnimationTimelineShim | null })): AnimationShim {
    const effect = new KeyframeEffectShim(this, keyframes, options as number | undefined);
    const timeline = typeof options === 'object' && options !== null && 'timeline' in options ? (options.timeline ?? null) : documentTimeline;
    const animation = new AnimationShim(effect, timeline);
    if (typeof options === 'object' && options !== null && options.id !== undefined) animation.id = String(options.id);
    animation.play();
    return animation;
  }
  getAnimations(options?: { subtree?: boolean }): AnimationShim[] {
    return animationsOf(this.host, options?.subtree === true);
  }
}

// ---- fragments and templates ----

/** The children of each fragment among `hosts` in its place (a fragment is emptied into the node it is inserted into). */
function expandFragments(hosts: DomNode[]): DomNode[] {
  const out: DomNode[] = [];
  for (const host of hosts) {
    if (host.kind === 'element' && host.type === FRAGMENT) out.push(...host.children);
    else out.push(host);
  }
  return out;
}

let inertDocument: (() => unknown) | null = null;
/** Document code hands over how the inert document that owns every `<template>`'s content is made. */
export function setInertDocumentFactory(fn: () => unknown): void {
  inertDocument = fn;
}

/** A `<template>`'s content: made on first use. */
function contentOf(template: HostElement): HostElement {
  let content = templateContents.get(template);
  if (content === undefined) {
    content = { kind: 'element', type: FRAGMENT, props: {}, children: [] };
    templateContents.set(template, content);
    if (inertDocument !== null) ownerDocuments.set(content, inertDocument());
  }
  return content;
}

/**
 * Nodes the HTML parser made, ready to be put in a tree: each node knows its parent, and what is written inside a
 * `<template>` is its content instead of its children.
 */
export function parsedNodes(nodes: DomNode[]): DomNode[] {
  const visit = (node: DomNode, parent: HostElement | null): void => {
    if (parent !== null) setRawParent(node, parent);
    if (node.kind !== 'element') return;
    if (node.type === 'template' && node.children.length > 0) {
      const content = contentOf(node);
      for (const child of node.children) content.children.push(child);
      node.children.length = 0;
      for (const child of content.children) visit(child, content);
      return;
    }
    for (const child of node.children) visit(child, node);
  };
  for (const node of nodes) visit(node, null);
  return nodes;
}

/** `new DocumentFragment()` and what `createDocumentFragment` makes: children that hang from no tree. */
export class DomFragment extends DomElement {
  constructor(host: HostElement = { kind: 'element', type: FRAGMENT, props: {}, children: [] }) {
    super(host);
    if (!elements.has(host)) elements.set(host, this);
  }
  getElementById(id: string): DomElement | null {
    return this.querySelector(`#${String(id).replace(/[^\w-]/g, (c) => `\\${c}`)}`);
  }
}

/** The error a DOM method throws for a node that cannot go there (`name` and the legacy `code`). */
export class DOMExceptionShim extends Error {
  constructor(message: string, override readonly name: string, readonly code: number) {
    super(message);
  }
}

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const escapeText = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttribute = (text: string): string => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

/** A host node as markup. */
export function serializeHost(node: DomNode, inSvg = false): string {
  if (node.kind === 'text') return escapeText(node.text);
  if (node.type === 'kg-sequence' || node.type === FRAGMENT) return node.children.map((c) => serializeHost(c, inSvg)).join('');
  if (!isDomElement(node.type)) return '';
  // SVG attribute names keep their case (`viewBox`); inside `foreignObject` it is HTML again.
  const svg = inSvg || isSvgTag(node.type);
  const below = svg && node.type !== 'foreignObject';
  const props = propsWithOverlay(node);
  const attributes = attributesOf(props, svg);
  const style = styleToCss(props.style);
  const written = Object.entries(attributes).map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`).join('');
  const styleText = style === '' ? '' : ` style="${escapeAttribute(style)}"`;
  const open = `<${node.type}${written}${attributes.style === undefined ? styleText : ''}`;
  if (VOID_TAGS.has(node.type)) return `${open}>`;
  const content = templateContents.get(node);
  const inner = node.type === 'style' || node.type === 'script' ? node.children.map((c) => (c.kind === 'text' ? c.text : '')).join('') : (content !== undefined ? content.children : node.children).map((c) => serializeHost(c, below)).join('');
  return `${open}>${inner}</${node.type}>`;
}

const xmlEscape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * A host node as XML (`XMLSerializer`): void elements and empty SVG ones self-close, text and attribute values are escaped for
 * XML, and an element whose namespace differs from its parent's declares it (`xmlns`), so a `<svg>` in HTML and the
 * HTML inside a `foreignObject` each carry theirs.
 */
export function serializeXml(node: DomNode, parentNs: string | null = null, inSvg = false): string {
  if (node.kind === 'text') return xmlEscape(node.text);
  if (node.type === 'kg-sequence' || node.type === FRAGMENT) return node.children.map((c) => serializeXml(c, parentNs, inSvg)).join('');
  if (!isDomElement(node.type)) return '';
  const svg = inSvg || isSvgTag(node.type);
  const props = propsWithOverlay(node);
  const attributes = attributesOf(props, svg);
  const style = styleToCss(props.style);
  const ns = attributes.xmlns ?? (svg ? SVG_NS : HTML_NS);
  const entries = Object.entries(attributes).filter(([name]) => name !== 'xmlns');
  if (style !== '' && attributes.style === undefined) entries.push(['style', style]);
  const written = entries.map(([name, value]) => ` ${name}="${xmlEscape(value).replace(/"/g, '&quot;')}"`).join('');
  const open = `<${node.type}${ns !== parentNs ? ` xmlns="${xmlEscape(ns).replace(/"/g, '&quot;')}"` : ''}${written}`;
  const content = templateContents.get(node);
  const inner = (content !== undefined ? content.children : node.children).map((c) => serializeXml(c, ns, svg && node.type !== 'foreignObject')).join('');
  // As the DOM Parsing spec writes it: an HTML element has an end tag unless it is void (`<br />`), so the text read back
  // through `innerHTML` nests as it was; any other namespace self-closes when empty.
  if (ns === HTML_NS) return VOID_TAGS.has(node.type) ? `${open} />` : `${open}>${inner}</${node.type}>`;
  return inner === '' ? `${open}/>` : `${open}>${inner}</${node.type}>`;
}

/** A text node of the host tree, as a script sees it. */
export class DomText extends DomNodeBase {
  constructor(readonly host: HostText) {
    super();
  }
  hasChildNodes(): boolean {
    return false;
  }
  normalize(): void {}
  get data(): string {
    return this.host.text;
  }
  set data(value: string) {
    setText(this.host, String(value));
  }
  get nodeValue(): string {
    return this.host.text;
  }
  set nodeValue(value: string) {
    setText(this.host, String(value));
  }
  get textContent(): string {
    return this.host.text;
  }
  set textContent(value: string) {
    setText(this.host, String(value));
  }
  get length(): number {
    return this.host.text.length;
  }
  private parentHost(): HostElement | null {
    const parent = effectiveParentOf(this.host);
    if (parent !== null) return parent;
    return isConnectedHost(this.host) ? bodyHost : null;
  }
  get parentElement(): DomElement | null {
    const parent = this.parentHost();
    return parent !== null && isDomElement(parent.type) ? domElementFor(parent) : null;
  }
  get parentNode(): DomElement | null {
    const parent = effectiveParentOf(this.host);
    if (parent !== null && parent.type === FRAGMENT) return domElementFor(parent);
    return this.parentElement;
  }
  get isConnected(): boolean {
    return isConnectedHost(this.host);
  }
  protected override siblingHosts(): DomNode[] {
    const parent = this.parentHost();
    return parent === null ? [] : readbackOfHost(parent).childNodes(parent);
  }
  override get nextSibling(): DomElement | DomText | null {
    return this.siblingAt(1);
  }
  override get previousSibling(): DomElement | DomText | null {
    return this.siblingAt(-1);
  }
  remove(): void {
    removeChild(this.host);
  }
  cloneNode(): DomText {
    return domTextFor(createHostText(this.host.text));
  }
  compareDocumentPosition(other: unknown): number {
    return documentPosition(this, other);
  }
  contains(other: unknown): boolean {
    return other === this;
  }
}

/** `matrix(…)`, `translate(…)`, `scale(…)`, `rotate(…)` of an SVG `transform` attribute as `[a b c d e f]`. */
export function affineOf(transform: string | null): [number, number, number, number, number, number] {
  let m: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0];
  if (transform === null) return m;
  const mul = (a: typeof m, b: typeof m): typeof m => [
    a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
  ];
  for (const [, name, args] of transform.matchAll(/(\w+)\s*\(([^)]*)\)/g)) {
    const n = args!.split(/[\s,]+/).filter(Boolean).map(Number);
    let t: typeof m | null = null;
    switch (name) {
      case 'matrix': if (n.length === 6) t = n as typeof m; break;
      case 'translate': t = [1, 0, 0, 1, n[0] ?? 0, n[1] ?? 0]; break;
      case 'scale': t = [n[0] ?? 1, 0, 0, n[1] ?? n[0] ?? 1, 0, 0]; break;
      case 'rotate': {
        const a = ((n[0] ?? 0) * Math.PI) / 180;
        const r: typeof m = [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0];
        t = n.length === 3 ? mul(mul([1, 0, 0, 1, n[1]!, n[2]!], r), [1, 0, 0, 1, -n[1]!, -n[2]!]) : r;
        break;
      }
      case 'skewX': t = [1, 0, Math.tan(((n[0] ?? 0) * Math.PI) / 180), 1, 0, 0]; break;
      case 'skewY': t = [1, Math.tan(((n[0] ?? 0) * Math.PI) / 180), 0, 1, 0, 0]; break;
    }
    if (t) m = mul(m, t);
  }
  return m;
}

// ---- image sizes (for `img.naturalWidth` and `new Image()`) ----

/** What a script's `img.src = url` started on an element, by its host. */
interface ImageLoad {
  state: 'loading' | 'loaded' | 'failed';
  message: string;
  size: { width: number; height: number } | null;
  settled: Promise<void>;
  finish: (state: 'loaded' | 'failed', message: string) => void;
}
function newImageLoad(): ImageLoad {
  let release!: () => void;
  const load: ImageLoad = {
    state: 'loading',
    message: '',
    size: null,
    settled: new Promise<void>((resolve) => (release = resolve)),
    finish(state, message) {
      if (load.state !== 'loading') return;
      load.state = state;
      load.message = message;
      release();
    },
  };
  return load;
}
const imageLoads = new WeakMap<HostElement, ImageLoad>();

let startImageLoad: (src: string, who: string, done: (result: { size: { width: number; height: number } } | { error: Error }) => void) => void = () => {};

/** The web-API module hands over how an image file is read and its `load` timed (the one `new Image()` uses). */
export function setImageLoader(fn: typeof startImageLoad): void {
  startImageLoad = fn;
}

let imageSizeOf: (src: string) => { width: number; height: number } | null = () => null;
let pictureOfImage: (src: string) => CanvasPicture | null = () => null;
let fileOf: (src: string) => string | null = () => null;

/** The web-API module hands over how a `src` names a project file. */
export function setProjectFileResolver(fn: (src: string) => string | null): void {
  fileOf = fn;
}
function projectFileOf(src: string): string | null {
  return fileOf(src);
}

/** The web-API module hands over how to read an image file's size (it knows the project's directories). */
export function setImageSizeReader(fn: (src: string) => { width: number; height: number } | null): void {
  imageSizeOf = fn;
}
/** The web-API module hands over how `drawImage` reads an image: its file and size. */
export function setImagePictureReader(fn: (src: string) => CanvasPicture | null): void {
  pictureOfImage = fn;
}
/** The size in pixels of the image file `src` names, or null when it cannot be read here. */
export function imageSize(src: string): { width: number; height: number } | null {
  return imageSizeOf(src);
}

// `Node.DOCUMENT_POSITION_*`, on the constructors and on the instances.
for (const cls of [DomElement, DomText]) {
  for (const [name, bit] of Object.entries(POSITION)) {
    Object.defineProperty(cls, `DOCUMENT_POSITION_${name}`, { value: bit });
    Object.defineProperty(cls.prototype, `DOCUMENT_POSITION_${name}`, { value: bit });
  }
}
