import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { pauseAfter, raceDb, settle, skipWithoutPostgres, untilLockWaiters, untilWaitingOrDone, within, type RaceDb } from './helpers.js';
import { withRelay } from '../helpers/relay.js';
import { withServer } from '../helpers/server.js';
import { seedCoachWithSession, type SeededSession } from '../helpers/fixtures.js';
import { bookOnline, postCheckout } from '../helpers/booking.js';
import { buyerFromLocation, postCheckoutExpired, postPaymentEvent, postStorePaid } from '../helpers/store-event.js';
import { feeCheckouts, feeThisMonth, grantFeeCredit, paymentFee } from '../helpers/fee-credit.js';
import type { FakeRelay } from '../fakes/relay.js';
import { createPendingBooking } from '../../src/domain/pricing.js';
import {
  availableFeeCredit,
  feeCreditCheckoutUrl,
  lockCoachFeeCredit,
  repairPaymentFees,
  waitOf,
  type FeeCheckoutRequest,
} from '../../src/domain/feeCredit.js';
import { summarizeMoney } from '../../src/domain/money.js';
import { runTick } from '../../src/jobs/tick.js';
import type { DbClient } from '../../src/db/client.js';

// The fees in this file were worked out by hand at 5%, before the rate became
// 2% (2026-12-03). The logic does not depend on the rate, so the file keeps
// working at 5%: each test file runs in its own process, and the rate is read
// at call time.
process.env.PLATFORM_FEE_BPS = '500';

/** Parents paying one coach at the same moment while the coach holds fee
 * credit (SPEC.md §9.6), on real Postgres (TEST_DATABASE_URL; skipped
 * without it). Each checkout reads what the coach can use and reserves from
 * it in one transaction, under a lock on the coach, so two at once cannot
 * both reserve the same cents. Each test holds the first one still right
 * after it has taken that lock, starts the second, waits until the second
 * is waiting on a lock (or has finished without one), and only then lets
 * the first go on.
 *
 * No wait here is without an end. Were the lock to stop working, or to be
 * waited for without a limit, the test that shows it fails within WAIT_MS,
 * the first checkout is let go all the same, and nothing is left waiting on
 * the database when the file is done. */

const RACE = { skip: skipWithoutPostgres, timeout: 60_000 };
const WAIT_MS = 15_000;

let race: RaceDb | null = null;
const db = (): DbClient => {
  assert.ok(race, 'the race database is set up');
  return race.db;
};

before(async () => {
  if (!skipWithoutPostgres) race = await raceDb();
});
after(async () => {
  await race?.close();
});

/** The lower fee switched on, outside production, with no Slack channel. */
const CREDIT: Record<string, string | undefined> = {
  COACH_INVITE_LINKS: 'credit',
  APP_ENV: undefined,
  RAILWAY_ENVIRONMENT_NAME: undefined,
  ALLOW_TEST_PAYMENTS: undefined,
  SLACK_ALERT_TOKEN: undefined,
  SLACK_ALERT_CHANNEL: undefined,
};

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

/** A coach clients can pay through a test payment account, known to the
 * relay as a seller, with one $35.00 session. */
async function payableCoach(relay: FakeRelay): Promise<SeededSession> {
  const seed = await seedCoachWithSession(db(), { capacity: 20, priceCents: 3500 });
  await db().query('update coach_payments set test_mode = true where coach_id = $1', [seed.coach.id]);
  relay.enableCharges('coachatron', seed.coach.handle);
  return seed;
}

let parents = 0;

/** A parent who has started a booking with this coach and is about to pay
 * for it: what the checkout route hands on. */
async function parentPaying(seed: SeededSession, name: string): Promise<FeeCheckoutRequest> {
  parents += 1;
  const booking = await createPendingBooking(db(), {
    sessionId: seed.sessionId,
    capacity: 20,
    athleteName: name,
    contactPhone: `+1555000${String(3000 + parents)}`,
    contactEmail: null,
  });
  assert.ok(booking, 'the spot is held');
  return {
    coachId: seed.coach.id,
    seller: seed.coach.handle,
    amountCents: 3500,
    bookingId: booking.id,
    checkoutToken: booking.checkoutToken,
    mode: 'dropin',
    email: `parent${parents}@example.com`,
    handle: seed.coach.handle,
    description: 'Goalkeeper Group',
    clientKey: `address-${parents}`,
  };
}

