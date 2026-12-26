// `project3D` (issue #193) against the real addon: unlit balls are drawn at world points, and the middle of each ball's
// pixels has to be where `project3D` says the point is. Needs the built addon and a GPU; skipped without the addon.

import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { createSceneRoot } from '@kinetographdev/react';
import { Camera3D, Mesh, project3D, Scene3D, type Project3DCamera } from '../src/index.js';

let addon: any = null;
try {
  addon = createRequire(import.meta.url)('@kinetographdev/native');
} catch {
  addon = null;
}
// GPU renders run on the M4 only: CI machines have no GPU, and a software 3D render can stall past any timeout.
const real = addon?.Renderer && !process.env.CI ? it : it.skip;

const WIDTH = 240;
const HEIGHT = 120;
const BALLS = [
  { color: '#ff0000', channel: 0, point: [-1.5, 0.6, 0.5] },
  { color: '#00ff00', channel: 1, point: [1.2, -0.7, -1] },
  { color: '#0000ff', channel: 2, point: [0.3, 0.9, 1.5] },
] as const;

/** The middle of the pixels each ball covers, seen by `camera` in a WIDTH x HEIGHT `<Scene3D>`. */
function middles(camera: Project3DCamera): { x: number; y: number }[] {
  const root = createSceneRoot();
  let layers;
  try {
    layers = root.render(
      <Scene3D width={WIDTH} height={HEIGHT} msaa={1}>
        <Camera3D {...camera} />
        {BALLS.map((b) => (
          <Mesh key={b.color} geometry={{ kind: 'sphere', radius: 0.12 }} position={[...b.point]} material={{ color: b.color, unlit: true }} />
        ))}
      </Scene3D>,
    ).layers;
  } finally {
    root.unmount();
  }
  const scene = JSON.stringify({ width: WIDTH, height: HEIGHT, fps: 30, durationInFrames: 1, background: '#000000', layers });
  const { data } = new addon.Renderer().rgba(scene, 0);
  return BALLS.map((b) => {
    let sumX = 0;
    let sumY = 0;
    let count = 0;
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        if (data[(y * WIDTH + x) * 4 + b.channel] > 127) {
          sumX += x + 0.5;
          sumY += y + 0.5;
          count++;
        }
      }
    }
    expect(count).toBeGreaterThan(8);
    return { x: sumX / count, y: sumY / count };
  });
}

function expectPinned(camera: Project3DCamera) {
  const drawn = middles(camera);
  BALLS.forEach((b, i) => {
    const p = project3D(b.point, camera, { width: WIDTH, height: HEIGHT });
    expect(p.visible).toBe(true);
    expect(Math.abs(p.x - drawn[i]!.x)).toBeLessThan(1);
    expect(Math.abs(p.y - drawn[i]!.y)).toBeLessThan(1);
  });
}

describe('project3D on the engine', () => {
  real('lands on what a perspective camera draws', () => {
    expectPinned({ fov: 50, position: [2, 1.5, 7], target: [0.2, 0.1, 0] });
    expectPinned({ fov: 35, position: [-6, 3, 4], target: [0, 0, 0], up: [0.2, 1, 0] });
  }, 60_000);

  real('lands on what an orthographic camera draws', () => {
    expectPinned({ type: 'orthographic', height: 5, position: [3, 2, 6], target: [0, 0.2, 0] });
  }, 60_000);

  real("lands on what <Camera3D>'s defaults draw", () => {
    expectPinned({});
  }, 60_000);
});
