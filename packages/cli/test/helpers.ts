import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import type { Native } from '../src/native.js';

/** A PNG (8-bit RGBA, filter 0) of `rgba`, so tests need no image library. */
export function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  const chunk = (type: string, body: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, 'latin1');
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
    return Buffer.concat([head, body, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    rows.push(Buffer.from([0]), Buffer.from(rgba.subarray(y * width * 4, (y + 1) * width * 4)));
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function solidPng(width: number, height: number, [r, g, b, a]: [number, number, number, number]): Buffer {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set([r, g, b, a], i);
  return encodePng(width, height, data);
}

/** `10..40` is 10 to 39, `10..=40` is 10 to 40, either end may be left out: the addon's rules. */
export function fakeParseRange(range: string, duration: number): [number, number] {
  const m = /^(\d*)\.\.(=?)(\d*)$/.exec(range);
  if (!m) throw Object.assign(new Error(`bad range "${range}"`), { code: 'INVALID_ARG' });
  const first = m[1] === '' ? 0 : Number(m[1]);
  const last = m[3] === '' ? duration - 1 : Number(m[3]) - (m[2] === '=' ? 0 : 1);
  return [first, last];
}

export interface Calls {
  still: { scene: unknown; frame: number; baseDir?: string | null }[];
  preview: { scene: unknown; frame: number; options: unknown; baseDir?: string | null }[];
  render: { scene: unknown; output: string; options: unknown }[];
  bench: { scene: unknown; options: unknown }[];
  pushed: { scene: unknown; frame: number }[];
  /** `pushYuv`: the writer's index of the frame, and the bytes `rgbaToYuv` made of it (the fake draws a frame as its number in 2 bytes). */
  yuv: { index: number; data: Buffer }[];
  begun: { output: string; options: unknown }[];
  finished: unknown[];
  aborted: number;
}

/** A stand-in for the addon that records its calls and opens no GPU. */
export function fakeNative(overrides: Partial<Record<string, unknown>> = {}): { native: Native; calls: Calls } {
  const calls: Calls = { still: [], preview: [], render: [], bench: [], pushed: [], yuv: [], begun: [], finished: [], aborted: 0 };
  const summary = (output: string, over: object = {}) => ({
    output, encoder: 'libx264', codec: 'h264', pixelFormat: 'yuv420p', width: 64, height: 36, fps: 30, frames: 3, first: 0, last: 2, ms: 10, msPerFrame: 3.3, audio: false,
    ...over,
  });
  class Writer {
    constructor(private output: string) {}
    pushFrame(scene: string, frame: number): void {
      calls.pushed.push({ scene: JSON.parse(scene), frame });
    }
    pushYuv(data: Buffer, index: number): void {
      calls.yuv.push({ index, data: Buffer.from(data) });
    }
    finish(audio?: unknown) {
      calls.finished.push(audio);
      return summary(this.output, { audio: audio !== undefined });
    }
    abort(): void {
      calls.aborted++;
    }
  }
  class Renderer {
    backend(): string {
      return 'Skia GPU (Metal)';
    }
    backendReason(): string | null {
      return null;
    }
    still(scene: string, frame: number, baseDir?: string | null): Buffer {
      calls.still.push({ scene: JSON.parse(scene), frame, baseDir });
      return solidPng(4, 4, [frame % 256, 0, 0, 255]);
    }
    /** A JPEG (SOI, then the frame number in a COM segment, EOI) in place of the addon's. */
    preview(scene: string, frame: number, options: unknown, baseDir?: string | null) {
      calls.preview.push({ scene: JSON.parse(scene), frame, options, baseDir });
      return { width: 4, height: 4, mime: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xfe, 0x00, 0x04, frame >> 8, frame & 0xff, 0xff, 0xd9]) };
    }
    forgetFrame(): void {}
    /** The fake's frames are the same bytes converted or not. */
    setYuv420(): void {}
    private started: number[] = [];
    startFrame(_scene: string, frame: number): void {
      this.started.push(frame);
    }
    finishFrame() {
      const frame = this.started.shift()!;
      return { width: 1, height: 1, data: Buffer.from([frame >> 8, frame & 0xff, 0, 255]), repeated: false };
    }
    takeGpuWaitMs(): number {
      return 0;
    }
    /** The fake draws everything it is given. */
    takeLeftOut(): [] {
      return [];
    }
    render(scene: string, output: string, options: unknown) {
      calls.render.push({ scene: JSON.parse(scene), output, options });
      return summary(output);
    }
    bench(scene: string, options: unknown) {
      calls.bench.push({ scene: JSON.parse(scene), options });
      const s = (mean: number) => ({ mean, min: mean - 0.1, max: mean + 0.1 });
      return {
        runs: 10,
        stages: { handoff: s(0.2), resolve: s(0.5), raster: s(10), composite: s(8), readback: s(2), total: s(20) },
      };
    }
    beginVideo(output: string, options: unknown) {
      calls.begun.push({ output, options });
      return new Writer(output);
    }
  }
  const native = {
    version: () => '0.0.0-test',
    validateScene: (text: string) => {
      const s = JSON.parse(text) as { width: number; height: number; fps: number; durationInFrames: number };
      return { width: s.width, height: s.height, fps: s.fps, durationInFrames: s.durationInFrames, margin: 0 };
    },
    sceneUnknownKeys: () => [],
    inspect: () => {
      throw new Error('inspect not stubbed');
    },
    parseRange: fakeParseRange,
    resolveExport: () => ({
      codec: 'h264', encoder: 'libx264', container: 'mp4', pixelFormat: 'yuv420p', convertFormat: 'yuv420p', audioCodec: 'aac',
    }),
    rgbaToYuv: (rgba: Buffer) => Buffer.from(rgba),
    // A render worker calls it before it posts `done` (src/render-worker.ts); the fake holds no ANGLE contexts.
    webglReleaseThread: () => {},
    Renderer,
    ...overrides,
  } as unknown as Native;
  return { native, calls };
}

