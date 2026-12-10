import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build, context, type BuildOptions, type Message, type Plugin } from 'esbuild';
import { familyFromModuleName } from '@kinetographdev/core/google-fonts';
import { Watched, cachedBundle, recipeOf, recordBundle } from './bundle-cache.js';
import { cssPlugin } from './css.js';
import { CliError } from './errors.js';
import { HYPERFRAMES_PREFIX, forgetHyperframes, hyperframesPlugin, isHyperframesEntry, prepareHyperframes, resolveEntry } from './hyperframes/entry.js';

/** The package directory of the CLI: the bundle's `@kinetographdev/*` imports resolve from here, so one copy of each. */
const CLI_DIR = fileURLToPath(new URL('..', import.meta.url));

/** The `@remotion/<pkg>` packages that have a `@kinetographdev/core/<pkg>` subpath (packages/cli/skills/kinetograph-markup/references/AUTHORING.md §7.5). */
const REMOTION_PACKAGES = new Set([
  'transitions',
  'motion-blur',
  'noise',
  'paths',
  'shapes',
  'layout-utils',
  'animation-utils',
  'captions',
  'google-fonts',
  'fonts',
  'lottie',
  'gif',
  'media-utils',
  'media',
  'light-leaks',
  'starburst',
  'sfx',
  'zod-types',
  'timeline-utils',
  'media-parser',
  'webcodecs',
  'canvas',
  'rive',
  'skia',
  'three',
]);

/**
 * `@remotion/*` packages the project's own install runs as it is. `@remotion/effects` is Remotion's own code (its
 * shaders, its draw calls), written against `createEffect` of `remotion`, which is the core's: nothing of it ships here.
 */
const INSTALLED_REMOTION_PACKAGES = new Set(['effects']);

export type Resolution =
  | { kind: 'path'; target: string }
  | { kind: 'font'; family: string }
  | { kind: 'unsupported'; message: string };

/**
 * `DMSans` → `DM Sans`, `NotoSansJP` → `Noto Sans JP`, `JetBrainsMono` → `JetBrains Mono`: the family name of a Google
 * Fonts module. The core's function, so its list of names the splitting rule gets wrong is shared.
 */
export const familyFromModule = familyFromModuleName;

/**
 * Where an import of a project goes, or null if the bundle resolves it as usual. `remotion` and `@remotion/*` become
 * the matching `@kinetographdev/core` subpath; `@remotion/google-fonts/<Family>` becomes a generated module; the
 * `@kinetographdev` packages are re-resolved from the CLI so that a project and the CLI share one copy of each.
 */
export function resolveSpecifier(specifier: string): Resolution | null {
  if (specifier === 'remotion' || specifier.startsWith('remotion/')) return { kind: 'path', target: '@kinetographdev/core' };
  const remotion = /^@remotion\/([^/]+)(?:\/(.+))?$/.exec(specifier);
  if (remotion) {
    const [, pkg, rest] = remotion as unknown as [string, string, string | undefined];
    if (pkg === 'google-fonts' && rest && !rest.includes('/')) return { kind: 'font', family: familyFromModule(rest) };
    if (INSTALLED_REMOTION_PACKAGES.has(pkg)) return null;
    // Video matting is its own package (the addon runs the model), not a `@kinetographdev/core` subpath.
    if (pkg === 'video-matting') return { kind: 'path', target: `@kinetographdev/video-matting${rest ? `/${rest}` : ''}` };
    if (REMOTION_PACKAGES.has(pkg)) {
      return { kind: 'path', target: `@kinetographdev/core/${pkg}${rest ? `/${rest}` : ''}` };
    }
    return {
      kind: 'unsupported',
      message: `"${specifier}" is not supported by Kinetograph yet. Run \`kinetograph doctor\` for what is.`,
    };
  }
  // React Native Skia's components are the core's (drawn by the optional @kinetographdev/skia addon, packages/cli/skills/kinetograph-markup/references/AUTHORING.md §7.7).
  if (specifier === '@shopify/react-native-skia') return { kind: 'path', target: '@kinetographdev/core/skia' };
  // Reanimated's shared values drive RN-Skia's props; the core has them, worked out from the frame.
  if (specifier === 'react-native-reanimated') return { kind: 'path', target: '@kinetographdev/core/skia/reanimated' };
  if (specifier.startsWith('@shopify/react-native-skia/')) {
    return { kind: 'unsupported', message: `"${specifier}" is an internal of React Native Skia; import from "@shopify/react-native-skia".` };
  }
  if (/^@kinetographdev\/(core|react|scene|audio|compat|video-matting)(\/.*)?$/.test(specifier)) return { kind: 'path', target: specifier };
  // React too: a project with its own copy of React would otherwise bundle two, and the core's hooks would run against
  // a different React from the project's components. react-dom with it: React refuses a react-dom of another version.
  if (/^react(-reconciler|-dom)?(\/.*)?$/.test(specifier)) return { kind: 'path', target: specifier };
  return null;
}

