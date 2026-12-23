// The browser globals a Remotion project commonly touches, as far as rendering is a pure function of (project, frame)
// (packages/cli/skills/kinetograph-markup/references/ENGINE.md §10): `window` sizes, `matchMedia`, `new Image()`, `fetch` of project files, `document` queries over
// the host tree, `getComputedStyle`, the observers. There is no network and no clock: remote URLs fail with a message
// that says so. `<canvas>` is the native 2D canvas (`./canvas.ts`). Installed in Node only where the globals are missing.

import { ErrorEventShim, KeyboardEventShim, MouseEventShim, PointerEventShim, ProgressEventShim, UIEventShim, WheelEventShim } from './events.js';
import { AnimationEffectShim, AnimationPlaybackEventShim, AnimationShim, AnimationTimelineShim, animationsOf, DocumentTimelineShim, documentTimeline, KeyframeEffectShim } from './animations.js';
import { readFile } from 'node:fs/promises';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolveObjectURL } from 'node:buffer';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CANVAS_SOURCE, CanvasContext2D, CanvasGradient, CanvasPattern, ImageData, Path2D, GL, GL2, WebGLContext, createGpu, GPU_GLOBALS, pictureOf, type CanvasPicture } from '@kinetographdev/scene';
import { DOCUMENT_URL, resolveDocumentUrl, resolveProjectFile, resolveCachedRemoteFile, sameOriginPath } from '../environment.js';
import { BrowserEventTarget, callHandler } from './event-target.js';
import { netFetch } from './net-store.js';
import { pendingMediaLoads, reportMediaIssue } from './media.js';
import { OffscreenCanvasShim, rasterizeCanvas } from './canvas.js';
import { dawnGlobals, dawnRequested, installDawn } from './webgpu-dawn.js';
import { DOMParserShim, DocumentShim, HTMLFormElementShim, HTMLIFrameElementShim, HTMLTemplateElementShim, NodeFilterShim, NodeIteratorShim, TreeWalkerShim, XMLSerializerShim, installDocumentMembers } from './document.js';
import { XmlElement } from './xml.js';
import { AttrShim, NamedNodeMapShim } from './attributes.js';
import { DomElement, DomFragment, DomNodeBase, DomText, domElementFor, domTextFor, isDomElementShim, selectorContextOf, setImageLoader, setImagePictureReader, setImageSizeReader, setProjectFileResolver } from './element.js';
import { bodyHost, headHost, htmlHost, pageDocument, setPageViewport } from './host.js';
import { collectionOf, HTMLCollection, NodeList, nodeListOf } from './lists.js';
import { RangeShim } from './range.js';
import { CSSRuleShim, CSSStyleDeclarationShim, CSSStyleSheetShim } from './stylesheet.js';
import { createHostElement, createHostText } from './tree.js';
import { imageSizeOfBytes } from './image-size.js';
import { IntersectionObserverShim, MutationObserverShim, readbackRoots, ResizeObserverShim } from './observers.js';
import { matches, queryAll } from './selector.js';
import { XMLHttpRequestShim } from './xhr.js';
import { MessageChannelShim, MessagePortShim, WorkerShim } from './worker.js';

// ---- the window ----

let viewport = { width: 1920, height: 1080 };

/**
 * What `navigator.hardwareConcurrency` says, whatever the machine has, so a library that sizes its workers by it (MapLibre
 * makes that many; Basis and Draco transcoders the same) does the same work on every machine. 4 is what such libraries
 * assume when the property is missing, and a worker here runs on the page's own thread, so more would only be more
 * workers taking turns.
 */
export const HARDWARE_CONCURRENCY = 4;

/** The composition's size, which `window.innerWidth`, `matchMedia` and `document.documentElement` report. */
export function setWebViewport(size: { width: number; height: number }): void {
  viewport = { width: size.width, height: size.height };
  setPageViewport(size);
}

const REMOTE_SCHEME = /^(https?|wss?|ftp):\/\//i;
/** Not a project file: another origin's URL (the document's own, `http://localhost/…`, is the project). */
const REMOTE = { test: (url: string): boolean => REMOTE_SCHEME.test(url) && sameOriginPath(url) === null };

export function remoteMessage(what: string, url: string): string {
  return (
    `${what}("${url}"): remote URLs are not available: Kinetograph renders offline, so a frame is a pure function of the ` +
    'project. Download the file into the project (public/) and use staticFile(), or bundle it with an import.'
  );
}

// ---- matchMedia ----

/** Evaluates a media query against the composition: a `screen` of its size at 1x, no preferences. */
export function evaluateMedia(query: string): boolean {
  const list = query.split(',').map((q) => q.trim());
  return list.some((q) => evaluateOne(q));
}

function evaluateOne(query: string): boolean {
  let q = query.toLowerCase().trim();
  let negate = false;
  if (q.startsWith('not ')) {
    negate = true;
    q = q.slice(4).trim();
  }
  q = q.replace(/^only\s+/, '');
  const parts = q.split(/\s+and\s+/).map((p) => p.trim()).filter(Boolean);
  const result = parts.every((part) => {
    if (part === 'all' || part === 'screen') return true;
    if (part === 'print' || part === 'speech' || part === 'tv') return false;
    const m = /^\(\s*([a-z-]+)\s*(?::\s*([^)]*?))?\s*\)$/.exec(part);
    if (!m) return false;
    return feature(m[1]!, m[2]?.trim());
  });
  return negate ? !result : result;
}

const lengthPx = (value: string | undefined): number | null => {
  if (value === undefined) return null;
  const m = /^(-?[\d.]+)(px|em|rem)?$/.exec(value);
  if (!m) return null;
  return m[2] === 'em' || m[2] === 'rem' ? Number(m[1]) * 16 : Number(m[1]);
};

