import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { seedCoachWithSession } from './helpers/fixtures.js';
import { createCoachSession, getConnectRecipientKey } from '../src/domain/auth.js';

async function paymentsHtml(base: string, cookie: string, query = '') {
  const res = await fetch(`${base}/app/payments${query}`, { headers: { cookie } });
  assert.equal(res.status, 200);
  return res.text();
}

test('Payments puts the disconnect banner above This week and not at the bottom', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { paymentsReady: false });
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const started = await fetch(`${base}/app/money/payments`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ agree: '1' }),
        redirect: 'manual',
      });
      assert.equal(started.status, 303);

      const page = await paymentsHtml(base, cookie);
      const bannerAt = page.indexOf('class="payments-banner"');
      const weekAt = page.indexOf('This week');
      const nextWeekAt = page.indexOf('If every spot next week is booked');
      assert.ok(bannerAt >= 0 && weekAt > bannerAt, 'banner precedes This week');
      assert.match(page, /Finish connecting payments to open your booking page\./);
      assert.match(page, /<button type="submit" class="action">Finish connecting payments<\/button>/);
      const tail = page.slice(nextWeekAt);
      assert.doesNotMatch(tail, /Finish connecting payments to open your booking page\./, 'no duplicate banner after next-week card');
      assert.doesNotMatch(tail, /Finish setting up your payment account/);
    });
  });
});

test('Payments shows session credits and next week as side-by-side stat tiles', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { paymentsReady: false });
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      relay.enableCharges('coachatron', getConnectRecipientKey(seed.coach));
      const page = await paymentsHtml(base, cookie);
      assert.match(page, /<div class="pair payments-summary-pair">/);
      assert.match(page, /<span>Session credits<\/span>/);
      assert.match(page, /<span>Next week<\/span>/);
      const pairStart = page.indexOf('payments-summary-pair');
      const owedAt = page.indexOf('You owe assistants');
      const slice = owedAt > pairStart ? page.slice(pairStart, owedAt) : page.slice(pairStart, pairStart + 800);
      assert.doesNotMatch(slice, /money-figure/);
    });
  });
});

test('Payments with charges on shows no clients-cannot-book banner', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { paymentsReady: false });
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      await fetch(`${base}/app/money/payments`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ agree: '1' }),
        redirect: 'manual',
      });
      relay.enableCharges('coachatron', getConnectRecipientKey(seed.coach));
      const page = await paymentsHtml(base, cookie);
      assert.doesNotMatch(page, /Clients can't book yet/);
      assert.match(page, /money-card-hero-label">You receive, after fees/);
      assert.match(page, /Coachatron keeps 2% of each payment/);
    });
  });
});