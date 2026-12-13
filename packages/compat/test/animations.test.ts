// The Web Animations API on the virtual clock (../src/shim/animations.ts): values against Chrome for Testing
// (fixtures/waapi-chrome.json, made by tools/waapi-chrome.mjs from fixtures/waapi-cases.json), and the timing model:
// pending tasks, finish and cancel, events and promises, getAnimations.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { animatedStyleOf, animationClockMoved, AnimationShim, KeyframeEffectShim, resetAnimations, setAnimationClock, tickAnimations, trackedAnimations } from '../src/shim/animations.js';
import { parseColor } from '../src/shim/css-color.js';
import { domElementFor } from '../src/shim/element.js';
import type { HostElement } from '../src/shim/host.js';
import { cssTransformMatrix } from '../src/shim/svg-transform.js';
import { createHostElement } from '../src/shim/tree.js';

let now = 0;
beforeEach(() => {
  now = 0;
  setAnimationClock(() => now);
  resetAnimations();
});
afterEach(() => resetAnimations());

const element = (style: Record<string, string> = {}) => {
  const host = createHostElement('div');
  const el = domElementFor(host) as any;
  for (const [k, v] of Object.entries(style)) el.style.setProperty(k, v);
  return { host, el };
};
const valueOf = (host: HostElement, property: string): string => animatedStyleOf(host)?.get(property) ?? '';

/** Every number in a CSS value (a colour as its rgba), with `calc(a + b)` of px and % summed against a 400 px box. */
function numbers(property: string, value: string): number[] {
  if (property === 'transform') {
    const m = cssTransformMatrix(value, '0px 0px', { x: 0, y: 0, width: 200, height: 100 });
    return m ?? [1, 0, 0, 1, 0, 0];
  }
  // A shadow's colour first, wherever it was written.
  if (/shadow/.test(property)) value = value.split(/,(?![^(]*\))/).map((item) => {
    const color = /(?:rgba?|oklab)\([^)]*\)/.exec(item)?.[0] ?? '';
    return `${color} ${item.replace(color, '')}`;
  }).join(',');
  const resolved = value
    .replace(/calc\(([^()]*)\)/g, (_, body: string) => {
      let px = 0;
      for (const m of body.matchAll(/([+-]?\s*[\d.]+)(px|%)/g)) px += m[2] === '%' ? (parseFloat(m[1]!.replace(/\s/g, '')) / 100) * 400 : parseFloat(m[1]!.replace(/\s/g, ''));
      return `${px}px`;
    })
    .replace(/(?:rgba?|oklab|oklch)\([^)]*\)/g, (c) => {
      const color = parseColor(c)!;
      return ` ${color.rgb.map((v) => v * 255).join(' ')} ${color.alpha} `;
    })
    .replace(/(\d)%/g, (_, d) => `${d}`);
  return [...resolved.matchAll(/[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/g)].map((m) => Number(m[0]));
}

const here = new URL('./fixtures/', import.meta.url);
const cases = JSON.parse(readFileSync(new URL('waapi-cases.json', here), 'utf8')) as Array<Record<string, any>>;
const chrome = JSON.parse(readFileSync(new URL('waapi-chrome.json', here), 'utf8')) as { results: Array<{ name: string; values: string[] }> };

describe('values, against Chrome', () => {
  for (const c of cases) {
    it(c.name, () => {
      const want = chrome.results.find((r) => r.name === c.name)!.values;
      const got = (c.times as number[]).map((t) => {
        resetAnimations();
        const { host, el } = element(c.style);
        const animations = [el.animate(c.keyframes, c.options)];
        if (c.second) animations.push(el.animate(c.second.keyframes, c.second.options));
        for (const a of animations) {
          a.pause();
          if (c.playbackRate !== undefined) a.playbackRate = c.playbackRate;
          a.currentTime = t;
        }
        const v = valueOf(host, c.property);
        // Chrome's value with nothing animating is the element's own; this shim lays nothing over it then.
        return v === '' ? (c.style?.[c.property] ?? (c.property === 'opacity' ? '1' : '')) : v;
      });
      got.forEach((value, i) => {
        const a = numbers(c.property, value);
        const b = numbers(c.property, want[i]!);
        expect(a.length, `${c.name} at ${c.times[i]}: ${value} vs Chrome ${want[i]}`).toBe(b.length);
        // Colours to within one 8-bit step (Chrome stores legacy colours in 8 bits), the rest to 1e-3.
        a.forEach((x, k) => expect(Math.abs(x - b[k]!), `${c.name} at ${c.times[i]}: ${value} vs Chrome ${want[i]}`).toBeLessThan(/color|shadow/.test(c.property) ? 0.75 : 2e-3));
      });
    });
  }
});

