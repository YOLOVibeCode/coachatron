import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { createCoach, createCoachSession } from '../src/domain/auth.js';
import { standardFeeCents } from '../src/domain/feeCredit.js';
import { DEFAULT_PLATFORM_FEE_BPS, platformFeeBps, platformFeePercent } from '../src/config.js';

// Coachatron's fee comes from PLATFORM_FEE_BPS, read at call time, so each
// environment moves together with its relay Connect row (docs/PLATFORM.md §1.1).

// These pages are read with no monthly cap; test/fee-cap.test.ts reads them
// with one. Each test file runs in its own process.
delete process.env.PLATFORM_FEE_CAP_CENTS;

const saved = process.env.PLATFORM_FEE_BPS;
afterEach(() => {
  if (saved === undefined) delete process.env.PLATFORM_FEE_BPS;
  else process.env.PLATFORM_FEE_BPS = saved;
});

function setRate(value: string | undefined): void {
  if (value === undefined) delete process.env.PLATFORM_FEE_BPS;
  else process.env.PLATFORM_FEE_BPS = value;
}

test('unset, the fee is 15% (QA pricing, 2026-12-13)', () => {
  setRate(undefined);
  assert.equal(DEFAULT_PLATFORM_FEE_BPS, 1500);
  assert.equal(platformFeeBps(), 1500);
  assert.equal(platformFeePercent(), '15%');
});

test('a whole number of basis points from 0 to 1000 is the rate; anything else is the default', () => {
  const cases: Array<[string, number]> = [
    ['500', 500],
    [' 250 ', 250],
    ['0', 0],
    ['1000', 1000],
    ['', 1500],
    ['   ', 1500],
    ['10001', 1500],
    ['2.5', 1500],
    ['-1', 1500],
    ['5%', 1500],
    ['abc', 1500],
    ['12345', 1500],
  ];
  for (const [raw, bps] of cases) {
    setRate(raw);
    assert.equal(platformFeeBps(), bps, JSON.stringify(raw));
  }
});

test('the rate as a coach reads it', () => {
  for (const [raw, percent] of [
    ['200', '2%'],
    ['250', '2.5%'],
    ['500', '5%'],
    ['0', '0%'],
  ]) {
    setRate(raw);
    assert.equal(platformFeePercent(), percent);
  }
});

test('the standard fee follows the rate, rounded down to the cent', () => {
  setRate(undefined);
  assert.equal(standardFeeCents(3500), 525, '15% of $35.00');
  assert.equal(standardFeeCents(6000), 900, '15% of $60.00');
  assert.equal(standardFeeCents(49), 7);
  setRate('500');
  assert.equal(standardFeeCents(3500), 175, '5% of $35.00');
  assert.equal(standardFeeCents(6000), 300);
});

test("the landing page's pricing names the rate in force", async () => {
  await withServer(async (base) => {
    setRate(undefined);
    const now = await (await fetch(`${base}/`)).text();
    assert.match(now, /Free to start\. We only take 15% when a client pays you/);
    assert.doesNotMatch(now, /5% when they pay/);

    setRate('500');
    const before = await (await fetch(`${base}/`)).text();
    assert.match(before, /Free to start\. We only take 5% when a client pays you/);
  });
});

test('Payments names the rate in force before a coach connects', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const coach = await createCoach(db, { name: 'Pat Rate', phone: '+15550104050', email: 'rate@example.com', tz: 'America/Chicago' });
    const cookie = `cx_session=${await createCoachSession(db, coach.id)}`;
    await withServer(async (base) => {
      const page = async () => (await fetch(`${base}/app/payments`, { headers: { cookie } })).text();
      setRate(undefined);
      assert.match(await page(), /Coachatron keeps 15% of each payment/);
      setRate('250');
      assert.match(await page(), /Coachatron keeps 2\.5% of each payment/);
    });
  });
});
