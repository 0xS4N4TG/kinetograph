import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LayerJson } from '@kinetographdev/scene';
import { ImageSequence, parseSequencePattern, resetImageSequenceCounts, sequenceFile } from '../src/image-sequence.js';
import { Sequence } from '../src/timeline.js';
import { clearReportedUnsupported, reportedUnsupported } from '../src/unsupported.js';
import { resetWarnings } from '../src/warn.js';
import { renderAt } from './scene-harness.js';

/** A folder holding `shot_0001.png` to `shot_<count>.png` (empty files: with a size given, the image is not read). */
function shots(count: number, skip: number[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), 'kg-image-sequence-'));
  for (let n = 1; n <= count; n++) if (!skip.includes(n)) writeFileSync(join(dir, `shot_${String(n).padStart(4, '0')}.png`), '');
  return dir;
}

/** A folder holding `<name(n)>` for each `n` from `first` to `last`. */
function numbered(first: number, last: number, name: (n: number) => string): string {
  const dir = mkdtempSync(join(tmpdir(), 'kg-image-sequence-'));
  for (let n = first; n <= last; n++) writeFileSync(join(dir, name(n)), '');
  return dir;
}

function images(layers: LayerJson[]): LayerJson[] {
  return layers.flatMap((layer) => (layer.type === 'image' ? [layer] : layer.type === 'group' ? images(layer.children) : []));
}

/** The file name the tree draws at `frame`, or null when it draws no image. */
function shownAt(node: ReactNode, frame: number): string | null {
  const [image] = images(renderAt(node, frame).layers);
  return image === undefined ? null : (image as { src: string }).src.split('/').pop()!;
}

beforeEach(() => {
  resetImageSequenceCounts();
  clearReportedUnsupported();
  resetWarnings();
});

describe('the frame number in the file name', () => {
  it('is a # run, %0Nd or %d, padded to its width, and only in the file name', () => {
    expect(sequenceFile('shots/B03.1/B03.1_####.png', 7)).toBe('shots/B03.1/B03.1_0007.png');
    expect(sequenceFile('a_%04d.png', 12)).toBe('a_0012.png');
    expect(sequenceFile('a_%d.png', 12)).toBe('a_12.png');
    expect(sequenceFile('a_##.png', 123)).toBe('a_123.png');
    expect(sequenceFile('a_%03d.png', 1000)).toBe('a_1000.png');
    expect(sequenceFile('take #2/a_###.png', 5)).toBe('take #2/a_005.png');
    expect(() => parseSequencePattern('a.png')).toThrow(/one frame number/);
    expect(() => parseSequencePattern('a_##_##.png')).toThrow(/one frame number/);
  });

  it('leaves a Windows path as it is: drive letter, backslashes, spaces', () => {
    expect(sequenceFile('C:\\Users\\Me\\My Shots\\B03.1_####.png', 1)).toBe('C:\\Users\\Me\\My Shots\\B03.1_0001.png');
    expect(sequenceFile('D:/Render Out/shot #1/B03.1_####.png', 42)).toBe('D:/Render Out/shot #1/B03.1_0042.png');
  });
});