/** The `package.json` of the package `name` as the CLI resolves it. */
function packageOf(name: string): { dir: string; exports: Record<string, { types?: string } | string> } {
  let dir = dirname(createRequire(join(CLI_DIR, 'noop.js')).resolve(name));
  while (!existsSync(join(dir, 'package.json')) || (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string }).name !== name) {
    if (dirname(dir) === dir) throw new Error(`no package.json of ${name} above the file it resolves to`);
    dir = dirname(dir);
  }
  return { dir, exports: (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { exports?: Record<string, { types?: string }> }).exports ?? {} };
}

/** The declaration file a mapped module's target has, or undefined (`@kinetographdev/core/transitions/fade` → its `.d.ts`). */
function typesOf(target: string): string | undefined {
  const [, name, sub] = /^(@[^/]+\/[^/]+)(?:\/(.+))?$/.exec(target) ?? [];
  if (!name) return undefined;
  const { dir, exports } = packageOf(name);
  const types = (key: string): string | undefined => {
    const entry = exports[key];
    return typeof entry === 'object' ? entry.types : undefined;
  };
  const exact = types(sub ? `./${sub}` : '.');
  if (exact) return join(dir, exact);
  const wildcard = sub?.includes('/') ? types(`./${sub.slice(0, sub.lastIndexOf('/'))}/*`) : undefined;
  const file = wildcard && join(dir, wildcard.replace('*', sub!.slice(sub!.lastIndexOf('/') + 1)));
  return file && existsSync(file) ? file : undefined;
}

/**
 * Declarations for the modules the bundle maps that a project does not install (`remotion`, `@remotion/<pkg>` and
 * their subpaths, React Native Skia): each re-exports the types of the module it becomes, so `check` and editors see
 * what the bundle runs. `kinetograph init` writes them; a mapped module whose target ships no types is left out.
 */
export function mappedModuleDeclarations(): string {
  // `remotion/*` (`remotion/no-react`) is all the core, as the bundle has it: one wildcard declaration covers it.
  const specifiers = ['remotion', 'remotion/*', '@shopify/react-native-skia', 'react-native-reanimated', '@remotion/video-matting'];
  const { dir, exports } = packageOf('@kinetographdev/core');
  for (const pkg of REMOTION_PACKAGES) {
    specifiers.push(`@remotion/${pkg}`);
    for (const [key, entry] of Object.entries(exports)) {
      if (!key.startsWith(`./${pkg}/`)) continue;
      if (!key.endsWith('/*')) {
        specifiers.push(`@remotion/${key.slice(2)}`); // `./timeline-utils/audio-waveform-worker`
        continue;
      }
      // A subpath pattern (`./transitions/*`) is one module per declaration file in its folder.
      const pattern = typeof entry === 'object' ? entry.types : undefined;
      if (!pattern) continue;
      for (const file of readdirSync(dirname(join(dir, pattern))).sort()) {
        if (file.endsWith('.d.ts') && file !== 'index.d.ts') specifiers.push(`@remotion/${key.slice(2, -1)}${file.slice(0, -'.d.ts'.length)}`);
      }
    }
  }
  const declarations = specifiers.flatMap((specifier) => {
    const resolution = resolveSpecifier(specifier);
    if (resolution?.kind !== 'path') return [];
    const types = typesOf(resolution.target);
    if (!types) return [];
    // `export *` leaves out a default export (`export default Animated` of reanimated), so that is re-exported too.
    const hasDefault = /^export default\b|^export \{[^}]*\bdefault\b/m.test(readFileSync(types, 'utf8'));
    const reexport = `  export * from '${resolution.target}';\n${hasDefault ? `  export { default } from '${resolution.target}';\n` : ''}`;
    return [`declare module '${specifier}' {\n${reexport}}\n`];
  });
  return [
    '// The modules the kinetograph CLI maps when it bundles the project (`remotion`, `@remotion/*`, React Native Skia)',
    '// are Kinetograph\'s own, which the project does not install. These declarations give the type checker the same.',
    '',
    ...declarations,
  ].join('\n');
}

