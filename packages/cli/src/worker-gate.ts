// Stops a worker thread, but not while it starts Dawn. dawn.node makes its classes with calls that end the whole process
// ("FATAL ERROR: Error::ThrowAsJavaScriptException") when the thread is being terminated, so the thread that stops a
// worker waits for that start, and a worker told to stop before it does not begin it.

import type { Worker } from 'node:worker_threads';

const FREE = 0;
const STARTING = 1;
const STOPPED = 2;
/** The longest wait for a start: it takes some tens of milliseconds. */
const WAIT_MS = 5_000;

/** Shared by a worker (in its `workerData`) and the thread that stops it. */
export type WorkerGate = Int32Array;

export const workerGate = (): WorkerGate => new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

/** In the worker: runs `start` with the thread kept from being stopped, or `onStopped` when it has been told to stop. */
export function whileKept<T>(gate: WorkerGate, start: () => T, onStopped: () => never): T {
  if (Atomics.compareExchange(gate, 0, FREE, STARTING) !== FREE) return onStopped();
  try {
    return start();
  } finally {
    Atomics.store(gate, 0, FREE);
    Atomics.notify(gate, 0);
  }
}

/** Outside the worker: stops it, after the start it is in the middle of. */
export function stopWorker(worker: Pick<Worker, 'terminate'>, gate: WorkerGate): Promise<number> {
  while (Atomics.compareExchange(gate, 0, FREE, STOPPED) === STARTING) {
    if (Atomics.wait(gate, 0, STARTING, WAIT_MS) === 'timed-out') break;
  }
  return worker.terminate();
}
