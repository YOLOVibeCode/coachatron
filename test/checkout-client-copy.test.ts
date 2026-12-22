import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { seedCoachWithSession, seedPackage } from './helpers/fixtures.js';
import { createPlan } from '../src/domain/pricing.js';
import { coachChooses, cancelBy, startsInHours } from './helpers/cancel-refund.js';

async function bookSession(base: string, handle: string, sessionId: number): Promise<string> {
  const book = await fetch(`${base}/c/${handle}/sessions/${sessionId}/book`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ athlete_name: 'Rae', contact_phone: '5551112222' }),
    redirect: 'manual',
  });
  assert.equal(book.status, 303);
  const path = book.headers.get('location') ?? '';
  const checkout = await (await fetch(new URL(path, base))).text();
  return checkout;
}

test('session checkout: one pay button, parent-friendly copy, no pack upsell', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { capacity: 3, priceCents: 6000 });
    await startsInHours(db, seed.sessionId, 72);
    await seedPackage(db, seed.coach.id, 4, 8500);
    await coachChooses(db, seed.coach.id, 'credit');
    await withServer(async (base) => {
      const body = await bookSession(base, seed.coach.handle, seed.sessionId);
      const by = await cancelBy(db, seed.sessionId);
      assert.match(body, /You'll pay securely on the next page/);
      assert.match(body, /Coachatron never sees your card details/);
      assert.match(body, new RegExp(`Cancel until ${by.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} and you get a session credit\\.`));
      assert.match(body, /Pay \$60\.00/);
      assert.doesNotMatch(body, /this session only/);
      assert.doesNotMatch(body, /Buy /);
    });
  });
});

test('pack Book flow: checkout offers only the chosen package', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { capacity: 3, priceCents: 6000 });
    await startsInHours(db, seed.sessionId, 72);
    const packageId = await seedPackage(db, seed.coach.id, 4, 8500);
    await withServer(async (base) => {
      const form = await (await fetch(`${base}/c/${seed.coach.handle}/packages/${packageId}/book`)).text();
      assert.match(form, /You are buying 10-pack/);
      const book = await fetch(`${base}/c/${seed.coach.handle}/packages/${packageId}/book`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ athlete_name: 'Rae', contact_phone: '5551113333' }),
        redirect: 'manual',
      });
      assert.equal(book.status, 303);
      const checkoutPath = book.headers.get('location') ?? '';
      assert.match(checkoutPath, /intent=package/);
      const checkout = await (await fetch(new URL(checkoutPath, base))).text();
      assert.match(checkout, /Buy 10-pack — 4 sessions for \$85\.00/);
      assert.doesNotMatch(checkout, /Pay \$60/);
    });
  });
});

test('plan Book flow: checkout offers only the chosen one-time pack', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { capacity: 3 });
    await startsInHours(db, seed.sessionId, 72);
    await createPlan(db, seed.coach.id, 'Four pack', 12000, 4);
    const planId = (await db.query<{ id: number }>('select id from plan where coach_id = $1', [seed.coach.id])).rows[0].id;
    await withServer(async (base) => {
      const book = await fetch(`${base}/c/${seed.coach.handle}/plans/${planId}/book`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ athlete_name: 'Rae', contact_phone: '5551114444' }),
        redirect: 'manual',
      });
      assert.equal(book.status, 303);
      const checkoutPath = book.headers.get('location') ?? '';
      assert.match(checkoutPath, /intent=plan/);
      const checkout = await (await fetch(new URL(checkoutPath, base))).text();
      assert.match(checkout, /Buy Four pack — 4 sessions for \$120\.00, one-time/);
      assert.doesNotMatch(checkout, /Pay \$/);
    });
  });
});