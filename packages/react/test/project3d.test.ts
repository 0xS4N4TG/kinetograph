import { describe, expect, it } from 'vitest';
import { project3D, type Project3DCamera } from '../src/index.js';

// The cameras of the `view_projection` tests in crates/core/src/scene3d/draw.rs: the eye at z = 5 looking at the
// origin, the near plane at z = 4 and the far plane at z = -6.
const perspective: Project3DCamera = { fov: 90, near: 1, far: 11, position: [0, 0, 5], target: [0, 0, 0] };
const orthographic: Project3DCamera = { type: 'orthographic', height: 4, near: 1, far: 11, position: [0, 0, 5] };
const square = { width: 200, height: 200 };

describe('project3D', () => {
  it('puts the target in the middle of the box', () => {
    const p = project3D([0, 0.5, 0], { fov: 40, position: [3, 2, 8], target: [0, 0.5, 0] }, { width: 960, height: 540 });
    expect(p.x).toBeCloseTo(480, 9);
    expect(p.y).toBeCloseTo(270, 9);
    expect(p.visible).toBe(true);
  });

  it('maps a perspective frustum to the box, y down', () => {
    // fov 90: at the target's distance (5) the box shows 5 up and 5 down, and 10 to each side at aspect 2.
    const top = project3D([0, 5, 0], perspective, square);
    expect(top.x).toBeCloseTo(100, 9);
    expect(top.y).toBeCloseTo(0, 9);
    const bottom = project3D([0, -5, 0], perspective, square);
    expect(bottom.y).toBeCloseTo(200, 9);
    const right = project3D([10, 0, 0], perspective, { width: 400, height: 200 });
    expect(right.x).toBeCloseTo(400, 9);
    expect(right.y).toBeCloseTo(100, 9);
    // Twice as far, half as far from the middle.
    expect(project3D([0, 5, -5], perspective, square).y).toBeCloseTo(50, 9);
  });

  it('gives depth 0 on the near plane and 1 on the far plane', () => {
    expect(project3D([0, 0, 4], perspective, square).depth).toBeCloseTo(0, 12);
    expect(project3D([0, 0, -6], perspective, square).depth).toBeCloseTo(1, 12);
    expect(project3D([0, 0, 4], orthographic, square).depth).toBeCloseTo(0, 12);
    expect(project3D([0, 0, -6], orthographic, square).depth).toBeCloseTo(1, 12);
    expect(project3D([0, 0, -1], orthographic, square).depth).toBeCloseTo(0.5, 12);
  });

  it('does not shrink with distance under an orthographic camera', () => {
    // height 4: one world unit is a quarter of the box.
    for (const z of [3, -3]) {
      const p = project3D([1, 1, z], orthographic, square);
      expect(p.x).toBeCloseTo(150, 9);
      expect(p.y).toBeCloseTo(50, 9);
    }
    // The width shown follows the box's aspect.
    expect(project3D([4, 0, 0], orthographic, { width: 400, height: 200 }).x).toBeCloseTo(400, 9);
  });

  it('follows the camera position, target and up', () => {
    // From +x looking at the origin, world -z is on the right; with +x as up from above, world +x is at the top.
    const side = project3D([0, 0, -1], { position: [5, 0, 0], fov: 90 }, square);
    expect(side.x).toBeCloseTo(120, 9);
    expect(side.y).toBeCloseTo(100, 9);
    const above = project3D([1, 0, 0], { position: [0, 5, 0], up: [1, 0, 0], fov: 90 }, square);
    expect(above.x).toBeCloseTo(100, 9);
    expect(above.y).toBeCloseTo(80, 9);
    // The length of `up` does not matter.
    expect(project3D([1, 0, 0], { position: [0, 5, 0], up: [3, 0, 0], fov: 90 }, square)).toEqual(above);
  });

  it("uses <Camera3D>'s defaults", () => {
    const explicit: Project3DCamera = { type: 'perspective', fov: 45, near: 0.1, far: 100, position: [0, 0, 5], target: [0, 0, 0], up: [0, 1, 0] };
    const point = [0.7, -0.4, 1.2] as const;
    expect(project3D(point, undefined, square)).toEqual(project3D(point, explicit, square));
    expect(project3D(point, {}, square)).toEqual(project3D(point, explicit, square));
    expect(project3D(point, { type: 'orthographic' }, square)).toEqual(project3D(point, { ...explicit, type: 'orthographic', height: 4 }, square));
  });

  it('says whether the camera draws the point', () => {
    expect(project3D([0, 0, 0], perspective, square).visible).toBe(true);
    // Outside the box.
    expect(project3D([6, 0, 0], perspective, square).visible).toBe(false);
    expect(project3D([0, -6, 0], perspective, square).visible).toBe(false);
    // Nearer than the near plane, farther than the far plane, behind the camera.
    expect(project3D([0, 0, 4.5], perspective, square).visible).toBe(false);
    expect(project3D([0, 0, -7], perspective, square).visible).toBe(false);
    expect(project3D([0, 0, 9], perspective, square).visible).toBe(false);
    expect(project3D([0, 0, 9], orthographic, square).visible).toBe(false);
    expect(project3D([3, 0, 0], orthographic, square).visible).toBe(false);
  });

  it('refuses a camera the engine refuses, and a keyframed value', () => {
    expect(() => project3D([0, 0, 0], { position: [1, 2, 3], target: [1, 2, 3] }, square)).toThrow(/same point/);
    expect(() => project3D([0, 0, 0], { position: [0, 5, 0] }, square)).toThrow(/along its up vector/);
    const keyframed = { fov: [{ frame: 0, value: 30 }, { frame: 30, value: 60 }] } as unknown as Project3DCamera;
    expect(() => project3D([0, 0, 0], keyframed, square)).toThrow(/camera\.fov must be a finite number/);
    expect(() => project3D([0, 0, 0], { position: [0, 0] as unknown as [number, number, number] }, square)).toThrow(/camera\.position must be 3 finite numbers/);
  });
});
