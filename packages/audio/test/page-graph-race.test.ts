// node-web-audio-api registers an OfflineAudioContext `suspend` on a worker thread, so under load `startRendering` can
// take the renderer first and the suspend is refused with InvalidStateError. Here a context refuses every suspend, as
// such a render does, and `renderAudio` makes the render again on a fresh context.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageAudioOp } from '@kinetographdev/scene';
import { renderAudio } from '../src/index.js';
import { peakBetween } from './helpers.js';

/** How many of the next contexts refuse their suspends, and how many contexts were made. */
const race = { refusing: 0, made: 0 };

vi.mock('node-web-audio-api', async (importOriginal) => {
  const real = await importOriginal<typeof import('node-web-audio-api')>();
  class OfflineAudioContext extends real.OfflineAudioContext {
    readonly #refuse: boolean;
    constructor(...args: ConstructorParameters<typeof real.OfflineAudioContext>) {
      super(...args);
      race.made++;
      this.#refuse = race.refusing > 0;
      if (this.#refuse) race.refusing--;
    }
    override suspend(time: number): Promise<void> {
      if (!this.#refuse) return super.suspend(time);
      return new Promise((_, reject) =>
        setImmediate(() => reject(new DOMException('cannot suspend when rendering has already started', 'InvalidStateError'))),
      );
    }
    // The other contexts' real suspends get time to be registered, so the race itself does not add tries here.
    override async startRendering() {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return super.startRendering();
    }
  }
  return { ...real, OfflineAudioContext };
});

const RATE = 48000;

/** The page-graph test's calls: a 997 Hz tone from 1 s, silenced at 2 s. */
const calls: PageAudioOp[] = [
  { seq: 0, t: 1, op: 'new', id: 'n1', kind: 'oscillator' },
  { seq: 1, t: 1, op: 'param', id: 'n1', name: 'frequency', method: 'setValueAtTime', args: [997, 1] },
  { seq: 2, t: 1, op: 'new', id: 'n2', kind: 'gain' },
  { seq: 3, t: 1, op: 'connect', id: 'n1', to: 'n2' },
  { seq: 4, t: 1, op: 'connect', id: 'n2', to: 'dest' },
  { seq: 5, t: 1, op: 'call', id: 'n1', method: 'start', args: [1] },
  { seq: 6, t: 2, op: 'param', id: 'n2', name: 'gain', method: 'setValueAtTime', args: [0, 2] },
];

afterEach(() => {
  race.refusing = 0;
  race.made = 0;
});

describe('renderAudio when the render starts before a page-audio suspend is registered', () => {
  it('renders again on a fresh context, and the calls are made', async () => {
    race.refusing = 1;
    const pcm = await renderAudio({ fps: 30, first: 0, last: 89, clips: [], pageAudio: calls });
    expect(race.made).toBeGreaterThanOrEqual(2);
    expect(peakBetween(pcm.channels[0]!, RATE, 1.05, 1.95)).toBeGreaterThan(0.9);
    expect(peakBetween(pcm.channels[0]!, RATE, 2.05, 2.95)).toBe(0);
  });

  it('gives up after three tries and says why', async () => {
    race.refusing = Infinity;
    await expect(renderAudio({ fps: 30, first: 0, last: 89, clips: [], pageAudio: calls })).rejects.toThrow(
      /page audio could not be scheduled in 3 tries.*InvalidStateError/,
    );
    expect(race.made).toBe(3);
  });
});