function feature(name: string, value: string | undefined): boolean {
  const { width, height } = viewport;
  switch (name) {
    case 'width': return value === undefined ? width > 0 : width === lengthPx(value);
    case 'min-width': return width >= (lengthPx(value) ?? Infinity);
    case 'max-width': return width <= (lengthPx(value) ?? -Infinity);
    case 'height': return value === undefined ? height > 0 : height === lengthPx(value);
    case 'min-height': return height >= (lengthPx(value) ?? Infinity);
    case 'max-height': return height <= (lengthPx(value) ?? -Infinity);
    case 'orientation': return value === (height >= width ? 'portrait' : 'landscape');
    case 'aspect-ratio': {
      const m = /^(\d+)\s*\/\s*(\d+)$/.exec(value ?? '');
      return m ? Math.abs(width / height - Number(m[1]) / Number(m[2])) < 1e-3 : false;
    }
    case 'prefers-reduced-motion': return value === 'no-preference';
    case 'prefers-color-scheme': return value === 'light';
    case 'prefers-contrast': return value === 'no-preference';
    case 'prefers-reduced-transparency': return value === 'no-preference';
    case 'hover': case 'any-hover': return value === 'none';
    case 'pointer': case 'any-pointer': return value === 'none';
    case 'resolution': case 'min-resolution': return value !== undefined && /^1(dppx|x)$/.test(value) ? true : name === 'min-resolution' && parseFloat(value ?? '') <= 1;
    case 'max-resolution': return parseFloat(value ?? '') >= 1;
    case '-webkit-device-pixel-ratio': return value === '1';
    case '-webkit-min-device-pixel-ratio': return parseFloat(value ?? '') <= 1;
    case '-webkit-max-device-pixel-ratio': return parseFloat(value ?? '') >= 1;
    case 'color': return true;
    case 'display-mode': return value === 'browser';
    case 'scripting': return value === 'enabled';
    case 'update': return value === 'none';
    default: return false;
  }
}

class MediaQueryListShim extends BrowserEventTarget {
  onchange: ((event: unknown) => void) | null = null;
  constructor(readonly media: string) {
    super();
  }
  get matches(): boolean {
    return evaluateMedia(this.media);
  }
  addListener(listener: (event: unknown) => void): void {
    this.addEventListener('change', listener as EventListener);
  }
  removeListener(listener: (event: unknown) => void): void {
    this.removeEventListener('change', listener as EventListener);
  }
}

// ---- project files ----

const MIME: Record<string, string> = {
  '.json': 'application/json', '.txt': 'text/plain', '.csv': 'text/csv', '.html': 'text/html', '.css': 'text/css',
  '.js': 'text/javascript', '.svg': 'image/svg+xml', '.xml': 'application/xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
};

