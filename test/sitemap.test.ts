import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { SITEMAP_PATHS } from '../src/routes/site.js';

/** Runs `fn` with these environment variables set (undefined: unset), then
 * puts them back. */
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

function locs(xml: string): string[] {
  return [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);
}

test('the sitemap lists the public pages at their addresses on APP_BASE_URL, as XML', async () => {
  await freshDb();
  await withEnv(PRODUCTION, () =>
    withServer(async (base) => {
      const res = await fetch(`${base}/sitemap.xml`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /^application\/xml/);
      assert.equal(res.headers.get('x-robots-tag'), null, 'production may index it');
      const xml = await res.text();
      assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
      assert.deepEqual(
        locs(xml),
        SITEMAP_PATHS.map((path) => `https://coachatron.com${path}`),
      );
      assert.deepEqual(SITEMAP_PATHS, ['/', '/make-it-pay', '/private-lesson-scheduling', '/privacy', '/terms', '/sms']);
    }),
  );
});

test('every listed page answers 200 and names the same address in its canonical link', async () => {
  await freshDb();
  await withEnv(PRODUCTION, () =>
    withServer(async (base) => {
      for (const path of SITEMAP_PATHS) {
        const res = await fetch(`${base}${path}`);
        assert.equal(res.status, 200, path);
        const page = await res.text();
        assert.match(page, new RegExp(`<link rel="canonical" href="https://coachatron\\.com${path === '/' ? '/' : path}">`), `${path} names itself`);
      }
    }),
  );
});

test('the sitemap names no private link, coach page or screen', async () => {
  await freshDb();
  await withEnv(PRODUCTION, () =>
    withServer(async (base) => {
      const xml = await (await fetch(`${base}/sitemap.xml`)).text();
      for (const path of ['/app', '/booking/', '/offer/', '/start/', '/p/', '/i/', '/c/', '/signin', '/my']) {
        assert.equal(xml.includes(`coachatron.com${path}`), false, `${path} is not listed`);
      }
      assert.doesNotMatch(xml, /[?&]from=/);
    }),
  );
});

test('production robots.txt says where the sitemap is; elsewhere it stays closed and says nothing', async () => {
  await freshDb();
  await withEnv(PRODUCTION, () =>
    withServer(async (base) => {
      const robots = await (await fetch(`${base}/robots.txt`)).text();
      assert.match(robots, /^Sitemap: https:\/\/coachatron\.com\/sitemap\.xml$/m);
      assert.match(robots, /^Disallow: \/app$/m, 'the private rules are still there');
    }),
  );
  for (const appEnv of [undefined, 'uat', 'dev']) {
    await withEnv({ APP_ENV: appEnv, APP_BASE_URL: 'https://uat.coachatron.com' }, () =>
      withServer(async (base) => {
        const robots = await (await fetch(`${base}/robots.txt`)).text();
        assert.equal(robots, 'User-agent: *\nDisallow: /\n', String(appEnv));
      }),
    );
  }
});

test('production robots.txt without APP_BASE_URL names no sitemap, and the sitemap is a 404', async () => {
  await freshDb();
  await withEnv({ APP_ENV: 'production', APP_BASE_URL: undefined }, () =>
    withServer(async (base) => {
      const robots = await (await fetch(`${base}/robots.txt`)).text();
      assert.doesNotMatch(robots, /Sitemap:/i);
      assert.equal((await fetch(`${base}/sitemap.xml`)).status, 404);
    }),
  );
});
