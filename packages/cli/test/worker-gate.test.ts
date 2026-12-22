import { existsSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { stopWorker, whileKept, workerGate } from '../src/worker-gate.js';

const never = (): never => {
  throw new Error('stopped');
};
const built = new URL('../dist/worker-gate.js', import.meta.url);

describe('the gate of a render worker', () => {
  it('lets a start run, and another after it', () => {
    const gate = workerGate();
    expect(whileKept(gate, () => 1, never)).toBe(1);
    expect(() => whileKept(gate, () => { throw new Error('no library'); }, never)).toThrow('no library');
    expect(whileKept(gate, () => 2, never)).toBe(2);
  });

  it('does not begin a start once the worker is stopped', async () => {
    const gate = workerGate();
    await stopWorker({ terminate: async () => 0 }, gate);
    expect(() => whileKept(gate, () => 1, never)).toThrow('stopped');
  });

  it.skipIf(!existsSync(built))('waits for the start a worker is in', async () => {
    const gate = workerGate();
    const done = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads');
       import(workerData.built).then(({ whileKept }) => whileKept(workerData.gate, () => {
         parentPort.postMessage('in');
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
         Atomics.store(workerData.done, 0, 1);
       }, () => process.exit()));`,
      { eval: true, workerData: { built: built.href, gate, done } },
    );
    await new Promise((resolve) => worker.once('message', resolve));
    const stopped = stopWorker(worker, gate);
    expect(Atomics.load(done, 0)).toBe(1);
    await stopped;
  });
});