export function sine(freq: number, amplitude: number, seconds: number, sampleRate: number): Float32Array {
  const out = new Float32Array(Math.round(seconds * sampleRate));
  for (let i = 0; i < out.length; i++) out[i] = amplitude * Math.sin(2 * Math.PI * freq * (i / sampleRate));
  return out;
}

/** A mono 16-bit WAV file in a fresh temp directory. */
export function writeWav(samples: Float32Array, sampleRate: number, name = 'clip.wav'): { dir: string; name: string } {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), i * 2));
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  const dir = mkdtempSync(join(tmpdir(), 'kinetograph-cli-wav-'));
  writeFileSync(join(dir, name), Buffer.concat([header, data]));
  return { dir, name };
}

import { existsSync, mkdirSync as __mk, symlinkSync, writeFileSync as __wf } from 'node:fs';
import { dirname as __dn, join as __join } from 'node:path';

function wr(path: string, text: string): void {
  __mk(__dn(path), { recursive: true });
  __wf(path, text);
}

/** A project with plugin tools: `@fx/dice` (good), `fx-bad` (its module throws) and `fx-shape` (a tool that is not valid). */
export function toolsProject(base: string): string {
  const dir = __join(base, 'tools-proj');
  if (existsSync(dir)) return dir;
  wr(__join(dir, 'package.json'), JSON.stringify({ dependencies: { '@fx/dice': '1.0.0', 'fx-bad': '1.0.0', 'fx-shape': '1.0.0' } }));
  wr(__join(dir, 'index.tsx'), '');
  __mk(__join(dir, 'node_modules'), { recursive: true });
  symlinkSync(__join(import.meta.dirname, '../../../node_modules/zod'), __join(dir, 'node_modules/zod'));
  const dice = __join(dir, 'node_modules/@fx/dice');
  wr(__join(dice, 'package.json'), JSON.stringify({ name: '@fx/dice', version: '1.0.0', kinetograph: { tools: './tools.ts' } }));
  wr(
    __join(dice, 'tools.ts'),
    `import { z } from 'zod';
export const tools = [
  {
    name: 'roll',
    description: 'Rolls dice.',
    input: z.object({ sides: z.number().int().describe('Sides on the die'), count: z.number().optional() }),
    run: ({ sides, count }: { sides: number; count?: number }) => ({ total: sides * (count ?? 1) }),
  },
  { name: 'fail', description: 'Always throws.', input: z.object({}), run: () => { throw new Error('nope'); } },
];
`,
  );
  const bad = __join(dir, 'node_modules/fx-bad');
  wr(__join(bad, 'package.json'), JSON.stringify({ name: 'fx-bad', version: '1.0.0', kinetograph: { tools: './tools.ts' } }));
  wr(__join(bad, 'tools.ts'), "throw new Error('boom');\nexport const tools = [];\n");
  const shape = __join(dir, 'node_modules/fx-shape');
  wr(__join(shape, 'package.json'), JSON.stringify({ name: 'fx-shape', version: '1.0.0', kinetograph: { tools: './tools.ts' } }));
  wr(shape + '/tools.ts', "export const tools = [{ name: 'Bad Name', description: 'x', input: {}, run() {} }];\n");
  return dir;
}

