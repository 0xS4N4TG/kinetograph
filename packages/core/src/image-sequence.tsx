// `<ImageSequence>`: a folder of numbered pictures (`shot_0001.png`, `shot_0002.png`, ...) shown one per frame, as 3D
// and compositing tools write them. Each frame is an `<Img>` of one file, so nothing new decodes it. Which file a frame
// shows follows `<Video>`'s clock (SCENE.md, "video", rules 1 to 4) with one picture per frame: `trimBefore` and
// `trimAfter` cut the sequence, `loop` wraps it, and past its end it holds its last picture. A file that is not there is
// reported for the frame (and is an error under `--strict`), never stood in for by another.

import { existsSync, readdirSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { ReactNode } from 'react';
import { getDomEnvironment } from '@kinetographdev/compat/dom';
import { Img, type ImgProps } from './fill.js';
import { useCurrentFrame } from './timeline.js';
import { reportUnsupported } from './unsupported.js';

export interface ImageSequenceProps extends Omit<ImgProps, 'src'> {
  /**
   * The files, with the frame number in the file name as a run of `#` (`shot_####.png`: zero-padded to four digits) or
   * as `%04d` / `%d`. A path relative to the project, or `staticFile('shots/shot_####.png')`.
   */
  src: string;
  /** The number of the sequence's first file (default 0). */
  startNumber?: number;
  /** Pictures to skip at the start, as `<Video trimBefore>`. */
  trimBefore?: number;
  /** The picture the sequence ends before, counted from its first, as `<Video trimAfter>`. Default: its last file. */
  trimAfter?: number;
  /** Starts again from `trimBefore` after the last picture, as `<Video loop>`. */
  loop?: boolean;
}

/** A sequence's file name split around its frame number. */
interface Pattern {
  /** Everything before the number: the folder and the start of the file name. */
  before: string;
  after: string;
  /** Digits the number is padded to with zeros (0: not padded). */
  pad: number;
}

/** Reads the frame number's place in `src`: one `#` run, `%0Nd` or `%d`, in the file name (a folder may hold `#`). */
export function parseSequencePattern(src: string): Pattern {
  const nameAt = Math.max(src.lastIndexOf('/'), src.lastIndexOf('\\')) + 1;
  const matches = [...src.slice(nameAt).matchAll(/#+|%(0\d+)?d/g)];
  if (matches.length !== 1) {
    throw new Error(`<ImageSequence> src needs one frame number in its file name, as #### or %04d, got ${JSON.stringify(src)}`);
  }
  const match = matches[0]!;
  const at = nameAt + match.index;
  const pad = match[0].startsWith('#') ? match[0].length : match[1] !== undefined ? Number(match[1]) : 0;
  return { before: src.slice(0, at), after: src.slice(at + match[0].length), pad };
}

/** The file of picture `number` of the sequence `src`. */
export function sequenceFile(src: string, number: number): string {
  const { before, after, pad } = parseSequencePattern(src);
  return `${before}${String(number).padStart(pad, '0')}${after}`;
}

export interface SequenceClock {
  /** The frame within the enclosing Sequence (`useCurrentFrame()`). */
  frame: number;
  startNumber: number;
  trimBefore: number;
  trimAfter: number | undefined;
  loop: boolean;
  /** How many pictures the sequence has (its last file's number - `startNumber` + 1); read only without `trimAfter`. */
  count: () => number;
}

/** The number of the file a frame shows: `<Video>`'s clock, one picture per frame. */
export function sequenceNumber(clock: SequenceClock): number {
  const end = clock.trimAfter ?? clock.count();
  const length = end - clock.trimBefore;
  let n = clock.frame;
  // An empty sequence: the first picture asked for, which is then reported as missing.
  if (length > 0) n = clock.loop ? ((n % length) + length) % length : Math.min(Math.max(n, 0), length - 1);
  return clock.startNumber + clock.trimBefore + n;
}

/** The file on disk for `file`: as the image layer reads it, a relative path is from the project's folder. */
function onDisk(file: string): string {
  return isAbsolute(file) ? file : resolve(getDomEnvironment().baseDir, file);
}

// Pictures in each sequence's folder, by folder and pattern. The files do not change while a project renders.
const counts = new Map<string, number>();

/** The sequence's last file's number - `startNumber` + 1 (0 when it has none). */
function countOf(src: string, startNumber: number): number {
  const { before, after, pad } = parseSequencePattern(src);
  const nameAt = Math.max(before.lastIndexOf('/'), before.lastIndexOf('\\')) + 1;
  const folder = onDisk(before.slice(0, nameAt) || '.');
  const key = `${folder}\0${before.slice(nameAt)}\0${after}\0${pad}`;
  let last = counts.get(key);
  if (last === undefined) {
    const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const name = new RegExp(`^${escape(before.slice(nameAt))}(\\d{${Math.max(pad, 1)},})${escape(after)}$`);
    last = -1;
    let entries: string[] = [];
    try {
      entries = readdirSync(folder);
    } catch {
      // No folder: no pictures, and the first frame is reported as missing.
    }
    for (const entry of entries) {
      const match = name.exec(entry);
      if (match) last = Math.max(last, Number(match[1]));
    }
    counts.set(key, last);
  }
  return Math.max(last - startNumber + 1, 0);
}

/** Forgets the folders read (for tests). */
export function resetImageSequenceCounts(): void {
  counts.clear();
}

/**
 * A numbered image sequence, one file per frame, drawn as `<Img>` draws one image. The frame is the one within the
 * enclosing Sequence, so a `<Sequence from>` around it starts it there.
 */
export function ImageSequence({ src, startNumber = 0, trimBefore, trimAfter, loop = false, ...img }: ImageSequenceProps): ReactNode {
  const frame = useCurrentFrame();
  if (typeof src !== 'string' || src === '') throw new Error(`<ImageSequence> needs a src, got ${JSON.stringify(src)}`);
  parseSequencePattern(src);
  if (!(Number.isInteger(startNumber) && startNumber >= 0)) {
    throw new Error(`<ImageSequence> startNumber must be a whole number of 0 or more, got ${String(startNumber)}`);
  }
  if (trimBefore !== undefined && !(Number.isInteger(trimBefore) && trimBefore >= 0)) {
    throw new Error(`<ImageSequence> trimBefore must be a whole number of 0 or more, got ${String(trimBefore)}`);
  }
  if (trimAfter !== undefined && !(Number.isInteger(trimAfter) && trimAfter > (trimBefore ?? 0))) {
    throw new Error(`<ImageSequence> trimAfter (${String(trimAfter)}) must be a whole number greater than trimBefore (${trimBefore ?? 0})`);
  }
  const number = sequenceNumber({
    frame: Math.floor(frame),
    startNumber,
    trimBefore: trimBefore ?? 0,
    trimAfter,
    loop,
    count: () => countOf(src, startNumber),
  });
  const file = sequenceFile(src, number);
  if (!existsSync(onDisk(file))) {
    reportUnsupported('ImageSequence', 'src', file, 'cannot load a resource: the sequence has no file for this frame, so the frame is drawn without it');
    return null;
  }
  return <Img {...img} src={file} />;
}
