// `@kinetographdev/compat/shim`: the DOM a React ref and a project's browser globals see in compat mode (packages/cli/skills/kinetograph-markup/references/ENGINE.md
// §1 "Readback", §10). The reconciler implements `Readback`; core installs the globals.

export { gestureListenerElements, setMediaHost, DOMRectShim, DomElement, DomText, domElementFor, domNodeFor, hostOf, isDomElementShim, computedStyleOf, selectorContextOf, affineOf } from './element.js';
export type { CSSStyleDeclarationShim, MediaHost } from './element.js';
export type { BoxInfo, HostElement, Overlay, Readback, Rect } from './host.js';
export { overlayOf, propsWithOverlay, rawParentOf, setRawParent, effectiveParentOf, headHost, bodyHost, setPageDocument, pageDocument } from './host.js';
export { recordMutation, isRecordingMutations, setMutationSink, insertChild, removeChild } from './tree.js';
export type { HostMutation } from './tree.js';
export { withCurrentScript } from './document.js';
export { RangeShim } from './range.js';
export { probeOnDraw, takeProbe } from './probes.js';
export type { LayoutProbe, ProbeAnswer } from './probes.js';
export {
  deliverObservations,
  hasObservers,
  MAX_OBSERVER_DEPTH,
  registerReadbackRoot,
  unregisterReadbackRoot,
  resetObservers,
  ResizeObserverShim,
  IntersectionObserverShim,
  MutationObserverShim,
} from './observers.js';
export { mediaPending, resetMedia, setMediaClock, takeMediaIssues, tickMedia } from './media.js';
export { deliverMediaEvents } from './media-events.js';
export { installDomGlobals, setWebViewport, evaluateMedia, realFetch, remoteMessage, projectFileOf, setRemoteFiles, setRefusedFetchHandler, whenFetchesSettle, trackPending, trackReadback, pendingReadbacks, pendingImageLoads, pendingFetches, takeLoadFailures, loadsSettled } from './web.js';
export { setWorkerHold, setWorkerModuleLoader, setWorkerRealm, messagesInFlight, whenWorkersIdle, resetWorkers, workersStarted, cloneMessage, WorkerShim, MessageChannelShim, MessagePortShim } from './worker.js';
export { DEFAULT_SECRET_PARAMS, INDEX_FILE, finishNetRecord, isSecretParam, looksLikeCredential, netFetch, netKey, setNetFrame, setNetStore, type NetConfig } from './net-store.js';
export { setPathMeasure } from './geometry.js';
export { animationClockMoved, animationsPending, resetAnimations, setAnimationClock, tickAnimations } from './animations.js';
export { canvasEnvironment, LayerPicturesNotReady, setLayerPictures, type LayerPictures, rasterizeCanvas, canvasCommandsOf, withCanvasCommands, resetCanvasStates, takeGlReports, glDependsOnHistory, glHoldsTargets, snapshotGlStates, setCanvasFonts, CanvasSurface } from './canvas.js';
export { dawnDirectory, dawnPlatform, loadDawnBinary } from './dawn-binary.js';
export { createDawnScope, dawnAdapter, dawnDependsOnHistory, dawnRequested, describeDawn, dawnInUse, duringAnimationFrames, enterDawnScope, flushDawnCanvases, keepDawnSoftware, noteDawnRewind, releaseDawn, setDawnClock, setDawnLoader, setDawnStarter, takeDawnReports, type DawnAdapter, type DawnScope, type DawnStatus } from './webgpu-dawn.js';
export type { PathMeasure } from './geometry.js';
export { imageSizeOfBytes } from './image-size.js';
export { matches, queryAll, parseSelectorList } from './selector.js';
export { armPageInput, dispatchPageInput, parsePageInput, pageInputCount, pageInputDue, setPageInput, type PageInputEvent } from './input.js';