/** The standard rate is already confirmed: a reading a minute old, taken by
 * a checkout of the given parent's coach. */
async function rateConfirmed(reader: FeeCheckoutRequest): Promise<void> {
  await db().query(
    `insert into fee_checkout
       (coach_id, booking_id, buyer_ref, amount_cents, full_fee_cents, fee_bps, fee_cents, use_cents, status, idem_key, live, checked,
        held_until, created_at, answered_at, rate_bps)
     values ($1, $2, 'booking:0:dropin:amt2000', 2000, 100, null, 100, 0, 'spent', $3, false, true, now(), now() - interval '1 minute',
             now() - interval '1 minute', 500)`,
    [reader.coachId, reader.bookingId, `reading-${reader.bookingId}`],
  );
}

/** The statement that takes the lock on the coach. */
const takesFeeLock = (sql: string) => sql.includes('pg_advisory_xact_lock');

const HOSTED_PAGE = /\/pay\/ns_chk_[a-z0-9]+$/;

async function reserved(coachId: number): Promise<number[]> {
  const rows = await db().query<{ use_cents: number }>(
    "select use_cents from fee_checkout where coach_id = $1 and status = 'held' and fee_bps is not null order by id",
    [coachId],
  );
  return rows.rows.map((r) => r.use_cents);
}

type Outcome = { ok: true; value: string | null } | { ok: false; error: unknown };

/** Two checkouts at the same moment. The first is held still right after it
 * has taken its coach's lock, the second is started, and `during` runs while
 * the first still holds the lock. Then the first goes on and both finish.
 * Whatever goes wrong on the way, the first is let go and both are waited
 * for, so no transaction outlives the test. */
async function atOnce<T>(
  first: FeeCheckoutRequest,
  second: FeeCheckoutRequest,
  now: Date,
  during: (second: Promise<Outcome>) => Promise<T>,
): Promise<{ ra: Outcome; rb: Outcome; seen: T }> {
  const held = pauseAfter(db(), takesFeeLock);
  const a = settle(feeCreditCheckoutUrl(held.db, first, now));
  let b: Promise<Outcome> | null = null;
  try {
    // A checkout that finishes without taking the lock is seen at once.
    const took = await within(Promise.race([held.reached.then(() => true), a.then(() => false)]), WAIT_MS, "the first checkout reaching the coach's lock");
    assert.ok(took, "the first checkout takes the coach's lock before it reserves");
    b = settle(feeCreditCheckoutUrl(db(), second, now));
    const seen = await during(b);
    held.release();
    const [ra, rb] = await within(Promise.all([a, b]), WAIT_MS, 'both checkouts finishing');
    return { ra, rb, seen };
  } finally {
    held.release();
    await within(Promise.all([a, b ?? a]), WAIT_MS, 'the checkouts ending').catch(() => {});
  }
}

/** While the first holds the lock: is the second waiting on it, or done? */
const waitingOrDone = (second: Promise<Outcome>) => untilWaitingOrDone(db(), second);

