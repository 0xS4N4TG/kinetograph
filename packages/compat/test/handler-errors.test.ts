// A page handler that throws when the shim fires an event (an image's load or error, a media event, a document
// listener) is reported as a browser reports it, `Uncaught <error>` on `console.error` (a page error), and the events
// that follow still arrive. Left to Node it is an uncaught exception, which ends the render process.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDomAddon } from '../src/addon.js';
import { domElementFor, setProjectFileResolver } from '../src/shim/element.js';
import { resetMedia, setMediaClock, takeMediaIssues } from '../src/shim/media.js';
import { createHostElement } from '../src/shim/tree.js';
import { installDomGlobals } from '../src/shim/web.js';

const g = globalThis as any;

/** Runs `run`, lets its microtasks, ticks and immediates go, and returns what reached Node as an uncaught exception. */
async function uncaughtDuring(run: () => void): Promise<unknown[]> {
  const theirs = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  const seen: unknown[] = [];
  const mine = (error: unknown): void => void seen.push(error);
  process.on('uncaughtException', mine);
  try {
    run();
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('uncaughtException', mine);
    for (const listener of theirs) process.on('uncaughtException', listener);
  }
  return seen;
}

const boom = (): never => {
  throw new Error('boom');
};

let logged: ReturnType<typeof vi.spyOn>;
const messages = (): unknown[] => logged.mock.calls.map((call: unknown[]) => call[0]);
beforeEach(() => {
  installDomGlobals();
  logged = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  logged.mockRestore();
});

describe('a handler that throws', () => {
  it('on an Image: onerror is reported and the listeners still run', async () => {
    const after: string[] = [];
    const uncaught = await uncaughtDuring(() => {
      const img = new g.Image();
      img.onerror = boom;
      img.addEventListener('error', boom);
      img.addEventListener('error', () => after.push('second listener'));
      img.src = 'missing.png';
    });
    expect(uncaught).toEqual([]);
    expect(after).toEqual(['second listener']);
    expect(messages()).toEqual(['Uncaught Error: boom', 'Uncaught Error: boom']);
  });

  it('on an <img> element: onerror is reported and the listeners still run', async () => {
    const after: string[] = [];
    const uncaught = await uncaughtDuring(() => {
      const img = g.document.createElement('img');
      img.onerror = boom;
      img.addEventListener('error', () => after.push('listener'));
      img.src = 'missing.png';
    });
    expect(uncaught).toEqual([]);
    expect(after).toEqual(['listener']);
    expect(messages()).toEqual(['Uncaught Error: boom']);
  });

  it('on a <video>: a loadeddata listener is reported and the later events still fire', async () => {
    resetMedia();
    takeMediaIssues();
    setMediaClock(() => 0);
    setProjectFileResolver((src: string) => (src.endsWith('.mp4') ? `/p/${src}` : null));
    setDomAddon({ probeMedia: () => ({ width: 64, height: 36, durationInSeconds: 2 }) });
    const events: string[] = [];
    const uncaught = await uncaughtDuring(() => {
      const video = domElementFor(createHostElement('video')) as any;
      video.addEventListener('loadeddata', boom);
      video.onloadedmetadata = boom;
      for (const type of ['loadeddata', 'canplay', 'canplaythrough']) video.addEventListener(type, () => events.push(type));
      video.src = 'a.mp4';
    });
    expect(uncaught).toEqual([]);
    expect(events).toEqual(['loadeddata', 'canplay', 'canplaythrough']);
    expect(messages()).toEqual(['Uncaught Error: boom', 'Uncaught Error: boom']);
  });

  it('on the document and the window: a listener is reported and the next one runs', async () => {
    const after: string[] = [];
    const uncaught = await uncaughtDuring(() => {
      for (const target of [g.document, g.window]) {
        const second = (): void => void after.push('second listener');
        target.addEventListener('click', boom);
        target.addEventListener('click', second);
        target.dispatchEvent(new Event('click'));
        target.removeEventListener('click', boom);
        target.dispatchEvent(new Event('click'));
        target.removeEventListener('click', second);
      }
    });
    expect(uncaught).toEqual([]);
    expect(after).toEqual(['second listener', 'second listener', 'second listener', 'second listener']);
    expect(messages()).toEqual(['Uncaught Error: boom', 'Uncaught Error: boom']);
  });

  it('on an XMLHttpRequest: a listener is reported', async () => {
    const uncaught = await uncaughtDuring(() => {
      const xhr = new g.XMLHttpRequest();
      xhr.addEventListener('readystatechange', boom);
      xhr.open('GET', 'missing.json');
    });
    expect(uncaught).toEqual([]);
    expect(messages()).toEqual(['Uncaught Error: boom']);
  });
});
