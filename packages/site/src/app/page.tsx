import { RootProvider } from 'fumadocs-ui/provider/next';

import { RevealRoot } from '@/components/reveal-root';
import { SmoothScroll } from '@/components/smooth-scroll';
import { Engine } from '@/sections/engine';
import { Examples } from '@/sections/examples';
import { Film } from '@/sections/film';
import { Footer } from '@/sections/footer';
import { Hero } from '@/sections/hero';
import { GITHUB, doc } from '@/sections/links';
import { SITE_URL } from '@/lib/catalog-feed';
import { pageMeta } from '@/lib/seo';
import { THEME } from '@/lib/theme';
import { Nav } from '@/sections/nav';
import { Origin } from '@/sections/origin';
import { SpeedSection } from '@/sections/speed';
import { Start } from '@/sections/static';
import { Studio } from '@/sections/studio';

const FOOTER_COLUMNS = [
  { title: 'Site', links: [{ label: 'Why', href: '#why' }, { label: 'The engine', href: '#engine' }, { label: 'Agents', href: '#agents' }, { label: 'Taste', href: '#taste' }, { label: 'Studio', href: '#studio' }, { label: 'The film', href: '#film' }, { label: 'Get started', href: '#start' }] },
  { title: 'Docs', links: [{ label: 'Overview', href: '/docs/' }, { label: 'Check your setup', href: '/docs/check-your-setup/' }, { label: 'First video', href: '/docs/getting-started/first-video/' }, { label: 'How the engine works', href: '/docs/internals/engine/' }, { label: 'What works', href: '/docs/compat/' }, { label: 'Changelog', href: '/docs/changelog/' }] },
  { title: 'Project', links: [{ label: 'GitHub', href: GITHUB }, { label: 'Licence', href: doc('LICENSE.md') }, { label: 'llms.txt', href: '/llms.txt' }] },
];

const description =
  "An open source video engine for agents. Write a video in TypeScript with Remotion's API or as an HTML page, and render it on the GPU with no browser.";

export const metadata = pageMeta({ title: 'Kinetograph: make videos from code, without a browser', description, path: '/' });

/** What search engines read about the project (schema.org). */
const structuredData = {
  '@context': 'https://schema.org',
  '@type': 'SoftwareApplication',
  name: 'Kinetograph',
  description,
  url: `${SITE_URL}/`,
  image: `${SITE_URL}/film/poster.jpg`,
  applicationCategory: 'MultimediaApplication',
  operatingSystem: 'macOS, Windows, Linux',
  license: 'https://www.apache.org/licenses/LICENSE-2.0',
  offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
  sameAs: [GITHUB, 'https://www.npmjs.com/package/kinetograph'],
};

export default function Page() {
  return (
    <RootProvider theme={THEME} search={{ enabled: false }}>
      <div className="min-h-screen overflow-x-clip bg-ground font-dm text-ink selection:bg-field selection:text-on-field">
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData) }} />
        <SmoothScroll />
        <RevealRoot />
        <div aria-hidden className="kg-frame" />
        <Nav />
        <div className="relative z-10 bg-ground">
          <main>
            <Hero />
            <Film />
            <SpeedSection />
            <Examples />
            <Engine />
            <Studio />
            <Origin />
            <Start />
          </main>
        </div>
        <Footer columns={FOOTER_COLUMNS} />
      </div>
      <div aria-hidden className="kg-grain" />
    </RootProvider>
  );
}
