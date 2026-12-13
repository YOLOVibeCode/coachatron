import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withServer } from './helpers/server.js';
import { platformFeePercent } from '../src/config.js';
import { jsonLdScript, platformFeeCapWords } from '../src/lib/html.js';
import {
  feeOfferDescription,
  HOME_SEO_DESCRIPTION,
  HOME_SEO_TITLE,
  PRIVATE_LESSONS_DESCRIPTION,
  PRIVATE_LESSONS_PATH,
  PRIVATE_LESSONS_TITLE,
  softwareApplicationJsonLd,
} from '../src/lib/seo.js';
import { SITEMAP_PATHS } from '../src/routes/site.js';

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const apply = (values: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  apply(vars);
  try {
    await fn();
  } finally {
    apply(before);
  }
}

const PRODUCTION = { APP_ENV: 'production', APP_BASE_URL: 'https://coachatron.com' };

interface AppData {
  '@type': string;
  name: string;
  url?: string;
  offers: { price: string; priceCurrency: string; description: string };
}

function decode(text: string): string {
  return text.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"');
}

function titleOf(page: string): string {
  return decode(page.match(/<title>([^<]*)<\/title>/)?.[1] ?? '');
}

function descriptionOf(page: string): string {
  return decode(page.match(/<meta name="description" content="([^"]*)">/)?.[1] ?? '');
}

function jsonLdBlocks(page: string): unknown[] {
  return [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
}

test('search titles stay under 60 characters and descriptions under 155', () => {
  for (const title of [HOME_SEO_TITLE, PRIVATE_LESSONS_TITLE]) {
    assert.ok(title.length <= 60, `${title} is ${title.length}`);
    assert.match(title, /\| Coachatron$/);
  }
  for (const description of [HOME_SEO_DESCRIPTION, PRIVATE_LESSONS_DESCRIPTION]) {
    assert.ok(description.length <= 155, `${description.length}: ${description}`);
  }
  assert.match(HOME_SEO_TITLE, /Private Lesson Booking/);
  assert.match(PRIVATE_LESSONS_TITLE, /Private Lesson Scheduling/);
});

test('the home page carries the keyword title and description, and keeps its headline', async () => {
  await withServer(async (base) => {
    const page = await (await fetch(`${base}/`)).text();
    assert.equal(titleOf(page), HOME_SEO_TITLE);
    assert.equal(descriptionOf(page), HOME_SEO_DESCRIPTION);
    assert.match(page, /<meta property="og:title" content="Private Lesson Booking and Payments App \| Coachatron">/);
    assert.match(page, /headline-line">Say your week\.<\/span>/);
    assert.match(page, /headline-line">Start taking bookings\.<\/span>/);
    assert.match(page, /give you a link clients can book and pay on, in about five minutes/);
    assert.match(page, new RegExp(`href="${PRIVATE_LESSONS_PATH}">Private lesson scheduling with Coachatron<`));
  });
});

test('the home page has one SoftwareApplication block whose offer uses the fee the checkout charges', async () => {
  await withEnv({ ...PRODUCTION, PLATFORM_FEE_BPS: '200', PLATFORM_FEE_CAP_CENTS: '7900' }, () =>
    withServer(async (base) => {
      const page = await (await fetch(`${base}/`)).text();
      const blocks = jsonLdBlocks(page);
      assert.equal(blocks.length, 1);
      const app = blocks[0] as AppData;
      assert.equal(app['@type'], 'SoftwareApplication');
      assert.equal(app.name, 'Coachatron');
      assert.equal(app.url, 'https://coachatron.com/');
      assert.equal(app.offers.price, '0');
      assert.equal(app.offers.priceCurrency, 'USD');
      assert.equal(app.offers.description, 'Free to start. Coachatron keeps 2% of each client payment, never more than $79 a month. Card processing is extra.');
      assert.match(
        page,
        /We only take 2% when a client pays you\. Money goes straight to your own account/,
      );
    }),
  );
});

test('the offer follows PLATFORM_FEE_BPS and drops the cap words when no cap is set', async () => {
  await withEnv({ PLATFORM_FEE_BPS: '250', PLATFORM_FEE_CAP_CENTS: undefined, APP_BASE_URL: undefined }, async () => {
    assert.equal(feeOfferDescription(), `Free to start. Coachatron keeps ${platformFeePercent()} of each client payment. Card processing is extra.`);
    assert.equal(platformFeePercent(), '2.5%');
    assert.equal(platformFeeCapWords(), '');
    const app = softwareApplicationJsonLd() as unknown as AppData;
    assert.equal('url' in app, false, 'no address without APP_BASE_URL');
    assert.equal(app.offers.description, feeOfferDescription());
  });
});

test('a JSON-LD block cannot close its own script tag', () => {
  const out = jsonLdScript({ name: '</script><script>alert(1)</script>' });
  assert.equal(out.match(/<\/script>/g)?.length, 1);
  assert.match(out, /\\u003c\/script>/);
  assert.deepEqual(JSON.parse(out.replace(/^<script[^>]*>|<\/script>$/g, '')), { name: '</script><script>alert(1)</script>' });
});

test('the private lesson page answers 200 with its own title, canonical link and the live fee', async () => {
  await withEnv({ ...PRODUCTION, PLATFORM_FEE_BPS: '200', PLATFORM_FEE_CAP_CENTS: '7900' }, () =>
    withServer(async (base) => {
      const res = await fetch(`${base}${PRIVATE_LESSONS_PATH}`);
      assert.equal(res.status, 200);
      const page = await res.text();
      assert.equal(titleOf(page), PRIVATE_LESSONS_TITLE);
      assert.equal(descriptionOf(page), PRIVATE_LESSONS_DESCRIPTION);
      assert.match(page, /<link rel="canonical" href="https:\/\/coachatron\.com\/private-lesson-scheduling">/);
      assert.match(page, /<h1>[\s\S]*Private lesson scheduling[\s\S]*<\/h1>/);
      assert.match(
        page,
        /We only take 2% when a client pays you\. Money goes straight to your own account/,
      );
      assert.match(page, /held for 15 minutes/);
      assert.match(page, /href="\/#week">Set it up</);
      assert.equal(jsonLdBlocks(page).length, 0);
      assert.doesNotMatch(page, /coachup|invite-only/i);
    }),
  );
});

test('the private lesson page says invite-only while coach invites are on', async () => {
  await withEnv({ COACH_INVITES: 'email:coach@example.com' }, () =>
    withServer(async (base) => {
      const page = await (await fetch(`${base}${PRIVATE_LESSONS_PATH}`)).text();
      assert.match(page, /Coachatron is invite-only while we test/);
      assert.match(page, /mailto:support@coachatron\.com\?subject=Coachatron%20invite%20request/);
    }),
  );
});

test('the private lesson page is in the sitemap, and uat stays closed to crawlers', async () => {
  assert.ok((SITEMAP_PATHS as readonly string[]).includes(PRIVATE_LESSONS_PATH));
  await withEnv({ APP_ENV: 'uat', APP_BASE_URL: 'https://uat.coachatron.com' }, () =>
    withServer(async (base) => {
      const res = await fetch(`${base}${PRIVATE_LESSONS_PATH}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-robots-tag'), 'noindex');
      assert.equal(await (await fetch(`${base}/robots.txt`)).text(), 'User-agent: *\nDisallow: /\n');
    }),
  );
});
