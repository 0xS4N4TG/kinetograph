// `@remotion/fonts` (packages/cli/skills/kinetograph-markup/references/AUTHORING.md §7.2): `loadFont({ family, url, weight, style })`.
// Here `url` is a path (what `staticFile()` returns), a `file://` URL, or an
// http(s) URL, which is downloaded once into the font cache. The font is
// registered under the key a `<Text font weight fontStyle>` resolves to.

import { fileURLToPath } from 'node:url';
import { fetchFileCached, fetchFileCachedSync, type FontDownloadOptions } from './font-files.js';
import { registerFont, trackFontLoad } from './font-registry.js';

export { makeWebFont } from './web-fonts.js';
export type { WebFontLoadOptions, WebFontLoadResult, WebFontModule, WebFontStyle } from './web-fonts.js';

export interface LoadFontOptions {
  family: string;
  url: string;
  weight?: number | string;
  style?: 'normal' | 'italic';
  /** Accepted for compatibility with `@remotion/fonts`; the renderer reads the file as it is. */
  format?: string;
  display?: string;
}

/** Registers the font file; resolves when it is registered (immediately for a local file). */
export function loadFont(options: LoadFontOptions, download: FontDownloadOptions = {}): Promise<void> {
  const { family, url, style } = options;
  if (typeof url !== 'string' || url === '') throw new TypeError(`loadFont() needs the "url" of the font file for "${family}"`);
  const [weight, weightMax] = typeof options.weight === 'string' ? options.weight.trim().split(/\s+/) : [options.weight];
  const register = (path: string) => registerFont({ family, path, weight, weightMax, style });
  if (/^https?:\/\//i.test(url)) {
    return trackFontLoad(
      fetchFileCached(url, download).then(register),
      () => register(fetchFileCachedSync(url, download)),
    );
  }
  register(url.startsWith('file://') ? fileURLToPath(url) : url);
  return Promise.resolve();
}
