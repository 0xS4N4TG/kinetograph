// `render`'s export options (packages/cli/skills/kinetograph-markup/references/AUTHORING.md §9): size, codec, quality, pixel format and audio, as Remotion names
// them. The flags are checked here for what they say alone; the addon (`resolveExport`) checks them against the output
// path and the ffmpeg it has.

import type { ExportOptions } from '@kinetographdev/native';
import type { OptionSpec } from './args.js';
import { CliError } from './errors.js';
import { IMAGE_FORMATS, type ImageFormat } from './image-sequence.js';

export const SCALE_OPTION: OptionSpec = { name: 'scale', type: 'number', description: 'Output size multiplier: 0.5 renders 1080p as 540p, 2 renders it as 4K, drawn at that size (sides round down to even; default 1)' };

export const EXPORT_FLAGS: OptionSpec[] = [
  SCALE_OPTION,
  { name: 'codec', type: 'string', description: 'h264 (default), h265, prores, vp9 or gif; .webm paths default to vp9 and .gif to gif' },
  { name: 'crf', type: 'number', description: 'Constant quality, lower is better (h264, h265 0..51, vp9 0..63); not with --video-bitrate' },
  { name: 'x264-preset', type: 'string', description: 'libx264 and libx265 speed preset: ultrafast, superfast, veryfast (default), faster, fast, medium (as in Remotion), slow, slower, veryslow or placebo' },
  { name: 'video-bitrate', type: 'string', description: 'Video bit rate, e.g. 8M or 2500k; not with --crf' },
  { name: 'pixel-format', type: 'string', description: 'yuv420p (default), yuv422p, yuv444p, or the 10-bit yuv420p10le, yuv422p10le, yuv444p10le; yuva444p10le (prores 4444) and yuva420p (vp9) keep alpha' },
  { name: 'prores-profile', type: 'string', description: 'With --codec prores: proxy, light, standard, hq (default), 4444 or 4444-xq' },
  { name: 'hdr', type: 'string', description: 'Write an HDR file: pq or hlg (BT.2020, 10-bit; needs --codec h265, prores or vp9). The picture is the SDR render placed in the HDR signal with its white at --hdr-white; nothing is brighter than that' },
  { name: 'hdr-white', type: 'number', description: "With --hdr: the brightness of the picture's white in nits (default 203; 1..10000 for pq, 1..1000 for hlg)" },
  { name: 'audio-codec', type: 'string', description: 'aac (default for .mp4 and .mov), opus (.webm), or pcm (.mov, default for prores)' },
  { name: 'audio-bitrate', type: 'string', description: 'Audio bit rate, e.g. 320k (aac and opus)' },
  { name: 'every-nth-frame', type: 'number', description: 'gif only: draw every nth frame and play at the frame rate over n (default 1)' },
];

export const SEQUENCE_FLAGS: OptionSpec[] = [
  { name: 'sequence', type: 'boolean', description: 'Write one image per frame into the -o directory instead of a video, named <id>-<frame>.png with the composition frame number zero-padded to the width of its last frame (Main-042.png); no audio is written, and the video flags (codec, quality, pixel format, audio, --encoder, --every-nth-frame) are refused' },
  { name: 'image-format', type: 'string', description: 'With --sequence: png (default; the frame as drawn, alpha included) or jpeg (quality 80, no alpha: flattened over black)' },
];

/** The flags that shape a video file, which a sequence of images has none of. */
const VIDEO_ONLY_FLAGS = ['codec', 'encoder', 'crf', 'x264-preset', 'video-bitrate', 'pixel-format', 'prores-profile', 'hdr', 'hdr-white', 'audio-codec', 'audio-bitrate', 'every-nth-frame'];

/** The image format of `render --sequence`, or `undefined` for a video. Refused with `INVALID_ARG` when a flag does not fit. */
export function parseSequenceFlags(options: Options): ImageFormat | undefined {
  const format = options['image-format'] as string | undefined;
  if (options.sequence !== true) {
    if (format !== undefined) throw new CliError('INVALID_ARG', '--image-format needs --sequence: a video has no image format');
    return undefined;
  }
  const given = VIDEO_ONLY_FLAGS.filter((name) => options[name] !== undefined);
  if (given.length > 0) {
    throw new CliError('INVALID_ARG', `--sequence writes images, not a video: leave out ${given.map((name) => `--${name}`).join(', ')}`);
  }
  if (format === undefined) return 'png';
  if (!(IMAGE_FORMATS as readonly string[]).includes(format)) {
    throw new CliError('INVALID_ARG', `--image-format must be ${IMAGE_FORMATS.join(' or ')}, got "${format}"`);
  }
  return format as ImageFormat;
}

