import { existsSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { whole, type ParsedArgs } from '../args.js';
import { describeLeftOut } from '../compat-report.js';
import { parsePreferredEffectBackend } from '../effects.js';
import { CliError } from '../errors.js';
import { EXPORT_FLAGS, SCALE_OPTION, SEQUENCE_FLAGS, parseExportFlags, parseSequenceFlags } from '../export-options.js';
import { FrameDrawer } from '../frame-drawer.js';
import { WorkerPool } from '../parallel-render.js';
import { renderSource, type RenderResult } from '../render-job.js';
import { scaledSize } from '../scenes.js';
import { native } from '../native.js';
import { stage } from '../profile.js';
import { checkFrame, type Source, type WorkerSpec } from '../source.js';
import { nowMs } from '../time.js';
import {
  DEV_REACT_OPTION,
  ENTRY,
  OUTPUT_OPTION,
  PREFERRED_EFFECT_BACKEND_OPTION,
  STRICT_OPTION,
  ensureParentDir,
  fileStem,
  newRenderer,
  openFromArgs,
  outputPath,
  setReactMode,
  type Command,
} from './types.js';

export const still: Command = {
  name: 'still',
  summary: 'Render one frame to a PNG',
  project: true,
  positionals: [ENTRY, { name: 'frame', type: 'number', description: 'Frame number, from 0' }],
  options: [OUTPUT_OPTION, SCALE_OPTION, STRICT_OPTION, PREFERRED_EFFECT_BACKEND_OPTION, DEV_REACT_OPTION],
  async run(args, context) {
    const { scale } = parseExportFlags(args.options);
    const restoreReact = setReactMode(args.options['dev-react'] === true);
    let source;
    try {
      source = await openFromArgs(args);
    } finally {
      restoreReact();
    }
    const drawer = new FrameDrawer(source, { renderer: () => {
        const renderer = newRenderer();
        context.progress(`renderer: ${renderer.backend()}`);
        return renderer;
      }, progress: context.progress, strict: args.options.strict === true, scale });
    try {
      const frame = checkFrame(args.positionals.frame as number, source.composition.durationInFrames);
      const output = outputPath(args, 'stills', source.composition.id, (stem) => `${stem}-f${frame}.png`);
      const started = nowMs();
      const png = await drawer.png(frame);
      ensureParentDir(output);
      writeFileSync(output, png);
      const ms = nowMs() - started;
      const width = scale !== 1 ? scaledSize(source.composition.width, scale) : source.composition.width;
      const height = scale !== 1 ? scaledSize(source.composition.height, scale) : source.composition.height;
      drawer.reportLeftOut();
      return {
        data: { output, width, height, frame, ms, compat: drawer.report() },
        text: `wrote ${output} (${width}x${height}, frame ${frame}, ${ms.toFixed(1)} ms)`,
      };
    } finally {
      source.dispose();
    }
  },
};

/** Half the cores, at most 4: past that the GPU, the encoder and memory (0.5 to 1 GB a worker) are the limit, not the JS. */
export function defaultConcurrency(): number {
  return Math.min(4, Math.max(1, Math.floor(availableParallelism() / 2)));
}

/** The file extension a render takes by default for each `--codec`. */
const CODEC_EXTENSION: Record<string, string> = { h264: 'mp4', h265: 'mp4', prores: 'mov', vp9: 'webm', gif: 'gif' };

/** A sequence goes in a folder: refused now, before the project is bundled, if the path is a file or names a video or image. */
function checkSequenceFolder(path: string): void {
  if (/\.(mp4|mov|webm|gif|png|jpe?g)$/i.test(path)) {
    throw new CliError('INVALID_ARG', `--sequence writes a folder of images: -o "${path}" looks like a file, name a folder`);
  }
  if (existsSync(path) && !statSync(path).isDirectory()) {
    throw new CliError('INVALID_ARG', `--sequence writes a folder of images: -o "${path}" exists and is not a folder`);
  }
}

const explicit = (args: ParsedArgs): string | undefined => (typeof args.options.output === 'string' && args.options.output !== '' ? args.options.output : undefined);

export const render: Command = {
  name: 'render',
  summary: 'Render frames to a video with audio',
  project: true,
  positionals: [ENTRY],
  options: [
    OUTPUT_OPTION,
    { name: 'range', type: 'string', description: 'Frames to render: 10..40 (10 to 39) or 10..=40 (10 to 40); default all' },
    { name: 'encoder', type: 'string', description: 'ffmpeg encoder name for the codec (default: libx264, libx265, libvpx-vp9 on every platform, prores_videotoolbox on macOS else prores_ks; h264_videotoolbox and hevc_videotoolbox are opt-in, and the macOS fallback when libx264 or libx265 is missing). The encoders that have no keyframe interval of their own (VideoToolbox and the other hardware ones, libopenh264) get one every 2 seconds. libx264 and libx265 come from the ffmpeg program bundled in the platform package, or the one KINETOGRAPH_FFMPEG names, then the ffmpeg on the PATH when it has libx264' },
    { name: 'draft', type: 'boolean', description: 'Half size, for a fast look (the same as --scale 0.5)' },
    ...EXPORT_FLAGS,
    ...SEQUENCE_FLAGS,
    { name: 'concurrency', type: 'number', description: 'Frames drawn at once, in worker threads (default: half the cores, at most 4, and the main thread takes over if the GPU holds the workers up; 1 draws every frame in the main thread; a .json scene is drawn whole)' },
    STRICT_OPTION,
    PREFERRED_EFFECT_BACKEND_OPTION,
    DEV_REACT_OPTION,
  ],
  async run(args, context) {
    const concurrency = whole('--concurrency', args.options.concurrency as number | undefined, 1, defaultConcurrency());
    const format = parseSequenceFlags(args.options);
    const flags = parseExportFlags(args.options);
    const devReact = args.options['dev-react'] === true;
    // Refused now, before the project is bundled and run, if the options do not fit the output path or this ffmpeg.
    // Without `-o` the name comes from the composition, which is not known yet, so the check uses its extension.
    // A sequence of images has no encoder to check against.
    const extension = CODEC_EXTENSION[flags.export.codec ?? 'h264'] ?? 'mp4';
    if (!format) native().resolveExport(explicit(args) ?? `video.${extension}`, flags.export);
    else if (explicit(args)) checkSequenceFolder(explicit(args)!);
    // React's production build unless asked otherwise: the development one is several times slower per frame. The
    // worker threads are told too (`devReact`).
    const restoreReact = setReactMode(devReact);
    let source: Source | undefined;
    let workerPool: WorkerPool | undefined;
    try {
      stage('render:start');
      // The workers start as soon as the bundle is written, and load it while this thread does (`WorkerPool`).
      const preferredEffectBackend = parsePreferredEffectBackend(args.options['preferred-effect-backend']);
      const onBundle = concurrency > 1
        ? (spec: WorkerSpec): void => {
            workerPool = new WorkerPool({ spec, devReact, preferredEffectBackend }, concurrency);
          }
        : undefined;
      source = await openFromArgs(args, { onBundle });
      stage('source opened (bundle, load, ready)');
      const started = nowMs();
      const renderer = newRenderer();
      stage('renderer made (GPU init)');
      // A sequence goes in a folder, by default out/renders/<id>/.
      const output = outputPath(args, 'renders', source.composition.id, (stem) => (format ? stem : `${stem}.${extension}`));
      context.progress(`renderer: ${renderer.backend()}`);
      if (format) checkSequenceFolder(output);
      else ensureParentDir(output);
      const summary = await renderSource(source, renderer, {
        output,
        sequence: format && { format, stem: fileStem(source.composition.id) },
        range: args.options.range as string | undefined,
        encoder: args.options.encoder as string | undefined,
        scale: flags.scale,
        export: flags.export,
        everyNthFrame: flags.everyNthFrame,
        devReact,
        preferredEffectBackend,
        strict: args.options.strict === true,
        concurrency,
        adaptiveWorkers: args.options.concurrency === undefined,
        workerPool,
        progress: context.progress,
        onFrame(done, total) {
          if (done === total || done % Math.max(1, Math.floor(total / 10)) === 0) {
            context.progress(`rendering frame ${done}/${total}`);
          }
        },
      });
      stage('renderSource returned');
      for (const line of describeLeftOut(summary.compat)) context.progress(line);
      return result(summary, nowMs() - started, format !== undefined);
    } finally {
      workerPool?.dispose();
      source?.dispose();
      restoreReact();
    }
  },
};

function result(summary: RenderResult, wallMs: number, sequence: boolean) {
  const left = summary.compat.unsupportedFrames;
  const what = summary.compat.leftOut.every((item) => item.approximated) ? 'content approximated in' : 'unsupported content left out of';
  const unsupported = left > 0 ? `, ${what} ${left} frame${left === 1 ? '' : 's'}` : '';
  if (sequence) {
    return {
      data: { ...summary, wallMs },
      text:
        `wrote ${summary.frames} ${summary.codec} frames to ${summary.output} (${summary.width}x${summary.height}, ` +
        `${summary.first}..=${summary.last} at ${summary.fps} fps, no audio${unsupported}, ${wallMs.toFixed(0)} ms in all)` +
        (summary.artifacts.length > 0 ? `; also wrote ${summary.artifacts.join(', ')}` : ''),
    };
  }
  // An HDR file says its curve and where the picture's white sits.
  const hdr = summary.hdr ? ` HDR ${summary.hdr.toUpperCase()} (white at ${summary.hdrWhite} nits)` : '';
  return {
    data: { ...summary, wallMs },
    text:
      `wrote ${summary.output} (${summary.width}x${summary.height}, ${summary.frames} frames ` +
      (summary.repeated > 0 ? `(${summary.repeated} the same as the frame before, not drawn again) ` : '') +
      `${summary.first}..=${summary.last} at ${summary.fps} fps, ${summary.codec} by ${summary.encoder}, ${summary.pixelFormat}${hdr}, ` +
      `${summary.audio ? 'with audio' : 'no audio'}, ${summary.msPerFrame.toFixed(2)} ms/frame in the encoder${unsupported}, ` +
      `${wallMs.toFixed(0)} ms in all)` +
      (summary.artifacts.length > 0 ? `; also wrote ${summary.artifacts.join(', ')}` : ''),
  };
}
