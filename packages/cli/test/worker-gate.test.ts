import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { startGated, stopWorker, whileKept, workersLeft } from '../src/worker-gate.js';

const never = (): never => {
  throw new Error('stopped');
};
const built = new URL('../dist/worker-gate.js', import.meta.url);

/** A worker that runs `body` with the gate's functions, and says 'in' when it should be stopped. */
function worker(body: string): { gated: ReturnType<typeof startGated>; said: Promise<unknown>; code: Promise<number> } {
  const file = join(mkdtempSync(join(tmpdir(), 'kinetograph-gate-')), 'worker.mjs');
  writeFileSync(file, `import { parentPort, workerData } from 'node:worker_threads';
import { leaveWhenAsked, whileKept } from ${JSON.stringify(built.href)};
const { gate, mark } = workerData;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
leaveWhenAsked(gate);
parentPort.on('message', () => {});
${body}`);
  const gated = startGated(pathToFileURL(file), { mark });
  return { gated, said: new Promise((resolve) => gated.worker.once('message', resolve)), code: new Promise((resolve) => gated.worker.once('exit', resolve)) };
}
const mark = new Int32Array(new SharedArrayBuffer(4));

describe('the gate of a render worker', () => {
  it('lets a start run, and another after it', () => {
    const state = new Int32Array(new SharedArrayBuffer(4));
    expect(whileKept({ state }, () => 1, never)).toBe(1);
    expect(() => whileKept({ state }, () => { throw new Error('no library'); }, never)).toThrow('no library');
    expect(whileKept({ state }, () => 2, never)).toBe(2);
  });

  it.skipIf(!existsSync(built))('terminates a worker that has not started Dawn, which cannot begin to', async () => {
    const { gated, said, code } = worker(`parentPort.postMessage('in');`);
    await said;
    await stopWorker(gated);
    expect(await code).toBe(1);
    expect(() => whileKept(gated, () => 1, never)).toThrow('stopped');
  });

  it.skipIf(!existsSync(built))('waits for the start a worker is in', async () => {
    Atomics.store(mark, 0, 0);
    const { gated, said, code } = worker(`whileKept(gate, () => { parentPort.postMessage('in'); pause(200); Atomics.store(mark, 0, 1); }, () => process.exit());`);
    await said;
    const stopped = stopWorker(gated);
    expect(Atomics.load(mark, 0)).toBe(1);
    await stopped;
    expect(await code).toBe(0);
  });

  it.skipIf(!existsSync(built))('lets a worker that has started Dawn end what it is doing and leave by itself', async () => {
    Atomics.store(mark, 0, 0);
    const { gated, said, code } = worker(`whileKept(gate, () => {}, () => process.exit());
      setTimeout(() => { parentPort.postMessage('in'); pause(300); Atomics.store(mark, 0, 1); }, 0);`);
    await said;
    void stopWorker(gated);
    await workersLeft();
    expect(Atomics.load(mark, 0)).toBe(1);
    expect(await code).toBe(0);
    // Stopping it again is no error.
    await stopWorker(gated);
  });
});