test('two parents paying one coach at once, with fee credit for one full reduction: one gets it, the other pays the standard fee', RACE, async () => {
  await withEnv(CREDIT, async () => {
    await withRelay(async (relay) => {
      const seed = await payableCoach(relay);
      const ana = await parentPaying(seed, 'Ana');
      const ben = await parentPaying(seed, 'Ben');
      await rateConfirmed(await parentPaying(seed, 'Reader'));
      // $35.00: the standard fee is $1.75, and 1 cent of it always stays.
      await grantFeeCredit(db(), seed.coach.id, 174);
      const now = new Date();

      // The first has taken the lock and has not yet read what can be used.
      const { ra, rb, seen: second } = await atOnce(ana, ben, now, waitingOrDone);
      assert.equal(second, 'waiting', 'the second waited for the lock the first held');
      assert.ok(ra.ok && rb.ok, 'neither failed');
      assert.match(ra.value ?? '', HOSTED_PAGE, 'the first is sent to a checkout with the lower fee');
      assert.equal(rb.value, null, 'the second pays through the signed buy link');

      assert.deepEqual(await reserved(seed.coach.id), [174], 'reserved once, never twice');
      assert.equal(await availableFeeCredit(db(), seed.coach.id, now), 0);
      assert.deepEqual(relay.charges.map((c) => [c.userId, c.feeBps]), [[`booking:${ana.bookingId}:dropin:amt3500`, 3]], 'the relay was asked once');
      // And it stays that way for whoever comes next.
      assert.equal(await feeCreditCheckoutUrl(db(), await parentPaying(seed, 'Cal'), now), null);
      assert.deepEqual(await reserved(seed.coach.id), [174]);
    });
  });
});

test('with fee credit for one and a half reductions, two parents at once take it between them and no more', RACE, async () => {
  await withEnv(CREDIT, async () => {
    await withRelay(async (relay) => {
      const seed = await payableCoach(relay);
      const ana = await parentPaying(seed, 'Ana');
      const ben = await parentPaying(seed, 'Ben');
      await rateConfirmed(await parentPaying(seed, 'Reader'));
      await grantFeeCredit(db(), seed.coach.id, 260);
      const now = new Date();

      const { ra, rb, seen: second } = await atOnce(ana, ben, now, waitingOrDone);
      assert.equal(second, 'waiting', 'the second waited its turn');
      assert.ok(ra.ok && rb.ok, 'neither failed');
      assert.match(ra.value ?? '', HOSTED_PAGE);
      assert.match(rb.value ?? '', HOSTED_PAGE);
      assert.notEqual(ra.value, rb.value, 'each has a checkout of their own');
      // The second planned again with what the first left: 86 cents, not 174.
      assert.deepEqual(await reserved(seed.coach.id), [174, 86]);
      // Whichever call reached the relay first.
      const asked = relay.charges.map((c) => [c.feeBps ?? 0, c.feeCents ?? 0]).sort((x, y) => x[0] - y[0]);
      assert.deepEqual(asked, [[3, 1], [255, 89]]);
      assert.equal(await availableFeeCredit(db(), seed.coach.id, now), 0, 'all 260 cents are reserved, and not a cent more');
    });
  });
});

test('two parents at once across the monthly cap: the second sees the room the first holds, so the month passes it by 1 cent at most', RACE, async () => {
  await withEnv({ ...CREDIT, COACH_INVITE_LINKS: 'on', PLATFORM_FEE_CAP_CENTS: '7900' }, async () => {
    await withRelay(async (relay) => {
      const seed = await payableCoach(relay);
      const ana = await parentPaying(seed, 'Ana');
      const ben = await parentPaying(seed, 'Ben');
      await rateConfirmed(await parentPaying(seed, 'Reader'));
      // $78.00 so far this month: $1.00 of room under $79.
      await feeThisMonth(db(), seed.coach.id, 7800);
      const now = new Date();

      const { ra, rb, seen: second } = await atOnce(ana, ben, now, waitingOrDone);
      assert.equal(second, 'waiting', 'the second waited for the lock the first held');
      assert.ok(ra.ok && rb.ok, 'neither failed');
      assert.match(ra.value ?? '', HOSTED_PAGE);
      assert.match(rb.value ?? '', HOSTED_PAGE);
      const held = await db().query<{ cap_off_cents: number; full_fee_cents: number }>(
        "select cap_off_cents, full_fee_cents from fee_checkout where coach_id = $1 and status = 'held' and fee_bps is not null order by id",
        [seed.coach.id],
      );
      // The first takes the $1.00 of room (75 cents off $1.75); the second is at the cap and takes 1 cent.
      assert.deepEqual(held.rows.map((r) => r.cap_off_cents), [75, 174]);
      const counted = 7800 + held.rows.reduce((sum, r) => sum + r.full_fee_cents - r.cap_off_cents, 0);
      assert.equal(counted, 7901);
      const asked = relay.charges.map((c) => [c.feeBps ?? 0, c.feeCents ?? 0]).sort((x, y) => x[0] - y[0]);
      assert.deepEqual(asked, [[3, 1], [286, 100]]);
    });
  });
});

