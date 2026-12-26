// A render worker (`render --concurrency N`, packages/cli/skills/kinetograph-markup/references/AUTHORING.md §9): a worker thread that opens the composition itself,
// runs its JS for the chunks of frames it is given, draws them with a renderer of its own and posts the pixels back.

import { parentPort, threadId, workerData } from 'node:worker_threads';
import { setDawnStarter } from '@kinetographdev/compat/shim';
import type { ArtifactRecord } from '@kinetographdev/core';
import type { SceneJson, Unsupported, AudioClipJson, PageAudioOp } from '@kinetographdev/scene';
import { setPreferredEffectBackend } from './effects.js';
import { usesGpuYuv } from './gpu-yuv.js';
import { takeRendererLeftOut } from './compat-report.js';
import { encodeFrame, type ImageFormat } from './image-sequence.js';
import { native } from './native.js';
import { ProfileLog, now, profiling, takeAddon, takeJs } from './profile.js';
import { scaleScene } from './scenes.js';
import { openSource, type FrameOutput, type WorkerSpec } from './source.js';
import { nowMs } from './time.js';
import { leaveWhenAsked, whileKept, type WorkerGate } from './worker-gate.js';

/** What a worker is started with: enough to open the project and make its renderer before the render says what to draw. */
export interface WorkerStart {
  spec: WorkerSpec;
  devReact: boolean;
  preferredEffectBackend?: string;
}

/** What the render draws, in the `start` message that answers the worker's `ready`. */
export interface WorkerInit {
  scale: number;
  /** The pixel format to convert drawn frames to (`resolveExport`'s `convertFormat`). */
  convertFormat: string;
  /** For an HDR file: the curve (`pq` or `hlg`) and the white level in nits to convert with (`resolveExport`'s `hdr` and `hdrWhite`). */
  hdr?: string;
  hdrWhite?: number;
  /** Draw each frame as the bytes of an image file of this format (`render --sequence`) instead of converting it. */
  sequence?: ImageFormat;
  /** Index `i` of a chunk is frame `origin + i * step` of the composition (`step` is above 1 for a GIF's `--every-nth-frame`). */
  origin: number;
  step: number;
}

/** Main to worker. */
export type ToWorker =
  /** The first message, before any chunk. */
  | ({ type: 'start' } & WorkerInit)
  | { type: 'chunk'; first: number; last: number }
  /** Stop the running chunk before frame `at` if it has not got that far; answered with a `split`. */
  | { type: 'split'; at: number }
  | { type: 'finish' };

/** Worker to main. */
export type FromWorker =
  | { type: 'ready' }
  /**
   * `repeated`: the frame was not drawn, being the same as the one before it in its chunk (packages/cli/skills/kinetograph-markup/references/AUTHORING.md §9).
   * `busyMs`: the worker's time on it since the frame before (0 for a chunk's first); `gpuWaitMs`: of that, waiting for the GPU.
   */
  | {
      type: 'frame';
      frame: number;
      data: ArrayBuffer;
      audio: AudioClipJson[];
      pageAudio: PageAudioOp[];
      unsupported: Unsupported[];
      repeated: boolean;
      busyMs: number;
      gpuWaitMs: number;
    }
  | { type: 'chunk'; first: number; last: number }
  /** The frames of the chunk it gave up, `first..=last` (empty when `first > last`). */
  | { type: 'split'; first: number; last: number }
  | { type: 'done'; artifacts: ArtifactRecord[] }
  | { type: 'error'; code: string | undefined; message: string };

const port = parentPort!;
const post = (message: FromWorker, transfer: ArrayBuffer[] = []): void => port.postMessage(message, transfer);

const { spec, devReact, preferredEffectBackend, gate } = workerData as WorkerStart & { gate: WorkerGate };
leaveWhenAsked(gate);
setDawnStarter((start) => whileKept(gate, start, () => process.exit()));
setPreferredEffectBackend(preferredEffectBackend);
// React reads this when the bundle imports it, which `openSource` below does.
process.env.NODE_ENV = devReact ? 'development' : 'production';