const projectReactErrors = new Map<string, string | null>();

/**
 * Why the React a project's own code would import from `dir` is not one Kinetograph runs, or null. The bundle always
 * uses the React the CLI carries (React 19), so a project's copy is never loaded; a project written against an older
 * one is told, instead of being compiled against a React it did not choose. A host workspace's React does not matter
 * to the pages and scenes that import none (HTML, JSON).
 */
export function projectReactError(dir: string): string | null {
  if (projectReactErrors.has(dir)) return projectReactErrors.get(dir) ?? null;
  let error: string | null = null;
  try {
    const found = createRequire(join(dir, 'noop.js')).resolve('react/package.json');
    const version = (JSON.parse(readFileSync(found, 'utf8')) as { version?: string }).version ?? '';
    const major = Number.parseInt(version, 10);
    if (Number.isFinite(major) && major < 19) {
      error = `This project resolves React ${version} (${found}), and Kinetograph needs React 19 or newer. Upgrade react and react-dom to 19 in the project.`;
    }
  } catch {
    // No React of the project's own: nothing to be older than 19.
  }
  projectReactErrors.set(dir, error);
  return error;
}

/** An import of a package Kinetograph does not support, and the file that imports it. */
export interface UnsupportedImport {
  specifier: string;
  file: string | null;
}

/** The names `importer` imports from `specifier` (`import { a, b as c } from '...'`), found with a pattern: a stub needs them as exports. */
function importedNames(importer: string, specifier: string): string[] {
  let text = '';
  try {
    text = readFileSync(importer, 'utf8');
  } catch {
    return [];
  }
  const escaped = specifier.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
  const names = new Set<string>();
  for (const m of text.matchAll(new RegExp(`import\\s+(?:([\\w$]+)\\s*,?\\s*)?(?:\\{([^}]*)\\})?\\s*from\\s*['"]${escaped}['"]`, 'g'))) {
    for (const part of (m[2] ?? '').split(',')) {
      const name = part.trim().split(/\s+as\s+/)[0]?.trim() ?? '';
      if (/^[\w$]+$/.test(name) && !name.startsWith('type ') && name !== 'default') names.add(name);
    }
  }
  return [...names];
}

/** What an unsupported package is replaced with when the caller wants to carry on without it (`doctor`): every import is a component that draws nothing. */
function unsupportedStub(names: string[]): string {
  return [...names.map((n) => `export const ${n} = () => null;`), 'export default () => null;'].join('\n');
}

