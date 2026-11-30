import { landingDictionaries } from '../config/dictionaries';
import type { Locale } from '@/shared/lib';
import { CtaSection } from './cta-section';
import { DocumentLang } from './document-lang';
import { FeaturesSection } from './features-section';
import { HeroSection } from './hero-section';
import { LandingFooter } from './landing-footer';
import { LandingHeader } from './landing-header';
import { StepsSection } from './steps-section';

/**
 * The landing at the domain root (UL-153), in Russian or English (UL-449): the promise, the
 * main scenario, the features and the entry points. Everything renders on the server in the
 * language picked for the request; the only client islands are the theme switch, the `lang`
 * sync and the «Зарегистрироваться» button, which decides between the app and the
 * registration — the session is invisible to the server by design.
 */
export function LandingPage({ locale }: Readonly<{ locale: Locale }>) {
  const t = landingDictionaries[locale];
  return (
    <div className="flex min-h-svh flex-col bg-app">
      <DocumentLang lang={locale} />
      <LandingHeader locale={locale} t={t} />
      <main className="flex-1">
        <HeroSection t={t.hero} mockup={t.mockup} cta={t.cta} />
        <StepsSection t={t.steps} />
        <FeaturesSection t={t.features} />
        <CtaSection t={t.closing} cta={t.cta} />
      </main>
      <LandingFooter t={t.footer} />
    </div>
  );
}
