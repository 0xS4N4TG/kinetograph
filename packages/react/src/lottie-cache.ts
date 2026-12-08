// Where `<Lottie animationData>` is written for the renderer to read (the scene's `src` is a file).

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { threadId } from 'node:worker_threads';

function lottieCacheDir(): string {
  return join(homedir(), '.cache', 'kinetograph', 'lottie');
}

/** Hashing a large animation on every frame would be most of a frame's cost, so a data object is hashed once. */
const writtenData = new WeakMap<object, string>();

/**
 * Writes `animationData` to `<cache>/<sha256 of its JSON>.json` unless that file exists, and returns the path. The
 * name is the content hash, so the same animation is one file however often it is rendered and concurrent writers
 * agree; the write goes through a temporary name so a reader never sees half a file. Render workers are threads of
 * one process and all draw the same first frame, so the temporary name is each writer's own.
 */
export function cacheAnimationData(data: unknown): string {
  const known = typeof data === 'object' && data !== null ? writtenData.get(data) : undefined;
  if (known !== undefined && existsSync(known)) return known;
  const json = JSON.stringify(data);
  const path = join(lottieCacheDir(), `${createHash('sha256').update(json).digest('hex')}.json`);
  if (!existsSync(path)) {
    mkdirSync(lottieCacheDir(), { recursive: true });
    const tmp = `${path}.${process.pid}.${threadId}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(tmp, json);
    try {
      renameSync(tmp, path);
    } catch (error) {
      // Windows refuses to replace a file another writer has open; that writer's file has the same bytes.
      rmSync(tmp, { force: true });
      if (!existsSync(path)) throw error;
    }
  }
  if (typeof data === 'object' && data !== null) writtenData.set(data, path);
  return path;
}
