// `<ImageSequence>` on the built CLI and the real addon: each frame draws its own file, and a frame whose file is missing
// is reported (an error under --strict). Needs `npm run build` and a GPU; skipped where one is missing.

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { decodePng, encodePng } from '../src/png.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 30_000 });

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, '..', 'dist', 'cli.js');
const testAddon = process.env.KINETOGRAPH_TEST_ADDON;
const addon = (() => {
  if (testAddon !== undefined) return existsSync(testAddon);
  try {
    createRequire(import.meta.url)('@kinetographdev/native');
    return true;
  } catch {
    return false;
  }
})();
const ready = addon && existsSync(cli);

// Three frames over shots 1 and 2; shot 3 is not there.
const PROJECT = `
import { AbsoluteFill, Composition, ImageSequence, registerRoot, staticFile } from '@kinetographdev/core';
const Main = () => (
  <AbsoluteFill>
    <ImageSequence src={staticFile('shots/my shot/shot_####.png')} startNumber={1} trimAfter={3} style={{ width: 32, height: 18 }} />
  </AbsoluteFill>
);
registerRoot(() => <Composition id="Main" component={Main} width={32} height={18} fps={30} durationInFrames={3} />);
`;

function solid(rgb: [number, number, number]): Buffer {
  const rgba = new Uint8Array(32 * 18 * 4);
  for (let i = 0; i < rgba.length; i += 4) rgba.set([...rgb, 255], i);
  return encodePng(32, 18, rgba);
}

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'kg-image-sequence-'));
  writeFileSync(join(dir, 'package.json'), '{"name":"p","private":true}');
  writeFileSync(join(dir, 'index.tsx'), PROJECT);
  const shots = join(dir, 'public', 'shots', 'my shot');
  mkdirSync(shots, { recursive: true });
  writeFileSync(join(shots, 'shot_0001.png'), solid([255, 0, 0]));
  writeFileSync(join(shots, 'shot_0002.png'), solid([0, 0, 255]));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function still(frame: number, ...args: string[]) {
  const out = join(dir, `${frame}-${Math.random().toString(36).slice(2)}.png`);
  const env = testAddon === undefined ? process.env : { ...process.env, NAPI_RS_NATIVE_LIBRARY_PATH: testAddon };
  const run = spawnSync(process.execPath, [cli, 'still', join(dir, 'index.tsx'), String(frame), ...args, '-o', out], { encoding: 'utf8', env });
  return { run, out };
}

function centre(file: string): [number, number, number] {
  const img = decodePng(readFileSync(file));
  const i = ((img.height >> 1) * img.width + (img.width >> 1)) * 4;
  return [img.data[i]!, img.data[i + 1]!, img.data[i + 2]!];
}

describe.skipIf(!ready)('<ImageSequence> rendered', () => {
  it('draws each frame from its own file', () => {
    const first = still(0);
    expect(first.run.status, first.run.stderr).toBe(0);
    expect(centre(first.out)).toEqual([255, 0, 0]);
    const second = still(1);
    expect(second.run.status, second.run.stderr).toBe(0);
    expect(centre(second.out)).toEqual([0, 0, 255]);
  });

  it('reports a frame whose file is missing, and fails it under --strict', () => {
    const plain = still(2);
    expect(plain.run.status, plain.run.stderr).toBe(0);
    expect(plain.run.stderr).toContain('shot_0003.png');
    expect(plain.run.stderr).toContain('cannot load a resource');
    const strict = still(2, '--strict', '--json');
    expect(strict.run.status).toBe(1);
    const error = JSON.parse(strict.run.stdout).error;
    expect(error.code).toBe('UNSUPPORTED_CONTENT');
    expect(error.message).toContain('frame 2');
    expect(error.message).toContain('shot_0003.png');
    // Frames with their file are not touched by --strict.
    expect(still(1, '--strict').run.status).toBe(0);
  });
});