function aliasPlugin(unsupported?: UnsupportedImport[]): Plugin {
  return {
    name: 'kinetograph-aliases',
    setup(b) {
      b.onResolve({ filter: /^(remotion($|\/)|@remotion\/|@shopify\/react-native-skia($|\/)|react-native-reanimated$|@kinetographdev\/(core|react|scene|audio|compat|video-matting)($|\/)|react(-reconciler|-dom)?($|\/))/ }, async (args) => {
        if (args.pluginData?.kinetograph) return undefined;
        if (/^react(\/|$)/.test(args.path) && args.importer && !args.importer.includes(`${sep}node_modules${sep}`)) {
          const text = projectReactError(args.resolveDir);
          if (text) return { errors: [{ text }] };
        }
        const resolution = resolveSpecifier(args.path);
        if (!resolution) return undefined;
        if (resolution.kind === 'unsupported') {
          if (!unsupported) return { errors: [{ text: resolution.message }] };
          const file = args.importer || null;
          if (!unsupported.some((u) => u.specifier === args.path && u.file === file)) unsupported.push({ specifier: args.path, file });
          return { path: `${args.path}?${args.importer}`, namespace: 'kinetograph-unsupported', pluginData: { names: importedNames(args.importer, args.path) } };
        }
        if (resolution.kind === 'font') return { path: resolution.family, namespace: 'kinetograph-google-font' };
        const fromCli = await b.resolve(resolution.target, {
          resolveDir: CLI_DIR,
          kind: args.kind,
          pluginData: { kinetograph: true },
        });
        if (fromCli.errors.length === 0) return fromCli;
        // Not reachable from the CLI (a package manager that does not hoist): resolve from where it was imported.
        if (resolution.target === args.path) return undefined;
        return b.resolve(resolution.target, {
          resolveDir: args.resolveDir,
          kind: args.kind,
          pluginData: { kinetograph: true },
        });
      });
      b.onLoad({ filter: /.*/, namespace: 'kinetograph-unsupported' }, (args) => ({ contents: unsupportedStub(args.pluginData?.names ?? []), loader: 'js' }));
      b.onLoad({ filter: /.*/, namespace: 'kinetograph-google-font' }, (args) => ({
        contents: [
          `import { makeGoogleFont } from '@kinetographdev/core/google-fonts';`,
          `const font = makeGoogleFont(${JSON.stringify(args.path)});`,
          `export const { loadFont, fontFamily, getInfo } = font;`,
          `export default font;`,
        ].join('\n'),
        resolveDir: CLI_DIR,
        loader: 'js',
      }));
    },
  };
}

/**
 * `three` and `@react-three/fiber` are the project's own dependencies: the core's `<ThreeCanvas>` (`@remotion/three`)
 * imports them, and they resolve from the project, so that it and the project's scene share one copy. A project that
 * has not installed them gets the package named, not a bare "could not resolve".
 */
function projectPeersPlugin(projectDir: string): Plugin {
  return {
    name: 'kinetograph-project-peers',
    setup(b) {
      b.onResolve({ filter: /^(three|@react-three\/fiber)$/ }, async (args) => {
        if (args.pluginData?.kinetographPeer || !/[\\/]core[\\/]dist[\\/]three\.js$/.test(args.importer)) return undefined;
        const found = await b.resolve(args.path, { resolveDir: projectDir, kind: args.kind, importer: args.importer, pluginData: { kinetographPeer: true } });
        if (found.errors.length === 0) return found;
        return { errors: [{ text: `<ThreeCanvas> (@remotion/three) needs "${args.path}" in your project: npm install three @react-three/fiber` }] };
      });
    },
  };
}

/**
 * Tells the engine which GSAP the project imported. GSAP's ES module keeps its instance to itself (its browser build
 * puts it on `window.gsap`, which an `import` never runs), and the engine drives GSAP's clock from the frame's time
 * (packages/core/src/gsap-clock.ts). Nothing of GSAP changes: `import 'gsap'` resolves to a module that re-exports
 * GSAP's own and records the instance.
 */
function gsapPlugin(): Plugin {
  return {
    name: 'kinetograph-gsap',
    setup(b) {
      b.onResolve({ filter: /^gsap(\/all)?$/ }, async (args) => {
        if (args.pluginData?.kinetographGsap || (args.kind !== 'import-statement' && args.kind !== 'dynamic-import')) return undefined;
        const real = await b.resolve(args.path, { resolveDir: args.resolveDir, importer: args.importer, kind: args.kind, pluginData: { kinetographGsap: true } });
        if (real.errors.length > 0 || real.external) return undefined;
        return { path: real.path, namespace: 'kinetograph-gsap' };
      });
      b.onLoad({ filter: /.*/, namespace: 'kinetograph-gsap' }, (args) => {
        const from = JSON.stringify(args.path);
        return {
          contents: [
            `import { gsap as instance } from ${from};`,
            `export * from ${from};`,
            `export { default } from ${from};`,
            `globalThis[Symbol.for('kinetograph.gsap')] = instance;`,
          ].join('\n'),
          resolveDir: dirname(args.path),
          loader: 'js',
        };
      });
    },
  };
}

