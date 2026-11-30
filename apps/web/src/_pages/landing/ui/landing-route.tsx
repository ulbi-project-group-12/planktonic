import type { Metadata } from 'next';
import { getLandingMetadata } from '../config/metadata';
import { getRequestLandingLocale } from '../model/request-locale';
import { LandingPage } from './landing-page';

/** The `/` route: the landing in the language picked for this request (cookie → browser → ru). */
export async function LandingRoute() {
  return <LandingPage locale={await getRequestLandingLocale()} />;
}

export async function generateLandingMetadata(): Promise<Metadata> {
  return getLandingMetadata(await getRequestLandingLocale());
}
