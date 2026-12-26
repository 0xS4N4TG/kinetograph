import type { Metadata } from 'next';

import { SITE_URL } from '@/lib/catalog-feed';

/** The picture shown when a link to the site is shared: the launch film's title frame, 1920 by 1080. */
const SHARE_IMAGE = '/film/poster.jpg';

/** A page's title, description, own address (for search engines) and share card. `path` starts and ends with a slash. */
export function pageMeta({ title, description, path, image = SHARE_IMAGE }: { title: string; description?: string; path: string; image?: string }): Metadata {
  return {
    metadataBase: new URL(SITE_URL),
    title,
    description,
    alternates: { canonical: path },
    openGraph: { title, description, url: path, siteName: 'Kinetograph', type: 'website', images: [image] },
    twitter: { card: 'summary_large_image', title, description, images: [image] },
  };
}