/** A package's `browser` map (object form) and the directory it sits in, found from a file inside the package; null when there is none. */
const browserMaps = new Map<string, { root: string; map: Record<string, string | false> } | null>();
function browserMapOf(dir: string): { root: string; map: Record<string, string | false> } | null {
  const cached = browserMaps.get(dir);
  if (cached !== undefined) return cached;
  let found: { root: string; map: Record<string, string | false> } | null = null;
  const file = join(dir, 'package.json');
  if (existsSync(file)) {
    try {
      const json = JSON.parse(readFileSync(file, 'utf8')) as { browser?: unknown };
      if (typeof json.browser === 'object' && json.browser !== null) found = { root: dir, map: json.browser as Record<string, string | false> };
    } catch {
      // A package.json that does not parse is no map.
    }
  } else if (dirname(dir) !== dir) {
    found = browserMapOf(dirname(dir));
  }
  browserMaps.set(dir, found);
  return found;
}

/**
 * A package's `browser` map says which of its Node-only imports a browser leaves out (`"jsdom": false`) or swaps. The
 * bundle runs on Node, so a map is not applied while its import resolves; but one that does not (Paper.js's optional
 * `jsdom` and `canvas`, which a browser never has) is read as the package saying "not needed here": `false` bundles an
 * empty module, a string its replacement. Only packages under `node_modules` are read.
 */
function browserFieldPlugin(): Plugin {
  return {
    name: 'kinetograph-browser-field',
    setup(b) {
      b.onResolve({ filter: /.*/ }, async (args) => {
        if (args.pluginData?.kinetographBrowser || args.kind === 'entry-point' || !args.importer || !args.importer.includes(`${sep}node_modules${sep}`)) return undefined;
        const found = browserMapOf(dirname(args.importer));
        if (found === null) return undefined;
        const tried = await b.resolve(args.path, { resolveDir: args.resolveDir, importer: args.importer, kind: args.kind, namespace: args.namespace, pluginData: { kinetographBrowser: true } });
        if (tried.errors.length === 0) return tried;
        const relative = args.path.startsWith('.') ? resolve(args.resolveDir, args.path) : null;
        const spellings = relative === null ? [] : [relative, `${relative}.js`, `${relative}.json`, `${relative}${sep}index.js`];
        for (const [key, to] of Object.entries(found.map)) {
          const same = key.startsWith('.') ? spellings.includes(resolve(found.root, key)) : key === args.path;
          if (!same) continue;
          if (to === false) return { path: args.path, namespace: 'kinetograph-browser-empty' };
          return b.resolve(to.startsWith('.') ? resolve(found.root, to) : to, { resolveDir: found.root, kind: args.kind, pluginData: { kinetographBrowser: true } });
        }
        return undefined;
      });
      b.onLoad({ filter: /.*/, namespace: 'kinetograph-browser-empty' }, () => ({ contents: 'module.exports = {};', loader: 'js' }));
    },
  };
}

/**
 * The studio's `jsxDEV`: React 19 ignores the `__source` esbuild's dev transform passes, so this records it, keyed by
 * the element's props object, for the reconciler to read back when it makes the host element (`origin.ts` in
 * `@kinetographdev/react`, which shares the key). Only the studio's bundles use it; a render's bundle has no `__source`
 * and no shim, so it is unchanged.
 */
const JSX_DEV_SHIM = `
import * as real from 'react/jsx-dev-runtime';
const sources = (globalThis[Symbol.for('kinetograph.jsxSources')] ??= new WeakMap());
export const Fragment = real.Fragment;
export function jsxDEV(type, config, key, isStatic, source, self) {
  const element = real.jsxDEV
    ? real.jsxDEV(type, config, key, isStatic, source, self)
    : (isStatic ? real.jsxs : real.jsx)(type, config, key);
  if (source && element && typeof element.props === 'object' && element.props !== null) sources.set(element.props, source);
  return element;
}
`;

