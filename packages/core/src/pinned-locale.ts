// The time zone and the default locale of page code, pinned so a frame does not depend on the machine: UTC and en-US
// (what the shim's `navigator.language` says). `new Date().getFullYear()`, `toLocaleTimeString()` and
// `(1234.5).toLocaleString()` then give the same text on a laptop and on a CI box. A page that names a locale or a
// `timeZone` itself still gets the one it names.

export const PINNED_LOCALE = 'en-US';
export const PINNED_TIME_ZONE = 'UTC';

/**
 * Sets the process's time zone to UTC. It works on the main thread only, and a worker thread takes the zone the process
 * has when the thread starts (an assignment inside the worker changes nothing; a zone changed after it started leaves
 * its dates in the old one), so whatever starts render threads calls this first.
 */
export function pinTimeZone(): void {
  if (typeof process === 'undefined' || process.env === undefined) return;
  machineZone ??= { value: process.env.TZ };
  if (process.env.TZ !== PINNED_TIME_ZONE) process.env.TZ = PINNED_TIME_ZONE;
}

/** The machine's `TZ` (undefined when it had none) as it was before `pinTimeZone`; null while the zone is not pinned. */
let machineZone: { value: string | undefined } | null = null;

/** Puts back the `TZ` that `pinTimeZone` replaced. */
export function unpinTimeZone(): void {
  if (machineZone === null) return;
  if (machineZone.value === undefined) delete process.env.TZ;
  else process.env.TZ = machineZone.value;
  machineZone = null;
}

/** `env` with the machine's own `TZ`, for a child process (ffmpeg, a coding agent), which is not page code. */
export function machineEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (machineZone === null) return env;
  const out = { ...env };
  if (machineZone.value === undefined) delete out.TZ;
  else out.TZ = machineZone.value;
  return out;
}

/** The `Intl` constructors whose first argument is the locale list. */
const INTL = ['Collator', 'DateTimeFormat', 'DisplayNames', 'DurationFormat', 'ListFormat', 'NumberFormat', 'PluralRules', 'RelativeTimeFormat', 'Segmenter'];

/** The methods of `realm` that take a locale list, and which argument it is. */
function localeMethods(realm: typeof globalThis): [prototype: object, name: string, index: number][] {
  return [
    [realm.Date.prototype, 'toLocaleString', 0],
    [realm.Date.prototype, 'toLocaleDateString', 0],
    [realm.Date.prototype, 'toLocaleTimeString', 0],
    [realm.Number.prototype, 'toLocaleString', 0],
    [realm.BigInt.prototype, 'toLocaleString', 0],
    [realm.String.prototype, 'localeCompare', 1],
    [realm.String.prototype, 'toLocaleUpperCase', 0],
    [realm.String.prototype, 'toLocaleLowerCase', 0],
  ];
}

/** `Date.prototype.toString` and `toTimeString` end in the zone's name in the host's language, "(Koordinierte Weltzeit)". */
const ZONE_NAMED = ['toString', 'toTimeString'];

let restore: (() => void)[] | null = null;

function replace(undo: (() => void)[], owner: object, name: string, make: (real: (...args: unknown[]) => unknown) => unknown): void {
  const descriptor = Object.getOwnPropertyDescriptor(owner, name);
  if (descriptor === undefined || typeof descriptor.value !== 'function') return;
  Object.defineProperty(owner, name, { ...descriptor, value: make(descriptor.value as (...args: unknown[]) => unknown) });
  undo.push(() => Object.defineProperty(owner, name, descriptor));
}

/** `args` with en-US for a locale left out or given as `[]`, both of which mean the host's default. */
function withLocale(args: unknown[], index: number): unknown[] {
  const out = [...args];
  while (out.length <= index) out.push(undefined);
  const locale = out[index];
  if (locale === undefined || (Array.isArray(locale) && locale.length === 0)) out[index] = PINNED_LOCALE;
  return out;
}

/** Makes en-US the locale of every `Intl` object and `toLocale*` call of `realm` that names none. */
function pinLocale(realm: typeof globalThis, undo: (() => void)[]): void {
  for (const name of INTL) {
    replace(undo, realm.Intl, name, (real) => {
      const pinned: unknown = new Proxy(real, {
        construct: (target, args, newTarget) => Reflect.construct(target, withLocale(args, 0), newTarget === pinned ? target : newTarget) as object,
        apply: (target, self, args) => Reflect.apply(target, self, withLocale(args, 0)),
      });
      return pinned;
    });
  }
  for (const [prototype, name, index] of localeMethods(realm)) {
    replace(undo, prototype, name, (real) => ({
      [name](this: unknown, ...args: unknown[]) {
        return real.apply(this, withLocale(args, index));
      },
    })[name]);
  }
  if (new realm.Intl.DateTimeFormat().resolvedOptions().timeZone !== PINNED_TIME_ZONE) return;
  for (const name of ZONE_NAMED) {
    replace(undo, realm.Date.prototype, name, (real) => ({
      [name](this: unknown) {
        return (real.call(this) as string).replace(/\(.*\)$/, '(Coordinated Universal Time)');
      },
    })[name]);
  }
}

/** Makes en-US the default locale of this realm (`pinLocale`). Calling it again does nothing. */
export function installPinnedLocale(): void {
  if (restore !== null) return;
  restore = [];
  pinLocale(globalThis, restore);
}

/** Makes en-US the default locale of another realm, a page worker's `vm` context, for as long as that realm lives. */
export function pinLocaleIn(realm: object): void {
  pinLocale(realm as typeof globalThis, []);
}

/** Puts the real `Intl` constructors and methods back (for tests). */
export function uninstallPinnedLocale(): void {
  for (const undo of restore ?? []) undo();
  restore = null;
}
