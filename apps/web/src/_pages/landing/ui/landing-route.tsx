import { getLandingLinks } from '../model/get-landing-links';
import { LandingPage } from './landing-page';

/** The landing with its entry links resolved for the host of this request. */
export async function LandingRoute() {
  return <LandingPage links={await getLandingLinks()} />;
}