function jsxDevPlugin(): Plugin {
  return {
    name: 'kinetograph-jsx-dev',
    setup(b) {
      b.onResolve({ filter: /^react\/jsx-dev-runtime$/ }, (args) => {
        if (args.pluginData?.kinetographJsxDev === 'real') return undefined;
        // The shim's own import is React's.
        if (args.namespace === 'kinetograph-jsx-dev') {
          return b.resolve(args.path, { resolveDir: CLI_DIR, kind: args.kind, pluginData: { kinetograph: true, kinetographJsxDev: 'real' } });
        }
        return { path: 'jsx-dev-runtime', namespace: 'kinetograph-jsx-dev' };
      });
      b.onLoad({ filter: /.*/, namespace: 'kinetograph-jsx-dev' }, () => ({ contents: JSX_DEV_SHIM, resolveDir: CLI_DIR, loader: 'js' }));
    },
  };
}

/**
 * The project's entry file always runs: the synthetic entry imports it only for its side effects (`registerRoot`), and
 * a package.json with `"sideEffects": [...]` that leaves it out (as Remotion's templates do) would let esbuild drop it.
 */
function entryPlugin(absolute: string): Plugin {
  return {
    name: 'kinetograph-entry',
    setup(b) {
      b.onResolve({ filter: /.*/ }, (args) => (args.path === absolute ? { path: absolute, sideEffects: true } : undefined));
    },
  };
}

/** The picture files an `import` gives the path of. */
const IMAGE_FILE = /\.(png|jpe?g|webp|gif|avif|svg)$/i;

/**
 * `import tex from './tex.jpg'` is the file's real absolute path, a string `<Img>`, `new Image().src`, `Gif`, `staticFile`-style
 * code and a canvas's `drawImage` all load. The bundle is written under `node_modules/.cache`, so a path made from
 * `import.meta.url` (`new URL('./tex.jpg', import.meta.url)`) points into the cache, where the file is not; this
 * import resolves where the project or plugin keeps it. (Remotion's own bundler gives a URL of its dev server here; a
 * Node render has no server, and the path is what a file on disk is loaded by.) A `url()` in a stylesheet is the CSS
 * plugin's, not this one's.
 */
function imagePlugin(): Plugin {
  return {
    name: 'kinetograph-image',
    setup(b) {
      b.onResolve({ filter: IMAGE_FILE }, async (args) => {
        if (args.kind !== 'import-statement' && args.kind !== 'require-call' && args.kind !== 'dynamic-import') return undefined;
        if (args.pluginData?.kinetographImage || args.namespace !== 'file') return undefined;
        const found = await b.resolve(args.path, { resolveDir: args.resolveDir, importer: args.importer, kind: args.kind, pluginData: { kinetographImage: true } });
        if (found.errors.length > 0 || found.external) return found.errors.length > 0 ? { errors: found.errors } : undefined;
        return { path: found.path, namespace: 'kinetograph-image' };
      });
      b.onLoad({ filter: /.*/, namespace: 'kinetograph-image' }, (args) => ({ contents: `export default ${JSON.stringify(args.path)};`, loader: 'js' }));
    },
  };
}

/** The synthetic entry (packages/cli/skills/kinetograph-markup/references/AUTHORING.md §9): the shim's side-effect module is evaluated before the project. */
export function syntheticEntry(entry: string, dev = false): string {
  return [
    // The studio's JSX shim makes its table of source locations before the project runs.
    ...(dev ? [`import 'react/jsx-dev-runtime';`] : []),
    `import '@kinetographdev/core/determinism/install';`,
    `import '@kinetographdev/core/web/install';`,
    // An HTML entry is a HyperFrames project: the plugin turns it into a module that defines the composition.
    `import ${JSON.stringify(isHyperframesEntry(entry) ? `${HYPERFRAMES_PREFIX}${entry}` : entry)};`,
    `export * from '@kinetographdev/core';`,
    // Text measurement goes through the CLI's own addon: a bundle under node_modules/.cache cannot always find it.
    `export { setLayoutText } from '@kinetographdev/core/layout-utils';`,
    `export { setAudioDecoder, setMediaProbe } from '@kinetographdev/core/media-utils';`,
    `export { setMediaParserAddon } from '@kinetographdev/core/media-parser';`,
    // A module worker with imports is bundled by the CLI's own esbuild (worker-module.ts).
    `export { setWorkerModuleLoader } from '@kinetographdev/compat/shim';`,
    // DOM elements are styled, laid out and painted by the addon too (packages/cli/skills/kinetograph-markup/references/ENGINE.md §2).
    `export { setDomAddon, setDomEnvironment, stylesheetNotes } from '@kinetographdev/compat/dom';`,
    // The recorded network store is the bundle's copy of the shim's, the one the page's `fetch` reads.
    `export { finishNetRecord, setNetFrame, setNetStore, whenFetchesSettle } from '@kinetographdev/compat/shim';`,
    // `--input`: the scripted input of a page, held in the bundle's copy of the shim, which dispatches it.
    `export { parsePageInput, setPageInput } from '@kinetographdev/compat/shim';`,
    '',
  ].join('\n');
}

