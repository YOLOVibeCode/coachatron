import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { seedCoachWithSession } from './helpers/fixtures.js';
import { createCoachSession } from '../src/domain/auth.js';

const REFERRAL_ENV = { COACH_INVITE_LINKS: 'referral', COACH_INVITES: undefined };

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('referral invite block shows reward copy and help link before payments connect', async () => {
  await withEnv(REFERRAL_ENV, async () => {
    await withRelay(async () => {
      const db = await freshDb();
      const seed = await seedCoachWithSession(db, { paymentsReady: false });
      const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
      await withServer(async (base) => {
        const page = await (await fetch(`${base}/app/payments`, { headers: { cookie } })).text();
        assert.match(page, /Invite a coach to Coachatron/);
        assert.match(page, /earn every time their clients pay them/);
        assert.match(page, /You earn 5% of every payment/);
        assert.match(page, /Your personal invite link is ready once payments are connected/);
        assert.match(page, /Finish connecting payments/);
        assert.match(page, /See how referral rewards work/);
        assert.doesNotMatch(page, /You can invite a coach once clients can pay you here/);
      });
    });
  });
});

test('referral help page answers common questions', async () => {
  await withEnv(REFERRAL_ENV, async () => {
    await withRelay(async () => {
      const db = await freshDb();
      const seed = await seedCoachWithSession(db);
      const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
      await withServer(async (base) => {
        const page = await (await fetch(`${base}/app/payments/referral-rewards`, { headers: { cookie } })).text();
        assert.match(page, /How referral rewards work/);
        assert.match(page, /Back to Payments/);
        assert.match(page, /Can I invite myself or a second account/);
      });
    });
  });
});