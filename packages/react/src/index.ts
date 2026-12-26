// @kinetographdev/react: the react-reconciler host config that emits scene
// JSON (`createSceneRoot`), the native elements (packages/cli/skills/kinetograph-markup/references/AUTHORING.md §6) and
// the timeline context every component reads time from.

export { TimelineContext, useTimeline } from './timeline.js';
export type { TimelineState, VideoConfig } from './timeline.js';

export { createSceneRoot, emitLayerOf } from './root.js';
export type { EmittedLayer } from './root.js';
export { ABSOLUTE_FILL_STYLE, finishIslands } from './emit.js';
export type { RenderedTree, SceneRoot } from './root.js';
export type { LayerNames } from './emit.js';
export { JSX_SOURCES_KEY } from './origin.js';
export { layerLabel, sequenceLabel, snippet } from './labels.js';

export * from './elements.js';
export { project3D } from './project3d.js';
export type { Project3DCamera, Projected3D } from './project3d.js';