/** `node_modules/.cache/kinetograph` of the project the entry belongs to: the nearest directory with a package.json. */
export function cacheDir(entry: string): string {
  let dir = dirname(entry);
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return join(dir, 'node_modules', '.cache', 'kinetograph');
    const parent = dirname(dir);
    if (parent === dir) return join(dirname(entry), 'node_modules', '.cache', 'kinetograph');
    dir = parent;
  }
}

// `node-web-audio-api` and the addon are native modules that cannot be bundled. A bundle never loads the first (the
// audio package imports it only when it renders), and the CLI loads the second itself.
const EXTERNAL = ['@kinetographdev/native', 'node-web-audio-api'];

export interface BundleResult {
  /** The written `.mjs` file. */
  file: string;
  warnings: string[];
}

/** The esbuild options that bundle the project at `absolute` (packages/cli/skills/kinetograph-markup/references/AUTHORING.md §9). */
function bundleOptions(absolute: string, unsupported?: UnsupportedImport[], dev = false, watched?: Watched): BuildOptions {
  const plugins = [...(dev ? [jsxDevPlugin()] : []), entryPlugin(absolute), imagePlugin(), hyperframesPlugin(), aliasPlugin(unsupported), projectPeersPlugin(dirname(absolute)), gsapPlugin(), browserFieldPlugin(), cssPlugin()];
  return {
    stdin: {
      contents: syntheticEntry(absolute, dev),
      resolveDir: dirname(absolute),
      sourcefile: 'kinetograph-entry.ts',
      loader: 'ts',
    },
    absWorkingDir: dirname(absolute),
    bundle: true,
    write: false,
    outfile: 'bundle.mjs',
    format: 'esm',
    platform: 'node',
    // As a browser bundler (the project's webpack) resolves a dependency: the ESM entry (`module`, the `import` condition, which
    // esbuild also applies to a `require()` call) before the CommonJS `main`, so that one copy of a package such as three
    // is in the bundle whether it is imported or required.
    mainFields: ['module', 'main'],
    conditions: ['import', 'module'],
    target: 'node22',
    jsx: 'automatic',
    // The studio's builds record where each element's JSX is (see `JSX_DEV_SHIM`).
    jsxDev: dev,
    sourcemap: 'inline',
    // Stack traces only need the mappings; the sources' text (the core's included) would double the bundle's size.
    sourcesContent: false,
    logLevel: 'silent',
    external: EXTERNAL,
    // An `import './index.css'` registers the stylesheet's text for the DOM engine (packages/cli/skills/kinetograph-markup/references/ENGINE.md §1); Tailwind's
    // entry is built by the project's Tailwind, and `*.module.css` files export their scoped class names.
    plugins: watched === undefined ? plugins : plugins.map((plugin) => watched.record(plugin)),
    // Bundled CommonJS packages (react-reconciler) call `require` for Node built-ins.
    banner: { js: `import { createRequire as __kCreateRequire } from 'node:module';\nconst require = __kCreateRequire(import.meta.url);` },
  };
}

