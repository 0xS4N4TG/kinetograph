import { describe, expect, it } from 'vitest';
import type { Renderer } from '@kinetographdev/native';
import { LeftOutCollector, checkStrict, describeLeftOut, rendererLeftOut, takeRendererLeftOut } from '../src/compat-report.js';
import { FrameDrawer } from '../src/frame-drawer.js';
import type { Source } from '../src/source.js';

/** A renderer that approximates bold text on frame 3 and cannot decode a video on frame 4. */
function fakeRenderer(): Renderer {
  let kept: { frame: number; unsupported: string[]; approximated: string[] }[] = [];
  return {
    still(_scene: string, frame: number) {
      kept = kept.filter((left) => left.frame !== frame);
      if (frame === 3) kept.push({ frame, unsupported: [], approximated: ['synthetic bold'] });
      if (frame === 4) kept.push({ frame, unsupported: ['video layer (decode failed)'], approximated: [] });
      return Buffer.from([frame]);
    },
    takeLeftOut() {
      const taken = kept;
      kept = [];
      return taken;
    },
  } as unknown as Renderer;
}

/** A page that leaves nothing out itself. */
const source = { baseDir: '/', frame: async () => ({ sceneJson: '{}', audio: [], jsMs: 0, stringifyMs: 0 }) } as unknown as Source;

describe('what the renderer left out', () => {
  it('becomes report items, by frame', () => {
    expect(rendererLeftOut({ unsupported: ['image (file)'], approximated: ['synthetic bold'] })).toEqual([
      { path: '', element: 'renderer', property: null, value: null, reason: 'not drawn: image (file)' },
      { path: '', element: 'renderer', property: null, value: null, reason: 'approximated: synthetic bold', approximated: true },
    ]);
    const renderer = fakeRenderer();
    renderer.still('{}', 3);
    renderer.still('{}', 5);
    expect([...takeRendererLeftOut(renderer).keys()]).toEqual([3]);
    expect(takeRendererLeftOut(renderer).size).toBe(0);
  });

  it('is in the report of the frames a still drew', async () => {
    const drawer = new FrameDrawer(source, { renderer: fakeRenderer });
    for (const frame of [2, 3, 4]) await drawer.png(frame);
    expect(drawer.report()).toEqual({
      unsupportedFrames: 2,
      leftOut: [
        { element: 'renderer', property: null, reason: 'approximated: synthetic bold', values: [], frames: 1, firstFrame: 3, lastFrame: 3, approximated: true },
        { element: 'renderer', property: null, reason: 'not drawn: video layer (decode failed)', values: [], frames: 1, firstFrame: 4, lastFrame: 4 },
      ],
    });
    expect(describeLeftOut(drawer.report())[1]).toBe('  renderer: approximated: synthetic bold (frame 3)');
  });

  it('fails the frame under --strict, and not a frame drawn whole', async () => {
    const drawer = new FrameDrawer(source, { renderer: fakeRenderer, strict: true });
    await expect(drawer.png(2)).resolves.toEqual(Buffer.from([2]));
    await expect(drawer.png(4)).rejects.toThrow(/--strict: frame 4 holds content the engine cannot draw:\n {2}renderer: not drawn: video layer \(decode failed\)/);
  });

  it('does not fail the frame under --strict for what was only approximated, and warns about it', async () => {
    const drawer = new FrameDrawer(source, { renderer: fakeRenderer, strict: true });
    await expect(drawer.png(3)).resolves.toEqual(Buffer.from([3]));
    expect(describeLeftOut(drawer.report())).toEqual([
      'warning: 1 kind of content in 1 frame approximated (--strict allows it):',
      '  renderer: approximated: synthetic bold (frame 3)',
    ]);
  });

  it('names only what was not drawn in the --strict error', () => {
    const left = rendererLeftOut({ unsupported: ['image (file)'], approximated: ['synthetic bold'] });
    expect(() => checkStrict(5, left)).toThrow('renderer: not drawn: image (file)');
    expect(() => checkStrict(5, left)).not.toThrow('synthetic bold');
    // What the page itself reports still fails, an approximation of its own included.
    expect(() => checkStrict(5, [{ path: '$0 <p>', element: 'p', property: 'font-family', value: 'Foo', reason: 'font not loaded; drawn with another loaded font' }])).toThrow('--strict: frame 5');
  });

  it('counts a frame once when the page and the renderer both left something out of it', () => {
    const collector = new LeftOutCollector();
    collector.add(7, [{ path: '$0 <div>', element: 'div', property: 'transform', value: 'skewX(5deg)', reason: 'skew' }]);
    collector.add(7, rendererLeftOut({ unsupported: ['image (file)'], approximated: [] }));
    expect(collector.report().unsupportedFrames).toBe(1);
  });
});