/** The file a URL or path names in the project, or null (a `data:` or `blob:` URL, or no such file). */
export function projectFileOf(url: string): string | null {
  if (url.startsWith('file:')) return fileURLToPath(url);
  const own = sameOriginPath(url);
  if (own !== null) return resolveProjectFile(own);
  if (/^(data|blob):/i.test(url)) return null;
  return resolveProjectFile(decodeURIComponent(url.split(/[?#]/)[0]!));
}

const imageSizes = new Map<string, { mtimeMs: number; bytes: number; size: { width: number; height: number } | null }>();

/** The pixel size of an image at `src`: a project file, a `data:` URL or an in-memory blob. */
function imageSizeAt(src: string): { width: number; height: number } | null {
  try {
    if (src.startsWith('data:')) {
      const comma = src.indexOf(',');
      const header = src.slice(5, comma);
      const body = src.slice(comma + 1);
      const bytes = header.endsWith(';base64') ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body));
      return imageSizeOfBytes(bytes);
    }
    const file = projectFileOf(src);
    if (file === null || !existsSync(file)) return null;
    // Asked for every frame an image without a size is laid out in: read again only when the file has changed.
    const { mtimeMs, size: bytes } = statSync(file);
    const known = imageSizes.get(file);
    if (known && known.mtimeMs === mtimeMs && known.bytes === bytes) return known.size;
    const size = imageSizeOfBytes(readFileSync(file));
    imageSizes.set(file, { mtimeMs, bytes, size });
    return size;
  } catch {
    return null;
  }
}

/** What `drawImage` reads of an image at `src`: a project file (by its path) or a `data:` URL, with its size. */
function imagePicture(src: string): CanvasPicture | null {
  const size = imageSizeAt(src);
  if (size === null) return null;
  if (src.startsWith('data:')) return { source: { kind: 'src', src }, ...size };
  const file = projectFileOf(src);
  return file === null ? null : { source: { kind: 'src', src: file }, ...size };
}

// ---- image loads ----

type ImageResult = { size: { width: number; height: number } } | { error: Error };

let pendingImages = 0;
let loadsDone = 0;

/** How many loads (images, fetches, bitmaps) have finished since the start: a frame that sees it move runs what they set going before it is read. */
export function loadsSettled(): number {
  return loadsDone;
}

/** Loads that failed since the last `takeLoadFailures`: what a page asked for (an image, a fetch) and did not get. */
const loadFailures = new Set<string>();

/** The loads that failed since the last call, each once, as `message` strings that name the URL: the frame loop reports them. */
export function takeLoadFailures(): string[] {
  const out = [...loadFailures];
  loadFailures.clear();
  return out;
}

/** Image loads that have started and not yet fired `load` or `error`: a frame waits for them (`new Image()`, a script's `<img>`). */
export function pendingImageLoads(): number {
  return pendingImages;
}

/** Reads the image at `source`: a project file or `data:` URL at once, a `blob:` URL once its bytes are read. `who` names the API in the messages. */
function readImage(source: string, who: string): ImageResult | Promise<ImageResult> {
  if (REMOTE.test(source)) return { error: new Error(remoteMessage(who, source)) };
  if (source.startsWith('blob:')) {
    const blob = resolveObjectURL(source);
    if (blob === undefined) return { error: new Error(`${who} = "${source}": that blob URL is not known (it was revoked, or made in another process)`) };
    // `Blob.arrayBuffer()` is asynchronous: the size is known after it.
    return blob.arrayBuffer().then((buffer): ImageResult => {
      const size = imageSizeOfBytes(new Uint8Array(buffer));
      return size === null ? { error: new Error(`${who}: the blob is not an image Kinetograph can read`) } : { size };
    });
  }
  const size = imageSizeAt(source);
  if (size !== null) return { size };
  const file = source.startsWith('data:') ? null : projectFileOf(source);
  return {
    error: new Error(
      file === null && !source.startsWith('data:')
        ? `${who} = "${source}": no such file in the project (looked beside the entry and in public/)`
        : `${who} = "${source}": not an image Kinetograph can read (PNG, JPEG, GIF, WebP, BMP and SVG are)`,
    ),
  };
}

/** Starts reading the image at `source` and calls `done` with the outcome after the current task; until then it counts in `pendingImageLoads`. */
export function startImageLoad(source: string, who: string, done: (result: ImageResult) => void): void {
  const result = readImage(source, who);
  pendingImages++;
  const settle = (found: ImageResult): void => {
    if ('error' in found) loadFailures.add(found.error.message);
    try {
      done(found);
    } finally {
      pendingImages--;
      loadsDone++;
    }
  };
  if (result instanceof Promise) void result.then(settle);
  else queueMicrotask(() => settle(result));
}

// ---- Image ----

class ImageShim extends BrowserEventTarget {
  onload: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  crossOrigin: string | null = null;
  decoding = 'auto';
  loading = 'eager';
  alt = '';
  complete = false;
  naturalWidth = 0;
  naturalHeight = 0;
  private source = '';
  private widthValue: number | null = null;
  private heightValue: number | null = null;
  private failure: Error | null = null;

  constructor(width?: number, height?: number) {
    super();
    if (width !== undefined) this.widthValue = width;
    if (height !== undefined) this.heightValue = height;
  }
  get width(): number {
    return this.widthValue ?? this.naturalWidth;
  }
  set width(value: number) {
    this.widthValue = value;
  }
  get height(): number {
    return this.heightValue ?? this.naturalHeight;
  }
  set height(value: number) {
    this.heightValue = value;
  }
  get currentSrc(): string {
    return this.complete && !this.failure ? this.source : '';
  }
  get src(): string {
    return this.source === '' ? '' : resolveDocumentUrl(this.source);
  }
  set src(value: string) {
    this.source = String(value);
    this.complete = false;
    this.failure = null;
    this.naturalWidth = 0;
    this.naturalHeight = 0;
    const source = this.source;
    // The event comes after the current task, as a load does.
    startImageLoad(source, 'new Image().src', (result) => {
      if (this.source !== source) return;
      if ('error' in result) this.fail(result.error);
      else this.succeed(result.size);
    });
  }
  private succeed(size: { width: number; height: number }): void {
    this.naturalWidth = size.width;
    this.naturalHeight = size.height;
    this.complete = true;
    callHandler(this.onload, this, { type: 'load', target: this });
    this.dispatchEvent(new Event('load'));
  }
  private fail(error: Error): void {
    this.failure = error;
    this.complete = true;
    callHandler(this.onerror, this, { type: 'error', target: this, message: error.message, error });
    this.dispatchEvent(new Event('error'));
  }
  /** The file is read when `src` is set, so it can be drawn before its `load` event, as a decoded one can. */
  [CANVAS_SOURCE](): CanvasPicture | null {
    return this.source !== '' && !this.failure ? imagePicture(this.source) : null;
  }
  async decode(): Promise<void> {
    if (this.failure) throw new DOMExceptionLike(this.failure.message);
    if (this.complete) return;
    await new Promise<void>((resolve, reject) => {
      this.addEventListener('load', () => resolve(), { once: true });
      this.addEventListener('error', () => reject(new DOMExceptionLike(this.failure?.message ?? 'The image failed to load')), { once: true });
    });
  }
}

class DOMExceptionLike extends Error {
  override name = 'EncodingError';
}

// ---- ImageBitmap ----

/** What `createImageBitmap` makes: a picture fixed at the time of the call, which `drawImage` and `copyExternalImageToTexture` read. */
class ImageBitmapShim {
  readonly width: number;
  readonly height: number;
  private closed = false;
  constructor(private readonly picture: CanvasPicture) {
    this.width = picture.width;
    this.height = picture.height;
  }
  close(): void {
    this.closed = true;
  }
  [CANVAS_SOURCE](): CanvasPicture | null {
    return this.closed ? null : this.picture;
  }
  /** `postMessage` of a bitmap: the picture is fixed, so the copy shares it; a transferred bitmap is closed on the sender's side. */
  [Symbol.for('kinetograph.structuredClone')](transferred: boolean): ImageBitmapShim {
    const copy = new ImageBitmapShim(this.picture);
    if (transferred) this.closed = true;
    return copy;
  }
}

/** `createImageBitmap(source)` for an image, a canvas, `ImageData`, another bitmap or a `Blob` that holds an image file. */
async function createImageBitmapShim(source: unknown, ...rest: unknown[]): Promise<ImageBitmapShim> {
  if (typeof rest[0] === 'number') throw new DOMExceptionLike('createImageBitmap with a crop rectangle is not available: crop with the rectangle of drawImage or copyExternalImageToTexture');
  const options = (rest.length === 1 ? rest[0] : undefined) as { imageOrientation?: string; resizeWidth?: number; resizeHeight?: number } | undefined;
  if (options?.imageOrientation === 'flipY') throw new DOMExceptionLike("createImageBitmap with imageOrientation 'flipY' is not available: copyExternalImageToTexture takes flipY");
  if (options?.resizeWidth !== undefined || options?.resizeHeight !== undefined) throw new DOMExceptionLike('createImageBitmap with resizeWidth or resizeHeight is not available');
  let picture: CanvasPicture | null;
  if (typeof Blob !== 'undefined' && source instanceof Blob) {
    const bytes = Buffer.from(await source.arrayBuffer());
    picture = imagePicture(`data:${source.type || 'image/png'};base64,${bytes.toString('base64')}`);
    if (picture === null) throw new DOMExceptionLike('The source image could not be decoded.');
  } else {
    picture = pictureOf(source);
    if (picture === null) throw new TypeError('createImageBitmap: the source is not an image, a canvas, ImageData, an ImageBitmap or a Blob of an image file');
  }
  return new ImageBitmapShim(picture);
}

// ---- fetch ----

const REAL_FETCH = Symbol.for('kinetograph.realFetch');

// Remote URLs a project has downloaded ahead of time (HyperFrames' `fetch-deps`): `fetch(url)` of exactly one of them reads
// the cached file, so a frame stays a function of the project. So does an https URL `fetch-deps` downloaded and locked for a
// Remotion project (never one downloaded during the render). A GET only; any other request, and any other remote URL, is
// refused, and `onRefused` hears of it.
let remoteFiles = new Map<string, string>();
let onRefused: ((url: string) => void) | null = null;

/** The files `fetch(url)` answers from, by URL. */
export function setRemoteFiles(files: Record<string, string>): void {
  remoteFiles = new Map(Object.entries(files));
}

/** Called with the URL of each `fetch` of a remote file that is not in `setRemoteFiles`. */
export function setRefusedFetchHandler(handler: ((url: string) => void) | null): void {
  onRefused = handler;
}

let inFlight = 0;

/** `fetch` calls (and `trackPending` work) that have not answered yet. */
export function pendingFetches(): number {
  return inFlight;
}

/**
 * Resolves when no `fetch` is in flight and none starts for two turns of the event loop: the callbacks of what a page
 * fetched at load (`d3.json(url).then(draw)`) have run, and what they started (another fetch) has finished.
 */
export async function whenFetchesSettle(): Promise<void> {
  for (let quiet = 0; quiet < 2; ) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    quiet = inFlight === 0 && pendingImages === 0 && pendingMediaLoads() === 0 ? quiet + 1 : 0;
  }
}

/** Counts `work` as a fetch in flight, so a frame waits for it (`whenFetchesSettle`): a dynamic `import()` the host answers. */
export function trackPending<T>(work: Promise<T>): Promise<T> {
  inFlight++;
  return work.finally(() => {
    inFlight--;
    loadsDone++;
  });
}

let readbacksInFlight = 0;

/** The part of `pendingFetches` that is a GPU readback (`trackReadback`). */
export function pendingReadbacks(): number {
  return readbacksInFlight;
}

/**
 * Counts `work`, the end of a read of the GPU's results (`mapAsync`, `onSubmittedWorkDone`), as a fetch in flight, so a frame waits for it,
 * but not as a load: nothing waited for here is a reason to run the animation-frame callbacks again (`pendingReadbacks`), as a browser
 * runs them once per frame whatever the page awaits, so a page that adds to a rotation in one moves by one step per frame.
 */
export function trackReadback<T>(work: Promise<T>): Promise<T> {
  inFlight++;
  readbacksInFlight++;
  return work.finally(() => {
    inFlight--;
    readbacksInFlight--;
  });
}

/** The last page `fetch` to be called, settled: the next one's reply waits for it. */
let fetchTail: Promise<unknown> = Promise.resolve();

function makeFetch(real: typeof fetch): typeof fetch {
  const answer = makeAnswer(real);
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    inFlight++;
    // Replies (and failures) are delivered in the order the page called `fetch`, not the order the disk finished the
    // reads: every request starts at once, and each waits for the ones called before it. `XMLHttpRequest` is built on
    // this `fetch`, so its events keep the order too.
    const started = answer(input, init);
    // A failure is held until its turn: it is not an unhandled rejection in the meantime.
    started.catch(() => undefined);
    const reply = fetchTail.then(() => started);
    fetchTail = reply.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await reply;
    } finally {
      inFlight--;
      loadsDone++;
    }
  }) as typeof fetch;
}

