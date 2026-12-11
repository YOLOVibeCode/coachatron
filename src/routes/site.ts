import { Router } from 'express';
import { isProductionSite } from '../config.js';
import { canonicalUrl } from '../lib/siteHost.js';

export const siteRouter = Router();

/** Production lets crawlers read the public pages (the landing page, a
 * coach's page and booking form, the legal and texting pages, sign-in) and
 * keeps them off every page a link's key opens, off the coach's screens,
 * and off a parent's My sessions pages (the form at /my stays readable and
 * answers noindex).
 * A Disallow line is a prefix, so each private link keeps its slash: "/p"
 * alone would also hide /privacy. "*" matches any run of characters. */
export const PRODUCTION_ROBOTS = `User-agent: *
Allow: /
Disallow: /app
Disallow: /booking/
Disallow: /offer/
Disallow: /start/
Disallow: /p/
Disallow: /i/
Disallow: /c/*/checkout/
Disallow: /signin/verify
Disallow: /my/
Disallow: /*?from=
Disallow: /*&from=
`;

/** Development and uat: nothing is crawled. */
export const ELSEWHERE_ROBOTS = `User-agent: *
Disallow: /
`;

/** The tab icon: a cream "C" on the Postcard teal, small enough to send
 * inline. Every page's head points to /favicon.svg; /favicon.ico answers
 * the same picture for browsers and crawlers that ask for that name. */
export const FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
  '<rect width="64" height="64" rx="14" fill="#0e6b64"/>' +
  '<path d="M44 22a14 14 0 1 0 0 20" fill="none" stroke="#f6e7d8" stroke-width="8" stroke-linecap="round"/>' +
  '</svg>';

/** A day: the icon rarely changes, and a new one shows by the next day. */
const FAVICON_CACHE = 'public, max-age=86400';

siteRouter.get(['/favicon.svg', '/favicon.ico'], (_req, res) => {
  res.setHeader('Cache-Control', FAVICON_CACHE);
  res.type('image/svg+xml').send(FAVICON_SVG);
});

/** The public pages that name themselves with a <link rel="canonical">, and
 * so the ones worth telling a crawler about. A coach's page is the coach's to
 * share, and every private link stays out, as in robots.txt. */
export const SITEMAP_PATHS = ['/', '/make-it-pay', '/private-lesson-scheduling', '/privacy', '/terms', '/sms'] as const;

/** Production's robots.txt also says where the sitemap is. Elsewhere nothing
 * is crawled, so it says nothing (and has no address to give without
 * APP_BASE_URL). */
siteRouter.get('/robots.txt', (_req, res) => {
  if (!isProductionSite()) {
    res.type('text/plain').send(ELSEWHERE_ROBOTS);
    return;
  }
  const sitemap = canonicalUrl('/sitemap.xml');
  res.type('text/plain').send(sitemap ? `${PRODUCTION_ROBOTS}\nSitemap: ${sitemap}\n` : PRODUCTION_ROBOTS);
});

/** The sitemap: each public page at its address on APP_BASE_URL, the same
 * address its canonical link gives. 404 when APP_BASE_URL is unset, because
 * a local run has no address to name. */
siteRouter.get('/sitemap.xml', (_req, res) => {
  const urls = SITEMAP_PATHS.map((path) => canonicalUrl(path));
  if (urls.some((url) => url === null)) {
    res.status(404).type('text/plain').send('Not found.');
    return;
  }
  const entries = urls.map((url) => `  <url><loc>${url}</loc></url>`).join('\n');
  res
    .setHeader('Cache-Control', 'public, max-age=3600')
    .type('application/xml')
    .send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`);
});

// /app is the coach's area; its home is the schedule, which sends a coach
// who is signed out to /signin.
siteRouter.get('/app', (_req, res) => {
  res.redirect(303, '/app/schedule');
});
