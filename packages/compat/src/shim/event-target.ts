// The event target of the shim's own objects (`new Image()`, `XMLHttpRequest`, the document's and the window's
// listeners). Node's `EventTarget` rethrows a listener's error on the next tick, an uncaught exception that ends the
// process; a browser reports it and calls the next listener.

import { types } from 'node:util';

/** What a browser prints for an error no script caught. `console.error` makes it a page error of the frame (page-errors.ts). */
export function reportUncaught(error: unknown): void {
  console.error(`Uncaught ${types.isNativeError(error) ? `${error.name}: ${error.message}` : String(error)}`);
}

/** Calls a page's handler for an event the shim fires; one that throws is reported and the caller goes on. */
export function callHandler(handler: unknown, target: unknown, event: unknown): void {
  try {
    if (typeof handler === 'function') handler.call(target, event);
    else if (typeof handler === 'object' && handler !== null) (handler as { handleEvent(event: unknown): void }).handleEvent(event);
  } catch (error) {
    reportUncaught(error);
  }
}

/** Each listener's catching form, the one Node is given, so `removeEventListener` finds it again. */
const guards = new WeakMap<object, EventListener>();

function guardOf(listener: EventListenerOrEventListenerObject): EventListenerOrEventListenerObject {
  if (typeof listener !== 'function' && typeof listener !== 'object') return listener;
  let guard = guards.get(listener);
  if (guard === undefined) {
    guard = function (this: unknown, event: Event): void {
      callHandler(listener, this, event);
    };
    guards.set(listener, guard);
  }
  return guard;
}

/** A browser ignores a null listener (feature tests pass one); Node's EventTarget prints a warning for it. */
export class BrowserEventTarget extends EventTarget {
  override addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: AddEventListenerOptions | boolean): void {
    if (listener === null || listener === undefined) return;
    super.addEventListener(type, guardOf(listener), options);
  }
  override removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: EventListenerOptions | boolean): void {
    if (listener === null || listener === undefined) return;
    super.removeEventListener(type, guardOf(listener), options);
  }
}