function makeAnswer(real: typeof fetch): typeof fetch {
  return async function kinetographFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    if (/^(data|blob):/i.test(url)) return real(input, init);
    if (REMOTE.test(url)) {
      // Only a GET (or HEAD) without a body is answered, and only from a file `fetch-deps` downloaded and locked.
      const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase();
      const hasBody = init?.body != null || (typeof input === 'object' && 'body' in input && input.body != null);
      const cached = (method === 'GET' || method === 'HEAD') && !hasBody ? (remoteFiles.get(url) ?? resolveCachedRemoteFile(url)) : null;
      if (cached != null && existsSync(cached)) {
        return new Response(await readFile(cached), { status: 200, headers: { 'content-type': MIME[extname(new URL(url).pathname).toLowerCase()] ?? 'application/octet-stream' } });
      }
      // Not a locked file: the recorded network store answers (a record pass reaches the network for its hosts), else it is refused.
      const plain = (method === 'GET' || method === 'HEAD') && !hasBody;
      const recorded = plain ? await netFetch(real, input, init, url, method) : null;
      if (recorded !== null) return recorded;
      onRefused?.(url);
      loadFailures.add(remoteMessage('fetch', url));
      throw new TypeError(remoteMessage('fetch', url));
    }
    const file = projectFileOf(url);
    if (file === null || !existsSync(file)) {
      const message = `fetch("${url}") failed: no such file in the project (looked beside the entry and in public/)`;
      loadFailures.add(message);
      throw new TypeError(message);
    }
    const body = await readFile(file);
    return new Response(body, { status: 200, headers: { 'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream' } });
  } as typeof fetch;
}

// ---- document queries over the host trees ----

