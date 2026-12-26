import type { MetadataRoute } from 'next';

import { SITE_URL } from '@/lib/catalog-feed';
import { items } from '@/lib/library';
import { source } from '@/lib/source';

export const dynamic = 'force-static';

/** Every page of the site, without the old addresses that only redirect. */
export default function sitemap(): MetadataRoute.Sitemap {
  const docs = source.getPages().map((page) => `${page.url}/`);
  const catalog = items.map((item) => `/catalog/${item.name}/`);
  return ['/', ...docs, '/catalog/', ...catalog].map((path) => ({ url: SITE_URL + path }));
}
