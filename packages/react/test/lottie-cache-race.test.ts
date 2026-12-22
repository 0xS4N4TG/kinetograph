import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cacheAnimationData } from '../src/lottie-cache.js';

// The second writer: called once, between the first writer's write of its temporary file and its rename.
const between = vi.hoisted(() => ({ run: undefined as (() => void) | undefined, written: [] as string[] }));

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      fs.writeFileSync(...args);
      between.written.push(String(args[0]));
      const run = between.run;
      between.run = undefined;
      run?.();
    },
  };
});

let home: string;
let savedHome: string | undefined;
beforeEach(() => {
  savedHome = process.env.HOME;
  home = mkdtempSync(join(tmpdir(), 'kg-lottie-race-'));
  process.env.HOME = home;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

it('two writers of the same animationData on a cold cache both succeed (render workers share one pid)', () => {
  const data = { v: '5.7.0', fr: 30, ip: 0, op: 30, w: 100, h: 100, layers: [] };
  // What another render worker does at the same moment: it sees no file, writes its own temporary file and renames it.
  between.run = () => cacheAnimationData(structuredClone(data));
  const src = cacheAnimationData(data);
  expect(JSON.parse(readFileSync(src, 'utf8'))).toEqual(data);
  // Each wrote under a name of its own, so neither could truncate or move the other's file.
  expect(new Set(between.written).size).toBe(2);
  // No temporary file is left behind.
  expect(readdirSync(join(home, '.cache', 'kinetograph', 'lottie'))).toHaveLength(1);
});