function documentQuery(selector: string, first: boolean): DomElement[] {
  const out: DomElement[] = [];
  // `head` first (a script's `<style>` and `<link>` go there), then each root's tree.
  const head = domElementFor(headHost);
  // `html`, `head` and `body` are matched themselves (`document.querySelector('body')`, which d3's `select('body')` calls):
  // an element's own `querySelector` looks only below it.
  // A page's own `html` and `body` (`setPageDocument`) are found in the body's tree instead.
  const page = pageDocument() !== null;
  const matching = (element: DomElement): boolean => element.matches(selector);
  const html = domElementFor(htmlHost);
  if (!page && matching(html)) {
    out.push(html);
    if (first) return out;
  }
  if (matching(head)) {
    out.push(head);
    if (first) return out;
  }
  for (const found of first ? [head.querySelector(selector)].filter((e) => e !== null) : head.querySelectorAll(selector)) {
    out.push(found as DomElement);
    if (first) return out;
  }
  // `body` next: it holds what a script appended to it outside any React root, as well as the roots' own top level.
  const body = domElementFor(bodyHost);
  if (!page && matching(body)) {
    out.push(body);
    if (first) return out;
  }
  // The roots' trees are under `body` too: each element is listed once (a set, as a page's tree has thousands).
  const seen = new Set(out);
  const add = (found: DomElement): void => {
    if (seen.has(found)) return;
    seen.add(found);
    out.push(found);
  };
  for (const found of first ? [body.querySelector(selector)].filter((e) => e !== null) : body.querySelectorAll(selector)) {
    add(found as DomElement);
    if (first) return out;
  }
  for (const readback of readbackRoots()) {
    const cx = selectorContextOf(readback);
    for (const host of queryAll(readback.descendants(), selector, cx, first)) {
      add(domElementFor(host, readback));
      if (first) return out;
    }
  }
  return out;
}

// ---- installing ----

/** `customElements`: a registry that remembers definitions. Elements are not upgraded: a custom element is a plain element here. */
class CustomElementRegistryShim {
  private readonly defined = new Map<string, unknown>();
  private readonly waiting = new Map<string, ((ctor: unknown) => void)[]>();
  define(name: string, constructor: unknown): void {
    if (!/^[a-z][a-z0-9._]*-[a-z0-9._-]*$/.test(name)) throw Object.assign(new Error(`Failed to execute 'define' on 'CustomElementRegistry': "${name}" is not a valid custom element name`), { name: 'SyntaxError' });
    if (this.defined.has(name)) throw Object.assign(new Error(`Failed to execute 'define' on 'CustomElementRegistry': the name "${name}" has already been used with this registry`), { name: 'NotSupportedError' });
    this.defined.set(name, constructor);
    for (const resolve of this.waiting.get(name) ?? []) resolve(constructor);
    this.waiting.delete(name);
  }
  get(name: string): unknown {
    return this.defined.get(name);
  }
  whenDefined(name: string): Promise<unknown> {
    if (this.defined.has(name)) return Promise.resolve(this.defined.get(name));
    return new Promise((resolve) => this.waiting.set(name, [...(this.waiting.get(name) ?? []), resolve]));
  }
  upgrade(): void {}
}


/** `el instanceof HTMLElement` is true for an HTML element only, `SVGElement` for an SVG one (anime.js picks attribute or style by it). */
class HTMLElementShim extends DomElement {
  static [Symbol.hasInstance](value: unknown): boolean {
    return this === HTMLElementShim ? value instanceof DomElement && !value.inSvg : Function.prototype[Symbol.hasInstance].call(this, value);
  }
}
class SVGElementShim extends DomElement {
  static [Symbol.hasInstance](value: unknown): boolean {
    if (this !== SVGElementShim) return Function.prototype[Symbol.hasInstance].call(this, value);
    return value instanceof DomElement ? value.inSvg : value instanceof XmlElement && value.namespaceURI === 'http://www.w3.org/2000/svg';
  }
}

/**
 * `el instanceof Element`: a document made by `DOMParser` (xml.ts) has its own element class, which is not a `DomElement`
 * (that one wraps a host element of the page's tree). So `Element` is a function whose `prototype` is the DomElement
 * prototype (`Element.prototype.x = ...` still reaches every page element) and whose `instanceof` accepts both.
 */
function ElementGlobal(): void {}
Object.defineProperty(ElementGlobal, 'prototype', { value: DomElement.prototype, writable: false });
Object.defineProperty(ElementGlobal, Symbol.hasInstance, { value: (value: unknown): boolean => value instanceof DomElement || value instanceof XmlElement });


/**
 * `window.visualViewport`: the composition's size at scale 1, never scrolled or zoomed, so its `resize` and `scroll`
 * events never fire. An EventTarget, as a library that listens to it expects.
 */
class VisualViewportShim extends EventTarget {
  onresize: unknown = null;
  onscroll: unknown = null;
  onscrollend: unknown = null;
  get width(): number { return viewport.width; }
  get height(): number { return viewport.height; }
  get scale(): number { return 1; }
  get offsetLeft(): number { return 0; }
  get offsetTop(): number { return 0; }
  get pageLeft(): number { return 0; }
  get pageTop(): number { return 0; }
}

class LocalStorage {
  private readonly map = new Map<string, string>();
  get length(): number { return this.map.size; }
  key(index: number): string | null { return [...this.map.keys()][index] ?? null; }
  getItem(key: string): string | null { return this.map.get(String(key)) ?? null; }
  setItem(key: string, value: unknown): void { this.map.set(String(key), String(value)); }
  removeItem(key: string): void { this.map.delete(String(key)); }
  clear(): void { this.map.clear(); }
}

/** Defines `name` unless the object has it already (`force` replaces it: storage must not outlive a render). */
function define(target: Record<string, unknown>, name: string, value: unknown, force = false): void {
  if (force || !(name in target)) {
    Object.defineProperty(target, name, { value, configurable: true, writable: true, enumerable: false });
  }
}

function defineGetter(target: Record<string, unknown>, name: string, get: () => unknown): void {
  if (!(name in target)) Object.defineProperty(target, name, { get, configurable: true, enumerable: false });
}

