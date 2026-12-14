import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withServer } from './helpers/server.js';
import { platformFeePercent } from '../src/config.js';

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const prior = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    prior.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('GET /make-it-pay returns 200 with no database, and says why someone might use it', async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/make-it-pay`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /Find what you love/);
    assert.match(body, /Make it pay/);
    assert.match(body, /class="site-brand"[^>]*>Coachatron</);
    assert.match(body, /AI is going to take a lot of jobs/);
    assert.match(body, /id="the-squeeze"/);
    assert.match(body, /Capitalism prices people/);
    assert.match(body, /id="ways"/);
    assert.match(body, /You love soccer/);
    assert.match(body, /Your kid loves skateboarding/);
    assert.match(body, /id="the-tool"/);
    assert.match(body, /We only take [\d.]+% when a client pays you/);
    assert.match(body, new RegExp(platformFeePercent().replace('.', '\\.')));
    assert.match(body, /href="\/#week">Set it up</);
    assert.match(body, /href="\/signin">Sign in</);
    assert.match(body, /property="og:title"/);
    assert.doesNotMatch(body, /\/make-it-pay\/soccer|goalie|goalkeeper/i);
  });
});

test('the home page points at /make-it-pay without putting a sport in the URL', async () => {
  await withServer(async (base) => {
    const body = await (await fetch(`${base}/`)).text();
    assert.match(body, /href="\/make-it-pay"/);
    assert.doesNotMatch(body, /href="\/[^"]*soccer/i);
  });
});

test('/make-it-pay names the live fee rate from PLATFORM_FEE_BPS', async () => {
  await withEnv({ PLATFORM_FEE_BPS: '200' }, async () => {
    await withServer(async (base) => {
      const body = await (await fetch(`${base}/make-it-pay`)).text();
      assert.match(body, /We only take 2% when a client pays you/);
    });
  });
});