describe('an important inline declaration', () => {
  it('beats the animated value (CSS Cascade 4, 6.1), and the animation applies again once it is not important', () => {
    now = 0;
    const { host, el } = element();
    el.style.setProperty('opacity', '0.5', 'important');
    el.style.setProperty('width', '100px');
    el.animate({ opacity: [0, 1], width: ['100px', '200px'] }, 1000);
    now = 500;
    tickAnimations();
    now = 750;
    tickAnimations();
    const animated = animatedStyleOf(host);
    // The important opacity is not animated; the width is.
    expect(animated?.has('opacity')).toBe(false);
    expect(animated?.get('width')).toBe('175px');
    // A value written without priority gives the animation back its say.
    el.style.setProperty('opacity', '0.5');
    expect(Number(valueOf(host, 'opacity'))).toBeCloseTo(0.75, 9);
  });

  it('does not put its priority into the value an implicit keyframe animates from', () => {
    now = 0;
    const { host, el } = element();
    el.style.setProperty('width', '100px', 'important');
    el.animate({ width: '300px' }, 1000);
    now = 500;
    tickAnimations();
    // Important: the animation does not show, and no value with "!important" leaks out of the animated style.
    expect(animatedStyleOf(host)?.get('width') ?? '').not.toContain('important');
    el.style.setProperty('width', '100px');
    expect(valueOf(host, 'width')).toBe('200px');
  });
});

describe('the timing model', () => {
  it('starts a played animation when it was played, ready at the next tick', async () => {
    now = 1000;
    const { host, el } = element();
    const a = el.animate({ opacity: [0, 1] }, 1000) as AnimationShim;
    expect(a.pending).toBe(true);
    expect(a.startTime).toBeNull();
    expect(a.currentTime).toBe(0);
    expect(valueOf(host, 'opacity')).toBe('0');
    now = 1250;
    tickAnimations();
    expect(a.pending).toBe(false);
    expect(a.startTime).toBe(1000);
    expect(a.currentTime).toBe(250);
    expect(Number(valueOf(host, 'opacity'))).toBeCloseTo(0.25, 9);
    await expect(a.ready).resolves.toBe(a);
  });

  it('finishes on the tick that passes its end: finished, onfinish, then nothing is laid over the style', async () => {
    const { host, el } = element();
    const a = el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 100 }) as AnimationShim;
    const seen: string[] = [];
    a.onfinish = (e) => seen.push(`onfinish ${e.currentTime}`);
    a.addEventListener('finish', () => seen.push('listener'));
    tickAnimations();
    now = 50;
    tickAnimations();
    expect(a.playState).toBe('running');
    now = 150;
    tickAnimations();
    expect(a.playState).toBe('finished');
    expect(seen).toEqual(['onfinish 100', 'listener']);
    await expect(a.finished).resolves.toBe(a);
    expect(animatedStyleOf(host)).toBeNull();
  });

  it('holds the end with fill forwards, and finish() jumps there', () => {
    const { host, el } = element();
    const a = el.animate({ opacity: [0, 0.5] }, { duration: 1000, fill: 'forwards' }) as AnimationShim;
    tickAnimations();
    a.finish();
    expect(a.currentTime).toBe(1000);
    expect(valueOf(host, 'opacity')).toBe('0.5');
    now = 5000;
    tickAnimations();
    expect(valueOf(host, 'opacity')).toBe('0.5');
    expect(el.getAnimations()).toEqual([a]);
  });

  it('pauses where it was asked to, and plays on from there', () => {
    const { el } = element();
    const a = el.animate({ opacity: [0, 1] }, 1000) as AnimationShim;
    tickAnimations();
    now = 300;
    a.pause();
    now = 400;
    tickAnimations();
    expect(a.playState).toBe('paused');
    expect(a.currentTime).toBe(300);
    now = 900;
    a.play();
    now = 1000;
    tickAnimations();
    expect(a.startTime).toBe(600);
    expect(a.currentTime).toBe(400);
  });

  it('cancels: finished rejects with AbortError, oncancel fires, the style is the element own', async () => {
    const { host, el } = element({ opacity: '0.3' });
    const a = el.animate({ opacity: [0, 1] }, 1000) as AnimationShim;
    const finished = a.finished;
    let cancelled = 0;
    a.oncancel = () => cancelled++;
    tickAnimations();
    a.cancel();
    await expect(finished).rejects.toMatchObject({ name: 'AbortError' });
    tickAnimations();
    expect(cancelled).toBe(1);
    expect(a.playState).toBe('idle');
    expect(animatedStyleOf(host)).toBeNull();
    expect(el.getAnimations()).toEqual([]);
  });

  it('follows a start time set by hand, as Motion sets it', () => {
    now = 2000;
    const { host, el } = element();
    const a = el.animate({ transform: ['translateX(0px)', 'translateX(100px)'] }, { duration: 1000, fill: 'both' }) as AnimationShim;
    a.startTime = 2500;
    expect(a.pending).toBe(false);
    expect(valueOf(host, 'transform')).toBe('translateX(0px)');
    now = 3000;
    expect(valueOf(host, 'transform')).toBe('translateX(50px)');
  });

  it('commits styles to the inline style', () => {
    const { el } = element();
    const a = el.animate({ opacity: [0, 1] }, 1000) as AnimationShim;
    a.currentTime = 250;
    a.commitStyles();
    a.cancel();
    expect(el.style.opacity).toBe('0.25');
  });

  it('builds an animation from a KeyframeEffect, and lists animations in the order they were made', () => {
    const { el } = element();
    const effect = new KeyframeEffectShim(el, { opacity: [1, 0] }, { duration: 500, easing: 'steps(2)' });
    const a = new AnimationShim(effect);
    const b = el.animate({ opacity: [0, 1] }, 1000) as AnimationShim;
    a.play();
    expect(el.getAnimations()).toEqual([a, b]);
    expect(effect.getComputedTiming()).toMatchObject({ duration: 500, activeDuration: 500, endTime: 500, progress: 0 });
    expect(effect.getKeyframes()).toMatchObject([{ offset: null, computedOffset: 0, opacity: '1' }, { offset: null, computedOffset: 1, opacity: '0' }]);
    expect(() => new KeyframeEffectShim(el, { opacity: [0, 1] }, { easing: 'bounce' })).toThrow(TypeError);
  });

  it('shows a sub-frame time without moving anything on', () => {
    const { host, el } = element();
    const a = el.animate({ opacity: [0, 1] }, 1000) as AnimationShim;
    tickAnimations();
    now = 100;
    tickAnimations();
    // A motion-blur sample: the clock is read, no tick.
    now = 116;
    expect(Number(valueOf(host, 'opacity'))).toBeCloseTo(0.116, 9);
    now = 100;
    expect(Number(valueOf(host, 'opacity'))).toBeCloseTo(0.1, 9);
    expect(a.playState).toBe('running');
  });
});

