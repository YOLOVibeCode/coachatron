import { platformFeePercent } from '../config.js';
import { platformFeeCapWords } from './html.js';
import { canonicalUrl } from './siteHost.js';

/** The home page's title in search results and browser tabs. The page's own
 * headline stays "Say your week. Start taking bookings."; this line carries
 * the words people search for. Under 60 characters, so it is not cut. */
export const HOME_SEO_TITLE = 'Private Lesson Booking and Payments App | Coachatron';

/** The home page's description in search results, under 155 characters. The
 * lede on the page itself is unchanged. */
export const HOME_SEO_DESCRIPTION =
  'Take bookings and payments for private lessons and small groups from one link. Say your week in plain words; clients pick a time and pay.';

/** The keyword page for private lesson scheduling (src/routes/privateLessons.ts). */
export const PRIVATE_LESSONS_PATH = '/private-lesson-scheduling';
export const PRIVATE_LESSONS_TITLE = 'Private Lesson Scheduling App for Coaches | Coachatron';
export const PRIVATE_LESSONS_DESCRIPTION =
  'Clients book and pay for private lessons on one link. Set it up by saying your week. Reminders, a waitlist and session packs. Free to start.';

/** What a coach pays, in the words the pricing section uses, built from the
 * same rate and monthly cap the checkout charges (PLATFORM_FEE_BPS,
 * PLATFORM_FEE_CAP_CENTS), so search results cannot drift from the page. */
export function feeOfferDescription(): string {
  return `Free to start. Coachatron keeps ${platformFeePercent()} of each client payment${platformFeeCapWords()}. Card processing is extra.`;
}

/** schema.org data for the home page: the app, and its one plan. Free to
 * start, so the offer's price is 0; the fee on payments is in its
 * description. The url is left out when APP_BASE_URL is unset. */
export function softwareApplicationJsonLd(): Record<string, unknown> {
  const url = canonicalUrl('/');
  return {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'Coachatron',
    applicationCategory: 'BusinessApplication',
    operatingSystem: 'Web',
    ...(url ? { url } : {}),
    description: HOME_SEO_DESCRIPTION,
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'USD',
      description: feeOfferDescription(),
    },
  };
}
