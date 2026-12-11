/**
 * Visitor counter (Umami, self-hosted by Noctusoft at pulse.noctusoft.com).
 *
 * It counts visits to the public marketing and legal pages only. Coach
 * screens (/app), sign-in, a coach's public booking page and every page a
 * private link opens (booking, start, offer, checkout) are never counted.
 * The tag carries data-domains=coachatron.com, so the tracker ignores UAT,
 * Railway names and localhost.
 */
export const COUNTER_SCRIPT_SRC = 'https://pulse.noctusoft.com/p';
export const COUNTER_WEBSITE_ID = '8e997306-7a1a-49e7-809d-a3b059356444';
export const COUNTER_DOMAINS = 'coachatron.com';

/** The counted pages, by their canonical path. Written out rather than
 * imported from seo.ts, which imports html.ts (this file's importer): a
 * test keeps the private lessons path in step with seo.ts. */
export const COUNTED_PATHS: readonly string[] = ['/', '/make-it-pay', '/private-lesson-scheduling', '/privacy', '/terms', '/sms'];

/** The counter's <script> tag for a page whose canonical path is counted, otherwise ''. */
export function counterScriptTag(canonicalPath: string | undefined): string {
  if (canonicalPath === undefined || !COUNTED_PATHS.includes(canonicalPath)) return '';
  return `\n<script defer src="${COUNTER_SCRIPT_SRC}" data-website-id="${COUNTER_WEBSITE_ID}" data-domains="${COUNTER_DOMAINS}"></script>`;
}