test("a parent paying another coach does not wait for this coach's checkout", RACE, async () => {
  await withEnv(CREDIT, async () => {
    await withRelay(async (relay) => {
      const one = await payableCoach(relay);
      const other = await payableCoach(relay);
      const ana = await parentPaying(one, 'Ana');
      const ben = await parentPaying(other, 'Ben');
      await rateConfirmed(await parentPaying(one, 'Reader'));
      await grantFeeCredit(db(), one.coach.id, 60);
      await grantFeeCredit(db(), other.coach.id, 60);
      const now = new Date();

      const { ra, rb, seen: second } = await atOnce(ana, ben, now, waitingOrDone);
      assert.equal(second, 'done', "the lock is one coach's, not everyone's");
      assert.ok(ra.ok && rb.ok, 'neither failed');
      assert.match(ra.value ?? '', HOSTED_PAGE);
      assert.match(rb.value ?? '', HOSTED_PAGE);
      assert.deepEqual(await reserved(one.coach.id), [60]);
      assert.deepEqual(await reserved(other.coach.id), [60]);
    });
  });
});

test('a checkout does not wait long behind one that is stuck: after three seconds it gives up and the signed buy link is used', RACE, async () => {
  await withEnv(CREDIT, async () => {
    await withRelay(async (relay) => {
      const seed = await payableCoach(relay);
      const ana = await parentPaying(seed, 'Ana');
      const ben = await parentPaying(seed, 'Ben');
      await rateConfirmed(await parentPaying(seed, 'Reader'));
      await grantFeeCredit(db(), seed.coach.id, 500);
      const now = new Date();
      const logged: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '));
      try {
        // The first holds the lock and does not go on until the second has
        // given up waiting for it.
        const { ra, rb, seen: waited } = await atOnce(ana, ben, now, async (second) => {
          const started = Date.now();
          await within(second, WAIT_MS, 'the second checkout giving up its wait for the lock');
          return Date.now() - started;
        });
        assert.ok(rb.ok, 'the second did not fail');
        assert.equal(rb.value, null, 'it uses the signed buy link');
        assert.ok(waited >= 2500 && waited < 8000, `it waited about three seconds (${waited} ms)`);
        assert.ok(logged.some((line) => line.includes('fee-checkout: not made, the signed buy link is used:')), 'and says why in the log');
        assert.ok(ra.ok && HOSTED_PAGE.test(ra.value ?? ''), 'the first finishes once it goes on');
        assert.deepEqual(await reserved(seed.coach.id), [174]);
      } finally {
        console.error = original;
      }
    });
  });
});

test("the wait for the coach's lock and the relay call share the parent's 8 seconds: 2 seconds behind another checkout, then a relay that never answers, end inside them", RACE, async () => {
  await withEnv(CREDIT, async () => {
    await withRelay(async (relay) => {
      const seed = await payableCoach(relay);
      const ben = await parentPaying(seed, 'Ben');
      await rateConfirmed(await parentPaying(seed, 'Reader'));
      await grantFeeCredit(db(), seed.coach.id, 500);
      const now = new Date();
      const logged: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '));
      // Another checkout of the same coach is reserving, slowly: it holds
      // the coach's lock.
      const held = pauseAfter(db(), takesFeeLock);
      const holding = settle(held.db.transaction!((tx) => lockCoachFeeCredit(tx, seed.coach.id)));
      let b: Promise<Outcome> | null = null;
      try {
        await within(held.reached, WAIT_MS, "the coach's lock being taken");
        // The relay will take the call and never answer it.
        relay.chargeNext = 'hang';
        const started = Date.now();
        b = settle(feeCreditCheckoutUrl(db(), ben, now));
        assert.equal(await waitingOrDone(b), 'waiting', 'the checkout waits for the lock');
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, 2000 - (Date.now() - started))));
        held.release();
        const rb = await within(b, WAIT_MS, 'the checkout being answered');
        const waited = Date.now() - started;
        assert.ok(rb.ok, 'it did not fail');
        assert.equal(rb.value, null, 'it uses the signed buy link');
        assert.deepEqual(relay.charges.map((c) => c.status), [0], 'the relay was asked once and did not answer');
        // 2 seconds for the lock and the 6 that were left for the relay: 8 in all, not 10.
        assert.ok(waited >= 7500 && waited < 8500, `the parent waited about eight seconds (${waited} ms)`);
        assert.deepEqual(await reserved(seed.coach.id), [174], 'a checkout may exist, so the reservation stays');
        assert.ok(logged.some((line) => line.includes('fee-checkout: the relay did not answer for checkout row')), 'and the log says the relay did not answer');
      } finally {
        console.error = original;
        held.release();
        await within(Promise.all([holding, b ?? holding]), WAIT_MS, 'everything ending').catch(() => {});
      }
    });
  });
});

