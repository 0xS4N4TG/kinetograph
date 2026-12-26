// `project3D`: where a point of a `<Scene3D>` lands in its layer box, for pinning 2D layers to 3D points. It builds
// the view and projection matrices `view_projection` builds in crates/core/src/scene3d/draw.rs, from the defaults
// `<Camera3D>` has (SCENE.md, "scene3d", "camera"), so a label follows what the engine draws.

/** A `<Camera3D>`'s props at one frame: plain numbers, with the defaults `<Camera3D>` has. It can be spread into `<Camera3D>`. */
export interface Project3DCamera {
  /** Default `perspective`. */
  type?: 'perspective' | 'orthographic';
  /** Perspective: vertical field of view in degrees, default 45. */
  fov?: number;
  /** Orthographic: the world height shown, default 4. */
  height?: number;
  /** Default 0.1. */
  near?: number;
  /** Default 100. */
  far?: number;
  /** Default `[0, 0, 5]`. */
  position?: [number, number, number];
  /** Default `[0, 0, 0]`. */
  target?: [number, number, number];
  /** Default `[0, 1, 0]`. */
  up?: [number, number, number];
}

export interface Projected3D {
  /** Layer pixels from the left edge of the `<Scene3D>`'s box. */
  x: number;
  /** Layer pixels from the top edge of the `<Scene3D>`'s box. */
  y: number;
  /** 0 on the camera's near plane, 1 on its far plane: what the engine's depth test compares. */
  depth: number;
  /** The point is inside what the camera draws: in the box, and between the near and the far plane. */
  visible: boolean;
}

type V3 = readonly [number, number, number];

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const length = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
const unit = (a: V3): V3 => {
  const l = length(a);
  return [a[0] / l, a[1] / l, a[2] / l];
};

function numbers(name: string, value: unknown, count: number): void {
  const list = count === 1 ? [value] : value;
  if (!Array.isArray(list) || list.length !== count || !list.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    const want = count === 1 ? 'a finite number' : `${count} finite numbers`;
    throw new Error(`project3D: ${name} must be ${want}; give a keyframed value the number it has at this frame`);
  }
}

/**
 * Where `point`, in the world space of a `<Scene3D>`, is drawn: `x` and `y` in layer pixels from the top left of the
 * scene's box, which is `size.width` by `size.height`. `camera` takes the props of the scene's `<Camera3D>` as plain
 * numbers; a keyframed prop has to be given as its value at the frame.
 *
 * `x` and `y` are in the box's own space: a `<Scene3D>` that is moved, scaled or turned moves its points with it.
 * For a point at or behind a perspective camera `visible` is false and `x` and `y` say nothing.
 */
export function project3D(
  point: readonly [number, number, number],
  camera: Project3DCamera | undefined,
  size: { width: number; height: number },
): Projected3D {
  const c = camera ?? {};
  const orthographic = c.type === 'orthographic';
  const lens = orthographic ? (c.height ?? 4) : (c.fov ?? 45);
  const near = c.near ?? 0.1;
  const far = c.far ?? 100;
  const position: V3 = c.position ?? [0, 0, 5];
  const target: V3 = c.target ?? [0, 0, 0];
  const upProp: V3 = c.up ?? [0, 1, 0];
  numbers('point', point, 3);
  numbers(orthographic ? 'camera.height' : 'camera.fov', lens, 1);
  numbers('camera.near', near, 1);
  numbers('camera.far', far, 1);
  numbers('camera.position', position, 3);
  numbers('camera.target', target, 3);
  numbers('camera.up', upProp, 3);
  numbers('size.width', size.width, 1);
  numbers('size.height', size.height, 1);

  // The checks the engine makes when it resolves the camera.
  const toTarget = sub(target, position);
  if (length(toTarget) < 1e-9) throw new Error('project3D: camera position and target are the same point');
  if (length(upProp) === 0) throw new Error('project3D: camera.up has no length');
  const forward = unit(toTarget);
  const upUnit = unit(upProp);
  if (length(cross(forward, upUnit)) < 1e-6) {
    throw new Error('project3D: the camera looks along its up vector; give it another up');
  }

  // View space: x to the right, y up, the camera looks down -z.
  const side = unit(cross(forward, upUnit));
  const up = cross(side, forward);
  const fromEye = sub(point, position);
  const vx = dot(side, fromEye);
  const vy = dot(up, fromEye);
  const distance = dot(forward, fromEye);

  // Clip space as wgpu's: x and y in -w..w with y up, z in 0..w.
  const aspect = size.width / size.height;
  let ndcX: number;
  let ndcY: number;
  let depth: number;
  let inFront = true;
  if (orthographic) {
    ndcX = vx / ((lens / 2) * aspect);
    ndcY = vy / (lens / 2);
    depth = (distance - near) / (far - near);
  } else {
    const f = 1 / Math.tan((lens * Math.PI) / 360);
    ndcX = ((f / aspect) * vx) / distance;
    ndcY = (f * vy) / distance;
    depth = (far * (distance - near)) / ((far - near) * distance);
    inFront = distance > 0;
  }
  return {
    x: ((ndcX + 1) / 2) * size.width,
    y: ((1 - ndcY) / 2) * size.height,
    depth,
    visible: inFront && Math.abs(ndcX) <= 1 && Math.abs(ndcY) <= 1 && depth >= 0 && depth <= 1,
  };
}