/** The error for esbuild's `errors`: one line per message, with its file and line when it has them. */
function bundleFailure(errors: Message[], fallback: unknown): CliError {
  const messages = errors.map((e) => (e.location ? `${e.location.file}:${e.location.line}: ${e.text}` : e.text));
  // `kinetograph` is the CLI; the video API a project imports is `@kinetographdev/core`.
  if (errors.some((e) => /^No matching export in ".*node_modules[\\/]kinetograph[\\/]/.test(e.text))) {
    messages.push("hint: the 'kinetograph' package is the CLI; import the video API from '@kinetographdev/core'");
  }
  return new CliError('BUNDLE_FAILED', messages.length ? messages.join('\n') : String(fallback));
}

/**
 * Bundles the project at `entry` with esbuild into `node_modules/.cache/kinetograph/`. The file name carries a hash of
 * the entry's path and one of the output, so it only changes when the code does and a changed project is re-imported
 * even by a process that has already imported the old one. With `options.unsupported`, an import of an unsupported
 * package does not fail the bundle: it is listed there (package and importing file) and bundled as a stub.
 */
export async function bundleProject(entry: string, options: { unsupported?: UnsupportedImport[] } = {}): Promise<BundleResult> {
  const absolute = resolveEntry(entry);
  const dir = cacheDir(absolute);
  const entryHash = createHash('sha256').update(absolute).digest('hex').slice(0, 10);
  const prefix = `${basename(absolute, extname(absolute))}-${entryHash}-`;
  // A build that lists unsupported imports is `doctor`'s: it is made every time.
  const reuse = options.unsupported === undefined;
  const keyFile = join(dir, `${basename(absolute, extname(absolute))}-${entryHash}.key.json`);
  // Taken before anything is read: an input modified after this may have been read before or after the change.
  const startedAt = Date.now();
  const watched = new Watched();
  const buildOptions = bundleOptions(absolute, options.unsupported, false, reuse ? watched : undefined);
  let recipe = '';
  if (reuse) {
    // A HyperFrames project's plan reads files and caches that no list of files names: its module is part of the recipe.
    const module = isHyperframesEntry(absolute) ? await prepareHyperframes(absolute) : null;
    recipe = recipeOf(buildOptions, module?.contents ?? null);
    const kept = cachedBundle(keyFile, recipe, dir);
    if (kept !== null) {
      forgetHyperframes(absolute);
      return { file: join(dir, kept.file), warnings: kept.warnings };
    }
  }
  let result;
  try {
    result = await build({ ...buildOptions, ...(reuse ? { metafile: true } : {}) });
  } catch (error) {
    throw bundleFailure((error as { errors?: Message[] }).errors ?? [], error);
  }

  const code = result.outputFiles![0]!.text;
  mkdirSync(dir, { recursive: true });
  const codeHash = createHash('sha256').update(code).digest('hex').slice(0, 10);
  const file = join(dir, `${prefix}${codeHash}.mjs`);
  for (const old of readdirSync(dir)) {
    if (old.startsWith(prefix) && old !== basename(file)) rmSync(join(dir, old), { force: true });
  }
  writeFileSync(file, code);
  const warnings = result.warnings.map((w) => w.text);
  if (reuse) recordBundle(keyFile, recipe, basename(file), warnings, { metafile: result.metafile!, workingDir: dirname(absolute), watched, startedAt });
  return { file, warnings };
}

/** One build of a watched project: the bundle's code, or why it failed. */
export type ProjectBuild = { code: string; warnings: string[] } | { error: CliError };

/**
 * Bundles the project at `entry` as `bundleProject` does, writes nothing, and keeps watching the files the bundle
 * reads: `onBuild` is called after the first build and after every rebuild with the code or the error. A failed
 * rebuild does not stop the watching. Resolves once watching has started (the first `onBuild` has been called by then).
 */
export async function watchProject(
  entry: string,
  onBuild: (build: ProjectBuild) => void,
): Promise<{ dispose(): Promise<void> }> {
  const options = bundleOptions(resolveEntry(entry), undefined, true);
  const notify: Plugin = {
    name: 'kinetograph-notify',
    setup(b) {
      b.onEnd((result) => {
        if (result.errors.length > 0) onBuild({ error: bundleFailure(result.errors, 'build failed') });
        else onBuild({ code: result.outputFiles![0]!.text, warnings: result.warnings.map((w) => w.text) });
      });
    },
  };
  const watching = await context({ ...options, plugins: [...(options.plugins ?? []), notify] });
  await watching.watch();
  return { dispose: () => watching.dispose() };
}