test("the statement that reserves can wait for more than one lock, and all of it ends with the parent's wait: behind the coach's lock, then behind two transactions one after the other on the booking's row", RACE, async () => {
  await withEnv(CREDIT, async () => {
    await withRelay(async (relay) => {
      const seed = await payableCoach(relay);
      const ben = await parentPaying(seed, 'Ben');
      await rateConfirmed(await parentPaying(seed, 'Reader'));
      await grantFeeCredit(db(), seed.coach.id, 500);
      const now = new Date();
      // The parent's wait, shorter than the app's 8 seconds so the test is
      // short, and how long each of the three locks below is held.
      const WAIT = 4000;
      const COACH_LOCK_MS = 1000;
      const ROW_LOCK_MS = 2400;
      const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));
      const logged: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '));

      // Another checkout of the same coach is reserving: it holds the coach's lock.
      const held = pauseAfter(db(), takesFeeLock);
      const holding = settle(held.db.transaction!((tx) => lockCoachFeeCredit(tx, seed.coach.id)));
      // Two more transactions lock the row of the booking being paid for.
      // The second asks while the first holds it, so it is next in line.
      let firstHasTheRow: () => void = () => {};
      let letFirstGo: () => void = () => {};
      let letSecondGo: () => void = () => {};
      const firstLocked = new Promise<void>((resolve) => (firstHasTheRow = resolve));
      const firstMayGo = new Promise<void>((resolve) => (letFirstGo = resolve));
      const secondMayGo = new Promise<void>((resolve) => (letSecondGo = resolve));
      const lockTheRow = (thenHold: () => Promise<void>) =>
        settle(
          db().transaction!(async (tx) => {
            await tx.query('select id from booking where id = $1 for update', [ben.bookingId]);
            await thenHold();
          }),
        );
      const pending: Array<Promise<unknown>> = [holding];
      try {
        await within(held.reached, WAIT_MS, "the coach's lock being taken");
        pending.push(
          lockTheRow(async () => {
            firstHasTheRow();
            await firstMayGo;
          }),
        );
        await within(firstLocked, WAIT_MS, "the booking's row being locked");
        // Once it has the row, the second keeps it for ROW_LOCK_MS, or until the test is done.
        pending.push(lockTheRow(() => Promise.race([secondMayGo, sleep(ROW_LOCK_MS)])));
        await untilLockWaiters(db(), 1, WAIT_MS);

        const started = Date.now();
        const b = settle(feeCreditCheckoutUrl(db(), ben, now, waitOf(WAIT)));
        pending.push(b);
        await untilLockWaiters(db(), 2, WAIT_MS);
        // The coach's lock is let go after a second. The insert then waits
        // for the booking's row: first for its place in line, behind the
        // second transaction, and then for that transaction itself. Each
        // wait is shorter than the 3 seconds a lock may be waited for.
        await sleep(COACH_LOCK_MS - (Date.now() - started));
        held.release();
        await sleep(COACH_LOCK_MS + ROW_LOCK_MS - (Date.now() - started));
        letFirstGo();
        const rb = await within(b, WAIT_MS, 'the checkout being answered');
        const waited = Date.now() - started;

        assert.ok(rb.ok, 'it did not fail');
        assert.equal(rb.value, null, 'it uses the signed buy link');
        // 1 second, 2.4 seconds, and then cut off: 4 in all, not the 5.8 the second row lock lasts.
        assert.ok(waited >= WAIT - 500 && waited < WAIT + 500, `the parent waited about ${WAIT / 1000} seconds (${waited} ms)`);
        const rows = await db().query('select status from fee_checkout where booking_id = $1', [ben.bookingId]);
        assert.deepEqual(rows.rows, [], 'nothing was reserved for the booking');
        assert.equal(relay.charges.length, 0, 'and the relay was not asked');
        assert.ok(logged.some((line) => line.includes('fee-checkout: not made, the signed buy link is used:')), 'the log says why');
      } finally {
        console.error = original;
        held.release();
        letFirstGo();
        letSecondGo();
        await within(Promise.all(pending), WAIT_MS, 'everything ending').catch(() => {});
      }
      // The limits ended with the transaction that set them, cut short or
      // not: no connection of the pool has kept either. Ten statements at
      // once take every connection the pool has.
      const settings = await within(
        Promise.all(
          Array.from({ length: 10 }, () =>
            db().query<{ lock: string; statement: string }>(
              "select current_setting('lock_timeout') as lock, current_setting('statement_timeout') as statement, pg_sleep(0.05)",
            ),
          ),
        ),
        WAIT_MS,
        'reading the settings of every connection',
      );
      assert.deepEqual([...new Set(settings.map((r) => `${r.rows[0].lock} ${r.rows[0].statement}`))], ['0 0']);
    });
  });
});

