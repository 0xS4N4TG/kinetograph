// A timeout set while a frame is held open fires when nothing else is moving, at the frame's own time (frame-loop.tsx,
// `whenReleased`): React's 300 ms throttle of a Suspense reveal is such a timeout.

import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Rect } from '@kinetographdev/react';
import { continueRender, delayRender, resetRenderState } from '../src/assets.js';
import { Composition, registerRoot, resetCompositions } from '../src/compositions.js';
import { installDeterminism, resetVirtualClock, uninstallDeterminism, virtualNow } from '../src/determinism.js';
import { createFrameRenderer } from '../src/frame-loop.js';
// The page's globals: the MessageChannel that delivers on the shim's queue, and the hold its messages open.
import '../src/web-install.js';

// The page's requestAnimationFrame, which installDeterminism puts on the global; the package compiles without the DOM lib.
const raf = (cb: (t: number) => void): number => (globalThis as any).requestAnimationFrame(cb);

beforeEach(() => {
  resetCompositions();
  resetRenderState();
  installDeterminism();
  resetVirtualClock();
});
afterEach(() => {
  uninstallDeterminism();
  resetRenderState();
});

const log: string[] = [];
beforeEach(() => {
  log.length = 0;
});

/** Sets a timeout when it first renders, before any hold is open. */
function Early() {
  useState(() => setTimeout(() => log.push('early'), 100));
  return null;
}

/** Holds the frame, and releases it from the last of timeouts made while it is held. */
function Held({ delays }: { delays: number[] }) {
  useState(() => {
    const handle = delayRender('waiting on timeouts');
    delays.forEach((ms, i) =>
      setTimeout(() => {
        log.push(`hold${i}:${ms}`);
        if (i === delays.length - 1) continueRender(handle);
      }, ms),
    );
  });
  return <Rect id="r" width={4} height={4} fill="#fff" />;
}

function root(children: React.ReactNode) {
  registerRoot(() => <Composition id="T" component={() => <>{children}</>} width={16} height={16} fps={30} durationInFrames={20} />);
}

/** Holds the frame until a 300 ms timeout, and polls with a 1 ms timeout that sets itself again (a page's `setTimeout(step, ...)` loop). */
function Polling() {
  useState(() => {
    const handle = delayRender('waiting on a timeout');
    const poll = () => {
      log.push('poll');
      setTimeout(poll, 1);
    };
    setTimeout(poll, 1);
    setTimeout(() => continueRender(handle), 300);
  });
  return <Rect id="r" width={4} height={4} fill="#fff" />;
}

describe('a timeout set while the frame is held open', () => {
  it('fires the timeout a hold timer sets with the frame clock, so a polling loop does not run for ever in a held frame', async () => {
    root(<Polling />);
    await createFrameRenderer('T').renderFrame(0);
    expect(log.length).toBeLessThan(5);
  });

  it('releases a hold that waits on a 300 ms timeout in the same frame, with no real waiting and the clock still', async () => {
    root(<Held delays={[300]} />);
    const started = process.hrtime.bigint();
    await createFrameRenderer('T').renderFrame(0);
    expect(log).toEqual(['hold0:300']);
    expect(virtualNow()).toBe(0);
    expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(250);
  });

  it('does not fire a timeout made before the hold, and fires the held ones in due order, then creation order', async () => {
    root(
      <>
        <Early />
        <Held delays={[200, 100, 100, 150]} />
      </>,
    );
    // The last created (150 ms) releases the hold before the 200 ms one is due: that one stays queued, and so does `early`.
    await createFrameRenderer('T').renderFrame(0);
    expect(log).toEqual(['hold1:100', 'hold2:100', 'hold3:150']);
  });

  it('leaves a timeout made outside a hold to the frame clock', async () => {
    root(
      <>
        <Early />
        <Rect id="r" width={4} height={4} fill="#fff" />
      </>,
    );
    const renderer = createFrameRenderer('T');
    await renderer.renderFrame(0);
    expect(log).toEqual([]);
    await renderer.renderFrame(3);
    expect(log).toEqual(['early']);
  });

  it('runs the animation frames a held frame asks for and fires the hold timers they set, in one frame', async () => {
    // The release waits on a timeout that only an animation-frame callback sets (a repaint that schedules the next step):
    // neither the frame callbacks alone nor the hold timers alone release it.
    function Both() {
      useState(() => {
        const handle = delayRender('waiting on a frame callback and a timeout');
        raf(() => {
          log.push('raf');
          setTimeout(() => {
            log.push('hold:300');
            continueRender(handle);
          }, 300);
        });
      });
      return <Rect id="r" width={4} height={4} fill="#fff" />;
    }
    root(<Both />);
    await createFrameRenderer('T').renderFrame(0);
    expect(log).toEqual(['raf', 'hold:300']);
    expect(virtualNow()).toBe(0);
  });

  it('does not fire a hold timer while a posted message is still on its way', async () => {
    // A frame presented from a MessageChannel task (a scheduler that posts its present, as a host renderer's does) that
    // takes several turns, with a watchdog timeout set while the frame is held: the messages are moving, so the watchdog is
    // not due; in a browser it would fire 10 s later, long after the present.
    function Presented() {
      useState(() => {
        const handle = delayRender('presenting from a message');
        setTimeout(() => {
          log.push('watchdog:10000');
          continueRender(handle);
        }, 10000);
        const channel = new MessageChannel();
        let hops = 0;
        channel.port1.addEventListener('message', () => {
          if (++hops < 5) {
            channel.port2.postMessage(hops);
            return;
          }
          log.push('presented');
          continueRender(handle);
        });
        channel.port1.start();
        channel.port2.postMessage(0);
      });
      return <Rect id="r" width={4} height={4} fill="#fff" />;
    }
    root(<Presented />);
    await createFrameRenderer('T').renderFrame(0);
    expect(log).toEqual(['presented']);
  });
});