/** `8M` as 8,000,000 bit/s, `2500k` as 2,500,000, `128000` as itself. */
export function parseBitrate(flag: string, text: string): number {
  const m = /^(\d+(?:\.\d+)?)([kKmM]?)$/.exec(text.trim());
  const bits = m ? Number(m[1]) * ({ '': 1, k: 1e3, m: 1e6 }[m[2]!.toLowerCase() as '' | 'k' | 'm']) : NaN;
  if (!Number.isFinite(bits) || bits < 1) {
    throw new CliError('INVALID_ARG', `${flag} must be a bit rate like 8M, 2500k or 128000, got "${text}"`);
  }
  return Math.round(bits);
}

/** The brightest white each `--hdr` curve can place, in nits: the top of the PQ signal, and the nominal peak of an HLG display. */
const HDR_MAX_WHITE = { pq: 10000, hlg: 1000 } as const;

export interface ExportFlags {
  /** 1 unless `--scale` (or `--draft`, 0.5). */
  scale: number;
  export: ExportOptions;
  everyNthFrame?: number;
}

type Options = Record<string, string | number | boolean | string[] | undefined>;

/** The export flags of a parsed command line, refused with `INVALID_ARG` when they contradict one another or are out of range. */
export function parseExportFlags(options: Options): ExportFlags {
  const draft = options.draft === true;
  let scale = options.scale as number | undefined;
  if (scale !== undefined && draft) throw new CliError('INVALID_ARG', '--draft is --scale 0.5: give one of them');
  scale ??= draft ? 0.5 : 1;
  if (!Number.isFinite(scale) || scale <= 0 || scale > 8) {
    throw new CliError('INVALID_ARG', `--scale must be above 0 and at most 8, got ${scale}`);
  }
  const text = (name: string): string | undefined => options[name] as string | undefined;
  const crf = options.crf as number | undefined;
  const videoBitrate = text('video-bitrate');
  if (crf !== undefined && videoBitrate !== undefined) {
    throw new CliError('INVALID_ARG', '--crf and --video-bitrate cannot be used together: pick one');
  }
  const nth = options['every-nth-frame'] as number | undefined;
  if (nth !== undefined && (!Number.isInteger(nth) || nth < 1)) {
    throw new CliError('INVALID_ARG', `--every-nth-frame must be a whole number of at least 1, got ${nth}`);
  }
  const hdr = text('hdr')?.toLowerCase();
  const hdrWhite = options['hdr-white'] as number | undefined;
  if (hdr !== undefined && !(hdr in HDR_MAX_WHITE)) {
    throw new CliError('INVALID_ARG', `--hdr must be pq or hlg, got "${text('hdr')}"`);
  }
  if (hdrWhite !== undefined) {
    if (hdr === undefined) throw new CliError('INVALID_ARG', '--hdr-white only applies with --hdr pq or --hdr hlg');
    const max = HDR_MAX_WHITE[hdr as keyof typeof HDR_MAX_WHITE];
    if (!Number.isFinite(hdrWhite) || hdrWhite < 1 || hdrWhite > max) {
      throw new CliError('INVALID_ARG', `--hdr-white for ${hdr} must be between 1 and ${max} nits, got ${hdrWhite}`);
    }
  }
  const audioBitrate = text('audio-bitrate');
  const exported: ExportOptions = {
    codec: text('codec'),
    encoder: text('encoder'),
    crf,
    x264Preset: text('x264-preset'),
    videoBitrate: videoBitrate === undefined ? undefined : parseBitrate('--video-bitrate', videoBitrate),
    pixelFormat: text('pixel-format'),
    proresProfile: text('prores-profile'),
    hdr,
    hdrWhite,
    audioCodec: text('audio-codec'),
    audioBitrate: audioBitrate === undefined ? undefined : parseBitrate('--audio-bitrate', audioBitrate),
    everyNthFrame: nth,
  };
  return { scale, export: exported, everyNthFrame: nth };
}