try {
  const source = await openSource(spec.entry, { comp: spec.comp, props: spec.props, input: spec.input, bundleFile: spec.bundleFile, prefetch: false });
  source.clearArtifacts?.();
  const renderer = new (native().Renderer)();
  let init: WorkerInit | undefined;
  let gpuYuv = false;
  const log = profiling ? new ProfileLog(false) : undefined;
  /** When the worker last finished a chunk (or became ready), to say how long it waited for the next. */
  let freeSince = log ? now() : 0;
  /** The chunk being drawn: the next frame to start and the last one. */
  let active: { next: number; end: number } | undefined;
  port.on('message', (message: ToWorker) => {
    if (message.type === 'start') {
      init = message;
      // yuv420p (the default) is converted on the GPU before the readback, byte for byte as `rgbaToYuv` converts it.
      gpuYuv = usesGpuYuv(init.convertFormat, init.sequence);
      if (gpuYuv) renderer.setYuv420(true);
      return;
    }
    if (message.type === 'split') {
      // Answered at once, between two frames of the running chunk: what it has begun it finishes.
      const had = active;
      const end = had ? Math.max(message.at - 1, had.next - 1) : -1;
      if (had && end < had.end) {
        post({ type: 'split', first: end + 1, last: had.end });
        had.end = end;
      } else post({ type: 'split', first: 1, last: 0 });
      return;
    }
    // Chunks queue behind each other: the handler returns at once and the work runs on a chain.
    chain = chain.then(() => handle(message)).catch(fail);
  });
  let chain: Promise<void> = Promise.resolve();

  const handle = async (message: Exclude<ToWorker, { type: 'split' } | { type: 'start' }>): Promise<void> => {
    if (message.type === 'finish') {
      log?.flush();
      const artifacts = source.artifacts?.() ?? [];
      // Released and disposed before `done` is posted: the main thread terminates the worker when it hears it. This
      // thread's ANGLE contexts would otherwise go at the thread's end, under Windows' loader lock, and a worker stopped in
      // the middle of `dispose` (which destroys the page's WebGPU devices) aborts the process inside the library.
      try {
        native().webglReleaseThread();
        source.dispose();
      } finally {
        post({ type: 'done', artifacts });
      }
      return;
    }
    const { scale, convertFormat, hdr, hdrWhite, sequence, origin, step } = init!;
    // The GPU draws a frame while this thread runs the JS of the next: a frame is started, and the one before it is
    // collected, converted and posted.
    let started: { index: number; out: FrameOutput; row?: Record<string, number> } | undefined;
    // The converted pixels of the frame before in this chunk, for a frame that repeats it.
    let last: Buffer | undefined;
    // What the renderer left out of the frames it has started, by frame number, until each is posted.
    const rendererLeft = new Map<number, Unsupported[]>();
    const leftOutOf = (frame: number, page: Unsupported[] | undefined): Unsupported[] => {
      for (const [at, items] of takeRendererLeftOut(renderer)) rendererLeft.set(at, items);
      const left = rendererLeft.get(frame) ?? [];
      rendererLeft.delete(frame);
      return [...(page ?? []), ...left];
    };
    // A copy, because it is moved to the main thread: the addon's buffer cannot be transferred.
    const copy = (bytes: Uint8Array): ArrayBuffer => {
      const out = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(out).set(bytes);
      return out;
    };
    // Which frame and which worker, for a failure the renderer reports without them (a GPU that has run out of memory).
    const atFrame = <T>(frame: number, draw: () => T): T => {
      try {
        return draw();
      } catch (error) {
        const e = error as Error;
        const was = e.message;
        e.message = `frame ${frame} (render worker ${threadId}): ${was}`;
        // `fail` posts the stack, which holds the old message.
        e.stack = e.stack?.replace(was, e.message);
        throw e;
      }
    };
    const collect = (): void => {
      const { index, out, row } = started!;
      const t0 = log ? now() : 0;
      const drawn = atFrame(origin + index * step, () => renderer.finishFrame());
      const t1 = log ? now() : 0;
      // The colour conversion the encoder does is done here (or on the GPU), in parallel, so the encoder thread only has
      // to send. A frame the same as the one before (`repeated`) has that frame's pixels, so it has its conversion too.
      const pixels = gpuYuv ? drawn.data : drawn.repeated && last ? last : native().rgbaToYuv(drawn.data, drawn.width, drawn.height, convertFormat, hdr, hdrWhite);
      last = pixels;
      const t2 = log ? now() : 0;
      const data = copy(pixels);
      // A chunk's first frame says nothing of the GPU (it includes the frames its start plays through, and the first of
      // all the warm-up), so it counts as no time.
      const at = nowMs();
      const busyMs = mark === undefined ? 0 : at - mark;
      mark = at;
      const waited = renderer.takeGpuWaitMs();
      const gpuWaitMs = busyMs > 0 ? waited : 0;
      post({ type: 'frame', frame: index, data, audio: out.audio, pageAudio: out.pageAudio ?? [], unsupported: leftOutOf(origin + index * step, out.unsupported), repeated: drawn.repeated, busyMs, gpuWaitMs }, [data]);
      if (log && row) {
        const t3 = now();
        log.add({ ...row, finish: t1 - t0, yuv: t2 - t1, post: t3 - t2, t3, ...takeAddon() });
      }
    };
    // The order before the start had a thread of its own: start this frame, then collect the one before.
    const syncStart = process.env.KINETOGRAPH_SYNC_START !== undefined;
    const run = { next: message.first, end: message.last };
    active = run;
    let mark: number | undefined;
    const chunkStart = log ? now() : 0;
    if (log) log.add({ kind: 'chunk', first: message.first, last: message.last, t0: chunkStart, waited: chunkStart - freeSince });
    // A chunk's first frame is drawn, whatever this worker drew before: a frame is only ever taken from the frame
    // before it in the film, so the output does not depend on which worker drew what.
    renderer.forgetFrame();
    while (run.next <= run.end) {
      const index = run.next++;
      const frame = origin + index * step;
      const t0 = log ? now() : 0;
      const out = await source.frame(frame);
      const t1 = log ? now() : 0;
      const sceneJson = scale !== 1 ? JSON.stringify(scaleScene(JSON.parse(out.sceneJson) as SceneJson, scale)) : out.sceneJson;
      if (sequence) {
        // An image file per frame is drawn and encoded whole here, with no frame in flight.
        const data = copy(atFrame(frame, () => encodeFrame(renderer, sequence, sceneJson, frame, source.baseDir)));
        post({ type: 'frame', frame: index, data, audio: out.audio, pageAudio: out.pageAudio ?? [], unsupported: leftOutOf(frame, out.unsupported), repeated: false, busyMs: 0, gpuWaitMs: 0 }, [data]);
        continue;
      }
      // The frame before is collected first: its start ran on the addon's own thread while this frame's JS did, and
      // the next start would take the GPU renderer from the collection.
      if (started && !syncStart) collect();
      const tStart = log ? now() : 0;
      renderer.startFrame(sceneJson, frame, source.baseDir);
      let row: Record<string, number> | undefined;
      if (log) {
        const t2 = now();
        // The addon's start stages and the JS ones are read now; `collect` adds the finish ones to the same row.
        row = { f: frame, t0, t1, t2, js: out.jsMs, stringify: out.stringifyMs, startFrame: t2 - tStart, ...takeJs(), ...takeAddon() };
      }
      if (started && syncStart) collect();
      started = { index, out, row };
    }
    if (started) collect();
    started = undefined;
    active = undefined;
    if (log) {
      freeSince = now();
      log.add({ kind: 'chunk-end', first: message.first, last: run.end, t1: freeSince });
      log.flush();
    }
    post({ type: 'chunk', first: message.first, last: run.end });
  };

  const fail = (error: unknown): void => {
    const e = error as { code?: string; stack?: string; message?: string } | undefined;
    post({ type: 'error', code: e?.code, message: e?.stack ?? e?.message ?? String(error) });
  };

  post({ type: 'ready' });
} catch (error) {
  const e = error as { code?: string; stack?: string; message?: string };
  post({ type: 'error', code: e?.code, message: e?.stack ?? e?.message ?? String(error) });
}