describe('<ImageSequence>', () => {
  const size = { width: 16, height: 9 };

  it('starts at file 1 by default, as 3D tools number their renders', () => {
    const dir = shots(10);
    const node = <ImageSequence src={join(dir, 'shot_####.png')} {...size} />;
    expect(shownAt(node, 0)).toBe('shot_0001.png');
    expect(shownAt(node, 9)).toBe('shot_0010.png');
    expect(shownAt(node, 20)).toBe('shot_0010.png');
  });

  it('counts numbers past the pad width, padded or not', () => {
    const padded = numbered(998, 1002, (n) => `a_${String(n).padStart(3, '0')}.png`);
    const node = <ImageSequence src={join(padded, 'a_%03d.png')} startNumber={998} {...size} />;
    expect([0, 2, 4, 10].map((f) => shownAt(node, f))).toEqual(['a_998.png', 'a_1000.png', 'a_1002.png', 'a_1002.png']);
    const bare = numbered(1, 12, (n) => `b_${n}.png`);
    const plain = <ImageSequence src={join(bare, 'b_%d.png')} {...size} />;
    expect([0, 8, 9, 11, 30].map((f) => shownAt(plain, f))).toEqual(['b_1.png', 'b_9.png', 'b_10.png', 'b_12.png', 'b_12.png']);
  });

  it('says once that no file is at startNumber when the folder starts elsewhere', () => {
    const dir = numbered(1001, 1005, (n) => `shot_${n}.png`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const node = <ImageSequence src={join(dir, 'shot_####.png')} {...size} />;
      expect(shownAt(node, 0)).toBeNull();
      expect(shownAt(node, 1)).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toContain('startNumber={1001}');
      expect(shownAt(<ImageSequence src={join(dir, 'shot_####.png')} startNumber={1001} {...size} />, 0)).toBe('shot_1001.png');
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('says once that files before startNumber are not shown, as a sequence numbered from 0 is under the default', () => {
    const dir = numbered(0, 5, (n) => `ae_${String(n).padStart(4, '0')}.png`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const node = <ImageSequence src={join(dir, 'ae_####.png')} {...size} />;
      expect(shownAt(node, 0)).toBe('ae_0001.png');
      expect(shownAt(node, 1)).toBe('ae_0002.png');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toContain('startNumber={0}');
      expect(shownAt(<ImageSequence src={join(dir, 'ae_####.png')} startNumber={0} {...size} />, 0)).toBe('ae_0000.png');
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps the file list of a folder unchanged for 2 s, and reads a newer one again', () => {
    const dir = shots(3);
    const old = new Date(Date.now() - 60_000);
    utimesSync(dir, old, old);
    const node = <ImageSequence src={join(dir, 'shot_####.png')} {...size} />;
    expect(shownAt(node, 10)).toBe('shot_0003.png');
    // A file added with the folder's time put back, as a filesystem with coarse times can show it: the list is kept.
    writeFileSync(join(dir, 'shot_0004.png'), '');
    utimesSync(dir, old, old);
    expect(shownAt(node, 10)).toBe('shot_0003.png');
    // Changed just now: read again, and again while it is that recent.
    utimesSync(dir, new Date(), new Date());
    expect(shownAt(node, 10)).toBe('shot_0004.png');
  });

  it('sees files written after the folder was first read', () => {
    const dir = shots(3);
    const node = <ImageSequence src={join(dir, 'shot_####.png')} {...size} />;
    expect(shownAt(node, 10)).toBe('shot_0003.png');
    for (const n of [4, 5]) writeFileSync(join(dir, `shot_000${n}.png`), '');
    expect(shownAt(node, 10)).toBe('shot_0005.png');
  });

  it('refuses a URL', () => {
    expect(() => renderAt(<ImageSequence src="https://example.com/shots/a_####.png" />)).toThrow(/not a URL/);
  });

  it('shows file startNumber + frame', () => {
    const dir = shots(10);
    const node = <ImageSequence src={join(dir, 'shot_####.png')} startNumber={1} {...size} />;
    expect(shownAt(node, 0)).toBe('shot_0001.png');
    expect(shownAt(node, 5)).toBe('shot_0006.png');
  });

  it('takes the frame within the enclosing Sequence', () => {
    const dir = shots(10);
    const node = (
      <Sequence from={10}>
        <ImageSequence src={join(dir, 'shot_####.png')} startNumber={1} {...size} />
      </Sequence>
    );
    expect(shownAt(node, 9)).toBeNull();
    expect(shownAt(node, 10)).toBe('shot_0001.png');
    expect(shownAt(node, 12)).toBe('shot_0003.png');
  });

  it('skips trimBefore pictures and holds the last before trimAfter', () => {
    const dir = shots(10);
    const node = <ImageSequence src={join(dir, 'shot_####.png')} startNumber={1} trimBefore={2} trimAfter={5} {...size} />;
    expect(shownAt(node, 0)).toBe('shot_0003.png');
    expect(shownAt(node, 2)).toBe('shot_0005.png');
    expect(shownAt(node, 3)).toBe('shot_0005.png');
    expect(shownAt(node, 30)).toBe('shot_0005.png');
  });

  it('holds its last file without trimAfter', () => {
    const dir = shots(5);
    expect(shownAt(<ImageSequence src={join(dir, 'shot_####.png')} startNumber={1} {...size} />, 20)).toBe('shot_0005.png');
  });

  it('loops over trimBefore..trimAfter, or over all its files', () => {
    const dir = shots(5);
    const src = join(dir, 'shot_####.png');
    const trimmed = <ImageSequence src={src} startNumber={1} trimBefore={1} trimAfter={4} loop {...size} />;
    expect([0, 1, 2, 3, 4].map((f) => shownAt(trimmed, f))).toEqual(['shot_0002.png', 'shot_0003.png', 'shot_0004.png', 'shot_0002.png', 'shot_0003.png']);
    const whole = <ImageSequence src={src} startNumber={1} loop {...size} />;
    expect(shownAt(whole, 7)).toBe('shot_0003.png');
    const inSequence = (
      <Sequence from={10}>
        <ImageSequence src={src} startNumber={1} loop {...size} />
      </Sequence>
    );
    expect(shownAt(inSequence, 16)).toBe('shot_0002.png');
  });

  it('reports a missing file for the frame and draws nothing, rather than another picture', () => {
    const dir = shots(5, [3]);
    const node = <ImageSequence src={join(dir, 'shot_####.png')} startNumber={1} {...size} />;
    expect(shownAt(node, 1)).toBe('shot_0002.png');
    expect(reportedUnsupported()).toEqual([]);
    expect(shownAt(node, 2)).toBeNull();
    expect(reportedUnsupported()).toEqual([
      expect.objectContaining({ element: 'ImageSequence', property: 'src', value: join(dir, 'shot_0003.png'), reason: expect.stringContaining('cannot load a resource') }),
    ]);
  });

  it('refuses a bad startNumber or trim', () => {
    expect(() => renderAt(<ImageSequence src="a_####.png" startNumber={-1} />)).toThrow(/startNumber/);
    expect(() => renderAt(<ImageSequence src="a_####.png" trimBefore={4} trimAfter={4} />)).toThrow(/trimAfter/);
  });
});
