// Stops a worker thread that may use Dawn. Each call into dawn.node, also one that only reads a value of an object, ends the
// whole process ("FATAL ERROR: Error::ThrowAsJavaScriptException") when it is made in a thread that is being terminated: while the
// library starts, in a page's script, or in what follows a device that was destroyed. So a worker that has started Dawn is never
// terminated: it is asked to leave and does so between two of its tasks. One that has not is terminated at once, and cannot begin
// the start any more.

import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';

const FREE = 0;
const STARTING = 1;
const STOPPED = 2;
/** Dawn runs in the worker. */
const USED = 3;
/** The longest wait for a start (some tens of milliseconds), and for a worker to leave, which is what its current task takes. */
const WAIT_MS = 5_000;

/** What a worker gets in its `workerData`, shared with the thread that stops it. */
export interface WorkerGate {
  state: Int32Array;
  /** Says when to leave. */
  leave: MessagePort;
}

/** A worker thread that `stopWorker` can stop. */
export interface GatedWorker {
  worker: Worker;
  state: Int32Array;
  leave: MessagePort;
}

/** Starts a worker with a `gate` (a `WorkerGate`) added to its `workerData`. */
export function startGated(file: URL, workerData: object): GatedWorker {
  const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const { port1, port2 } = new MessageChannel();
  const gate: WorkerGate = { state, leave: port2 };
  return { worker: new Worker(file, { workerData: { ...workerData, gate }, transferList: [port2] }), state, leave: port1 };
}

/** In the worker, before anything else: leaves when it is asked to. */
export function leaveWhenAsked({ leave }: WorkerGate): void {
  leave.once('message', () => process.exit());
  leave.unref();
}

/** In the worker: runs `start`, which starts Dawn, with the thread kept from being stopped, or `onStopped` when it has been told to stop. */
export function whileKept<T>({ state }: Pick<WorkerGate, 'state'>, start: () => T, onStopped: () => never): T {
  if (Atomics.compareExchange(state, 0, FREE, STARTING) === STOPPED) return onStopped();
  Atomics.store(state, 0, STARTING);
  try {
    return start();
  } finally {
    Atomics.store(state, 0, USED);
    Atomics.notify(state, 0);
  }
}

const leaving = new Set<Promise<void>>();

/** Outside the worker: stops it, after the start it is in the middle of. */
export function stopWorker({ worker, state, leave }: GatedWorker): Promise<void> {
  let was: number;
  while ((was = Atomics.compareExchange(state, 0, FREE, STOPPED)) === STARTING) {
    if (Atomics.wait(state, 0, STARTING, WAIT_MS) === 'timed-out') break;
  }
  if (was !== USED) return worker.terminate().then(() => leave.close());
  // Its thread has ended already.
  if (worker.threadId === -1) return Promise.resolve();
  const left = new Promise<void>((resolve) => {
    const late = setTimeout(() => void worker.terminate(), WAIT_MS);
    worker.once('exit', () => {
      clearTimeout(late);
      leave.close();
      leaving.delete(left);
      resolve();
    });
    leave.postMessage(null);
  });
  leaving.add(left);
  return left;
}

/** Resolves when every worker asked to leave has left: the end of the process would terminate them. */
export async function workersLeft(): Promise<void> {
  await Promise.all(leaving);
}