// A long render that animates on every update: what is finished and no longer shown must not pile up (the frame loop
// walks every animation it tracks each frame, and a style read interpolates each one stacked on the element).
describe('finished animations that no longer show', () => {
  /** A new animation on `el` every 100 ms for `count` updates, each done before the next begins. */
  const chain = (el: any, host: HostElement, count: number, options: Record<string, unknown>, each?: (i: number, made: AnimationShim) => void) => {
    const values: string[] = [];
    for (let i = 0; i < count; i++) {
      const made = el.animate({ opacity: [i % 2, 1 - (i % 2)], transform: [`translateX(${i}px)`, `translateX(${i + 1}px)`] }, { duration: 50, ...options }) as AnimationShim;
      each?.(i, made);
      for (const step of [25, 75, 100]) {
        now = i * 100 + step;
        tickAnimations();
        values.push(`${valueOf(host, 'opacity')}|${valueOf(host, 'transform')}`);
      }
    }
    return values;
  };

  it('removes a forwards-filling animation that a later one fully replaces', () => {
    const { host, el } = element();
    const made: AnimationShim[] = [];
    const removed: number[] = [];
    const values = chain(el, host, 300, { fill: 'forwards' }, (i, a) => {
      made.push(a);
      a.onremove = () => removed.push(i);
    });
    // The values are those of the stack with nothing removed: the animation on top, which replaces what is under it.
    for (let i = 0; i < 300; i++) {
      expect(values[i * 3]).toBe(`${i % 2 ? 0.5 : 0.5}|translateX(${i + 0.5}px)`);
      expect(values[i * 3 + 1]).toBe(`${1 - (i % 2)}|translateX(${i + 1}px)`);
      expect(values[i * 3 + 2]).toBe(values[i * 3 + 1]);
    }
    expect(el.getAnimations()).toEqual([made[299]]);
    expect(trackedAnimations()).toBe(1);
    expect(made[0]!.replaceState).toBe('removed');
    expect(made[298]!.replaceState).toBe('removed');
    expect(made[299]!.replaceState).toBe('active');
    expect(made[0]!.playState).toBe('finished');
    // Each is removed once, when the one after it has finished.
    expect(removed).toEqual(Array.from({ length: 299 }, (_, i) => i));
  });

  it('keeps one that still shows through: another property, an additive or partial animation above, one still running', () => {
    const { host, el } = element();
    const fill = { duration: 50, fill: 'forwards' as const };
    const under = el.animate({ opacity: [0, 0.25], transform: ['none', 'translateX(10px)'] }, fill) as AnimationShim;
    const opacityOnly = el.animate({ opacity: [0, 0.5] }, fill) as AnimationShim;
    const added = el.animate({ transform: ['translateX(0px)', 'translateX(5px)'] }, { ...fill, composite: 'add' }) as AnimationShim;
    const toOnly = el.animate([{ transform: 'translateX(1px)', offset: 0 }], fill) as AnimationShim;
    now = 100;
    tickAnimations();
    // `transform` of `under` is under an additive animation and one whose last keyframe is the value underneath.
    expect([under, opacityOnly, added, toOnly].map((a) => a.replaceState)).toEqual(['active', 'active', 'active', 'active']);
    expect(valueOf(host, 'transform')).toBe('translateX(10px) translateX(5px)');
    const running = el.animate({ opacity: [0, 1], transform: ['none', 'translateX(99px)'] }, { duration: 1000, fill: 'forwards' }) as AnimationShim;
    now = 200;
    tickAnimations();
    expect(under.replaceState).toBe('active');
    now = 1300;
    tickAnimations();
    expect([under, opacityOnly, added, toOnly, running].map((a) => a.replaceState)).toEqual(['removed', 'removed', 'removed', 'removed', 'active']);
    expect(valueOf(host, 'transform')).toBe('translateX(99px)');
    expect(trackedAnimations()).toBe(1);
  });

  it('a removed animation can still commit its styles, and comes back when persisted', () => {
    const { host, el } = element();
    const fill = { duration: 50, fill: 'forwards' as const };
    const a = el.animate({ opacity: [0, 0.25] }, fill) as AnimationShim;
    const kept = el.animate({ opacity: [0, 0.4] }, fill) as AnimationShim;
    kept.persist();
    const b = el.animate({ opacity: [0, 0.5] }, fill) as AnimationShim;
    now = 100;
    tickAnimations();
    expect([a.replaceState, kept.replaceState, b.replaceState]).toEqual(['removed', 'persisted', 'active']);
    expect(el.getAnimations()).toEqual([kept, b]);
    a.commitStyles();
    expect(el.style.opacity).toBe('0.25');
    a.persist();
    expect(a.replaceState).toBe('persisted');
    expect(el.getAnimations()).toEqual([a, kept, b]);
    b.cancel();
    kept.cancel();
    expect(valueOf(host, 'opacity')).toBe('0.25');
    now = 200;
    tickAnimations();
    expect(a.replaceState).toBe('persisted');
  });

  it('stops tracking a finished animation that does not fill, until it is used again', () => {
    const { host, el } = element();
    const made: AnimationShim[] = [];
    const finished: number[] = [];
    chain(el, host, 300, {}, (i, a) => {
      made.push(a);
      a.onfinish = () => finished.push(i);
    });
    expect(finished.length).toBe(300);
    expect(trackedAnimations()).toBe(0);
    expect(valueOf(host, 'opacity')).toBe('');
    // Each of the ways back in.
    made[0]!.play();
    made[1]!.effect!.updateTiming({ fill: 'forwards' });
    made[2]!.currentTime = 10;
    made[3]!.updatePlaybackRate(-1);
    made[4]!.reverse();
    expect(trackedAnimations()).toBe(5);
    expect(el.getAnimations()).toEqual(made.slice(0, 5));
    now += 25;
    tickAnimations();
    expect(made.slice(0, 5).map((a) => a.playState)).toEqual(['running', 'finished', 'running', 'running', 'running']);
    expect(valueOf(host, 'transform')).toBe('translateX(4.5px)');
  });

  // Studio scrubs back, and a render can start again: a frame must draw the same whatever frames came before it.
  describe('when the clock moves back', () => {
    /** A frame as the frame loop makes it: the clock moves, then the animations update. */
    const frame = (t: number) => {
      now = t;
      animationClockMoved();
      tickAnimations();
    };
    /** Two animations on one element: `first` (no fill) ends at 100 ms; `held` fills, and `over` replaces it at 300 ms. */
    const scene = () => {
      now = 0;
      const { host, el } = element();
      const first = el.animate({ transform: ['translateX(0px)', 'translateX(10px)'] }, { duration: 100 }) as AnimationShim;
      const held = el.animate({ opacity: [0, 0.25] }, { duration: 50, fill: 'forwards' }) as AnimationShim;
      const over = el.animate({ opacity: [0, 0.5] }, { delay: 250, duration: 50, fill: 'forwards' }) as AnimationShim;
      const removes: number[] = [];
      held.onremove = () => removes.push(now);
      return { host, el, first, held, over, removes };
    };
    const drawn = (host: HostElement) => `${valueOf(host, 'opacity')}|${valueOf(host, 'transform')}`;

    for (const t of [50, 200]) {
      it(`draws ${t} ms after a later frame as a fresh render of ${t} ms does`, () => {
        const fresh = scene();
        frame(0);
        frame(t);
        const expected = { drawn: drawn(fresh.host), held: fresh.held.replaceState, animations: fresh.el.getAnimations().length };
        resetAnimations();

        const later = scene();
        frame(0);
        frame(400);
        // Past both: `first` finished without filling and `held` was replaced, and neither is tracked.
        
        expect(trackedAnimations()).toBe(1);
        frame(t);
        expect({ drawn: drawn(later.host), held: later.held.replaceState, animations: later.el.getAnimations().length }).toEqual(expected);
      });
    }

    it('keeps dropped what motion-blur sub-frames centred on each frame reach back past, and draws them as a fresh render', () => {
      /** The frame at `k` (40 ms apart), then its sub-frames as motionTimes gives them for 4 samples and a shutter of 2 frames. */
      const blurred = (host: HostElement, k: number) => {
        frame(k * 40);
        const samples: string[] = [];
        for (let i = 0; i < 4; i++) {
          now = k * 40 + 2 * 40 * ((i + 0.5) / 4 - 0.5);
          animationClockMoved();
          samples.push(drawn(host));
        }
        return { samples, tracked: trackedAnimations() };
      };
      const run = scene();
      frame(0);
      const seen = Array.from({ length: 13 }, (_, k) => blurred(run.host, k));
      // From the frame after the last drop (300 ms, frame 8 at 320 ms), the dropped set stays dropped.
      for (const k of [9, 10, 11, 12]) expect(seen[k]!.tracked).toBe(1);
      expect(run.removes.length).toBe(1);
      for (const k of [1, 2, 3, 5, 8, 9, 12]) {
        resetAnimations();
        const fresh = scene();
        frame(0);
        expect(seen[k]!.samples).toEqual(blurred(fresh.host, k).samples);
      }
    });

    it('tracks again what was dropped for an earlier sub-frame, and tells of a removal once', () => {
      const { host, held, removes } = scene();
      frame(0);
      frame(400);
      expect(removes).toEqual([400]);
      // A motion-blur sub-frame moves the clock without an update.
      now = 50;
      animationClockMoved();
      expect(trackedAnimations()).toBe(3);
      frame(50);
      expect(held.replaceState).toBe('active');
      expect(drawn(host)).toBe('0.25|translateX(5px)');
      frame(500);
      expect(held.replaceState).toBe('removed');
      expect(drawn(host)).toBe('0.5|');
      expect(trackedAnimations()).toBe(1);
      expect(removes).toEqual([400]);
    });
  });

  it('removes a forwards-filling animation under one that holds its own keyframe at 1 (a to-only keyframe)', () => {
    const { host, el } = element();
    const made: AnimationShim[] = [];
    for (let i = 0; i < 20; i++) {
      made.push(el.animate({ transform: `translateX(${i}px)` }, { duration: 50, fill: 'forwards' }) as AnimationShim);
      now = i * 100 + 100;
      tickAnimations();
      expect(valueOf(host, 'transform')).toBe(`translateX(${i}px)`);
    }
    expect(made.slice(0, 19).every((a) => a.replaceState === 'removed')).toBe(true);
    expect(trackedAnimations()).toBe(1);
    // One that ends on its implied keyframe (reversed: the value underneath) hides nothing.
    const back = el.animate({ transform: 'translateX(99px)' }, { duration: 50, fill: 'forwards', direction: 'reverse' }) as AnimationShim;
    now += 100;
    tickAnimations();
    expect(made[19]!.replaceState).toBe('active');
    expect(back.replaceState).toBe('active');
    expect(valueOf(host, 'transform')).toBe('translateX(19px)');
  });
});