/** `WebGLRenderingContext` (version 1) or `WebGL2RenderingContext` (2): `instanceof` asks the recorder's version, and the constants are static, as in a browser. */
function webglGlobal(version: 1 | 2): typeof WebGLContext {
  const constructor = class extends WebGLContext {
    static [Symbol.hasInstance](value: unknown): boolean {
      return value instanceof WebGLContext && value.version === version;
    }
  };
  Object.defineProperty(constructor, 'name', { value: version === 1 ? 'WebGLRenderingContext' : 'WebGL2RenderingContext' });
  return Object.assign(constructor, GL, version === 2 ? GL2 : {});
}

/**
 * The page's `location`, shared by `window` and `document` and built from the document's URL, so it agrees with what
 * a script reads back from `src` and `href`. Navigating is not supported: `assign`, `replace`, `reload` and setting
 * `href` or any other part of the URL warn and change nothing.
 */
const pageLocation = (() => {
  const url = new URL(DOCUMENT_URL);
  const refuse = (what: string) => () => reportMediaIssue(`location.${what}: navigating is not supported; the page stays where it is`);
  const location: Record<string, unknown> = {
    origin: url.origin,
    // A DOMStringList: a top-level page has no ancestors.
    ancestorOrigins: { length: 0, item: () => null, contains: () => false, [Symbol.iterator]: [][Symbol.iterator] },
    assign: refuse('assign'), replace: refuse('replace'), reload: refuse('reload'),
    toString: () => url.href,
  };
  for (const part of ['href', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash'] as const) {
    Object.defineProperty(location, part, { get: () => url[part], set: refuse(part), enumerable: true });
  }
  return location;
})();

/** Puts `window`, `document`, `Image`, `matchMedia`, the observers and a project-files-only `fetch` on the global object. */
/**
 * Dawn for this thread, or null when it cannot start here (no binary for the platform, one that does not load, no adapter): the built-in WebGPU
 * layer then draws, said once, for a host that did not decide before it ran (the CLI and Studio do, `prepareCliDawn`). `KINETOGRAPH_WEBGPU=builtin`
 * is set in this thread's environment, so its canvases take the built-in context too.
 */
function installDawnOrBuiltin(): unknown {
  try {
    return installDawn({ track: trackPending, trackReadback, rasterize: rasterizeCanvas });
  } catch (error) {
    process.env.KINETOGRAPH_WEBGPU = 'builtin';
    process.stderr.write(`warning: WebGPU through Dawn cannot be used here, so the built-in WebGPU layer draws instead: ${(error as Error).message.replace(/^Dawn: /, '')}\n`);
    return null;
  }
}

export function installDomGlobals(): void {
  const g = globalThis as Record<string, unknown>;
  setImageSizeReader(imageSizeAt);
  setImageLoader(startImageLoad);
  setImagePictureReader(imagePicture);
  setProjectFileResolver(projectFileOf);

  if (!('window' in g)) Object.defineProperty(g, 'window', { value: globalThis, configurable: true, writable: true, enumerable: false });
  if (!('self' in g)) Object.defineProperty(g, 'self', { value: globalThis, configurable: true, writable: true, enumerable: false });
  if (!('top' in g)) Object.defineProperty(g, 'top', { value: globalThis, configurable: true, writable: true, enumerable: false });
  if (!('parent' in g)) Object.defineProperty(g, 'parent', { value: globalThis, configurable: true, writable: true, enumerable: false });

  defineGetter(g, 'innerWidth', () => viewport.width);
  defineGetter(g, 'innerHeight', () => viewport.height);
  defineGetter(g, 'outerWidth', () => viewport.width);
  defineGetter(g, 'outerHeight', () => viewport.height);
  defineGetter(g, 'devicePixelRatio', () => 1);
  defineGetter(g, 'scrollX', () => 0);
  defineGetter(g, 'scrollY', () => 0);
  defineGetter(g, 'pageXOffset', () => 0);
  defineGetter(g, 'pageYOffset', () => 0);
  define(g, 'VisualViewport', VisualViewportShim);
  define(g, 'visualViewport', new VisualViewportShim());
  defineGetter(g, 'screen', () => ({
    width: viewport.width, height: viewport.height, availWidth: viewport.width, availHeight: viewport.height,
    colorDepth: 24, pixelDepth: 24, orientation: { type: viewport.height >= viewport.width ? 'portrait-primary' : 'landscape-primary', angle: 0 },
  }));
  define(g, 'matchMedia', (query: string) => new MediaQueryListShim(String(query)));
  define(g, 'getComputedStyle', (element: unknown) => {
    if (isDomElementShim(element)) return element.computedStyle();
    return new Proxy({ getPropertyValue: () => '', length: 0 } as Record<string, unknown>, { get: (t, p) => (typeof p === 'string' && p in t ? t[p] : '') });
  });
  define(g, 'scrollTo', () => {});
  define(g, 'scroll', () => {});
  define(g, 'focus', () => {});
  define(g, 'blur', () => {});
  define(g, 'open', () => null);
  define(g, 'alert', () => {});
  define(g, 'requestIdleCallback', (callback: (deadline: object) => void) =>
    (g.setTimeout as typeof setTimeout)(() => callback({ didTimeout: false, timeRemaining: () => 50 }), 1) as unknown as number);
  define(g, 'cancelIdleCallback', (id: number) => (g.clearTimeout as typeof clearTimeout)(id));
  define(g, 'location', pageLocation);
  // In memory and empty at every start: Node's own (when it has one) is a file, which would make a frame depend on a previous run.
  define(g, 'localStorage', new LocalStorage(), true);
  define(g, 'sessionStorage', new LocalStorage(), true);
  define(g, 'history', { length: 1, state: null, pushState() {}, replaceState() {}, back() {}, forward() {}, go() {} });

  define(g, 'Image', ImageShim);
  define(g, 'HTMLImageElement', ImageShim);
  define(g, 'HTMLCanvasElement', DomElement);
  define(g, 'OffscreenCanvas', OffscreenCanvasShim);
  define(g, 'CanvasRenderingContext2D', CanvasContext2D);
  // One recorder, two constructors: a `getContext('webgl')` context is a WebGLRenderingContext and not a WebGL2RenderingContext, and the reverse.
  define(g, 'WebGLRenderingContext', webglGlobal(1));
  define(g, 'WebGL2RenderingContext', webglGlobal(2));
  // `navigator.gpu` records (packages/scene/src/webgpu.ts); the canvas's 'webgpu' context is made by `getContext`.
  // KINETOGRAPH_WEBGPU=dawn: the page gets Dawn's own objects (webgpu-dawn.ts).
  const dawn = dawnRequested() ? installDawnOrBuiltin() : null;
  for (const [name, value] of Object.entries(dawn === null ? GPU_GLOBALS : dawnGlobals())) define(g, name, value);
  const navigator = (g.navigator ??= {}) as Record<string, unknown>;
  Object.defineProperty(navigator, 'hardwareConcurrency', { value: HARDWARE_CONCURRENCY, configurable: true, enumerable: true });
  // Node's own `navigator.language` is the machine's locale: en-US, as a page's worker is told (`worker.ts`).
  Object.defineProperty(navigator, 'language', { value: 'en-US', configurable: true, enumerable: true });
  Object.defineProperty(navigator, 'languages', { value: Object.freeze(['en-US']), configurable: true, enumerable: true });
  // A camera, a microphone or a screen is not there to capture: the request is refused at once (a page that waits for the
  // stream would hold the frame for ever) and the page is told why, as a browser with no device does.
  if (!('mediaDevices' in navigator)) {
    const refuse = (what: string) => async (): Promise<never> => {
      const message = `navigator.mediaDevices.${what}: capturing a camera, microphone or screen is not supported; the page draws without it`;
      reportMediaIssue(message);
      const error = new Error(message);
      error.name = 'NotSupportedError';
      throw error;
    };
    Object.defineProperty(navigator, 'mediaDevices', {
      value: Object.assign(new EventTarget(), { getUserMedia: refuse('getUserMedia'), getDisplayMedia: refuse('getDisplayMedia'), enumerateDevices: async () => [], getSupportedConstraints: () => ({}) }),
      configurable: true,
      enumerable: false,
    });
  }
  if (!('gpu' in navigator)) Object.defineProperty(navigator, 'gpu', { value: dawn ?? createGpu({ rasterize: rasterizeCanvas }), configurable: true, enumerable: false });
  define(g, 'CanvasGradient', CanvasGradient);
  define(g, 'CanvasPattern', CanvasPattern);
  define(g, 'Path2D', Path2D);
  define(g, 'ImageData', ImageData);
  define(g, 'ImageBitmap', ImageBitmapShim);
  // A frame waits for the bitmap, as it waits for an image (`trackPending`).
  define(g, 'createImageBitmap', (...args: Parameters<typeof createImageBitmapShim>) => trackPending(createImageBitmapShim(...args)));
  // `XMLHttpRequest` reads through `fetch`, so it follows the same rules (xhr.ts).
  define(g, 'XMLHttpRequest', XMLHttpRequestShim);
  // `Worker` runs its script on this thread and `MessageChannel` delivers on one queue, so a frame can wait for the messages
  // in flight (worker.ts). Node's own `MessageChannel` is replaced: its messages arrive when the event loop gets to them.
  define(g, 'Worker', WorkerShim);
  define(g, 'MessageChannel', MessageChannelShim, true);
  define(g, 'MessagePort', MessagePortShim, true);
  define(g, 'Element', ElementGlobal);
  define(g, 'HTMLElement', HTMLElementShim);
  define(g, 'SVGElement', SVGElementShim);
  define(g, 'Node', DomNodeBase);
  define(g, 'DocumentFragment', DomFragment);
  define(g, 'HTMLTemplateElement', HTMLTemplateElementShim);
  define(g, 'HTMLFormElement', HTMLFormElementShim);
  define(g, 'HTMLIFrameElement', HTMLIFrameElementShim);
  define(g, 'NamedNodeMap', NamedNodeMapShim);
  define(g, 'Attr', AttrShim);
  define(g, 'NodeFilter', NodeFilterShim);
  define(g, 'NodeIterator', NodeIteratorShim);
  define(g, 'TreeWalker', TreeWalkerShim);
  define(g, 'DOMParser', DOMParserShim);
  define(g, 'XMLSerializer', XMLSerializerShim);
  define(g, 'Document', class DocumentGlobal extends DocumentShim {
    static [Symbol.hasInstance](value: unknown): boolean {
      return value === (globalThis as { document?: unknown }).document || value instanceof DocumentShim;
    }
  });
  define(g, 'NodeList', NodeList);
  define(g, 'HTMLCollection', HTMLCollection);
  define(g, 'DOMRect', class DOMRectGlobal { constructor(readonly x = 0, readonly y = 0, readonly width = 0, readonly height = 0) {} });
  define(g, 'customElements', new CustomElementRegistryShim());
  define(g, 'ResizeObserver', ResizeObserverShim);
  define(g, 'IntersectionObserver', IntersectionObserverShim);
  define(g, 'MutationObserver', MutationObserverShim);
  // The Web Animations API, on the virtual clock (animations.ts).
  define(g, 'Animation', AnimationShim);
  define(g, 'AnimationEffect', AnimationEffectShim);
  define(g, 'KeyframeEffect', KeyframeEffectShim);
  define(g, 'AnimationTimeline', AnimationTimelineShim);
  define(g, 'DocumentTimeline', DocumentTimelineShim);
  define(g, 'AnimationPlaybackEvent', AnimationPlaybackEventShim);
  define(g, 'UIEvent', UIEventShim);
  define(g, 'MouseEvent', MouseEventShim);
  define(g, 'PointerEvent', PointerEventShim);
  define(g, 'WheelEvent', WheelEventShim);
  define(g, 'ProgressEvent', ProgressEventShim);
  define(g, 'ErrorEvent', ErrorEventShim);
  define(g, 'KeyboardEvent', KeyboardEventShim);

  // `fetch` of project files only. The real one stays reachable for the font downloads, which are explicit and cached.
  if (typeof g.fetch === 'function' && (g.fetch as { kinetograph?: boolean }).kinetograph !== true) {
    const real = g.fetch as typeof fetch;
    const wrapped = makeFetch(real);
    (wrapped as unknown as { kinetograph: boolean }).kinetograph = true;
    Object.defineProperty(g, REAL_FETCH, { value: real, configurable: true, enumerable: false });
    g.fetch = wrapped;
  }
  // `new Request('assets/a.glb')` (three.js's FileLoader makes one for each file) resolves against the document, as in a
  // browser: Node's has no base and throws. The URL then names the project, which `fetch` reads like any other file.
  if (typeof g.Request === 'function' && (g.Request as { kinetograph?: boolean }).kinetograph !== true) {
    const RealRequest = g.Request as typeof Request;
    class DocumentRequest extends RealRequest {
      static readonly kinetograph = true;
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        super(typeof input === 'string' ? resolveDocumentUrl(input) : input, init);
      }
    }
    g.Request = DocumentRequest;
  }

  // `document`: `fonts` was put there by installFontFace; the rest is queries over the host trees and scratch nodes.
  const doc = (g.document ??= {}) as Record<string, unknown>;
  define(doc, 'readyState', 'complete');
  define(doc, 'hidden', false);
  define(doc, 'visibilityState', 'visible');
  define(doc, 'title', '');
  define(doc, 'cookie', '');
  define(doc, 'compatMode', 'CSS1Compat');
  define(doc, 'characterSet', 'UTF-8');
  define(doc, 'timeline', documentTimeline);
  define(doc, 'getAnimations', () => animationsOf(null));
  // The document's own elements are real ones: a script's `document.head.prepend(style)` and `document.body.append(canvas)`
  // put nodes into the tree that is drawn (`head`'s `<style>`s are stylesheets; `body` is the top level of the root).
  // A page's own `<html>` and `<body>` (`setPageDocument`) take their place while one is set.
  defineGetter(doc, 'documentElement', () => domElementFor(pageDocument()?.html ?? htmlHost));
  defineGetter(doc, 'body', () => domElementFor(pageDocument()?.body ?? bodyHost));
  define(doc, 'defaultView', g);
  define(doc, 'head', domElementFor(headHost));
  defineGetter(doc, 'scrollingElement', () => domElementFor(pageDocument()?.html ?? htmlHost));
  // A node a script makes belongs to no tree until it is put in one (a canvas drawn on before then keeps what it drew).
  define(doc, 'createElement', (tag: string) => domElementFor(createHostElement(String(tag))));
  define(doc, 'createElementNS', (ns: string, tag: string) => domElementFor(createHostElement(String(tag), String(ns) === 'http://www.w3.org/2000/svg')));
  define(doc, 'createTextNode', (text: string) => domTextFor(createHostText(String(text))));
  define(doc, 'createRange', () => new RangeShim());
  define(g, 'Range', RangeShim);
  define(g, 'CSSStyleSheet', CSSStyleSheetShim);
  define(g, 'CSSRule', CSSRuleShim);
  define(g, 'CSSStyleDeclaration', CSSStyleDeclarationShim);
  define(g, 'Text', DomText);
  installDocumentMembers(doc, define);
  define(doc, 'location', pageLocation);
  define(doc, 'getElementById', function (this: unknown, id: string) {
    return this instanceof DocumentShim ? this.getElementById(id) : (documentQuery(`#${CSS_ESCAPE(String(id))}`, true)[0] ?? null);
  });
  define(doc, 'querySelector', (selector: string) => documentQuery(selector, true)[0] ?? null);
  define(doc, 'querySelectorAll', (selector: string) => nodeListOf(documentQuery(selector, false)));
  define(doc, 'getElementsByTagName', function (this: unknown, tag: string) {
    return this instanceof DocumentShim ? this.getElementsByTagName(tag) : collectionOf(documentQuery(tag, false));
  });
  define(doc, 'getElementsByClassName', (names: string) => collectionOf(documentQuery(String(names).split(/\s+/).filter(Boolean).map((n) => `.${n}`).join(''), false)));
  define(doc, 'elementFromPoint', () => null);
  define(doc, 'hasFocus', () => true);
  const listeners = new BrowserEventTarget();
  define(doc, 'addEventListener', listeners.addEventListener.bind(listeners));
  define(doc, 'removeEventListener', listeners.removeEventListener.bind(listeners));
  define(doc, 'dispatchEvent', listeners.dispatchEvent.bind(listeners));
  define(g, 'CSS', { supports: () => false, escape: (s: string) => CSS_ESCAPE(String(s)) });

  // `window.addEventListener('resize' | 'load' | …)`: accepted, never fired (the window never changes size).
  if (typeof g.addEventListener !== 'function') {
    const events = new BrowserEventTarget();
    define(g, 'addEventListener', events.addEventListener.bind(events));
    define(g, 'removeEventListener', events.removeEventListener.bind(events));
    define(g, 'dispatchEvent', events.dispatchEvent.bind(events));
  }
}

const CSS_ESCAPE = (s: string): string => s.replace(/[^\w-]/g, (c) => `\\${c}`);

/** The `fetch` that was global before `installDomGlobals` replaced it (the font downloads use it). */
export function realFetch(): typeof fetch {
  return ((globalThis as Record<symbol, unknown>)[REAL_FETCH] as typeof fetch | undefined) ?? fetch;
}

// A `matches` and a `queryAll` for the document are in `DomElement`; these are for code that holds a host directly.
export { matches, queryAll };
