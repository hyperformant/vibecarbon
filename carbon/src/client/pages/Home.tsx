/**
 * The generated app's home page: generic sections whose default copy is
 * `home.*` in the locale files. Replace the copy, or pass each section its own
 * props. Carbon8's own marketing page, built from the same library, is
 * pages/Carbon8Home.tsx at /carbon8.
 *
 * Route: /
 */

import { useTranslation } from 'react-i18next';
import { Nav } from '@/components/Nav';
import { SEO } from '@/components/SEO';
import CTA from '@/components/sections/cta';
import FAQ from '@/components/sections/faq';
import Features from '@/components/sections/features';
import Footer from '@/components/sections/footer';
import Hero from '@/components/sections/hero';
import Pricing from '@/components/sections/pricing';

export default function Home() {
  const { t } = useTranslation();
  return (
    <div className="bg-background min-h-screen">
      <SEO description={t('home.hero.description')} />
      <Nav />
      <main className="pt-20">
        <Hero />
        <div id="features">
          <Features />
        </div>
        <div id="pricing">
          <Pricing />
        </div>
        <FAQ />
        <CTA />
        <Footer />
      </main>
    </div>
  );
}
