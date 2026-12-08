import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { setDomEnvironment } from '../src/environment.js';
import { installDomGlobals } from '../src/shim/index.js';

installDomGlobals();
const dir = mkdtempSync(join(tmpdir(), 'kg-fetch-order-'));
setDomEnvironment({ baseDir: dir });
// The first file read takes far longer than the others, so the disk finishes them out of the order they were asked for.
writeFileSync(join(dir, 'big.bin'), Buffer.alloc(48 * 1024 * 1024, 1));
writeFileSync(join(dir, 'small.txt'), 'small');
const FILES = ['big.bin', 'small.txt', 'missing.txt', 'small.txt'];

describe('the order of replies', () => {
  it('fetch replies and failures arrive in the order the page called fetch', async () => {
    const seen: string[] = [];
    await Promise.all(
      FILES.map((file, i) =>
        fetch(file).then(
          () => seen.push(`${i}:${file}`),
          () => seen.push(`${i}:${file} failed`),
        ),
      ),
    );
    expect(seen).toEqual(['0:big.bin', '1:small.txt', '2:missing.txt failed', '3:small.txt']);
  });

  it('XMLHttpRequest loads and errors arrive in the order of send()', async () => {
    const seen: string[] = [];
    await Promise.all(
      FILES.map(
        (file, i) =>
          new Promise<void>((resolve) => {
            const xhr = new XMLHttpRequest();
            xhr.responseType = 'arraybuffer';
            xhr.onload = () => seen.push(`${i}:${file}`);
            xhr.onerror = () => seen.push(`${i}:${file} failed`);
            xhr.onloadend = () => resolve();
            xhr.open('GET', file);
            xhr.send();
          }),
      ),
    );
    expect(seen).toEqual(['0:big.bin', '1:small.txt', '2:missing.txt failed', '3:small.txt']);
  });
});