test('the lower fee works on Postgres as it does in tests: a reading, a reduced checkout, its payment, a refund, an expired checkout and the repair', RACE, async () => {
  await withEnv(CREDIT, async () => {
    await withRelay(async (relay) => {
      await withServer(async (base) => {
        const seed = await payableCoach(relay);
        await db().query('update fee_checkout set answered_at = answered_at - interval \'40 days\'');
        await grantFeeCredit(db(), seed.coach.id, 120);
        let n = 0;
        const start = async (): Promise<string> => {
          n += 1;
          const booked = await bookOnline(base, seed.coach.handle, seed.sessionId, 'Alex', `555222${String(1000 + n)}`);
          assert.ok(booked.key, `booked (${booked.status})`);
          return booked.key;
        };
        const tap = async (key: string): Promise<string> => {
          const res = await postCheckout(base, seed.coach.handle, key, { mode: 'dropin' });
          assert.equal(res.status, 303);
          return res.headers.get('location') ?? '';
        };
        const own = async () => (await feeCheckouts(db())).filter((r) => r.coach_id === seed.coach.id);

        // No reading newer than 30 days: the first checkout is one.
        const first = await start();
        assert.match(await tap(first), HOSTED_PAGE);
        assert.equal(relay.charges[0].feeBps, undefined);
        assert.equal(await availableFeeCredit(db(), seed.coach.id, new Date()), 120);
        // The next takes 60 cents off... once 60 of the 120 are set aside.
        await grantFeeCredit(db(), seed.coach.id, -60);
        const second = await start();
        const hosted = await tap(second);
        assert.match(hosted, HOSTED_PAGE);
        assert.equal(await tap(second), hosted, 'a second tap goes back to it');
        assert.equal(relay.charges.length, 2);
        assert.deepEqual([relay.charges[1].feeBps, relay.charges[1].feeCents], [329, 115]);
        assert.equal(await availableFeeCredit(db(), seed.coach.id, new Date()), 0);

        // Paid: spent, and the fee recorded.
        const charge = relay.charges[1];
        const paid = await postStorePaid(base, { userId: charge.userId, amountCents: 3500, paymentId: 'ns_pay_pg_reduced', checkoutId: charge.checkoutRef, orderId: charge.orderRef });
        assert.equal(paid.status, 200);
        let rows = await own();
        assert.deepEqual([rows[1].status, rows[1].payment_ref, rows[1].use_cents], ['spent', 'ns_pay_pg_reduced', 60]);
        const fee = await paymentFee(db(), 'ns_pay_pg_reduced');
        assert.deepEqual([fee?.amount_cents, fee?.fee_cents, fee?.fee_source, fee?.fee_checkout_id, fee?.live, fee?.from_payment_id], [3500, 115, 'checkout', rows[1].id, false, true]);
        assert.equal((await db().query("select 1 from booking where charge_id = 'ns_pay_pg_reduced' and status = 'booked'")).rows.length, 1);
        // Read for the week the session is in, whichever week that is today.
        const when = (await db().query<{ starts_at_utc: string | Date }>('select starts_at_utc from session where id = $1', [seed.sessionId])).rows[0];
        assert.equal((await summarizeMoney(db(), seed.coach.id, new Date(when.starts_at_utc))).feeReducedThisWeekCents, 60);

        // Refunded: the 60 cents can be used again; the refund failing takes them back.
        const refund = { paymentId: 'ns_pay_pg_reduced', refundId: 'ns_rfd_pg0001', amountCents: 3500, sellerKey: seed.coach.handle };
        assert.equal((await postPaymentEvent(base, { type: 'marketplace.purchase.refunded', ...refund })).status, 200);
        assert.equal(await availableFeeCredit(db(), seed.coach.id, new Date()), 60);
        assert.equal((await postPaymentEvent(base, { type: 'marketplace.purchase.refund_failed', ...refund })).status, 200);
        assert.equal(await availableFeeCredit(db(), seed.coach.id, new Date()), 0);

        // A third parent's checkout expires unpaid: its reservation is freed.
        // Every tap here comes from one address, which gets two new
        // checkouts a day for a coach, so its count is started again.
        await db().query("delete from request_limit where bucket like 'fee-checkout-%'");
        await grantFeeCredit(db(), seed.coach.id, 60);
        const third = await start();
        assert.match(await tap(third), HOSTED_PAGE);
        assert.equal(await availableFeeCredit(db(), seed.coach.id, new Date()), 0);
        assert.equal((await postCheckoutExpired(base, { checkoutId: relay.charges[2].checkoutRef ?? '' })).status, 200);
        rows = await own();
        assert.equal(rows[2].status, 'void');
        assert.equal(await availableFeeCredit(db(), seed.coach.id, new Date()), 60);

        // A payment through the signed buy link whose fee record went missing: the tick writes it.
        await db().query("delete from fee_credit where coach_id = $1", [seed.coach.id]);
        const fourth = await start();
        const link = await tap(fourth);
        assert.match(link, /\/buy\/connect\/coachatron\//);
        assert.equal((await postStorePaid(base, { userId: buyerFromLocation(link), amountCents: 3500, paymentId: 'ns_pay_pg_link' })).status, 200);
        assert.deepEqual([(await paymentFee(db(), 'ns_pay_pg_link'))?.fee_cents, (await paymentFee(db(), 'ns_pay_pg_link'))?.fee_source], [175, 'rate']);
        await db().query("delete from payment_fee where payment_ref in ('ns_pay_pg_link', 'ns_pay_pg_reduced')");
        assert.equal(await repairPaymentFees(db(), new Date()), 2);
        assert.deepEqual([(await paymentFee(db(), 'ns_pay_pg_link'))?.fee_cents, (await paymentFee(db(), 'ns_pay_pg_link'))?.fee_source], [175, 'rate']);
        assert.deepEqual([(await paymentFee(db(), 'ns_pay_pg_reduced'))?.fee_cents, (await paymentFee(db(), 'ns_pay_pg_reduced'))?.fee_source], [115, 'checkout']);
        assert.equal(await repairPaymentFees(db(), new Date()), 0);
        assert.deepEqual(await runTick(db(), new Date()), [], 'every tick step succeeds');
      });
    });
  });
});
