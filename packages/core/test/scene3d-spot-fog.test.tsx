// `<Scene3D fog>` and `<SpotLight>` (issue #197) through the real addon: the emitted layer loads, fog turns a far box
// toward the fog colour and leaves a near one, and a spot light lights the middle of a wall and not outside its cone.
// Needs the built addon and a GPU; skipped without the addon.

import { createRequire } from 'node:module';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { createSceneRoot } from '@kinetographdev/react';
import { Camera3D, Mesh, Scene3D, SpotLight } from '../src/index.js';

let addon: any = null;
try {
  addon = createRequire(import.meta.url)('@kinetographdev/native');
} catch {
  addon = null;
}
// GPU renders run on the M4 only: CI machines have no GPU, and a software 3D render can stall past any timeout.
const real = addon?.Renderer && !process.env.CI ? it : it.skip;

const SIZE = 100;

/** The RGBA of `node`, a `<Scene3D>` of SIZE x SIZE, at frame 0. */
function draw(node: ReactNode): (x: number, y: number) => number[] {
  const root = createSceneRoot();
  let layers;
  try {
    layers = root.render(node).layers;
  } finally {
    root.unmount();
  }
  const scene = JSON.stringify({ width: SIZE, height: SIZE, fps: 30, durationInFrames: 1, background: '#000000', layers });
  const { data } = new addon.Renderer().rgba(scene, 0);
  return (x, y) => [...data.subarray((y * SIZE + x) * 4, (y * SIZE + x) * 4 + 3)];
}

describe('<Scene3D> fog and <SpotLight> on the engine', () => {
  real('fog covers a far box and barely touches a near one', () => {
    // Two unlit red boxes seen head on: the near one 3 from the camera on the left, the far one 16 away on the right.
    const boxes = (fog?: { color: string; near: number; far: number }) =>
      draw(
        <Scene3D width={SIZE} height={SIZE} msaa={1} {...(fog ? { fog } : {})}>
          <Camera3D position={[0, 0, 6]} target={[0, 0, 0]} fov={60} />
          <Mesh geometry={{ kind: 'box', width: 1, height: 1, depth: 1 }} position={[-1, 0, 3]} material={{ color: '#ff0000', unlit: true }} />
          <Mesh geometry={{ kind: 'box', width: 4, height: 4, depth: 1 }} position={[5, 0, -10]} material={{ color: '#ff0000', unlit: true }} />
        </Scene3D>,
      );
    const clear = boxes();
    const fogged = boxes({ color: '#ffffff', near: 2, far: 12 });
    const near = [22, 50] as const;
    const far = [80, 50] as const;
    expect(clear(...near)).toEqual([255, 0, 0]);
    expect(clear(...far)).toEqual([255, 0, 0]);
    expect(fogged(...near)[1]).toBeLessThan(120);
    expect(fogged(...far)).toEqual([255, 255, 255]);
  }, 60_000);

  real('a spot light lights inside its cone only', () => {
    // A white wall at z = 0 lit only by a narrow spot from the camera's place, pointing at its middle.
    const at = draw(
      <Scene3D width={SIZE} height={SIZE} msaa={1}>
        <Camera3D position={[0, 0, 5]} target={[0, 0, 0]} fov={60} />
        <SpotLight position={[0, 0, 5]} direction={[0, 0, -1]} angle={10} penumbra={0.1} intensity={25} />
        <Mesh geometry={{ kind: 'plane', width: 10, height: 10 }} material={{ color: '#ffffff', roughness: 1 }} />
      </Scene3D>,
    );
    expect(at(50, 50)[0]).toBeGreaterThan(100);
    expect(at(10, 50)).toEqual([0, 0, 0]);
    expect(at(50, 90)).toEqual([0, 0, 0]);
  }, 60_000);
});
