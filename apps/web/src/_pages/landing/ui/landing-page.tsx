import { CtaSection } from './cta-section';
import { FeaturesSection } from './features-section';
import { HeroSection } from './hero-section';
import { LandingFooter } from './landing-footer';
import { LandingHeader } from './landing-header';
import { LandingSystemTheme } from './landing-system-theme';
import { StepsSection } from './steps-section';

/**
 * The landing at the domain root (UL-153), in the request's language (UL-449: English or
 * Russian, from the `landing` catalog). Everything renders on the server; the only client
 * islands are the language switch, the system theme (UL-584) and the sign-up button, which
 * decides between the app and the registration — the session is invisible to the server by
 * design.
 */
export function LandingPage() {
  return (
    <div className="flex min-h-svh flex-col bg-app">
      <LandingSystemTheme />
      <LandingHeader />
      <main className="flex-1">
        <HeroSection />
        <StepsSection />
        <FeaturesSection />
        <CtaSection />
      </main>
      <LandingFooter />
    </div>
  );
}
