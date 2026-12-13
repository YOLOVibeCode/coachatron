import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { seedBookedSession, seedCoachWithSession } from './helpers/fixtures.js';
import { feeThisMonth } from './helpers/fee-credit.js';
import { platformFeeCapCents } from '../src/config.js';
import {
  availableFeeCredit,
  CAP_SETTLE_WAIT_MS,
  calendarMonth,
  planFeeCheckout,
  settleMonthlyCaps,
  standardFeeCents,
} from '../src/domain/feeCredit.js';
import { platformFeeDisclosure, platformFeeDisclosureLowered } from '../src/lib/html.js';
import { runTick } from '../src/jobs/tick.js';
import { runMigrations } from '../src/db/migrate.js';
import { readFileSync } from 'node:fs';
import type { DbClient } from '../src/db/client.js';

/** Never more than a set amount of Coachatron fees in a calendar month, per
 * coach (PLATFORM_FEE_CAP_CENTS, SPEC.md §9.3): the setting, the plan's
 * arithmetic, the words, and the month-end settling that gives back what a
 * month took above the cap. The checkouts that keep a month under it are
 * tested in test/fee-credit-checkout.test.ts. This file runs at the 2%
 * default rate. */

const NAMES = ['PLATFORM_FEE_CAP_CENTS', 'PLATFORM_FEE_BPS', 'APP_ENV', 'RAILWAY_ENVIRONMENT_NAME', 'COACH_INVITE_LINKS'] as const;
const saved = Object.fromEntries(NAMES.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function setEnv(vars: Partial<Record<(typeof NAMES)[number], string | undefined>>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

const CAP = '7900';

// ---- The setting ----

test('unset, blank, 0 or not a whole number of cents: no cap', () => {
  for (const raw of [undefined, '', '  ', '0', '00', '79.00', '$79', '-7900', 'abc', '12345678']) {
    setEnv({ PLATFORM_FEE_CAP_CENTS: raw });
    assert.equal(platformFeeCapCents(), null, JSON.stringify(raw));
  }
  for (const [raw, cents] of [
    ['7900', 7900],
    [' 7900 ', 7900],
    ['1', 1],
    ['9999999', 9_999_999],
  ] as const) {
    setEnv({ PLATFORM_FEE_CAP_CENTS: raw });
    assert.equal(platformFeeCapCents(), cents);
  }
});

// ---- The plan ----

test('the plan with a cap at 2%: what the parent is charged and what comes off always add up to the standard fee', () => {
  setEnv({ PLATFORM_FEE_BPS: '200' });
  // $100.00 with $1.50 left under the cap: the fee is $1.50 and the cap takes 50 cents.
  assert.deepEqual(planFeeCheckout(10_000, 0, 150), { fullFeeCents: 200, feeBps: 150, feeCents: 150, useCents: 0, capOffCents: 50 });
  // With 30 cents of credit as well: the fee is $1.20 and the 30 cents are used.
  assert.deepEqual(planFeeCheckout(10_000, 30, 150), { fullFeeCents: 200, feeBps: 120, feeCents: 120, useCents: 30, capOffCents: 50 });
  // $33.33 with 40 cents left: the relay's rounding asks 121 basis points for a fee of exactly 40 cents.
  assert.deepEqual(planFeeCheckout(3333, 0, 40), { fullFeeCents: 66, feeBps: 121, feeCents: 40, useCents: 0, capOffCents: 26 });

  const availables = [0, 1, 7, 60, 500, 1_000_000];
  const lefts = [null, -250, 0, 1, 2, 37, 100, 199, 200, 500, 10_000];
  for (let amount = 50; amount <= 30_000; amount += 37) {
    const full = standardFeeCents(amount);
    for (const available of availables) {
      for (const left of lefts) {
        const plan = planFeeCheckout(amount, available, left);
        const capped = left === null ? full : Math.min(full, Math.max(left, 0));
        const label = `${amount} with ${available} and ${left} left`;
        if (!plan) {
          // Nothing comes off only when the fee cannot go lower than it is.
          assert.ok(Math.max(capped - Math.min(available, capped), 1) >= full || full <= 1 || amount > 10_000, label);
          continue;
        }
        assert.equal(plan.fullFeeCents, full, label);
        assert.equal(plan.feeCents + plan.useCents + plan.capOffCents, full, label);
        assert.ok(plan.feeCents >= 1, `${label}: at least 1 cent of fee stays`);
        assert.ok(plan.useCents >= 0 && plan.useCents <= available, `${label}: never more credit than there is`);
        assert.ok(plan.capOffCents >= 0 && plan.capOffCents <= full - capped, `${label}: the cap takes off no more than it must`);
        assert.equal(plan.feeCents, Math.floor((amount * plan.feeBps) / 10_000), `${label}: the fee the relay takes at that rate`);
        // What counts toward the cap (fee and credit) is the room left, or 1 cent above it with less than 1 cent of room.
        if (left !== null) assert.ok(plan.feeCents + plan.useCents <= Math.max(capped, 1) + Math.ceil(amount / 10_000), label);
        if (left === null) assert.equal(plan.capOffCents, 0, `${label}: no cap, nothing taken off by one`);
      }
    }
  }
});

// ---- The words ----

test('the fee line and the landing page name the cap while it is set', async () => {
  setEnv({ PLATFORM_FEE_BPS: undefined, PLATFORM_FEE_CAP_CENTS: CAP });
  assert.equal(
    platformFeeDisclosure(),
    "Coachatron keeps 15% of each payment, never more than $79 a month, plus the card company's processing fee from your account.",
  );
  assert.equal(
    platformFeeDisclosureLowered(),
    "Coachatron keeps up to 15% of each payment, never more than $79 a month, plus the card company's processing fee from your account.",
  );
  await withServer(async (base) => {
    assert.match(
      await (await fetch(`${base}/`)).text(),
      /Free to start\. We only take 15% when a client pays you\. Money goes straight to your own account/,
    );
    setEnv({ PLATFORM_FEE_CAP_CENTS: undefined });
    const page = await (await fetch(`${base}/`)).text();
    assert.match(page, /Free to start\. We only take 15% when a client pays you/);
    assert.doesNotMatch(page, /never more than/);
  });
  assert.equal(platformFeeDisclosure(), "Coachatron keeps 15% of each payment, plus the card company's processing fee from your account.");
});

// ---- Settling each month ----

/** A coach in America/Chicago. November 2026 there runs from
 * 2026-11-01T05:00Z to 2026-12-01T06:00Z, so it is settled from
 * 2026-12-08T06:00Z on. */
async function chicagoCoach(db: DbClient): Promise<{ coachId: number; sessionId: number }> {
  const seed = await seedCoachWithSession(db, { capacity: 20, priceCents: 3500 });
  assert.equal(seed.coach.tz, 'America/Chicago');
  return { coachId: seed.coach.id, sessionId: seed.sessionId };
}

const NOVEMBER_SETTLES = new Date('2026-12-08T06:00:00Z');

async function capRows(db: DbClient, coachId: number): Promise<Array<{ amount_cents: number; period: string; usable_at: Date }>> {
  const rows = await db.query<{ amount_cents: number; period: string; usable_at: string | Date }>(
    "select amount_cents, period, usable_at from fee_credit where coach_id = $1 and source = 'cap' order by id",
    [coachId],
  );
  return rows.rows.map((r) => ({ ...r, usable_at: new Date(r.usable_at) }));
}

async function settledMonths(db: DbClient, coachId: number): Promise<Array<{ period: string; counted_cents: number; cap_cents: number; over_cents: number }>> {
  const rows = await db.query<{ period: string; counted_cents: number; cap_cents: number; over_cents: number }>(
    'select period, counted_cents, cap_cents, over_cents from fee_cap_month where coach_id = $1 order by period',
    [coachId],
  );
  return rows.rows;
}

test('November in Chicago is a calendar month in that zone', () => {
  assert.deepEqual(calendarMonth(new Date('2026-11-15T12:00:00Z'), 'America/Chicago'), {
    from: new Date('2026-11-01T05:00:00Z'),
    until: new Date('2026-12-01T06:00:00Z'),
    period: '2026-11',
  });
  assert.equal(calendarMonth(new Date('2026-12-01T05:59:59Z'), 'America/Chicago').period, '2026-11');
  assert.equal(calendarMonth(new Date('2026-12-01T06:00:00Z'), 'America/Chicago').period, '2026-12');
  assert.equal(calendarMonth(new Date('2026-12-31T12:00:00Z'), 'Pacific/Auckland').period, '2027-01');
});

test('a week after a month ends, what it took above the cap becomes fee credit, once', async () => {
  setEnv({ PLATFORM_FEE_CAP_CENTS: CAP, APP_ENV: undefined, RAILWAY_ENVIRONMENT_NAME: undefined });
  const db = await freshDb();
  const { coachId } = await chicagoCoach(db);
  const a = await feeThisMonth(db, coachId, 5000, { paidAt: new Date('2026-11-10T18:00:00Z') });
  const b = await feeThisMonth(db, coachId, 4000, { paidAt: new Date('2026-11-20T18:00:00Z') });

  assert.equal(CAP_SETTLE_WAIT_MS, 7 * 24 * 60 * 60 * 1000);
  assert.equal(await settleMonthlyCaps(db, new Date(NOVEMBER_SETTLES.getTime() - 1)), 0, 'not before a week has passed');
  assert.deepEqual(await capRows(db, coachId), []);

  assert.equal(await settleMonthlyCaps(db, NOVEMBER_SETTLES), 1);
  assert.deepEqual(await capRows(db, coachId), [{ amount_cents: 1100, period: '2026-11', usable_at: NOVEMBER_SETTLES }]);
  assert.deepEqual(await settledMonths(db, coachId), [{ period: '2026-11', counted_cents: 9000, cap_cents: 7900, over_cents: 1100 }]);
  // It comes off the coach's next fees, whether or not invites lower fees.
  assert.equal(await availableFeeCredit(db, coachId, NOVEMBER_SETTLES, { inviteSources: false }), 1100);
  const marked = await db.query('select 1 from payment_fee where payment_ref = any($1) and cap_settled_at is not null', [[a, b]]);
  assert.equal(marked.rows.length, 2);

  // Settling again changes nothing.
  assert.equal(await settleMonthlyCaps(db, new Date(NOVEMBER_SETTLES.getTime() + 60_000)), 0);
  assert.equal((await capRows(db, coachId)).length, 1);
});

test("what counts: the coach's own month, the fee and the credit used on it, a fee nobody could name at the standard rate; not a refund, not a payment from before the cap", async () => {
  setEnv({ PLATFORM_FEE_CAP_CENTS: CAP, PLATFORM_FEE_BPS: '200', APP_ENV: undefined, RAILWAY_ENVIRONMENT_NAME: undefined });
  const db = await freshDb();
  const { coachId, sessionId } = await chicagoCoach(db);
  // 11:30 at night on November 30 in Chicago: November.
  await feeThisMonth(db, coachId, 3000, { paidAt: new Date('2026-12-01T05:30:00Z') });
  // Half past midnight on December 1: December, not settled yet.
  await feeThisMonth(db, coachId, 9999, { paidAt: new Date('2026-12-01T06:30:00Z') });
  // Refunded.
  const refunded = await feeThisMonth(db, coachId, 9999, { paidAt: new Date('2026-11-15T18:00:00Z') });
  await db.query("insert into refund (coach_id, payment_ref, status) values ($1, $2, 'refunded')", [coachId, refunded]);
  // Paid before a cap was set.
  await feeThisMonth(db, coachId, 9999, { paidAt: new Date('2026-11-16T18:00:00Z'), capCents: null });
  // $40.00 of fee and 9 dollars of fee credit used on it.
  const bookingId = await seedBookedSession(db, sessionId, 'Credit Payer', '+15550007001');
  const used = await db.query<{ id: number }>(
    `insert into fee_checkout (coach_id, booking_id, buyer_ref, amount_cents, full_fee_cents, fee_bps, fee_cents, use_cents, status, idem_key, live, held_until, payment_ref)
     values ($1, $2, 'b', 245000, 4900, 163, 4000, 900, 'spent', 'used-credit', false, now(), 'ns_pay_used_credit') returning id`,
    [coachId, bookingId],
  );
  await db.query(
    `insert into payment_fee (payment_ref, coach_id, amount_cents, fee_cents, fee_source, live, from_payment_id, fee_checkout_id, paid_at, month_cap_cents)
     values ('ns_pay_used_credit', $1, 245000, 4000, 'checkout', false, true, $2, '2026-11-17T18:00:00Z', 7900)`,
    [coachId, used.rows[0].id],
  );
  // A fee nobody could name: $100.00 at 2%.
  await db.query(
    `insert into payment_fee (payment_ref, coach_id, amount_cents, fee_cents, fee_source, live, from_payment_id, paid_at, month_cap_cents)
     values ('ns_pay_unknown_fee', $1, 10000, null, 'unknown', false, true, '2026-11-18T18:00:00Z', 7900)`,
    [coachId],
  );

  assert.equal(await settleMonthlyCaps(db, NOVEMBER_SETTLES), 1, 'November only');
  // 3000 + 4000 + 900 + 200.
  assert.deepEqual(await settledMonths(db, coachId), [{ period: '2026-11', counted_cents: 8100, cap_cents: 7900, over_cents: 200 }]);
  assert.deepEqual((await capRows(db, coachId)).map((r) => r.amount_cents), [200]);
});

test('a month under the cap is settled with nothing given back, and a payment recorded after its month was settled changes nothing', async () => {
  setEnv({ PLATFORM_FEE_CAP_CENTS: CAP, APP_ENV: undefined, RAILWAY_ENVIRONMENT_NAME: undefined });
  const db = await freshDb();
  const { coachId } = await chicagoCoach(db);
  await feeThisMonth(db, coachId, 5000, { paidAt: new Date('2026-11-10T18:00:00Z') });
  assert.equal(await settleMonthlyCaps(db, NOVEMBER_SETTLES), 1);
  assert.deepEqual(await settledMonths(db, coachId), [{ period: '2026-11', counted_cents: 5000, cap_cents: 7900, over_cents: 0 }]);
  assert.deepEqual(await capRows(db, coachId), []);

  const late = await feeThisMonth(db, coachId, 9000, { paidAt: new Date('2026-11-29T18:00:00Z') });
  await settleMonthlyCaps(db, new Date(NOVEMBER_SETTLES.getTime() + 60_000));
  assert.deepEqual(await capRows(db, coachId), []);
  assert.equal((await settledMonths(db, coachId))[0].counted_cents, 5000);
  const marked = await db.query('select 1 from payment_fee where payment_ref = $1 and cap_settled_at is not null', [late]);
  assert.equal(marked.rows.length, 1, 'and it is not looked at again');
});

test('the lowest cap in force on any of the month\'s payments is the month\'s cap', async () => {
  setEnv({ PLATFORM_FEE_CAP_CENTS: CAP, APP_ENV: undefined, RAILWAY_ENVIRONMENT_NAME: undefined });
  const db = await freshDb();
  const { coachId } = await chicagoCoach(db);
  await feeThisMonth(db, coachId, 4000, { paidAt: new Date('2026-11-10T18:00:00Z'), capCents: 9900 });
  await feeThisMonth(db, coachId, 4000, { paidAt: new Date('2026-11-20T18:00:00Z'), capCents: 7900 });
  await settleMonthlyCaps(db, NOVEMBER_SETTLES);
  assert.deepEqual(await settledMonths(db, coachId), [{ period: '2026-11', counted_cents: 8000, cap_cents: 7900, over_cents: 100 }]);
});

test('in production only live money counts toward the cap', async () => {
  setEnv({ PLATFORM_FEE_CAP_CENTS: CAP, APP_ENV: 'production' });
  const db = await freshDb();
  const { coachId } = await chicagoCoach(db);
  await feeThisMonth(db, coachId, 5000, { paidAt: new Date('2026-11-10T18:00:00Z'), live: true });
  await feeThisMonth(db, coachId, 5000, { paidAt: new Date('2026-11-11T18:00:00Z'), live: false });
  await settleMonthlyCaps(db, NOVEMBER_SETTLES);
  assert.deepEqual(await settledMonths(db, coachId), [{ period: '2026-11', counted_cents: 5000, cap_cents: 7900, over_cents: 0 }]);
  assert.deepEqual(await capRows(db, coachId), []);
});

test('the month is settled even after the cap is unset, since its payments were promised it', async () => {
  setEnv({ PLATFORM_FEE_CAP_CENTS: CAP, APP_ENV: undefined, RAILWAY_ENVIRONMENT_NAME: undefined });
  const db = await freshDb();
  const { coachId } = await chicagoCoach(db);
  await feeThisMonth(db, coachId, 8000, { paidAt: new Date('2026-11-10T18:00:00Z') });
  setEnv({ PLATFORM_FEE_CAP_CENTS: undefined });
  await settleMonthlyCaps(db, NOVEMBER_SETTLES);
  assert.deepEqual((await capRows(db, coachId)).map((r) => r.amount_cents), [100]);
});

test('the tick settles months, and its step does nothing on an empty database', async () => {
  setEnv({ PLATFORM_FEE_CAP_CENTS: CAP, APP_ENV: undefined, RAILWAY_ENVIRONMENT_NAME: undefined });
  const empty = await freshDb();
  assert.equal(await settleMonthlyCaps(empty, NOVEMBER_SETTLES), 0);
  assert.deepEqual(await runTick(empty, NOVEMBER_SETTLES), []);

  const db = await freshDb();
  const { coachId } = await chicagoCoach(db);
  await feeThisMonth(db, coachId, 8000, { paidAt: new Date('2026-11-10T18:00:00Z') });
  assert.deepEqual(await runTick(db, NOVEMBER_SETTLES), []);
  assert.deepEqual((await capRows(db, coachId)).map((r) => r.amount_cents), [100]);
});

test('migration 0050 can run again on a database that has it, every statement is guarded, and the tables refuse what the code never writes', async () => {
  const db = await freshDb();
  const sql = readFileSync(new URL('../src/db/migrations/0050_fee_cap.sql', import.meta.url), 'utf8')
    .split('\n')
    .map((line) => (line.includes('--') ? line.slice(0, line.indexOf('--')) : line))
    .join('\n');
  const statements = sql.split(';').map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean);
  assert.equal(statements.length, 9);
  statements.forEach((statement, i) => {
    const added = /^alter table (\w+) add constraint (\w+) /.exec(statement);
    if (added) {
      // Not guarded by itself: the statement before it drops it if it is there.
      assert.equal(statements[i - 1], `alter table ${added[1]} drop constraint if exists ${added[2]}`);
      return;
    }
    assert.match(
      statement,
      /^(?:create (?:table|index|unique index) if not exists |alter table \w+ (?:add column if not exists|drop constraint if exists) )/,
      statement.slice(0, 60),
    );
  });
  for (const literal of sql.match(/'[^']*'/g) ?? []) assert.doesNotMatch(literal, /;|--/, literal);

  const { coachId } = await chicagoCoach(db);
  const credit = (source: string, period: string | null) =>
    db.query('insert into fee_credit (coach_id, source, amount_cents, usable_at, period) values ($1, $2, 10, now(), $3)', [coachId, source, period]);
  await credit('cap', '2026-11');
  await db.query("delete from schema_migrations where name = '0050_fee_cap.sql'");
  await runMigrations(db);
  assert.equal(await availableFeeCredit(db, coachId, new Date()), 10, 'what was there is kept');

  await assert.rejects(credit('cap', '2026-11'), /fee_credit_one_cap_a_month/, 'one a month');
  await credit('cap', '2026-12');
  await credit('adjust', '2026-11');
  await assert.rejects(credit('gift', null), /fee_credit_source/);
  const month = () =>
    db.query("insert into fee_cap_month (coach_id, period, counted_cents, cap_cents, over_cents, settled_at) values ($1, '2026-11', 8000, 7900, 100, now())", [coachId]);
  await month();
  await assert.rejects(month(), /fee_cap_month_pkey/, 'a month is settled once');
  const columns = await db.query<{ table_name: string; column_name: string; is_nullable: string; column_default: string | null }>(
    `select table_name, column_name, is_nullable, column_default from information_schema.columns
     where (table_name = 'fee_checkout' and column_name = 'cap_off_cents')
        or (table_name = 'payment_fee' and column_name in ('month_cap_cents', 'cap_settled_at'))
        or (table_name = 'fee_credit' and column_name = 'period')
     order by table_name, column_name`,
  );
  assert.deepEqual(
    columns.rows.map((c) => [c.table_name, c.column_name, c.is_nullable, c.column_default]),
    [
      ['fee_checkout', 'cap_off_cents', 'NO', '0'],
      ['fee_credit', 'period', 'YES', null],
      ['payment_fee', 'cap_settled_at', 'YES', null],
      ['payment_fee', 'month_cap_cents', 'YES', null],
    ],
  );
});
