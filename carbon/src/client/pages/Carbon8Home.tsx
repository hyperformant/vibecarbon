/**
 * Carbon8's own marketing homepage, kept as a worked example of a full
 * landing page built from this library. The generated app's home page is
 * pages/Home.tsx; to make this one yours, point the `/` route at it.
 *
 * Route: /carbon8
 */

import { useTranslation } from 'react-i18next';
import { Carbon8Footer } from '../components/Carbon8Footer';
import { CTAFooter } from '../components/CTAFooter';
import { FilmGrainOverlay } from '../components/effects/FilmGrainOverlay';
import { FAQSection } from '../components/FAQSection';
import { GrowthSection } from '../components/GrowthSection';
import Hero from '../components/Hero';
import { LogoStrip } from '../components/LogoStrip';
import { NewsletterSignup } from '../components/NewsletterSignup';
import { PillarsSection } from '../components/PillarsSection';
import { SEO } from '../components/SEO';
import { StackSection } from '../components/StackSection';
import { ScrollSection } from '../components/scroll/ScrollSection';
import { ScrollytellingProvider } from '../components/scroll/ScrollytellingProvider';
import VendorMatrix from '../components/sections/vendor-matrix';
import { WorkflowSection } from '../components/WorkflowSection';

function Carbon8CTAFooter() {
  const { t } = useTranslation();
  return (
    <>
      <CTAFooter gradient="bg-black">
        <h2 className="mb-4 text-3xl font-black tracking-tight text-white md:text-4xl">
          {t('landing.cta.headline')}
        </h2>

        <p className="mb-8 text-lg text-white/80">{t('landing.cta.subheading')}</p>

        <NewsletterSignup className="justify-center max-w-md mx-auto" />
      </CTAFooter>
      <Carbon8Footer />
    </>
  );
}

export default function Carbon8Home() {
  return (
    <ScrollytellingProvider>
      <div className="relative min-h-screen">
        <SEO description="Full-stack apps in minutes on the VPS provider of your choice. Auth, billing, and AI-guardrails built-in, with automated backup, restore, scale, replication, and failover." />
        <FilmGrainOverlay opacity={0.025} />

        <ScrollSection id="hero" disableEffects>
          <Hero />
        </ScrollSection>

        <div>
          <ScrollSection id="pillars">
            <PillarsSection />
          </ScrollSection>

          <ScrollSection id="workflow">
            <WorkflowSection />
          </ScrollSection>

          <ScrollSection id="stack">
            <StackSection />
          </ScrollSection>

          <ScrollSection id="performance">
            <VendorMatrix />
          </ScrollSection>

          <LogoStrip />

          <ScrollSection id="grow">
            <GrowthSection />
          </ScrollSection>

          <ScrollSection id="faq">
            <FAQSection />
          </ScrollSection>

          <Carbon8CTAFooter />
        </div>
      </div>
    </ScrollytellingProvider>
  );
}
