import { afterEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { seedBookedSession, seedCoachWithSession, seedPackage, seedPlan, type SeededSession } from './helpers/fixtures.js';
import { bookOnline, postCheckout } from './helpers/booking.js';
import { buyerFromLocation, postCheckoutExpired, postPaymentEvent, postStorePaid } from './helpers/store-event.js';
import { coachCookie, getPage, postForm, readable } from './helpers/refunds.js';
import { feeCheckouts, feeThisMonth, grantFeeCredit, paymentFee } from './helpers/fee-credit.js';
import type { FakeRelay } from './fakes/relay.js';
import {
  availableFeeCredit,
  FEE_CHECKOUT_WAIT_MS,
  FEE_CHECKOUTS_PER_BOOKING,
  FEE_HOLD_MS,
  feeCreditCheckoutUrl,
  feeReductionsPaused,
  monthCapStanding,
  paymentFeeWasReduced,
  planFeeCheckout,
  RELAY_CALL_MIN_MS,
  repairPaymentFees,
  settlePaidFee,
  standardFeeCents,
  waitOf,
  type FeeCheckoutRequest,
} from '../src/domain/feeCredit.js';
import { recordPaidAt } from '../src/domain/paymentReceipt.js';
import { FEE_CHECKOUT_COACH_LIMITS, FEE_CHECKOUT_LIMITS, feeCheckoutCoachKey, takeRequest } from '../src/domain/requestLimits.js';
import { summarizeMoney } from '../src/domain/money.js';
import { startOfWeekUtc } from '../src/lib/week.js';
import { runMigrations } from '../src/db/migrate.js';
import { runTick } from '../src/jobs/tick.js';
import { buyerEmail, buyerRef, checkoutReturnUrl, connectBuyUrl, parseBuyerRef, storeBaseUrl } from '../src/relay/buy-link.js';
import { createSellerCheckout, SellerError } from '../src/relay/seller.js';
import { alertsSettled, resetAlerts, setAlertFetch } from '../src/lib/alerts.js';
import { platformFeeBps } from '../src/config.js';
import type { DbClient } from '../src/db/client.js';

// The fees in this file were worked out by hand at 5%, before the rate became
// 2% (2026-12-03). The logic does not depend on the rate, so the file keeps
// working at 5%: each test file runs in its own process, and the rate is read
// at call time.
process.env.PLATFORM_FEE_BPS = '500';

/** A lower Coachatron fee at checkout (SPEC.md §9.6). A coach who holds fee
 * credit has some of it reserved when a parent pays them; the relay's
 * authenticated charge route is asked for that checkout with a lower fee,
 * and the parent pays on the relay's page for it. In any doubt the parent
 * pays through the signed buy link at the standard fee, as before. The fee
 * of every payment is recorded, with the switch set or not. The tests here
 * give a coach fee credit by hand. What gives it in the app (a payment to a
 * coach they invited, and the welcome) is in test/fee-credit-earn.test.ts. */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** The lower fee switched on, outside production, with no monthly cap and
 * no Slack channel: an alert then goes nowhere. The app is behind one proxy
 * hop, as deployed, so a test can send a request from another visitor
 * address (`from`). */
const CREDIT: Record<string, string | undefined> = {
  COACH_INVITE_LINKS: 'credit',
  PLATFORM_FEE_CAP_CENTS: undefined,
  COACH_INVITES: undefined,
  APP_ENV: undefined,
  RAILWAY_ENVIRONMENT_NAME: undefined,
  ALLOW_TEST_PAYMENTS: undefined,
  SLACK_ALERT_TOKEN: undefined,
  SLACK_ALERT_CHANNEL: undefined,
  TRUST_PROXY_HOPS: undefined,
};
/** The same in production, where only live money counts. */
const CREDIT_IN_PRODUCTION = { ...CREDIT, APP_ENV: 'production' };
/** A Slack channel to alert, as production has. Only ever used inside
 * scene(), which catches every alert before it is sent. */
const SLACK = { SLACK_ALERT_TOKEN: 'x', SLACK_ALERT_CHANNEL: 'C123' };

afterEach(() => {
  resetAlerts();
  setAlertFetch(null);
});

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

interface Scene {
  relay: FakeRelay;
  db: DbClient;
  base: string;
  /** The text of each alert that would have gone to Slack, in order. */
  alerts: string[];
}

/** A relay, a fresh database and the app, under the given environment.
 * Alerts are always caught here and never leave the test, whether or not
 * the environment names a Slack channel. */
async function scene(env: Record<string, string | undefined>, fn: (s: Scene) => Promise<void>): Promise<void> {
  await withEnv(env, async () => {
    const alerts = captureAlerts();
    try {
      await withRelay(async (relay) => {
        const db = await freshDb();
        await withServer(async (base) => {
          await fn({ relay, db, base, alerts });
        });
      });
    } finally {
      // Nothing still on its way is left for the next test.
      await alertsSettled();
    }
  });
}

/** Forgets the alerts so far and each kind's ten minutes, once those on
 * their way have arrived. */
async function alertsFromHere(alerts: string[]): Promise<void> {
  await alertsSettled();
  resetAlerts();
  alerts.length = 0;
}

function quiet(t: TestContext): () => string[] {
  const mock = t.mock.method(console, 'error', () => {});
  return () => mock.mock.calls.map((c) => c.arguments.map(String).join(' '));
}

/** Alerts as they would reach Slack: the text of each. */
function captureAlerts(): string[] {
  const posts: string[] = [];
  setAlertFetch(async (_input, init) => {
    posts.push(String((JSON.parse(String(init?.body ?? '{}')) as { text?: string }).text ?? ''));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  return posts;
}

/** A coach clients can pay, with one paid session. Their payment account is
 * a test one unless `live`, as in development and uat, and the relay knows
 * them as a seller who can take charges. */
async function payableCoach(
  db: DbClient,
  relay: FakeRelay,
  opts: { priceCents?: number; capacity?: number; creditCents?: number; live?: boolean | null } = {},
): Promise<SeededSession> {
  const seed = await seedCoachWithSession(db, { capacity: opts.capacity ?? 8, priceCents: opts.priceCents ?? 3500 });
  const live = opts.live === undefined ? false : opts.live;
  await db.query('update coach_payments set test_mode = $2 where coach_id = $1', [seed.coach.id, live === null ? null : !live]);
  relay.enableCharges('coachatron', seed.coach.handle);
  if (opts.creditCents) await grantFeeCredit(db, seed.coach.id, opts.creditCents);
  return seed;
}

let readings = 0;

/** A rate reading already on file, taken by another coach's checkout: by
 * default a minute old and at the standard rate ($20.00, fee $1.00). */
async function rateReading(
  db: DbClient,
  opts: { amountCents?: number; feeCents?: number | null; ageMs?: number; rateBps?: number | null } = {},
): Promise<number> {
  readings += 1;
  const other = await seedCoachWithSession(db);
  const bookingId = await seedBookedSession(db, other.sessionId, 'Reading Payer', `+1555000${String(1000 + readings)}`);
  const amount = opts.amountCents ?? 2000;
  const at = new Date(Date.now() - (opts.ageMs ?? 60_000)).toISOString();
  const row = await db.query<{ id: number }>(
    `insert into fee_checkout
       (coach_id, booking_id, buyer_ref, amount_cents, full_fee_cents, fee_bps, fee_cents, use_cents, status, idem_key, checkout_ref,
        order_ref, live, checked, held_until, created_at, answered_at, rate_bps)
     values ($1, $2, $3, $4, $5, null, $6, 0, 'held', $7, $8, $9, false, true, $10, $10, $10, $11)
     returning id`,
    [
      other.coach.id,
      bookingId,
      buyerRef(bookingId, 'dropin', undefined, amount),
      amount,
      standardFeeCents(amount),
      opts.feeCents === undefined ? standardFeeCents(amount) : opts.feeCents,
      `reading-${readings}`,
      `ns_chk_reading${String(readings).padStart(8, '0')}`,
      `ns_ord_reading${String(readings).padStart(8, '0')}`,
      at,
      opts.rateBps === undefined ? platformFeeBps() : opts.rateBps,
    ],
  );
  return row.rows[0].id;
}

let phones = 0;

/** A parent starts a booking: its checkout key. */
async function startBooking(base: string, seed: SeededSession, extra: Record<string, string> = {}): Promise<string> {
  phones += 1;
  const booked = await bookOnline(base, seed.coach.handle, seed.sessionId, 'Alex', `555111${String(2000 + phones)}`, extra);
  assert.ok(booked.key, `booked (${booked.status})`);
  return booked.key;
}

/** The parent picks a way to pay: where they are sent. `headers` is for a
 * tap from another visitor address (`from`). */
async function tap(
  base: string,
  seed: SeededSession,
  key: string,
  fields: Record<string, string> = { mode: 'dropin' },
  headers: Record<string, string> = {},
): Promise<string> {
  const res = await postCheckout(base, seed.coach.handle, key, fields, headers);
  assert.equal(res.status, 303, 'the parent is always sent on to pay');
  const location = res.headers.get('location');
  assert.ok(location);
  return location;
}

/** A request from another visitor address: the last entry of
 * X-Forwarded-For is the one the app reads behind its one proxy hop. */
const from = (address: string) => ({ 'x-forwarded-for': address });

/** Starts the counts of new checkouts again, the address's own and the
 * one for an address and a coach: for a test that makes more checkouts
 * than one address may, two a day for one coach and ten an hour in all. */
async function forgetAddress(db: DbClient): Promise<void> {
  await db.query("delete from request_limit where bucket like 'fee-checkout-%'");
}

/** How many times a fee-checkout counter was added to, over all its keys and windows. */
async function timesCounted(db: DbClient, bucket: string): Promise<number> {
  const result = await db.query<{ hits: number }>('select coalesce(sum(hits), 0)::int as hits from request_limit where bucket = $1', [bucket]);
  return Number(result.rows[0].hits);
}

/** Words the coach's screens never use for the lower fee. On Payments
 * "credit" already means session credits, and nothing here is money owed. */
const NOT_SAID = /\b(?:credits?|balance|earn\w*|reward\w*|bonus\w*|commission\w*)\b/i;

const HOSTED_PAGE = /\/pay\/(ns_chk_[a-z0-9]+)$/;

/** The checkout ref of the relay's page a parent was sent to. */
function hostedRef(location: string, relay: FakeRelay): string {
  const match = HOSTED_PAGE.exec(location);
  assert.ok(match, `expected the relay's page for a checkout, got ${location}`);
  assert.equal(location, `${relay.url}/pay/${match[1]}`);
  return match[1];
}

function isBuyLink(location: string): boolean {
  return /\/buy\/connect\/coachatron\/[^/?]+\?/.test(location);
}

function assertBuyLink(location: string, why: string): void {
  assert.ok(isBuyLink(location), `${why}: expected the signed buy link, got ${location}`);
}

async function bookingByKey(db: DbClient, key: string): Promise<{ id: number; status: string; charge_id: string | null; gross_cents: number | null }> {
  const r = await db.query<{ id: number; status: string; charge_id: string | null; gross_cents: number | null }>(
    'select id, status, charge_id, gross_cents from booking where checkout_token = $1',
    [key],
  );
  return r.rows[0];
}

const usable = (db: DbClient, coachId: number, now = new Date()) => availableFeeCredit(db, coachId, now);

/** The parent pays on the relay's page for the last checkout the app asked
 * for: the paid event the relay then delivers, with that checkout's refs. */
async function payHosted(base: string, relay: FakeRelay, paymentId: string, opts: { mode?: 'test' | 'live'; eventId?: string } = {}): Promise<Response> {
  const charge = relay.charges.at(-1);
  assert.ok(charge && charge.checkoutRef && charge.orderRef, 'a checkout was made');
  return postStorePaid(base, {
    userId: charge.userId,
    amountCents: charge.amountCents,
    paymentId,
    checkoutId: charge.checkoutRef,
    orderId: charge.orderRef,
    sellerKey: charge.sellerKey,
    mode: opts.mode,
    eventId: opts.eventId,
  });
}

// ---- The plan for one checkout ----

/** Every rate the relay would take, tried one by one: the most that can come
 * off `amount` when `available` can be used, keeping at least 1 cent of fee
 * and never using more than there is. 0 when nothing can. */
function mostThatCanComeOff(amount: number, available: number): number {
  const full = Math.floor((amount * platformFeeBps()) / 10000);
  let best = 0;
  for (let bps = 1; bps <= platformFeeBps(); bps += 1) {
    const fee = Math.floor((amount * bps) / 10000);
    const use = full - fee;
    if (fee >= 1 && use >= 1 && use <= available && use > best) best = use;
  }
  return best;
}

test('the plan: $35.00 with 60 cents to use asks for 329 basis points, a fee of $1.15, and uses the 60 cents', () => {
  assert.equal(platformFeeBps(), 500, 'the examples below are worked at 5%');
  assert.deepEqual(planFeeCheckout(3500, 60), { fullFeeCents: 175, feeBps: 329, feeCents: 115, useCents: 60, capOffCents: 0 });
  // More than the whole fee to use: 1 cent of fee stays.
  assert.deepEqual(planFeeCheckout(3500, 100000), { fullFeeCents: 175, feeBps: 3, feeCents: 1, useCents: 174, capOffCents: 0 });
  assert.deepEqual(planFeeCheckout(3500, 175), { fullFeeCents: 175, feeBps: 3, feeCents: 1, useCents: 174, capOffCents: 0 });
  assert.deepEqual(planFeeCheckout(3500, 174), { fullFeeCents: 175, feeBps: 3, feeCents: 1, useCents: 174, capOffCents: 0 });
  assert.deepEqual(planFeeCheckout(3500, 1), { fullFeeCents: 175, feeBps: 498, feeCents: 174, useCents: 1, capOffCents: 0 });
  // $60.00: the standard fee is $3.00.
  assert.deepEqual(planFeeCheckout(6000, 60), { fullFeeCents: 300, feeBps: 400, feeCents: 240, useCents: 60, capOffCents: 0 });
  // Nothing to use, or nothing that makes sense: no plan.
  for (const [amount, available] of [[3500, 0], [3500, -5], [0, 60], [-3500, 60], [3500.5, 60], [3500, 0.5], [Number.NaN, 60]]) {
    assert.equal(planFeeCheckout(amount, available), null, `${amount} with ${available}`);
  }
  // Above $100 one basis point is more than a cent: $300.00 with 1 cent to
  // use cannot be lowered by 1 cent, and the next rate down takes 3.
  assert.equal(planFeeCheckout(30000, 1), null);
  assert.equal(planFeeCheckout(30000, 2), null);
  assert.deepEqual(planFeeCheckout(30000, 3), { fullFeeCents: 1500, feeBps: 499, feeCents: 1497, useCents: 3, capOffCents: 0 });
  // The smallest amount the relay takes: a fee of 2 cents, 1 of which stays.
  assert.deepEqual(planFeeCheckout(50, 60), { fullFeeCents: 2, feeBps: 200, feeCents: 1, useCents: 1, capOffCents: 0 });
});

test('the plan over amounts from 50 cents to $10,000: at least 1 cent of fee stays, never more is used than there is, and the fee is the one the relay will take', () => {
  const availables = [1, 2, 3, 7, 59, 60, 61, 100, 174, 175, 176, 999, 1000, 4999, 5000, 49_999, 50_000, 10_000_000];
  const amounts: number[] = [];
  for (let a = 50; a <= 21_000; a += 1) amounts.push(a);
  for (let a = 21_000; a <= 1_000_000; a += 487) amounts.push(a);
  amounts.push(99_999, 100_000, 100_001, 999_999, 1_000_000);
  let plans = 0;
  let none = 0;
  for (const amount of amounts) {
    const full = Math.floor((amount * platformFeeBps()) / 10000);
    for (const available of availables) {
      const plan = planFeeCheckout(amount, available);
      if (plan === null) {
        none += 1;
        continue;
      }
      plans += 1;
      const where = `${amount} cents with ${available} to use`;
      assert.equal(plan.fullFeeCents, full, where);
      assert.ok(Number.isInteger(plan.feeBps) && plan.feeBps >= 1 && plan.feeBps <= platformFeeBps(), `${where}: ${plan.feeBps} bps`);
      assert.ok(plan.feeCents >= 1, `${where}: a fee of ${plan.feeCents}`);
      assert.ok(plan.useCents >= 1 && plan.useCents <= available, `${where}: uses ${plan.useCents}`);
      assert.equal(plan.feeCents + plan.useCents, full, where);
      // What the relay takes at the rate asked for: the fee, rounded down.
      assert.equal(plan.feeCents, Math.floor((amount * plan.feeBps) / 10000), where);
    }
  }
  assert.ok(plans > 300_000 && none > 0, `${plans} plans, ${none} without one`);
});

test('the plan is null exactly when no rate can lower the fee, and otherwise takes off the most a rate can', () => {
  const availables = [1, 2, 3, 5, 9, 60, 174, 175, 500, 4000, 100_000];
  const amounts: number[] = [];
  for (let a = 50; a <= 2500; a += 1) amounts.push(a);
  for (let a = 2500; a <= 1_000_000; a += 3331) amounts.push(a);
  amounts.push(9999, 10_000, 10_001, 19_999, 20_000, 20_001, 30_000, 99_999, 100_000, 1_000_000);
  let none = 0;
  for (const amount of amounts) {
    for (const available of availables) {
      const best = mostThatCanComeOff(amount, available);
      const plan = planFeeCheckout(amount, available);
      if (best === 0) {
        none += 1;
        assert.equal(plan, null, `${amount} cents with ${available} to use: nothing can come off`);
      } else {
        assert.equal(plan?.useCents, best, `${amount} cents with ${available} to use`);
      }
    }
  }
  assert.ok(none > 0, 'some amounts cannot be lowered by a small credit');
});

// ---- The call the app makes to the relay ----

test('createSellerCheckout posts the camelCase body with the mode header and an 8 second limit, and reads the answer', async (t) => {
  const asked: number[] = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    asked.push(ms);
    return realTimeout(ms);
  });
  await withRelay(async (relay) => {
    relay.enableCharges('coachatron', 'dana');
    const args = {
      userId: 'booking:7:dropin:amt3500',
      email: 'parent@example.com',
      returnUrl: 'https://coachatron.test/c/dana/checkout/tok?paid=1',
      idempotencyKey: 'idem-1',
      amountCents: 3500,
      description: 'Goalkeeper Group',
    };
    const reduced = await createSellerCheckout('dana', { ...args, feeBps: 329, live: false });
    assert.deepEqual(asked, [8000]);
    // A caller that has already kept the parent waiting gives the call what is left.
    await createSellerCheckout('dana', { ...args, feeBps: 329, live: false, timeoutMs: 5300 });
    assert.deepEqual(asked, [8000, 5300]);
    assert.equal(relay.charges[1].replay, true, 'the same key and body: the same checkout again');
    const call = relay.charges[0];
    assert.deepEqual(
      { product: call.product, sellerKey: call.sellerKey, modeHeader: call.modeHeader, feeBps: call.feeBps, description: call.description },
      { product: 'coachatron', sellerKey: 'dana', modeHeader: 'test', feeBps: 329, description: 'Goalkeeper Group' },
    );
    assert.deepEqual(
      { userId: call.userId, email: call.email, returnUrl: call.returnUrl, idempotencyKey: call.idempotencyKey, amountCents: call.amountCents },
      { userId: args.userId, email: args.email, returnUrl: args.returnUrl, idempotencyKey: 'idem-1', amountCents: 3500 },
    );
    assert.deepEqual(reduced, { checkoutRef: call.checkoutRef, orderRef: call.orderRef, mode: 'test', amountCents: 3500, feeCents: 115 });

    // Without a fee of its own the body carries none, and a live account asks in live mode.
    const plain = await createSellerCheckout('dana', { ...args, idempotencyKey: 'idem-2', live: true });
    assert.equal(relay.charges[2].feeBps, undefined);
    assert.equal(relay.charges[2].modeHeader, 'live');
    assert.deepEqual([plain.mode, plain.feeCents], ['live', 175]);

    // A refusal carries the relay's status and code.
    relay.chargeNext = { status: 409, code: 'SELLER_NOT_CONNECTED' };
    await assert.rejects(
      createSellerCheckout('dana', { ...args, idempotencyKey: 'idem-3', live: false }),
      (err: unknown) => err instanceof SellerError && err.status === 409 && err.code === 'SELLER_NOT_CONNECTED',
    );
    // An answer that names no ref, mode or whole amounts reads as none.
    relay.chargeTamper = () => ({ checkoutRef: 7, mode: 'sandbox', amountCents: '3500', feeCents: 1.5 });
    assert.deepEqual(await createSellerCheckout('dana', { ...args, idempotencyKey: 'idem-4', live: false }), {
      checkoutRef: null,
      orderRef: null,
      mode: null,
      amountCents: null,
      feeCents: null,
    });
    // An amount or a fee is a whole number of cents from 0 to the most an
    // integer column holds. One outside that reads as none too, and both
    // ends are read.
    relay.chargeTamper = (v) => ({ ...v, amountCents: 2_147_483_648, feeCents: -1 });
    const outside = await createSellerCheckout('dana', { ...args, idempotencyKey: 'idem-5', live: false });
    assert.deepEqual([outside.amountCents, outside.feeCents], [null, null]);
    assert.notEqual(outside.checkoutRef, null, 'the rest of the answer is read as it was');
    relay.chargeTamper = (v) => ({ ...v, amountCents: 2_147_483_647, feeCents: 0 });
    const ends = await createSellerCheckout('dana', { ...args, idempotencyKey: 'idem-6', live: false });
    assert.deepEqual([ends.amountCents, ends.feeCents], [2_147_483_647, 0]);
  });
});

// ---- When a parent leaves the signed buy link, and when not ----

test('with the lower fee not switched on, a coach who holds fee credit still gets the signed buy link and nothing is reserved', async () => {
  for (const stage of [undefined, '', 'on', 'credits', 'CREDITS']) {
    await scene({ ...CREDIT, COACH_INVITE_LINKS: stage }, async ({ relay, db, base }) => {
      const seed = await payableCoach(db, relay, { creditCents: 500 });
      await rateReading(db);
      const key = await startBooking(base, seed);
      const location = await tap(base, seed, key);
      assertBuyLink(location, `COACH_INVITE_LINKS=${String(stage)}`);
      assert.equal(relay.charges.length, 0, 'the relay was asked for nothing');
      assert.equal((await feeCheckouts(db)).length, 1, 'only the reading already on file');
      assert.equal(await usable(db, seed.coach.id), 500);
    });
  }
});

test('a coach with no fee credit gets the signed buy link exactly as before, and no row is made', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay);
    const packageId = await seedPackage(db, seed.coach.id, 10, 30000);
    const planId = await seedPlan(db, seed.coach.id, 4, 12000);
    const key = await startBooking(base, seed, { contact_email: 'parent@example.com' });
    const booking = await bookingByKey(db, key);
    const cases: Array<[Record<string, string>, { amountCents: number; mode: 'dropin' | 'package' | 'plan'; itemId?: number; description: string }]> = [
      [{ mode: 'dropin' }, { amountCents: 3500, mode: 'dropin', description: '' }],
      [{ mode: 'package', package_id: String(packageId) }, { amountCents: 30000, mode: 'package', itemId: packageId, description: '10-pack — Jamie Coach' }],
      [{ mode: 'plan', plan_id: String(planId) }, { amountCents: 12000, mode: 'plan', itemId: planId, description: 'Monthly — Jamie Coach' }],
    ];
    for (const [fields, purchase] of cases) {
      const location = await tap(base, seed, key, fields);
      assertBuyLink(location, fields.mode);
      const link = new URL(location);
      assert.equal(link.origin + link.pathname, `${relay.url}/buy/connect/coachatron/${seed.coach.handle}`);
      assert.equal(link.searchParams.get('amount'), String(purchase.amountCents));
      assert.equal(link.searchParams.get('user'), buyerRef(booking.id, purchase.mode, purchase.itemId, purchase.amountCents));
      assert.equal(link.searchParams.get('email'), 'parent@example.com');
      assert.equal(link.searchParams.get('return'), checkoutReturnUrl(seed.coach.handle, key));
      if (purchase.description) assert.equal(link.searchParams.get('desc'), purchase.description);
    }
    assert.equal(relay.charges.length, 0);
    assert.deepEqual(await feeCheckouts(db), []);
    const limits = await db.query("select 1 from request_limit where bucket like 'fee-checkout-%'");
    assert.equal(limits.rows.length, 0, 'nothing is counted against the address either');
  });
});

test('the first checkout of $20 or more is the rate reading, sent without a fee and holding nothing; the next one is reduced', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { priceCents: 3500, creditCents: 60 });
    const first = await startBooking(base, seed, { contact_email: 'first@example.com' });
    const firstBooking = await bookingByKey(db, first);
    const firstRef = hostedRef(await tap(base, seed, first), relay);

    assert.equal(relay.charges.length, 1);
    const reading = relay.charges[0];
    assert.equal(reading.feeBps, undefined, 'the reading asks for no fee of its own');
    assert.equal(reading.modeHeader, 'test');
    assert.equal(reading.userId, buyerRef(firstBooking.id, 'dropin', undefined, 3500), 'the buyer ref is the buy link\'s');
    assert.deepEqual(parseBuyerRef(reading.userId), { bookingId: firstBooking.id, mode: 'dropin', itemId: null, amountCents: 3500 });
    assert.equal(reading.email, 'first@example.com');
    assert.equal(reading.returnUrl, checkoutReturnUrl(seed.coach.handle, first));
    assert.match(reading.description ?? '', /^Goalkeeper Group — /);
    let rows = await feeCheckouts(db);
    assert.equal(rows.length, 1);
    assert.deepEqual(
      {
        coach: rows[0].coach_id,
        booking: rows[0].booking_id,
        buyer: rows[0].buyer_ref,
        amount: rows[0].amount_cents,
        full: rows[0].full_fee_cents,
        bps: rows[0].fee_bps,
        fee: rows[0].fee_cents,
        use: rows[0].use_cents,
        status: rows[0].status,
        ref: rows[0].checkout_ref,
        order: rows[0].order_ref,
        live: rows[0].live,
        checked: rows[0].checked,
      },
      {
        coach: seed.coach.id,
        booking: firstBooking.id,
        buyer: reading.userId,
        amount: 3500,
        full: 175,
        bps: null,
        fee: 175,
        use: 0,
        status: 'held',
        ref: firstRef,
        order: reading.orderRef,
        live: false,
        checked: true,
      },
    );
    assert.equal(rows[0].idem_key, reading.idempotencyKey);
    assert.match(rows[0].idem_key, /^[0-9a-f]{32}$/);
    assert.equal(await usable(db, seed.coach.id), 60, 'a reading reserves nothing');

    // The rate is confirmed now: the next parent's checkout takes 60 cents less.
    const second = await startBooking(base, seed);
    const secondBooking = await bookingByKey(db, second);
    const secondRef = hostedRef(await tap(base, seed, second), relay);
    assert.equal(relay.charges.length, 2);
    assert.equal(relay.charges[1].feeBps, 329);
    assert.equal(relay.charges[1].feeCents, 115);
    assert.equal(relay.charges[1].amountCents, 3500, 'the parent pays the same price');
    assert.match(relay.charges[1].email, /^b-[0-9a-f]{20}@book\.coachatron\.test$/, 'a parent who gave no email gets the same stand-in address');
    assert.equal(relay.charges[1].email, buyerEmail(null, second));
    rows = await feeCheckouts(db);
    assert.deepEqual(
      { booking: rows[1].booking_id, bps: rows[1].fee_bps, fee: rows[1].fee_cents, use: rows[1].use_cents, status: rows[1].status, ref: rows[1].checkout_ref, checked: rows[1].checked },
      { booking: secondBooking.id, bps: 329, fee: 115, use: 60, status: 'held', ref: secondRef, checked: true },
    );
    const heldFor = new Date(rows[1].held_until).getTime() - new Date(rows[1].created_at).getTime();
    assert.equal(heldFor, FEE_HOLD_MS, 'reserved for 30 hours');
    assert.equal(FEE_HOLD_MS, 30 * HOUR_MS);
    assert.equal(await usable(db, seed.coach.id), 0, 'the 60 cents are reserved');

    // With nothing left to use, the next parent pays through the signed buy link.
    const third = await startBooking(base, seed);
    assertBuyLink(await tap(base, seed, third), 'nothing left to use');
    assert.equal(relay.charges.length, 2);
    assert.equal((await feeCheckouts(db)).length, 2);
  });
});

test('a checkout under $20 with no reading on file goes to the signed buy link, and is reduced once there is one', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { priceCents: 1999, creditCents: 60 });
    const key = await startBooking(base, seed);
    assertBuyLink(await tap(base, seed, key), 'too small to be a reading');
    assert.equal(relay.charges.length, 0);
    assert.deepEqual(await feeCheckouts(db), []);

    // Another coach's reading counts for every coach.
    await rateReading(db);
    hostedRef(await tap(base, seed, key), relay);
    assert.equal(relay.charges.length, 1);
    // $19.99: the standard fee is 99 cents, and 60 come off.
    assert.deepEqual(planFeeCheckout(1999, 60), { fullFeeCents: 99, feeBps: 196, feeCents: 39, useCents: 60, capOffCents: 0 });
    assert.equal(relay.charges[0].feeBps, 196);
    assert.equal(relay.charges[0].feeCents, 39);
  });
});

test('a reading older than 30 days no longer confirms the rate: the next checkout large enough is a new reading', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { priceCents: 3500, creditCents: 60 });
    await rateReading(db, { ageMs: 30 * DAY_MS + HOUR_MS });
    const key = await startBooking(base, seed);
    hostedRef(await tap(base, seed, key), relay);
    assert.equal(relay.charges[0].feeBps, undefined, 'a new reading');
    assert.equal(await usable(db, seed.coach.id), 60);

    // One a day under 30 days old does.
    await db.query("update fee_checkout set answered_at = now() - interval '29 days 23 hours' where coach_id = $1", [seed.coach.id]);
    const next = await startBooking(base, seed);
    hostedRef(await tap(base, seed, next), relay);
    assert.equal(relay.charges[1].feeBps, 329);
  });
});

test('a reading taken at another rate, or before readings named their rate, does not confirm the rate in force now', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { priceCents: 3500, creditCents: 60 });
    // A minute old and matching its own rate: 2% of $20.00 at 200 bps, and a
    // row from before migration 0049 with no rate on it.
    await rateReading(db, { rateBps: 200, feeCents: 40 });
    await rateReading(db, { rateBps: null });
    assert.equal(await feeReductionsPaused(db, new Date()), false, 'neither reading pauses anything');
    const key = await startBooking(base, seed);
    hostedRef(await tap(base, seed, key), relay);
    assert.equal(relay.charges[0].feeBps, undefined, 'a new reading at the rate in force');
    assert.equal(await usable(db, seed.coach.id), 60);
    const taken = await db.query<{ rate_bps: number | null }>('select rate_bps from fee_checkout where coach_id = $1', [seed.coach.id]);
    assert.deepEqual(taken.rows.map((r) => r.rate_bps), [platformFeeBps()], 'the new reading names its rate');

    // Answered at the standard fee, it confirms the rate: the next checkout is reduced.
    await db.query('update fee_checkout set fee_cents = full_fee_cents, answered_at = now() where coach_id = $1', [seed.coach.id]);
    const next = await startBooking(base, seed);
    hostedRef(await tap(base, seed, next), relay);
    assert.equal(relay.charges[1].feeBps, 329);
  });
});

test('a second tap on the same purchase goes back to the same checkout with no second call to the relay', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 500 });
    await rateReading(db);
    const key = await startBooking(base, seed);
    const first = await tap(base, seed, key);
    const ref = hostedRef(first, relay);
    assert.equal(await tap(base, seed, key), first);
    assert.equal(await tap(base, seed, key), first);
    assert.equal(relay.charges.length, 1, 'the relay was asked once');
    assert.equal((await feeCheckouts(db)).length, 2, 'the reading on file and one checkout');
    assert.equal(await usable(db, seed.coach.id), 500 - 174, 'reserved once');
    const counted = await db.query<{ hits: number }>("select hits from request_limit where bucket = 'fee-checkout-ip-hour'");
    assert.deepEqual(counted.rows.map((r) => r.hits), [1], 'a tap that reuses a checkout is not counted against the address');
    assert.equal(await timesCounted(db, 'fee-checkout-coach-ip-day'), 1, 'nor against the address for this coach');

    // The relay's page for it sends the parent on to pay.
    const page = await fetch(first, { redirect: 'manual' });
    assert.equal(page.status, 303);
    assert.deepEqual(relay.payVisits, [ref]);

    // After 23 hours the hosted page is about to close: a new checkout is asked for.
    await db.query("update fee_checkout set answered_at = now() - interval '23 hours 1 minute' where checkout_ref = $1", [ref]);
    const later = hostedRef(await tap(base, seed, key), relay);
    assert.notEqual(later, ref);
    assert.equal(relay.charges.length, 2);
  });
});

test("a checkout is offered again only while the coach's payment account is in the mode it was made in", async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 500 });
    await rateReading(db);
    const key = await startBooking(base, seed);
    const inTest = hostedRef(await tap(base, seed, key), relay);
    assert.equal(relay.charges[0].modeHeader, 'test');

    // The relay now reports the account as a live one. The second tap on the
    // same purchase does not go back to the test checkout: a new one is
    // asked for, in live mode.
    await db.query('update coach_payments set test_mode = false where coach_id = $1', [seed.coach.id]);
    const inLive = hostedRef(await tap(base, seed, key), relay);
    assert.notEqual(inLive, inTest);
    assert.equal(relay.charges.length, 2, 'a second call to the relay');
    assert.equal(relay.charges[1].modeHeader, 'live');
    assert.equal(relay.charges[1].userId, relay.charges[0].userId, 'for the same purchase');
    const rows = (await feeCheckouts(db)).slice(1);
    assert.deepEqual(
      rows.map((r) => [r.live, r.checked, r.checkout_ref]),
      [
        [false, true, inTest],
        [true, true, inLive],
      ],
    );

    // Each is offered again while the account is in its mode, with no call.
    assert.equal(hostedRef(await tap(base, seed, key), relay), inLive);
    await db.query('update coach_payments set test_mode = true where coach_id = $1', [seed.coach.id]);
    assert.equal(hostedRef(await tap(base, seed, key), relay), inTest);
    assert.equal(relay.charges.length, 2);
  });
});

test('fee credit too small to lower an amount leaves the signed buy link: nothing is reserved, asked or counted', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 2 });
    const packageId = await seedPackage(db, seed.coach.id, 10, 30000);
    await rateReading(db);
    const key = await startBooking(base, seed);
    // $300.00: one basis point is 3 cents, so 2 cents cannot come off.
    assert.equal(planFeeCheckout(30000, 2), null);
    assertBuyLink(await tap(base, seed, key, { mode: 'package', package_id: String(packageId) }), 'nothing can come off');
    assert.equal(relay.charges.length, 0, 'the relay is not asked');
    assert.equal((await feeCheckouts(db)).filter((r) => r.coach_id === seed.coach.id).length, 0, 'no row is made');
    const counted = await db.query("select 1 from request_limit where bucket like 'fee-checkout-%'");
    assert.equal(counted.rows.length, 0, 'and the tap is not counted against the address');
    assert.equal(await usable(db, seed.coach.id), 2);

    // The same 2 cents do come off the coach's $35.00 session.
    assert.deepEqual(planFeeCheckout(3500, 2), { fullFeeCents: 175, feeBps: 495, feeCents: 173, useCents: 2, capOffCents: 0 });
    hostedRef(await tap(base, seed, key, { mode: 'dropin' }), relay);
    assert.deepEqual([relay.charges[0].feeBps, relay.charges[0].feeCents], [495, 173]);
    assert.equal(await usable(db, seed.coach.id), 0);
  });
});

test('a drop-in tap followed by a package tap opens the package\'s own checkout, and each is reused only for itself', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 5000 });
    const packageId = await seedPackage(db, seed.coach.id, 10, 30000);
    const planId = await seedPlan(db, seed.coach.id, 4, 12000);
    await rateReading(db);
    const key = await startBooking(base, seed);
    const booking = await bookingByKey(db, key);

    const dropIn = hostedRef(await tap(base, seed, key, { mode: 'dropin' }), relay);
    const pack = hostedRef(await tap(base, seed, key, { mode: 'package', package_id: String(packageId) }), relay);
    assert.notEqual(pack, dropIn);
    assert.equal(relay.charges.length, 2);
    assert.deepEqual(
      relay.charges.map((c) => [c.userId, c.amountCents, c.feeBps, c.description]),
      [
        [buyerRef(booking.id, 'dropin', undefined, 3500), 3500, 3, relay.charges[0].description],
        // $300.00: the standard fee is $15.00, and the lowest rate the relay takes leaves 3 cents of it.
        [buyerRef(booking.id, 'package', packageId, 30000), 30000, 1, '10-pack — Jamie Coach'],
      ],
    );
    assert.deepEqual(planFeeCheckout(30000, 5000 - 174), { fullFeeCents: 1500, feeBps: 1, feeCents: 3, useCents: 1497, capOffCents: 0 });

    // Each way to pay goes back to its own checkout.
    assert.equal(hostedRef(await tap(base, seed, key, { mode: 'dropin' }), relay), dropIn);
    assert.equal(hostedRef(await tap(base, seed, key, { mode: 'package', package_id: String(packageId) }), relay), pack);
    assert.equal(relay.charges.length, 2);

    // A one-time pack is a third purchase of its own. From this address it
    // would be the third new checkout for this coach today, so it is paid
    // through the signed buy link at the standard fee and reserves nothing.
    const planFields = { mode: 'plan', plan_id: String(planId) };
    const third = await tap(base, seed, key, planFields);
    assertBuyLink(third, 'a third purchase from one address for one coach in a day');
    assert.equal(buyerFromLocation(third), buyerRef(booking.id, 'plan', planId, 12000));
    assert.equal(relay.charges.length, 2);
    assert.equal(await usable(db, seed.coach.id), 5000 - 174 - 1497, 'the fee credit stays for later payments');
    // The checkouts already made are still gone back to.
    assert.equal(hostedRef(await tap(base, seed, key, { mode: 'dropin' }), relay), dropIn);
    assert.equal(relay.charges.length, 2);
    // Tapped from another address, the pack gets a checkout of its own.
    const plan = hostedRef(await tap(base, seed, key, planFields, from('203.0.113.9')), relay);
    assert.ok(plan !== dropIn && plan !== pack);
    assert.equal(relay.charges[2].userId, buyerRef(booking.id, 'plan', planId, 12000));
    assert.equal(relay.charges[2].description, 'Monthly — Jamie Coach');
    assert.equal(await usable(db, seed.coach.id), 5000 - 174 - 1497 - 599);
  });
});

test('one booking gets at most three checkouts of the app\'s own; a fourth tap that needs a new one uses the signed buy link', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    assert.equal(FEE_CHECKOUTS_PER_BOOKING, 3);
    const seed = await payableCoach(db, relay, { creditCents: 5000 });
    await rateReading(db);
    const packages = [await seedPackage(db, seed.coach.id, 5, 15000), await seedPackage(db, seed.coach.id, 10, 30000), await seedPackage(db, seed.coach.id, 20, 50000)];
    const key = await startBooking(base, seed);
    // Each tap comes from an address of its own. One address gets two new
    // checkouts a day for a coach, so a booking reaches three only when it
    // is paid for from more than one; what stops the fourth here is the
    // booking's own limit.
    let taps = 0;
    const tapFromItsOwnAddress = (bookingKey: string, fields: Record<string, string>) => {
      taps += 1;
      return tap(base, seed, bookingKey, fields, from(`203.0.113.${taps}`));
    };
    hostedRef(await tapFromItsOwnAddress(key, { mode: 'dropin' }), relay);
    hostedRef(await tapFromItsOwnAddress(key, { mode: 'package', package_id: String(packages[0]) }), relay);
    hostedRef(await tapFromItsOwnAddress(key, { mode: 'package', package_id: String(packages[1]) }), relay);
    const before = await usable(db, seed.coach.id);

    assertBuyLink(await tapFromItsOwnAddress(key, { mode: 'package', package_id: String(packages[2]) }), 'the fourth');
    assert.equal(relay.charges.length, 3);
    assert.equal(await usable(db, seed.coach.id), before, 'nothing more is reserved');
    // A purchase that already has its checkout is still sent back to it.
    hostedRef(await tapFromItsOwnAddress(key, { mode: 'dropin' }), relay);
    // Voided or lapsed rows count too: the limit is on rows, whatever became of them.
    await db.query("update fee_checkout set status = 'void' where coach_id = $1", [seed.coach.id]);
    assertBuyLink(await tapFromItsOwnAddress(key, { mode: 'dropin' }), 'still the fourth');
    // Another booking has its own three.
    const other = await startBooking(base, seed);
    hostedRef(await tapFromItsOwnAddress(other, { mode: 'dropin' }), relay);
    // No address above came near its own count, so that is not what
    // refused the fourth: six taps needed a new checkout, one from each address.
    const perAddress = await db.query<{ hits: number }>("select hits from request_limit where bucket = 'fee-checkout-coach-ip-day'");
    assert.deepEqual(perAddress.rows.map((r) => r.hits), [1, 1, 1, 1, 1, 1]);
  });
});

test('past the per-address limit a parent pays through the signed buy link', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 100_000, capacity: 20 });
    await rateReading(db);
    assert.deepEqual(
      FEE_CHECKOUT_LIMITS.map((r) => [r.bucket, r.windowMs, r.max]),
      [
        ['fee-checkout-ip-hour', HOUR_MS, 10],
        ['fee-checkout-ip-day', DAY_MS, 30],
      ],
    );
    const key = await startBooking(base, seed);
    hostedRef(await tap(base, seed, key), relay);
    const address = (await db.query<{ key: string }>("select key from request_limit where bucket = 'fee-checkout-ip-hour'")).rows[0].key;
    for (let i = 1; i < FEE_CHECKOUT_LIMITS[0].max; i += 1) assert.equal(await takeRequest(db, FEE_CHECKOUT_LIMITS, address), true);
    assert.equal(await takeRequest(db, FEE_CHECKOUT_LIMITS, address), false, 'the eleventh in an hour is one too many');
    // Up to the day's limit as well, so the next one is refused whichever hour it falls in.
    for (let i = FEE_CHECKOUT_LIMITS[0].max + 1; i < FEE_CHECKOUT_LIMITS[1].max; i += 1) await takeRequest(db, FEE_CHECKOUT_LIMITS, address);
    const next = await startBooking(base, seed);
    assertBuyLink(await tap(base, seed, next), 'past the limit for one address');
    assert.equal(relay.charges.length, 1);
    assert.equal((await feeCheckouts(db)).filter((r) => r.coach_id === seed.coach.id).length, 1, 'nothing was reserved for it');
    // The count for this address and this coach was not what refused it.
    assert.equal(await timesCounted(db, 'fee-checkout-coach-ip-day'), FEE_CHECKOUT_COACH_LIMITS[0].max);
  });
});

test("one address gets two new checkouts a day for one coach: seven booking forms and seven taps reserve two purchases' worth and no more, and a parent at another address still gets a lower fee", async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    assert.deepEqual(
      FEE_CHECKOUT_COACH_LIMITS.map((r) => [r.bucket, r.windowMs, r.max]),
      [['fee-checkout-coach-ip-day', DAY_MS, 2]],
    );
    // A coach who holds $10.00 of fee credit, with one $35.00 session of two spots.
    const seed = await payableCoach(db, relay, { creditCents: 1000, capacity: 2 });
    await rateReading(db);
    // One visitor sends the booking form and taps a way to pay, seven times
    // over. The same phone each time: a new form lets its earlier hold go
    // and makes a new booking, so every tap is a purchase of its own.
    const sent: string[] = [];
    for (let i = 1; i <= 7; i += 1) {
      const booked = await bookOnline(base, seed.coach.handle, seed.sessionId, 'Alex', '5551117001');
      assert.ok(booked.key, `form ${i} is taken (${booked.status})`);
      sent.push(await tap(base, seed, booked.key));
    }
    hostedRef(sent[0], relay);
    hostedRef(sent[1], relay);
    for (const [i, location] of sent.slice(2).entries()) assertBuyLink(location, `tap ${i + 3}`);
    assert.equal(relay.charges.length, 2, 'the relay was asked twice');
    const own = async () => (await feeCheckouts(db)).filter((r) => r.coach_id === seed.coach.id);
    assert.deepEqual((await own()).map((r) => [r.status, r.use_cents]), [['held', 174], ['held', 174]]);
    assert.equal(new Set((await own()).map((r) => r.booking_id)).size, 2, 'each for a booking of its own');
    assert.equal(await usable(db, seed.coach.id), 1000 - 2 * 174, "two purchases' worth is reserved; the rest is still there to use");
    // Every tap that needed a new checkout was counted for this coach and
    // address. Past two, a tap is not counted against the address's own
    // hourly and daily limits, which other coaches' checkouts share.
    assert.equal(await timesCounted(db, 'fee-checkout-coach-ip-day'), 7);
    assert.equal(await timesCounted(db, 'fee-checkout-ip-hour'), 2);
    assert.equal(await timesCounted(db, 'fee-checkout-ip-day'), 2);

    // A parent at another address pays the same coach at a lower fee.
    const elsewhere = from('203.0.113.41');
    const other = await bookOnline(base, seed.coach.handle, seed.sessionId, 'Blake', '5551117002', {}, elsewhere);
    assert.ok(other.key, `booked (${other.status})`);
    hostedRef(await tap(base, seed, other.key, { mode: 'dropin' }, elsewhere), relay);
    assert.equal(relay.charges.length, 3);
    assert.deepEqual([relay.charges[2].feeBps, relay.charges[2].feeCents], [3, 1]);
    assert.equal(await usable(db, seed.coach.id), 1000 - 3 * 174);
  });
});

test("the count is one coach's and one address's: past it the address still gets a lower-fee checkout for another coach, and a second tap on a purchase it already made goes back to that checkout uncounted", async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 5000, capacity: 8 });
    const another = await payableCoach(db, relay, { creditCents: 500 });
    await rateReading(db);
    const first = await startBooking(base, seed);
    const firstPage = await tap(base, seed, first);
    hostedRef(firstPage, relay);
    hostedRef(await tap(base, seed, await startBooking(base, seed)), relay);
    assertBuyLink(await tap(base, seed, await startBooking(base, seed)), 'the third for this coach today');
    assert.equal(relay.charges.length, 2);

    // The key is the coach's id, then the address.
    const address = (await db.query<{ key: string }>("select key from request_limit where bucket = 'fee-checkout-ip-hour'")).rows[0].key;
    const keys = await db.query<{ key: string; hits: number }>("select key, hits from request_limit where bucket = 'fee-checkout-coach-ip-day'");
    assert.deepEqual(keys.rows.map((r) => [r.key, r.hits]), [[feeCheckoutCoachKey(seed.coach.id, address), 3]]);
    assert.equal(feeCheckoutCoachKey(seed.coach.id, address), `${seed.coach.id}:${address}`);

    // The same address, another coach: a checkout with a lower fee.
    hostedRef(await tap(base, another, await startBooking(base, another)), relay);
    assert.equal(relay.charges.length, 3);
    assert.equal(relay.charges[2].sellerKey, another.coach.handle);
    assert.equal(await usable(db, another.coach.id), 500 - 174);

    // A second tap on a purchase that has its checkout goes back to it,
    // past the limit as before it, and is counted by neither rule.
    assert.equal(await tap(base, seed, first), firstPage);
    assert.equal(relay.charges.length, 3, 'with no call to the relay');
    assert.equal(await timesCounted(db, 'fee-checkout-coach-ip-day'), 4, 'three for the first coach and one for the other');
    assert.equal(await timesCounted(db, 'fee-checkout-ip-hour'), 3);
  });
});

test('the count starts again each UTC day and a reservation stands for 30 hours: four of one address\'s can stand at once, and six in the six hours after midnight UTC', async () => {
  await scene(CREDIT, async ({ relay, db }) => {
    const seed = await payableCoach(db, relay, { creditCents: 100_000 });
    await rateReading(db);
    // A midnight UTC that is still to come. Every time below is counted
    // from it, so nothing here depends on the hour the test runs at.
    const midnight = (Math.floor(Date.now() / DAY_MS) + 2) * DAY_MS;
    const at = (ms: number) => new Date(midnight + ms);
    const MINUTE_MS = 60_000;
    let purchases = 0;
    /** A new purchase from the one address, at the time given: where the parent is sent. */
    const purchase = async (now: Date): Promise<string | null> => {
      purchases += 1;
      const bookingId = await seedBookedSession(db, seed.sessionId, `Child ${purchases}`, `+1555000${String(7100 + purchases)}`);
      return feeCreditCheckoutUrl(
        db,
        {
          coachId: seed.coach.id,
          seller: seed.coach.handle,
          amountCents: 3500,
          bookingId,
          checkoutToken: `checkout-${purchases}`,
          mode: 'dropin',
          email: 'day@example.com',
          handle: seed.coach.handle,
          description: 'Goalkeeper Group',
          clientKey: 'one-address',
        },
        now,
      );
    };
    /** How many reservations stand at that time: each is 174 cents of the 100,000. */
    const standing = async (now: Date) => (100_000 - (await availableFeeCredit(db, seed.coach.id, now))) / 174;

    // A minute before midnight: two, and the third is one too many that day.
    const lateOnDayOne = at(-MINUTE_MS);
    assert.match((await purchase(lateOnDayOne)) ?? '', HOSTED_PAGE);
    assert.match((await purchase(lateOnDayOne)) ?? '', HOSTED_PAGE);
    assert.equal(await purchase(lateOnDayOne), null);
    assert.equal(await standing(lateOnDayOne), 2);

    // A minute after it the count has started again: two more, four standing.
    const earlyOnDayTwo = at(MINUTE_MS);
    assert.match((await purchase(earlyOnDayTwo)) ?? '', HOSTED_PAGE);
    assert.match((await purchase(earlyOnDayTwo)) ?? '', HOSTED_PAGE);
    assert.equal(await purchase(earlyOnDayTwo), null);
    assert.equal(await standing(earlyOnDayTwo), 4);
    // Through the rest of that day no more can be added.
    assert.equal(await purchase(at(DAY_MS - MINUTE_MS)), null);
    assert.equal(await standing(at(DAY_MS - MINUTE_MS)), 4);

    // A minute after the next midnight: two more. The first two were made
    // 24 hours and 2 minutes ago and stand for 30 hours, so six stand now.
    const earlyOnDayThree = at(DAY_MS + MINUTE_MS);
    assert.match((await purchase(earlyOnDayThree)) ?? '', HOSTED_PAGE);
    assert.match((await purchase(earlyOnDayThree)) ?? '', HOSTED_PAGE);
    assert.equal(await purchase(earlyOnDayThree), null);
    assert.equal(await standing(earlyOnDayThree), 6);
    // Until the first two lapse, 30 hours after they were made: at 05:59.
    assert.equal(await standing(at(DAY_MS + 6 * HOUR_MS - MINUTE_MS - 1)), 6);
    assert.equal(await standing(at(DAY_MS + 6 * HOUR_MS - MINUTE_MS)), 4);
    assert.equal(await purchase(at(DAY_MS + 12 * HOUR_MS)), null, 'and the day has had its two');
    assert.equal(await standing(at(DAY_MS + 12 * HOUR_MS)), 2, 'by noon only that day\'s two stand');

    assert.equal(relay.charges.length, 6, 'six checkouts in all, two a day');
    assert.equal(FEE_HOLD_MS, 30 * HOUR_MS);
  });
});

// ---- When the relay does not give a checkout ----

test('a relay 503 falls back to the signed buy link and keeps the reservation until it lapses', async (t) => {
  const logged = quiet(t);
  await scene({ ...CREDIT, ...SLACK }, async ({ relay, db, base, alerts }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60 });
    await rateReading(db);
    const key = await startBooking(base, seed);
    relay.chargeNext = { status: 503, code: 'PLATFORM_NOT_CONFIGURED' };
    const location = await tap(base, seed, key);
    assertBuyLink(location, 'a 503');
    assert.equal(buyerFromLocation(location), relay.charges[0].userId, 'the same purchase, at the standard fee');
    assert.equal(relay.charges.length, 1, 'asked once, not again');
    const row = (await feeCheckouts(db))[1];
    assert.deepEqual(
      { status: row.status, checked: row.checked, ref: row.checkout_ref, answered: row.answered_at, use: row.use_cents },
      { status: 'held', checked: false, ref: null, answered: null, use: 60 },
    );
    assert.equal(await usable(db, seed.coach.id), 0, 'a checkout may exist, so the 60 cents stay reserved');

    // The row is never offered again: the next tap finds nothing to use.
    assertBuyLink(await tap(base, seed, key), 'the second tap');
    assert.equal(relay.charges.length, 1);
    // Thirty hours on the reservation has lapsed, and the credit can be used again.
    assert.equal(await usable(db, seed.coach.id, new Date(Date.now() + FEE_HOLD_MS - 60_000)), 0);
    assert.equal(await usable(db, seed.coach.id, new Date(Date.now() + FEE_HOLD_MS + 60_000)), 60);

    await alertsSettled();
    assert.deepEqual(alerts, ['Coachatron fee_checkout_refused · status=503 · code=PLATFORM_NOT_CONFIGURED']);
    assert.ok(logged().some((line) => /fee-checkout: the relay refused checkout row \d+: 503 PLATFORM_NOT_CONFIGURED/.test(line)));
  });
});

test('every other refusal keeps the reservation too, and only a plain relay code is logged or sent', async (t) => {
  const logged = quiet(t);
  await scene({ ...CREDIT, ...SLACK }, async ({ relay, db, base, alerts }) => {
    const seed = await payableCoach(db, relay, { creditCents: 100_000, capacity: 20 });
    await rateReading(db);
    for (const status of [401, 403, 404, 409, 429, 500, 502]) {
      // More checkouts than one address may start: each is counted from nothing.
      await forgetAddress(db);
      const key = await startBooking(base, seed);
      relay.chargeNext = { status, code: 'SOME_CODE' };
      assertBuyLink(await tap(base, seed, key), `a ${status}`);
      const row = (await feeCheckouts(db)).at(-1)!;
      assert.deepEqual([row.status, row.checked, row.checkout_ref], ['held', false, null], `a ${status}`);
    }
    await alertsSettled();
    assert.deepEqual(alerts, ['Coachatron fee_checkout_refused · status=401 · code=SOME_CODE'], 'one alert in ten minutes, however many refusals');
    // The alert carries the status and the code, and nothing else of the
    // answer. A code is only what the relay writes as one: capital letters,
    // digits and underscores, starting with a letter, 60 characters at
    // most. Text of another shape is not passed on, whatever it is: a
    // sentence, 22 letters and digits as a booking's checkout token with no
    // dash in it is, a number, text that only ends the way a code does, or
    // capital letters one more than a code may have.
    const likeAToken = 'Ab3dEf6hIj9kLm2nOp5qRs';
    assert.match(likeAToken, /^[A-Za-z0-9]{22}$/);
    const endsLikeACode = 'dana@example.com NOT_FOUND';
    const oneTooLong = 'A'.repeat(61);
    for (const text of ['RECIPIENT NOT FOUND <b>dana@example.com</b>', likeAToken, '4155550123', endsLikeACode, oneTooLong]) {
      // A kind alerts once in ten minutes, and an address starts two checkouts a day for a coach.
      await alertsFromHere(alerts);
      await forgetAddress(db);
      const key = await startBooking(base, seed);
      relay.chargeNext = { status: 404, code: text };
      assertBuyLink(await tap(base, seed, key), `an odd code (${text})`);
      const row = (await feeCheckouts(db)).at(-1)!;
      assert.ok(logged().includes(`fee-checkout: the relay refused checkout row ${row.id}: 404 `), `the refusal is logged with its status and no code (${text})`);
      assert.ok(!logged().some((line) => line.includes(text) || /dana|example\.com|<b>/.test(line)), `nor is it logged (${text})`);
      await alertsSettled();
      assert.deepEqual(alerts, ['Coachatron fee_checkout_refused · status=404 · code='], `text that is not a code is not passed on (${text})`);
    }
    // The relay's own codes still arrive, in the log line and in the alert,
    // and so does a code of 60 characters, the longest that is taken.
    for (const [status, code] of [
      [422, 'INVALID_REQUEST'],
      [400, 'FEE_EXCEEDS_CEILING'],
      [409, 'SELLER_NOT_CONNECTED'],
      [404, 'A'.repeat(60)],
    ] as const) {
      await alertsFromHere(alerts);
      await forgetAddress(db);
      const key = await startBooking(base, seed);
      relay.chargeNext = { status, code };
      assertBuyLink(await tap(base, seed, key), code);
      const row = (await feeCheckouts(db)).at(-1)!;
      assert.ok(logged().includes(`fee-checkout: the relay refused checkout row ${row.id}: ${status} ${code}`), code);
      await alertsSettled();
      assert.deepEqual(alerts, [`Coachatron fee_checkout_refused · status=${status} · code=${code}`], code);
    }
  });
});

test('an answer that is not JSON falls back to the signed buy link and keeps the reservation, and none of its text is logged or sent', async (t) => {
  const logged = quiet(t);
  await scene({ ...CREDIT, ...SLACK }, async ({ relay, db, base, alerts }) => {
    const seed = await payableCoach(db, relay, { creditCents: 100_000 });
    await rateReading(db);
    // What the JSON parser says of text it cannot read quotes that text: all
    // of a short answer, and of a longer one its first ten characters or the
    // ten on each side of the place the parser stopped at. Each answer here,
    // with a part of it that the parser's message would carry.
    const answers: Array<[string, string]> = [
      ['tel 4155550123', '4155550123'],
      ['Ab3dEf6hIj9kLm2nOp5qRs opens the checkout page', 'Ab3dEf6hIj'],
      ['{"checkoutRef":"ns_chk_0123456789abcdef","note": dana@example.com}', 'dana@examp'],
    ];
    for (const [answer, quoted] of answers) {
      // A kind alerts once in ten minutes, and an address starts two checkouts a day for a coach.
      await alertsFromHere(alerts);
      await forgetAddress(db);
      const key = await startBooking(base, seed);
      const asked = relay.charges.length;
      relay.chargeNext = { text: answer };
      assertBuyLink(await tap(base, seed, key), `an answer that is not JSON (${answer})`);
      assert.equal(relay.charges.length, asked + 1, 'the relay was asked once');
      // The relay may have made a checkout, so the reservation stays, and
      // nothing of the answer was kept.
      const row = (await feeCheckouts(db)).at(-1)!;
      assert.deepEqual(
        [row.status, row.checked, row.use_cents, row.checkout_ref, row.order_ref, row.fee_cents, row.answered_at],
        ['held', false, 174, null, null, null, null],
        answer,
      );
      // The line names the kind of error and carries none of the answer.
      const lines = logged();
      assert.ok(lines.includes(`fee-checkout: the relay did not answer for checkout row ${row.id}: SyntaxError`), `the kind of error is logged (${answer})`);
      assert.ok(!lines.some((line) => line.includes(quoted) || /4155550123|Ab3dEf|dana|example\.com/.test(line)), `and nothing of the answer (${answer})`);
      await alertsSettled();
      assert.deepEqual(alerts, ['Coachatron fee_checkout_refused'], `the alert carries nothing (${answer})`);
    }
  });
});

test('a relay that does not answer in 8 seconds falls back to the signed buy link and keeps the reservation, with no alert', async (t) => {
  const logged = quiet(t);
  const asked: number[] = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  // The app gives the call what is left of the parent's 8 seconds, which is
  // nearly all of them here; the test does not wait that long. No other
  // call of the app's has a limit between 5 and 8 seconds.
  const checkoutCall = (ms: number) => ms > 5000 && ms <= 8000;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    asked.push(ms);
    return realTimeout(checkoutCall(ms) ? 200 : ms);
  });
  await scene({ ...CREDIT, ...SLACK }, async ({ relay, db, base, alerts }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60 });
    await rateReading(db);
    const key = await startBooking(base, seed);
    relay.chargeNext = 'hang';
    const started = Date.now();
    assertBuyLink(await tap(base, seed, key), 'no answer in time');
    assert.ok(Date.now() - started < 5000, 'the parent did not wait');
    assert.equal(asked.filter(checkoutCall).length, 1, `the call is given what is left of 8 seconds (${asked.join(', ')})`);
    assert.equal(relay.charges.length, 1);
    const row = (await feeCheckouts(db))[1];
    assert.deepEqual([row.status, row.checked, row.checkout_ref, row.use_cents], ['held', false, null, 60]);
    assert.equal(await usable(db, seed.coach.id), 0);
    await alertsSettled();
    assert.deepEqual(alerts, [], 'a slow relay is not a refusal');
    // The line says which row and the kind of error, and nothing else.
    assert.ok(logged().some((line) => /^fee-checkout: the relay did not answer for checkout row \d+: TimeoutError$/.test(line)));
  });
});

test("the wait for the coach's lock and the relay call share the parent's 8 seconds: the relay gets what is left, and is not asked with too little", async (t) => {
  const logged = quiet(t);
  const asked: number[] = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    asked.push(ms);
    return realTimeout(ms);
  });
  await scene({ ...CREDIT, ...SLACK }, async ({ relay, db, base, alerts }) => {
    assert.deepEqual([FEE_CHECKOUT_WAIT_MS, RELAY_CALL_MIN_MS], [8000, 1500]);
    const seed = await payableCoach(db, relay, { creditCents: 100_000 });
    await rateReading(db);
    const key = await startBooking(base, seed);
    const booking = await bookingByKey(db, key);
    // Each is a purchase of its own, so none goes back to an earlier checkout.
    const request = (itemId: number): FeeCheckoutRequest => ({
      coachId: seed.coach.id,
      seller: seed.coach.handle,
      amountCents: 30000,
      bookingId: booking.id,
      checkoutToken: key,
      mode: 'package',
      itemId,
      email: 'wait@example.com',
      handle: seed.coach.handle,
      description: '10-pack',
      clientKey: 'test-address',
    });
    // What the reservation's transaction does: how long it lets a statement
    // wait for one lock, and how long it lets a statement run in all,
    // whatever it waits for. `after` runs once a statement is done.
    const lockWaits: string[] = [];
    const statementLimits: string[] = [];
    let after: (sql: string) => void = () => {};
    const transaction = db.transaction!.bind(db);
    db.transaction = <T>(fn: (tx: DbClient) => Promise<T>) =>
      transaction((tx) =>
        fn({
          query: (async (sql: string, params?: unknown[]) => {
            if (sql.includes("set_config('lock_timeout', $1, true)")) lockWaits.push(String(params?.[0]));
            if (sql.includes("set_config('statement_timeout', $2, true)")) statementLimits.push(String(params?.[1]));
            const result = await tx.query(sql, params);
            after(sql);
            return result;
          }) as DbClient['query'],
        }),
      );
    const own = async () => (await feeCheckouts(db)).filter((r) => r.coach_id === seed.coach.id);
    const counted = async () => (await db.query<{ hits: number }>("select hits from request_limit where bucket = 'fee-checkout-ip-hour'")).rows[0]?.hits ?? 0;

    // The parent has waited 2.8 seconds by the time the relay is asked: the
    // call gets the 5.2 that are left, not 8 more.
    assert.match((await feeCreditCheckoutUrl(db, request(1), new Date(), () => 5200)) ?? '', HOSTED_PAGE);
    assert.deepEqual(asked, [5200]);
    assert.deepEqual(lockWaits, ['3000ms', '3000ms'], 'a lock is waited for 3 seconds at most: the coach\'s, then those the insert takes');
    // One statement can wait for more than one lock, so each is also cut
    // off as a whole at what is left of the parent's wait.
    assert.deepEqual(statementLimits, ['5200ms', '5200ms']);

    // With 2 seconds left, a lock is waited for no longer than that either.
    assert.match((await feeCreditCheckoutUrl(db, request(2), new Date(), () => 2000.9)) ?? '', HOSTED_PAGE);
    assert.deepEqual(asked, [5200, 2000]);
    assert.deepEqual(lockWaits.slice(2), ['2000ms', '2000ms']);
    assert.deepEqual(statementLimits.slice(2), ['2000ms', '2000ms']);
    assert.equal(relay.charges.length, 2);
    assert.equal(await counted(), 2);

    // Too little is left before anything is reserved: nothing is reserved, asked or counted.
    assert.equal(await feeCreditCheckoutUrl(db, request(3), new Date(), () => RELAY_CALL_MIN_MS - 1), null);
    assert.equal((await own()).length, 2);
    assert.equal(await counted(), 2, 'not counted against the address');

    // The address has had its two for this coach today. The cases below are
    // about time running out, so its count is started again.
    await forgetAddress(db);

    // The time runs out while the checkout waits for the coach's lock: nothing is reserved.
    let left = 8000;
    after = (sql) => {
      if (sql.includes('pg_advisory_xact_lock')) left = RELAY_CALL_MIN_MS - 1;
    };
    assert.equal(await feeCreditCheckoutUrl(db, request(3), new Date(), () => left), null);
    assert.equal((await own()).length, 2);

    // It runs out while the row is written. The relay was never asked for
    // that row, so no checkout can exist and the reservation ends at once.
    left = 8000;
    after = (sql) => {
      if (sql.includes('insert into fee_checkout')) left = RELAY_CALL_MIN_MS - 1;
    };
    const before = await usable(db, seed.coach.id);
    assert.equal(await feeCreditCheckoutUrl(db, request(3), new Date(), () => left), null);
    const rows = await own();
    assert.equal(rows.length, 3);
    assert.deepEqual([rows[2].status, rows[2].checked, rows[2].checkout_ref, rows[2].answered_at], ['void', false, null, null]);
    assert.equal(await usable(db, seed.coach.id), before, 'nothing stays reserved');
    assert.ok(logged().some((line) => line.includes(`fee-checkout: too little time was left to ask the relay for checkout row ${rows[2].id}`)));

    assert.equal(relay.charges.length, 2, 'the relay was asked for the first two only');
    assert.deepEqual(asked, [5200, 2000]);

    // The two limits at their ends, for another booking. A caller that
    // counts a longer wait than the app's own 8 seconds: a statement still
    // gets no more than 8, a lock no more than 3, and the relay call 8.
    const another = await bookingByKey(db, await startBooking(base, seed));
    await forgetAddress(db);
    after = () => {};
    lockWaits.length = 0;
    statementLimits.length = 0;
    assert.match((await feeCreditCheckoutUrl(db, { ...request(1), bookingId: another.id }, new Date(), () => 60_000)) ?? '', HOSTED_PAGE);
    assert.deepEqual([lockWaits, statementLimits], [['3000ms', '3000ms'], ['8000ms', '8000ms']]);
    assert.deepEqual(asked, [5200, 2000, 8000]);
    // The wait is over by the time the limits are set: each is 1 ms, never
    // 0, which Postgres reads as no limit at all. Nothing is reserved.
    let asks = 0;
    const overAfterTheFirstLook = () => (asks++ === 0 ? 8000 : 0.4);
    assert.equal(await feeCreditCheckoutUrl(db, { ...request(2), bookingId: another.id }, new Date(), overAfterTheFirstLook), null);
    assert.deepEqual([lockWaits.slice(2), statementLimits.slice(2)], [['1ms'], ['1ms']]);
    assert.equal((await own()).length, 4, 'the three rows from before and the one just made');
    assert.equal(relay.charges.length, 3);
    // Both limits end with the reservation's transaction: a statement that
    // comes after it on the same connection has none.
    const afterwards = await db.query("select current_setting('lock_timeout') as lock, current_setting('statement_timeout') as statement");
    assert.deepEqual(afterwards.rows, [{ lock: '0', statement: '0' }]);

    await alertsSettled();
    assert.deepEqual(alerts, [], 'running out of time is not a refusal');
  });

  // The wait that is counted when the caller gives none: it runs down as time passes.
  const wait = waitOf(60);
  const atFirst = wait();
  assert.ok(atFirst <= 60 && atFirst > 0, `${atFirst} ms left of 60`);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(wait() <= 0, 'over after 60 ms');
});

test('a relay that cannot be reached falls back to the signed buy link, keeps the reservation and raises the alert with nothing in it', async (t) => {
  const logged = quiet(t);
  await scene({ ...CREDIT, ...SLACK }, async ({ relay, db, base, alerts }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60 });
    await rateReading(db);
    const key = await startBooking(base, seed);
    // The app's calls go to a port nothing listens on; the buy link's host stays.
    await withEnv({ RELAY_BASE_URL: 'http://127.0.0.1:1' }, async () => {
      assertBuyLink(await tap(base, seed, key), 'no relay');
    });
    assert.equal(relay.charges.length, 0);
    const row = (await feeCheckouts(db))[1];
    assert.deepEqual([row.status, row.checked, row.checkout_ref], ['held', false, null]);
    assert.equal(await usable(db, seed.coach.id), 0);
    await alertsSettled();
    assert.deepEqual(alerts, ['Coachatron fee_checkout_refused'], 'no status and no code: there was no answer');
    // The log line says which row and the kind of error, and nothing else.
    assert.ok(logged().includes(`fee-checkout: the relay did not answer for checkout row ${row.id}: TypeError`));
  });
});

test('a 400 or a 422 means no checkout exists: the reservation ends at once and the parent pays through the signed buy link', async (t) => {
  quiet(t);
  await scene({ ...CREDIT, ...SLACK }, async ({ relay, db, base, alerts }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60 });
    await rateReading(db);
    // The relay's ceiling is below the fee asked for: FEE_EXCEEDS_CEILING, a 400.
    relay.feeCeilingBps = 300;
    const key = await startBooking(base, seed);
    assertBuyLink(await tap(base, seed, key), 'above the ceiling');
    assert.deepEqual([relay.charges[0].status, relay.charges[0].code, relay.charges[0].feeBps], [400, 'FEE_EXCEEDS_CEILING', 329]);
    let row = (await feeCheckouts(db))[1];
    assert.deepEqual([row.status, row.checked, row.checkout_ref, row.use_cents], ['void', false, null, 60]);
    assert.equal(await usable(db, seed.coach.id), 60, 'free again at once');
    await alertsSettled();
    assert.deepEqual(alerts, ['Coachatron fee_checkout_refused · status=400 · code=FEE_EXCEEDS_CEILING']);

    relay.feeCeilingBps = 500;
    relay.chargeNext = { status: 422, code: 'INVALID_REQUEST' };
    assertBuyLink(await tap(base, seed, key), 'a 422');
    row = (await feeCheckouts(db))[2];
    assert.deepEqual([row.status, row.use_cents], ['void', 60]);
    assert.equal(await usable(db, seed.coach.id), 60);

    // Neither refusal left anything behind: the next new checkout for the
    // booking is a third row, and it works. From the same address it would
    // be the third for this coach today, so its count is started again.
    await forgetAddress(db);
    hostedRef(await tap(base, seed, key), relay);
    assert.equal((await feeCheckouts(db)).length, 4, 'the reading on file and three rows for the booking');
    assert.equal(await usable(db, seed.coach.id), 0);
  });
});

test('an answer with the wrong fee, amount, mode or ref shape falls back to the signed buy link and is never reused', async (t) => {
  const logged = quiet(t);
  await scene({ ...CREDIT, ...SLACK }, async ({ relay, db, base, alerts }) => {
    const seed = await payableCoach(db, relay, { creditCents: 100_000, capacity: 12 });
    await rateReading(db);
    const wrong: Array<[string, (view: Record<string, unknown>) => Record<string, unknown>, string]> = [
      ['fee', (v) => ({ ...v, feeCents: 116 }), 'fee'],
      ['no fee', (v) => ({ ...v, feeCents: undefined }), 'fee'],
      ['amount', (v) => ({ ...v, amountCents: 3600 }), 'amount'],
      ['mode', (v) => ({ ...v, mode: 'live' }), 'mode'],
      ['ref shape', (v) => ({ ...v, checkoutRef: 'ns_chk_ABC/../x' }), 'ref'],
      ['ref kind', (v) => ({ ...v, checkoutRef: v.orderRef }), 'ref'],
      ['no ref', (v) => ({ ...v, checkoutRef: null }), 'ref'],
    ];
    for (const [what, tamper, check] of wrong) {
      await alertsFromHere(alerts);
      await forgetAddress(db);
      const key = await startBooking(base, seed);
      relay.chargeTamper = tamper;
      const before = relay.charges.length;
      assertBuyLink(await tap(base, seed, key), `a wrong ${what}`);
      const call = relay.charges[before];
      const row = (await feeCheckouts(db)).at(-1)!;
      assert.equal(row.status, 'held', `${what}: a checkout exists, so the reservation stays`);
      assert.equal(row.checked, false, what);
      assert.equal(row.use_cents, 174, what);
      assert.notEqual(row.answered_at, null, what);
      // The fee the relay answered is kept whatever the check says: it is
      // what a person reads after the alert, and what a payment made
      // through this checkout is recorded with.
      assert.equal(row.fee_cents, what === 'fee' ? 116 : what === 'no fee' ? null : 1, what);
      // The refs are kept when they are refs, so a payment through it can still be matched.
      assert.equal(row.checkout_ref, check === 'ref' ? null : call.checkoutRef, what);
      assert.equal(row.order_ref, call.orderRef, what);
      assert.ok(logged().some((line) => line.includes(`checkout row ${row.id} did not pass its check (${check})`)), what);

      // A second tap does not go to the unchecked checkout: it makes another, which is fine.
      const again = hostedRef(await tap(base, seed, key), relay);
      assert.notEqual(again, call.checkoutRef, what);
      await alertsSettled();
      if (check === 'fee') {
        const answered = what === 'fee' ? '116' : 'none';
        assert.deepEqual(alerts, [`Coachatron fee_rate_mismatch · expected_cents=1 · answered_cents=${answered} · amount_cents=3500`], what);
      } else {
        assert.deepEqual(alerts, ['Coachatron fee_checkout_refused'], `${what}: an answer the app could not use, with nothing of it in the alert`);
      }
    }
  });
});

test('a fee in the answer that is not a whole number of cents the app can keep is read as no fee: the check fails, the refs are kept, and the number is neither logged nor sent', async (t) => {
  const logged = quiet(t);
  await scene({ ...CREDIT, ...SLACK }, async ({ relay, db, base, alerts }) => {
    const seed = await payableCoach(db, relay, { creditCents: 100_000 });
    await rateReading(db);
    // One more than an integer column holds, a longer number, and one below 0.
    for (const feeCents of [2_147_483_648, 14_155_550_123, -1]) {
      await alertsFromHere(alerts);
      await forgetAddress(db);
      const key = await startBooking(base, seed);
      const before = relay.charges.length;
      relay.chargeTamper = (v) => ({ ...v, feeCents });
      assertBuyLink(await tap(base, seed, key), `a fee of ${feeCents}`);
      const call = relay.charges[before];
      // The answer is kept like any other that fails its check: the refs,
      // so a payment through the checkout can still be matched, and no fee.
      const row = (await feeCheckouts(db)).at(-1)!;
      assert.deepEqual(
        [row.status, row.checked, row.use_cents, row.fee_cents, row.checkout_ref, row.order_ref, row.answered_at === null],
        ['held', false, 174, null, call.checkoutRef, call.orderRef, false],
        `a fee of ${feeCents}`,
      );
      const lines = logged();
      assert.ok(lines.includes(`fee-checkout: the relay's answer for checkout row ${row.id} did not pass its check (fee)`), `a fee of ${feeCents}`);
      // The number by itself, not as part of a longer one or of a date.
      const theNumber = new RegExp(`(?<![\\d-])${feeCents}(?!\\d)`);
      assert.ok(!lines.some((line) => theNumber.test(line)), `the number is not logged (${feeCents})`);
      assert.ok(!lines.some((line) => line.includes('fee-checkout: not made')), `the database was not handed it (${feeCents})`);
      await alertsSettled();
      assert.deepEqual(alerts, ['Coachatron fee_rate_mismatch · expected_cents=1 · answered_cents=none · amount_cents=3500'], `a fee of ${feeCents}`);
    }
  });
});

test('the parent is sent to the relay\'s own page built from the checkout ref, never to the address the relay answered', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60 });
    await rateReading(db);
    const key = await startBooking(base, seed);
    relay.chargeTamper = (v) => ({ ...v, url: 'https://elsewhere.example/pay/now' });
    await withEnv({ STORE_BASE_URL: 'https://store.example/' }, async () => {
      assert.equal(storeBaseUrl(), 'https://store.example');
      const location = await tap(base, seed, key);
      assert.equal(location, `https://store.example/pay/${relay.charges[0].checkoutRef}`);
      // And the second tap, with no relay call, the same.
      assert.equal(await tap(base, seed, key), location);
    });
    assert.equal(relay.charges.length, 1);
  });
});

test("the relay's public address is read without its trailing slashes, for the hosted page as for the signed buy link", async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60 });
    await rateReading(db);
    const key = await startBooking(base, seed, { contact_email: 'base@example.com' });
    const booking = await bookingByKey(db, key);
    const ref = hostedRef(await tap(base, seed, key), relay);
    const purchase = {
      seller: seed.coach.handle,
      amountCents: 3500,
      bookingId: booking.id,
      checkoutToken: key,
      mode: 'dropin' as const,
      email: 'base@example.com',
      handle: seed.coach.handle,
      description: 'Goalkeeper Group',
    };
    /** Where the signed buy link for this purchase opens: all of it before the path the relay serves. */
    const buyLinkBase = () => connectBuyUrl(purchase).split('/buy/connect/')[0];
    // STORE_BASE_URL as it may be set, and the address it stands for. Unset,
    // it is RELAY_BASE_URL, which is the fake relay here.
    const settings: Array<[string | undefined, string]> = [
      [undefined, relay.url],
      ['https://store.example', 'https://store.example'],
      ['https://store.example/', 'https://store.example'],
      ['https://store.example/relay', 'https://store.example/relay'],
      ['https://store.example/relay/', 'https://store.example/relay'],
      ['https://store.example//', 'https://store.example'],
      ['https://store.example/relay///', 'https://store.example/relay'],
    ];
    // The signed buy link opens at the same address for each of them as it always did.
    for (const [setting, address] of settings) {
      await withEnv({ STORE_BASE_URL: setting }, async () => {
        assert.equal(buyLinkBase(), address, `the buy link with STORE_BASE_URL=${String(setting)}`);
      });
    }
    // And the hosted page of a checkout the app asked for is at that address too.
    for (const [setting, address] of settings) {
      await withEnv({ STORE_BASE_URL: setting }, async () => {
        assert.equal(storeBaseUrl(), address, `STORE_BASE_URL=${String(setting)}`);
        // A second tap goes back to the checkout: the address is built again, with no relay call.
        assert.equal(await tap(base, seed, key), `${address}/pay/${ref}`, `the hosted page with STORE_BASE_URL=${String(setting)}`);
      });
    }
    assert.equal(relay.charges.length, 1);
    // With neither address set, both are at the relay's store host.
    await withEnv({ STORE_BASE_URL: undefined, RELAY_BASE_URL: undefined }, async () => {
      assert.equal(storeBaseUrl(), 'https://store.noctusoft.com');
      assert.equal(buyLinkBase(), 'https://store.noctusoft.com');
    });
  });
});

test('a ref longer than any the relay makes is not taken for a ref: the signed buy link is used and neither ref is stored', async (t) => {
  const logged = quiet(t);
  await scene({ ...CREDIT, ...SLACK }, async ({ relay, db, base, alerts }) => {
    const seed = await payableCoach(db, relay, { creditCents: 100_000 });
    await rateReading(db);
    const key = await startBooking(base, seed);
    // 65 letters and digits after the prefix: one more than is taken.
    const tooLong = 'a'.repeat(65);
    relay.chargeTamper = (v) => ({ ...v, checkoutRef: `ns_chk_${tooLong}`, orderRef: `ns_ord_${tooLong}` });
    assertBuyLink(await tap(base, seed, key), 'an over-long checkout ref');
    // The relay's own refs are 31 characters.
    assert.deepEqual([relay.charges[0].checkoutRef?.length, relay.charges[0].orderRef?.length], [31, 31]);
    const row = (await feeCheckouts(db)).at(-1)!;
    assert.deepEqual([row.status, row.checked, row.checkout_ref, row.order_ref], ['held', false, null, null]);
    assert.notEqual(row.answered_at, null);
    assert.ok(logged().some((line) => line.includes(`checkout row ${row.id} did not pass its check (ref)`)));
    assert.ok(!logged().some((line) => line.includes(tooLong)), 'and the text is not logged');
    await alertsSettled();
    assert.deepEqual(alerts, ['Coachatron fee_checkout_refused']);

    // 64 is still a ref: the parent is sent to its page, and both refs are kept.
    const longest = 'b'.repeat(64);
    relay.chargeTamper = (v) => ({ ...v, checkoutRef: `ns_chk_${longest}`, orderRef: `ns_ord_${longest}` });
    assert.equal(await tap(base, seed, key), `${relay.url}/pay/ns_chk_${longest}`);
    const kept = (await feeCheckouts(db)).at(-1)!;
    assert.deepEqual([kept.checked, kept.checkout_ref, kept.order_ref], [true, `ns_chk_${longest}`, `ns_ord_${longest}`]);
  });
});

test('a tap made while the first relay call for the same purchase is still running is a new checkout like any other, counted by the limits: one of its own when something is left to use and no limit is reached, the signed buy link otherwise', async (t) => {
  quiet(t);
  // The relay takes the next checkout call and does not answer it, and the
  // call is not given up on until the test ends it, the way a call that ran
  // out of time ends.
  let holdNext = false;
  const heldCalls: AbortController[] = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    // No other call of the app's has a limit between 5 and 8 seconds.
    if (!holdNext || !(ms > 5000 && ms <= 8000)) return realTimeout(ms);
    holdNext = false;
    const call = new AbortController();
    heldCalls.push(call);
    return call.signal;
  });
  await scene(CREDIT, async ({ relay, db, base }) => {
    // One coach with plenty to use, and one with exactly one purchase's worth.
    const plenty = await payableCoach(db, relay, { creditCents: 5000 });
    const exact = await payableCoach(db, relay, { creditCents: 174 });
    await rateReading(db);
    const firstTaps: Array<Promise<string>> = [];
    /** The first tap on a purchase, left running: returns once the relay has its call. */
    const tapAndLeaveRunning = async (seed: SeededSession, key: string) => {
      const asked = relay.charges.length;
      holdNext = true;
      relay.chargeNext = 'hang';
      firstTaps.push(tap(base, seed, key));
      for (let i = 0; i < 500 && relay.charges.length === asked; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(relay.charges.length, asked + 1, 'the relay has the first call');
    };
    const own = async (seed: SeededSession) => (await feeCheckouts(db)).filter((r) => r.coach_id === seed.coach.id);
    try {
      // Something is left to use: the second tap gets a checkout of its own.
      const key = await startBooking(base, plenty);
      await tapAndLeaveRunning(plenty, key);
      const second = hostedRef(await tap(base, plenty, key), relay);
      let rows = await own(plenty);
      assert.equal(rows[0].buyer_ref, rows[1].buyer_ref, 'two rows for the one purchase');
      assert.deepEqual(
        rows.map((r) => [r.status, r.checked, r.checkout_ref, r.answered_at === null, r.use_cents]),
        [
          ['held', false, null, true, 174],
          ['held', true, second, false, 174],
        ],
      );
      assert.equal(await usable(db, plenty.coach.id), 5000 - 2 * 174);

      // Nothing is left to use: the second tap pays through the signed buy link.
      const other = await startBooking(base, exact);
      await tapAndLeaveRunning(exact, other);
      assertBuyLink(await tap(base, exact, other), 'nothing left to use');
      rows = await own(exact);
      assert.deepEqual(rows.map((r) => [r.status, r.checked, r.use_cents]), [['held', false, 174]]);
      assert.equal(relay.charges.length, 3, 'two calls left running and one answered');

      // Neither first tap has been answered yet. Once its call ends, each
      // pays through the signed buy link, and its reservation stays.
      assert.equal(heldCalls.length, 2);
      for (const call of heldCalls) call.abort(new DOMException('The operation timed out.', 'TimeoutError'));
      for (const location of await Promise.all(firstTaps)) assertBuyLink(location, 'the first tap, once its call ended');
      assert.deepEqual((await own(plenty)).map((r) => r.status), ['held', 'held']);
      assert.deepEqual((await own(exact)).map((r) => r.status), ['held']);

      // Such a tap is counted like any new checkout. A third coach has
      // plenty to use, and this address has started one checkout with them
      // today. The first tap on its next purchase is the address's second
      // for the coach. A tap made while that call is still running would be
      // the third: it pays through the signed buy link, with fee credit
      // left to use, and reserves nothing.
      const counted = await payableCoach(db, relay, { creditCents: 5000 });
      hostedRef(await tap(base, counted, await startBooking(base, counted)), relay);
      const next = await startBooking(base, counted);
      await tapAndLeaveRunning(counted, next);
      const asked = relay.charges.length;
      assertBuyLink(await tap(base, counted, next), 'the third new checkout from one address for one coach in a day');
      assert.equal(relay.charges.length, asked, 'the relay is not asked for it');
      assert.deepEqual(
        (await own(counted)).map((r) => [r.status, r.checked, r.use_cents]),
        [
          ['held', true, 174],
          ['held', false, 174],
        ],
        'one row for each purchase and none for the tap that was refused',
      );
      assert.equal(await usable(db, counted.coach.id), 5000 - 2 * 174, 'fee credit is left to use');
      const address = (await db.query<{ key: string }>("select key from request_limit where bucket = 'fee-checkout-ip-hour'")).rows[0].key;
      const times = await db.query<{ hits: number }>("select hits from request_limit where bucket = 'fee-checkout-coach-ip-day' and key = $1", [
        feeCheckoutCoachKey(counted.coach.id, address),
      ]);
      assert.deepEqual(times.rows.map((r) => r.hits), [FEE_CHECKOUT_COACH_LIMITS[0].max + 1], 'all three taps were counted for the coach and the address');
      // The count is what refused it: the same tap from another address gets a checkout of its own.
      hostedRef(await tap(base, counted, next, { mode: 'dropin' }, from('203.0.113.77')), relay);
      assert.equal(await usable(db, counted.coach.id), 5000 - 3 * 174);
    } finally {
      for (const call of heldCalls) call.abort(new DOMException('The operation timed out.', 'TimeoutError'));
      await Promise.allSettled(firstTaps);
    }
  });
});

test('nothing the lower fee does can keep a parent from paying: when its tables cannot be read, the signed buy link is used', async (t) => {
  const logged = quiet(t);
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60 });
    await rateReading(db);
    const key = await startBooking(base, seed);
    const query = db.query.bind(db);
    const transaction = db.transaction!.bind(db);
    const refusing = (run: DbClient['query']) =>
      (async (sql: string, params?: unknown[]) => {
        if (/fee_checkout|fee_credit|pg_advisory_xact_lock/.test(sql)) throw new Error('database unavailable');
        return run(sql, params);
      }) as DbClient['query'];
    db.query = refusing(query);
    db.transaction = <T>(fn: (tx: DbClient) => Promise<T>) => transaction((tx) => fn({ query: refusing(tx.query.bind(tx)) }));
    const res = await postCheckout(base, seed.coach.handle, key, { mode: 'dropin' });
    assert.equal(res.status, 303, 'not the 502 page');
    assertBuyLink(res.headers.get('location') ?? '', 'the tables cannot be read');
    assert.equal(relay.charges.length, 0);
    assert.ok(logged().some((line) => line.includes('fee-checkout: not made, the signed buy link is used: database unavailable')));

    // Only the reservation fails: the same.
    db.query = query;
    db.transaction = <T>(fn: (tx: DbClient) => Promise<T>) =>
      transaction((tx) =>
        fn({
          query: (async (sql: string, params?: unknown[]) => {
            if (sql.includes('insert into fee_checkout')) throw new Error('disk full');
            return tx.query(sql, params);
          }) as DbClient['query'],
        }),
      );
    assertBuyLink(await tap(base, seed, key), 'the reservation fails');
    assert.equal(relay.charges.length, 0);
    db.transaction = transaction;
    hostedRef(await tap(base, seed, key), relay);
  });
});

// ---- Paid events ----

test('a paid event carrying the checkout id marks the reservation spent and records the reduced fee; the booking books exactly as before', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60, capacity: 4 });
    await rateReading(db);
    // The same booking paid through the signed buy link, to compare with.
    const plain = await payableCoach(db, relay, { capacity: 4 });
    const plainKey = await startBooking(base, plain, { contact_email: 'plain@example.com' });
    const plainUser = buyerFromLocation(await tap(base, plain, plainKey));
    let texts = relay.sms.length;
    let emails = relay.emails.length;
    assert.equal((await postStorePaid(base, { userId: plainUser, amountCents: 3500, paymentId: 'ns_pay_plain', sellerKey: plain.coach.handle })).status, 200);
    const plainTold = [relay.sms.length - texts, relay.emails.length - emails];
    assert.deepEqual(plainTold, [1, 1], 'a confirmation text and a confirmation email');

    const key = await startBooking(base, seed, { contact_email: 'reduced@example.com' });
    const ref = hostedRef(await tap(base, seed, key), relay);
    texts = relay.sms.length;
    emails = relay.emails.length;
    const paid = await payHosted(base, relay, 'ns_pay_reduced');
    assert.equal(paid.status, 200);
    assert.deepEqual([relay.sms.length - texts, relay.emails.length - emails], plainTold, 'the parent is told the same way');

    const row = (await feeCheckouts(db)).find((r) => r.checkout_ref === ref)!;
    assert.deepEqual([row.status, row.payment_ref, row.use_cents, row.fee_cents], ['spent', 'ns_pay_reduced', 60, 115]);
    assert.notEqual(row.settled_at, null);
    const fee = await paymentFee(db, 'ns_pay_reduced');
    assert.ok(fee);
    assert.deepEqual(
      {
        coach: fee.coach_id,
        amount: fee.amount_cents,
        fee: fee.fee_cents,
        source: fee.fee_source,
        live: fee.live,
        fromPaymentId: fee.from_payment_id,
        checkout: fee.fee_checkout_id,
      },
      { coach: seed.coach.id, amount: 3500, fee: 115, source: 'checkout', live: false, fromPaymentId: true, checkout: row.id },
    );
    assert.notEqual(fee.credit_decided_at, null, 'whether it gives anyone fee credit is settled as it is written');
    const ledger = await db.query<{ coach_id: number; source: string; amount_cents: number }>('select coach_id, source, amount_cents from fee_credit');
    assert.deepEqual(ledger.rows, [{ coach_id: seed.coach.id, source: 'adjust', amount_cents: 60 }], 'and it gives none: the ledger holds only what the test put there');
    assert.equal(await usable(db, seed.coach.id), 0, 'the 60 cents are spent');

    // The booking is what a payment through the buy link makes it.
    const columns =
      'status, payment_source, gross_cents, price_cents, credit_id is null as no_credit, hold_expires_at is null as no_hold, late_cancel, waived_at is null as not_waived, cancel_notice';
    const booked = (await db.query(`select ${columns} from booking where checkout_token = $1`, [key])).rows[0];
    const plainBooked = (await db.query(`select ${columns} from booking where checkout_token = $1`, [plainKey])).rows[0];
    assert.deepEqual(booked, plainBooked);
    const read = booked as { status: string; payment_source: string; gross_cents: number; price_cents: number };
    assert.deepEqual([read.status, read.payment_source, read.gross_cents, read.price_cents], ['booked', 'DropIn', 3500, 3500]);
    assert.equal((await bookingByKey(db, key)).charge_id, 'ns_pay_reduced');
    assert.equal((await db.query('select 1 from payment_attention')).rows.length, 0);
    const done = await fetch(`${base}/c/${seed.coach.handle}/checkout/${key}?paid=1`);
    assert.match(readable(await done.text()), /You're booked/);

    // The payment through the buy link has its fee recorded too, at the standard rate.
    const plainFee = await paymentFee(db, 'ns_pay_plain');
    assert.deepEqual(
      [plainFee?.coach_id, plainFee?.amount_cents, plainFee?.fee_cents, plainFee?.fee_source, plainFee?.fee_checkout_id],
      [plain.coach.id, 3500, 175, 'rate', null],
    );

    // A second delivery of the same payment changes nothing.
    assert.equal((await payHosted(base, relay, 'ns_pay_reduced', { eventId: 'rel_evt_again' })).status, 200);
    const after = (await feeCheckouts(db)).find((r) => r.checkout_ref === ref)!;
    assert.deepEqual([after.status, after.payment_ref, String(after.settled_at)], ['spent', 'ns_pay_reduced', String(row.settled_at)]);
    assert.equal((await db.query('select 1 from payment_fee')).rows.length, 2);
    assert.equal((await db.query('select 1 from payment_attention')).rows.length, 0, 'not shown to the coach as paid twice');
  });
});

test('the rate reading is paid like any checkout: its fee is recorded as the relay answered it and nothing is spent', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60 });
    const key = await startBooking(base, seed);
    hostedRef(await tap(base, seed, key), relay);
    assert.equal((await payHosted(base, relay, 'ns_pay_reading')).status, 200);
    const row = (await feeCheckouts(db))[0];
    assert.deepEqual([row.status, row.use_cents, row.payment_ref], ['spent', 0, 'ns_pay_reading']);
    const fee = await paymentFee(db, 'ns_pay_reading');
    assert.deepEqual([fee?.fee_cents, fee?.fee_source, fee?.fee_checkout_id], [175, 'checkout', row.id]);
    assert.equal(await usable(db, seed.coach.id), 60);
    assert.equal((await bookingByKey(db, key)).status, 'booked');
  });
});

test('a payment matched by its order ref alone is settled the same way', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60 });
    await rateReading(db);
    const key = await startBooking(base, seed);
    hostedRef(await tap(base, seed, key), relay);
    const charge = relay.charges[0];
    const paid = await postStorePaid(base, { userId: charge.userId, amountCents: 3500, paymentId: 'ns_pay_by_order', checkoutId: null, orderId: charge.orderRef });
    assert.equal(paid.status, 200);
    const row = (await feeCheckouts(db))[1];
    assert.deepEqual([row.status, row.payment_ref], ['spent', 'ns_pay_by_order']);
    assert.deepEqual([(await paymentFee(db, 'ns_pay_by_order'))?.fee_cents, (await paymentFee(db, 'ns_pay_by_order'))?.fee_source], [115, 'checkout']);
  });
});

test('a payment that arrives after the reservation lapsed, or after it was voided, still marks it spent', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60 });
    await rateReading(db);
    const key = await startBooking(base, seed);
    const ref = hostedRef(await tap(base, seed, key), relay);
    await db.query("update fee_checkout set held_until = now() - interval '1 minute', created_at = now() - interval '31 hours' where checkout_ref = $1", [ref]);
    assert.equal(await usable(db, seed.coach.id), 60, 'lapsed: the credit could be used again');
    assert.equal((await payHosted(base, relay, 'ns_pay_late')).status, 200);
    let row = (await feeCheckouts(db))[1];
    assert.deepEqual([row.status, row.payment_ref], ['spent', 'ns_pay_late']);
    assert.equal(await usable(db, seed.coach.id), 0, 'it was paid at the lower fee after all');
    assert.equal((await bookingByKey(db, key)).status, 'booked');
    assert.equal((await paymentFee(db, 'ns_pay_late'))?.fee_cents, 115);

    // The same for a row that was voided.
    await grantFeeCredit(db, seed.coach.id, 60);
    const next = await startBooking(base, seed);
    const nextRef = hostedRef(await tap(base, seed, next), relay);
    await db.query("update fee_checkout set status = 'void' where checkout_ref = $1", [nextRef]);
    assert.equal(await usable(db, seed.coach.id), 60);
    assert.equal((await payHosted(base, relay, 'ns_pay_after_void')).status, 200);
    row = (await feeCheckouts(db))[2];
    assert.deepEqual([row.status, row.payment_ref], ['spent', 'ns_pay_after_void']);
    assert.equal(await usable(db, seed.coach.id), 0);
  });
});

test('a parent who pays through the signed buy link instead has the fee recorded at the standard rate, and the reservation is left to lapse', async (t) => {
  quiet(t);
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60 });
    await rateReading(db);
    const key = await startBooking(base, seed);
    relay.chargeNext = { status: 502, code: 'PROVIDER_UNAVAILABLE' };
    const link = await tap(base, seed, key);
    assertBuyLink(link, 'a 502');
    // The relay's buy link makes a checkout of its own, with its own refs.
    const paid = await postStorePaid(base, {
      userId: buyerFromLocation(link),
      amountCents: 3500,
      paymentId: 'ns_pay_link',
      checkoutId: 'ns_chk_fromthebuylink01',
      orderId: 'ns_ord_fromthebuylink01',
    });
    assert.equal(paid.status, 200);
    assert.equal((await bookingByKey(db, key)).status, 'booked');
    const fee = await paymentFee(db, 'ns_pay_link');
    assert.deepEqual([fee?.amount_cents, fee?.fee_cents, fee?.fee_source, fee?.fee_checkout_id], [3500, 175, 'rate', null]);
    const row = (await feeCheckouts(db))[1];
    assert.deepEqual([row.status, row.payment_ref], ['held', null], 'the reservation is not spent');
    assert.equal(await usable(db, seed.coach.id), 0);
    assert.equal(await usable(db, seed.coach.id, new Date(Date.now() + FEE_HOLD_MS + 60_000)), 60, 'and comes back when it lapses');

    // The record is written once: another event for the same payment, whatever it says, leaves it as it is.
    const again = await postStorePaid(base, {
      userId: buyerFromLocation(link),
      amountCents: 9900,
      paymentId: 'ns_pay_link',
      checkoutId: 'ns_chk_fromthebuylink01',
      orderId: 'ns_ord_fromthebuylink01',
      eventId: 'rel_evt_link_again',
      mode: 'live',
    });
    assert.equal(again.status, 200);
    const kept = await paymentFee(db, 'ns_pay_link');
    assert.deepEqual([kept?.amount_cents, kept?.fee_cents, kept?.fee_source, kept?.live], [3500, 175, 'rate', false]);
    assert.equal(String(kept?.credit_decided_at), String(fee?.credit_decided_at));
  });
});

test('a paid event that names no checkout: the standard rate when the booking has no lower-fee checkout, unknown when it has one', async (t) => {
  quiet(t);
  await scene({ ...CREDIT, ...SLACK }, async ({ relay, db, base, alerts }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60 });
    await rateReading(db);

    // No checkout of the app's own for this booking: the buy link's rate.
    const plain = await payableCoach(db, relay);
    const plainKey = await startBooking(base, plain);
    const plainUser = buyerFromLocation(await tap(base, plain, plainKey));
    await postStorePaid(base, { userId: plainUser, amountCents: 3500, paymentId: 'ns_pay_bare', checkoutId: null, orderId: null });
    assert.deepEqual([(await paymentFee(db, 'ns_pay_bare'))?.fee_cents, (await paymentFee(db, 'ns_pay_bare'))?.fee_source], [175, 'rate']);
    await alertsSettled();
    assert.deepEqual(alerts, []);

    // A lower-fee checkout was made for this booking, and the event does not
    // say whether it is the one that was paid.
    const key = await startBooking(base, seed);
    const ref = hostedRef(await tap(base, seed, key), relay);
    const charge = relay.charges.at(-1)!;
    const bare = await postStorePaid(base, { userId: charge.userId, amountCents: 3500, paymentId: 'ns_pay_unsure', checkoutId: null, orderId: null, eventId: 'rel_evt_unsure_1' });
    assert.equal(bare.status, 200);
    assert.equal((await bookingByKey(db, key)).status, 'booked', 'the payment books all the same');
    let fee = await paymentFee(db, 'ns_pay_unsure');
    assert.deepEqual([fee?.amount_cents, fee?.fee_cents, fee?.fee_source, fee?.fee_checkout_id], [3500, null, 'unknown', null]);
    let row = (await feeCheckouts(db)).find((r) => r.checkout_ref === ref)!;
    assert.deepEqual([row.status, row.payment_ref], ['held', null], 'nothing is marked spent');
    await alertsSettled();
    assert.deepEqual(alerts, ['Coachatron fee_checkout_unmatched']);

    // A later event for the same payment says which checkout it was: the record is completed.
    const named = await postStorePaid(base, {
      userId: charge.userId,
      amountCents: 3500,
      paymentId: 'ns_pay_unsure',
      checkoutId: charge.checkoutRef,
      orderId: charge.orderRef,
      eventId: 'rel_evt_unsure_2',
    });
    assert.equal(named.status, 200);
    fee = await paymentFee(db, 'ns_pay_unsure');
    row = (await feeCheckouts(db)).find((r) => r.checkout_ref === ref)!;
    assert.deepEqual([fee?.fee_cents, fee?.fee_source, fee?.fee_checkout_id], [115, 'checkout', row.id]);
    assert.deepEqual([row.status, row.payment_ref], ['spent', 'ns_pay_unsure']);
  });
});

test('a paid event that names no checkout is recorded as unknown only when its own booking has an answered lower-fee checkout nobody has paid', async (t) => {
  quiet(t);
  await scene({ ...CREDIT, ...SLACK }, async ({ relay, db, base, alerts }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60, capacity: 12 });
    /** A paid event for this purchase that carries neither a checkout ref nor an order ref. */
    const bare = (userId: string, paymentId: string) => postStorePaid(base, { userId, amountCents: 3500, paymentId, checkoutId: null, orderId: null });
    const recorded = async (paymentId: string) => {
      const fee = await paymentFee(db, paymentId);
      return [fee?.amount_cents, fee?.fee_cents, fee?.fee_source, fee?.fee_checkout_id];
    };
    const atTheStandardRate = [3500, 175, 'rate', null];
    const unmatchedAlerts = async () => {
      await alertsSettled();
      return alerts.filter((text) => text.includes('fee_checkout_unmatched'));
    };

    // 1. The booking's only checkout is the rate reading. It asks for no fee
    // of its own, so it is not a lower-fee checkout the parent may have paid.
    const first = await startBooking(base, seed);
    hostedRef(await tap(base, seed, first), relay);
    assert.equal(relay.charges[0].feeBps, undefined, 'the reading');
    await alertsFromHere(alerts);
    assert.equal((await bare(relay.charges[0].userId, 'ns_pay_bare_reading')).status, 200);
    assert.deepEqual(await recorded('ns_pay_bare_reading'), atTheStandardRate);
    assert.deepEqual(await unmatchedAlerts(), []);
    assert.equal((await feeCheckouts(db))[0].status, 'held', 'the reading is not marked paid: the event did not name it');

    // 2. The relay never answered the booking's lower-fee row with a
    // checkout, so the parent cannot have paid through one.
    const second = await startBooking(base, seed);
    relay.chargeNext = { status: 503, code: 'UNAVAILABLE' };
    const link = await tap(base, seed, second);
    assertBuyLink(link, 'a 503');
    let rows = await feeCheckouts(db);
    assert.deepEqual([rows[1].fee_bps, rows[1].checkout_ref, rows[1].status], [329, null, 'held']);
    await alertsFromHere(alerts);
    assert.equal((await bare(buyerFromLocation(link), 'ns_pay_bare_no_checkout')).status, 200);
    assert.deepEqual(await recorded('ns_pay_bare_no_checkout'), atTheStandardRate);
    assert.deepEqual(await unmatchedAlerts(), []);

    // 3. The booking's lower-fee checkout is already paid: a second payment
    // for the same booking cannot be that checkout again. (The address has
    // started two checkouts for this coach by now; its count starts again.)
    await forgetAddress(db);
    await grantFeeCredit(db, seed.coach.id, 60);
    const third = await startBooking(base, seed);
    hostedRef(await tap(base, seed, third), relay);
    assert.equal((await payHosted(base, relay, 'ns_pay_third_checkout')).status, 200);
    rows = await feeCheckouts(db);
    assert.deepEqual([rows[2].fee_bps, rows[2].status, rows[2].payment_ref], [329, 'spent', 'ns_pay_third_checkout']);
    await alertsFromHere(alerts);
    assert.equal((await bare(relay.charges.at(-1)!.userId, 'ns_pay_third_again')).status, 200);
    assert.deepEqual(await recorded('ns_pay_third_again'), atTheStandardRate);
    assert.deepEqual(await unmatchedAlerts(), []);

    // 4. Another booking of the same coach has a lower-fee checkout open;
    // this one has none.
    await grantFeeCredit(db, seed.coach.id, 60);
    const open = await startBooking(base, seed);
    const openRef = hostedRef(await tap(base, seed, open), relay);
    const openCharge = relay.charges.at(-1)!;
    const fourth = await startBooking(base, seed);
    const fourthLink = await tap(base, seed, fourth);
    assertBuyLink(fourthLink, 'nothing left to use');
    await alertsFromHere(alerts);
    assert.equal((await bare(buyerFromLocation(fourthLink), 'ns_pay_bare_other_booking')).status, 200);
    assert.deepEqual(await recorded('ns_pay_bare_other_booking'), atTheStandardRate);
    assert.deepEqual(await unmatchedAlerts(), []);
    assert.equal((await bookingByKey(db, fourth)).status, 'booked');

    // The booking that does have one open, answered and unpaid: nobody can say.
    await alertsFromHere(alerts);
    assert.equal((await bare(openCharge.userId, 'ns_pay_bare_open')).status, 200);
    assert.deepEqual(await recorded('ns_pay_bare_open'), [3500, null, 'unknown', null]);
    const openRow = (await feeCheckouts(db)).find((r) => r.checkout_ref === openRef)!;
    assert.deepEqual([openRow.status, openRow.payment_ref], ['held', null]);
    assert.deepEqual(await unmatchedAlerts(), ['Coachatron fee_checkout_unmatched']);
  });
});

test("a paid event never settles another coach's checkout, a fee already recorded is not rewritten, and an unknown one stays unknown until an event names its checkout", async (t) => {
  quiet(t);
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60, capacity: 6 });
    await rateReading(db);
    const key = await startBooking(base, seed);
    const ref = hostedRef(await tap(base, seed, key), relay);
    const charge = relay.charges.at(-1)!;
    const ownRow = async () => (await feeCheckouts(db)).find((r) => r.checkout_ref === ref)!;
    const recorded = async (paymentId: string) => {
      const fee = await paymentFee(db, paymentId);
      return [fee?.coach_id, fee?.amount_cents, fee?.fee_cents, fee?.fee_source, fee?.fee_checkout_id];
    };

    // Another coach's payment arrives naming this coach's unpaid checkout,
    // by both of its refs. It is recorded for the coach who was paid, at the
    // standard rate, and the reservation it named is left as it was.
    const other = await payableCoach(db, relay);
    const otherKey = await startBooking(base, other);
    const otherUser = buyerFromLocation(await tap(base, other, otherKey));
    const theirs = await postStorePaid(base, { userId: otherUser, amountCents: 3500, paymentId: 'ns_pay_theirs', checkoutId: ref, orderId: charge.orderRef, sellerKey: other.coach.handle });
    assert.equal(theirs.status, 200);
    assert.equal((await bookingByKey(db, otherKey)).status, 'booked');
    assert.deepEqual(await recorded('ns_pay_theirs'), [other.coach.id, 3500, 175, 'rate', null]);
    let row = await ownRow();
    assert.deepEqual([row.status, row.payment_ref, row.settled_at], ['held', null, null], "the other coach's payment did not spend it");
    assert.equal(await usable(db, seed.coach.id), 0, 'the 60 cents are still reserved, not spent');

    // The parent pays this coach through a signed buy link instead: the
    // fee is recorded at the standard rate. A later event for the same
    // payment that names the coach's own checkout does not rewrite it.
    const link = { userId: charge.userId, amountCents: 3500, paymentId: 'ns_pay_by_link' };
    assert.equal((await postStorePaid(base, { ...link, checkoutId: 'ns_chk_fromthebuylink02', orderId: 'ns_ord_fromthebuylink02' })).status, 200);
    assert.deepEqual(await recorded('ns_pay_by_link'), [seed.coach.id, 3500, 175, 'rate', null]);
    const first = await paymentFee(db, 'ns_pay_by_link');
    assert.equal((await postStorePaid(base, { ...link, checkoutId: ref, orderId: charge.orderRef, eventId: 'rel_evt_by_link_2' })).status, 200);
    assert.deepEqual(await recorded('ns_pay_by_link'), [seed.coach.id, 3500, 175, 'rate', null], 'written once');
    assert.equal(String((await paymentFee(db, 'ns_pay_by_link'))?.credit_decided_at), String(first?.credit_decided_at));
    // The checkout that event named is marked paid, as for any event that names one.
    row = await ownRow();
    assert.deepEqual([row.status, row.payment_ref], ['spent', 'ns_pay_by_link']);

    // A record saved as unknown is completed only by an event that names a
    // checkout of the app's own: one that names another checkout, or none
    // again, leaves it unknown.
    await grantFeeCredit(db, seed.coach.id, 60);
    const next = await startBooking(base, seed);
    const nextRef = hostedRef(await tap(base, seed, next), relay);
    const nextCharge = relay.charges.at(-1)!;
    const unsure = { userId: nextCharge.userId, amountCents: 3500, paymentId: 'ns_pay_still_unsure' };
    assert.equal((await postStorePaid(base, { ...unsure, checkoutId: null, orderId: null })).status, 200);
    assert.deepEqual(await recorded('ns_pay_still_unsure'), [seed.coach.id, 3500, null, 'unknown', null]);
    assert.equal((await postStorePaid(base, { ...unsure, checkoutId: 'ns_chk_notoneofours001', orderId: 'ns_ord_notoneofours001', eventId: 'rel_evt_unsure_other' })).status, 200);
    assert.deepEqual(await recorded('ns_pay_still_unsure'), [seed.coach.id, 3500, null, 'unknown', null], 'not turned into the standard rate');
    assert.equal((await postStorePaid(base, { ...unsure, checkoutId: null, orderId: null, eventId: 'rel_evt_unsure_bare' })).status, 200);
    assert.deepEqual(await recorded('ns_pay_still_unsure'), [seed.coach.id, 3500, null, 'unknown', null]);
    const nextRow = (await feeCheckouts(db)).find((r) => r.checkout_ref === nextRef)!;
    assert.deepEqual([nextRow.status, nextRow.payment_ref], ['held', null], 'and nothing is marked paid');
    // Until one names it.
    assert.equal((await postStorePaid(base, { ...unsure, checkoutId: nextRef, orderId: nextCharge.orderRef, eventId: 'rel_evt_unsure_named' })).status, 200);
    assert.deepEqual(await recorded('ns_pay_still_unsure'), [seed.coach.id, 3500, 115, 'checkout', nextRow.id]);
  });
});

test('the fee a paid event carries is never read: a signed buy link is recorded at the standard rate and a lower-fee checkout at the fee the relay answered for it', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60, capacity: 4 });
    await rateReading(db);
    // The relay sends no fee on a paid event today. Were it to send one, the record would not follow it.
    const plain = await payableCoach(db, relay);
    const plainKey = await startBooking(base, plain);
    const plainUser = buyerFromLocation(await tap(base, plain, plainKey));
    assert.equal((await postStorePaid(base, { userId: plainUser, amountCents: 3500, paymentId: 'ns_pay_fee_link', sellerKey: plain.coach.handle, feeCents: 999 })).status, 200);
    const byLink = await paymentFee(db, 'ns_pay_fee_link');
    assert.deepEqual([byLink?.fee_cents, byLink?.fee_source], [175, 'rate']);

    const key = await startBooking(base, seed);
    hostedRef(await tap(base, seed, key), relay);
    const charge = relay.charges.at(-1)!;
    const paid = await postStorePaid(base, {
      userId: charge.userId,
      amountCents: 3500,
      paymentId: 'ns_pay_fee_checkout',
      checkoutId: charge.checkoutRef,
      orderId: charge.orderRef,
      sellerKey: charge.sellerKey,
      feeCents: 999,
    });
    assert.equal(paid.status, 200);
    const byCheckout = await paymentFee(db, 'ns_pay_fee_checkout');
    assert.deepEqual([byCheckout?.fee_cents, byCheckout?.fee_source], [115, 'checkout']);
    assert.equal((await bookingByKey(db, key)).status, 'booked');
    assert.equal((await db.query('select 1 from payment_fee where fee_cents = 999')).rows.length, 0);
  });
});

test('a payment kept for the coach, or with no booking at all, still has its fee recorded for the coach who was paid', async (t) => {
  quiet(t);
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay);
    const key = await startBooking(base, seed);
    const user = buyerFromLocation(await tap(base, seed, key));
    // The wrong amount: kept for the coach, not booked.
    await postStorePaid(base, { userId: user, amountCents: 100, paymentId: 'ns_pay_short' });
    assert.equal((await bookingByKey(db, key)).status, 'pending');
    assert.deepEqual([(await paymentFee(db, 'ns_pay_short'))?.coach_id, (await paymentFee(db, 'ns_pay_short'))?.amount_cents, (await paymentFee(db, 'ns_pay_short'))?.fee_cents], [seed.coach.id, 100, 5]);
    // No booking: the coach is the one the seller key names.
    await postStorePaid(base, { userId: 'booking:999999:dropin', amountCents: 3500, paymentId: 'ns_pay_ghost', sellerKey: seed.coach.handle });
    assert.deepEqual([(await paymentFee(db, 'ns_pay_ghost'))?.coach_id, (await paymentFee(db, 'ns_pay_ghost'))?.fee_cents], [seed.coach.id, 175]);
    // Neither a booking nor a seller the app knows: nothing to record it under.
    await postStorePaid(base, { userId: 'booking:999999:dropin', amountCents: 3500, paymentId: 'ns_pay_nobody', sellerKey: 'no-such-seller' });
    assert.equal(await paymentFee(db, 'ns_pay_nobody'), null);
    // A payment known only by its order ref is recorded as such.
    const other = await startBooking(base, seed);
    const otherUser = buyerFromLocation(await tap(base, seed, other));
    await postStorePaid(base, { userId: otherUser, amountCents: 3500, paymentId: null, orderId: 'ns_ord_onlyorder0001', eventId: 'rel_evt_only_order' });
    const fee = await paymentFee(db, 'ns_ord_onlyorder0001');
    assert.deepEqual([fee?.fee_cents, fee?.fee_source, fee?.from_payment_id], [175, 'rate', false]);
  });
});

test('fees are recorded, reservations spent and expired checkouts freed with the switch unset: only new reservations need it', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    // Two reservations of 60 cents, made while the lower fee is switched on.
    const seed = await payableCoach(db, relay, { creditCents: 60, capacity: 4 });
    await rateReading(db);
    const key = await startBooking(base, seed);
    const ref = hostedRef(await tap(base, seed, key), relay);
    await grantFeeCredit(db, seed.coach.id, 60);
    const otherRef = hostedRef(await tap(base, seed, await startBooking(base, seed)), relay);
    assert.equal(await usable(db, seed.coach.id), 0);

    for (const stage of [undefined, 'on']) {
      await withEnv({ COACH_INVITE_LINKS: stage }, async () => {
        const charge = relay.charges[0];
        const paid = await postStorePaid(base, {
          userId: charge.userId,
          amountCents: 3500,
          paymentId: 'ns_pay_off',
          checkoutId: ref,
          orderId: charge.orderRef,
          eventId: `rel_evt_off_${String(stage)}`,
        });
        assert.equal(paid.status, 200);
        assert.equal((await bookingByKey(db, key)).status, 'booked');
        const rows = await feeCheckouts(db);
        assert.deepEqual([rows[1].status, rows[1].payment_ref], ['spent', 'ns_pay_off']);
        assert.deepEqual([(await paymentFee(db, 'ns_pay_off'))?.fee_cents, (await paymentFee(db, 'ns_pay_off'))?.fee_source], [115, 'checkout']);
        assert.equal((await postCheckoutExpired(base, { checkoutId: otherRef, eventId: `rel_evt_expired_${String(stage)}` })).status, 200);
        assert.equal((await feeCheckouts(db))[2].status, 'void');
        assert.equal(await usable(db, seed.coach.id), 60, 'what a coach can use is read the same');
        // And no new reservation is made.
        assertBuyLink(await tap(base, seed, await startBooking(base, seed)), `COACH_INVITE_LINKS=${String(stage)}`);
        assert.equal(relay.charges.length, 2);
        assert.equal((await feeCheckouts(db)).length, 3);
      });
    }
  });
});

// ---- The expired checkout ----

test('the expired event frees the reservation at once, under either name, and leaves a spent one alone', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { capacity: 6 });
    await rateReading(db);
    // Three parents, each with 60 cents to take off.
    const refs: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      await grantFeeCredit(db, seed.coach.id, 60);
      refs.push(hostedRef(await tap(base, seed, await startBooking(base, seed), { mode: 'dropin' }, from(`203.0.113.${i + 1}`)), relay));
    }
    assert.equal(await usable(db, seed.coach.id), 0);

    assert.equal((await postCheckoutExpired(base, { checkoutId: refs[0] })).status, 200);
    assert.equal(await usable(db, seed.coach.id), 60);
    assert.equal((await postCheckoutExpired(base, { checkoutId: refs[1], type: 'checkout.expired' })).status, 200);
    assert.equal(await usable(db, seed.coach.id), 120);
    const rows = await feeCheckouts(db);
    assert.deepEqual(rows.slice(1).map((r) => r.status), ['void', 'void', 'held']);
    // Delivered again, and for a checkout the app never asked for: nothing changes.
    assert.equal((await postCheckoutExpired(base, { checkoutId: refs[0] })).status, 200);
    assert.equal((await postCheckoutExpired(base, { checkoutId: 'ns_chk_fromabuylink0001' })).status, 200);
    assert.equal(await usable(db, seed.coach.id), 120);

    // A checkout that was paid is not undone by a late "expired".
    assert.equal((await payHosted(base, relay, 'ns_pay_third')).status, 200);
    assert.equal((await postCheckoutExpired(base, { checkoutId: refs[2] })).status, 200);
    const third = (await feeCheckouts(db))[3];
    assert.deepEqual([third.status, third.payment_ref], ['spent', 'ns_pay_third']);
    assert.equal(await usable(db, seed.coach.id), 120);
    const events = await db.query<{ n: string }>("select count(*)::text as n from store_event where type like '%checkout.expired'");
    assert.equal(events.rows[0].n, '4', 'each expired event is recorded once');
  });
});

// ---- The rate guard ----

test('a reading that is not the standard rate pauses spending and raises the alert; a new reading is taken only after 24 hours', async (t) => {
  quiet(t);
  await scene({ ...CREDIT, ...SLACK }, async ({ relay, db, base, alerts }) => {
    const seed = await payableCoach(db, relay, { priceCents: 3500, creditCents: 500, capacity: 12 });
    // The relay's default is not 5% any more.
    relay.feeDefaultBps = 490;
    const first = await startBooking(base, seed);
    const firstRef = hostedRef(await tap(base, seed, first), relay);
    assert.equal(relay.charges[0].feeBps, undefined);
    assert.equal(relay.charges[0].feeCents, 171);
    const reading = (await feeCheckouts(db))[0];
    assert.deepEqual([reading.fee_bps, reading.fee_cents, reading.use_cents, reading.checked, reading.checkout_ref], [null, 171, 0, true, firstRef]);
    await alertsSettled();
    assert.deepEqual(alerts, ['Coachatron fee_rate_mismatch · expected_cents=175 · answered_cents=171 · amount_cents=3500']);
    // The parent was still sent to that checkout, which is an ordinary one, and can pay it.
    assert.equal((await payHosted(base, relay, 'ns_pay_odd_rate')).status, 200);
    assert.equal((await bookingByKey(db, first)).status, 'booked');
    assert.deepEqual([(await paymentFee(db, 'ns_pay_odd_rate'))?.fee_cents, (await paymentFee(db, 'ns_pay_odd_rate'))?.fee_source], [171, 'checkout']);

    // Spending is paused: every checkout goes to the signed buy link, large or small.
    for (let i = 0; i < 3; i += 1) assertBuyLink(await tap(base, seed, await startBooking(base, seed)), 'paused');
    assert.equal(relay.charges.length, 1, 'and the relay is not asked');
    assert.equal(await usable(db, seed.coach.id), 500, 'nothing was reserved');

    // 23 hours on, still paused. After 24 hours one checkout is a new reading.
    await db.query("update fee_checkout set answered_at = now() - interval '23 hours 59 minutes' where id = $1", [reading.id]);
    assertBuyLink(await tap(base, seed, await startBooking(base, seed)), 'still paused');
    await db.query("update fee_checkout set answered_at = now() - interval '24 hours 1 minute' where id = $1", [reading.id]);
    const retryKey = await startBooking(base, seed);
    hostedRef(await tap(base, seed, retryKey), relay);
    assert.equal(relay.charges.length, 2);
    assert.equal(relay.charges[1].feeBps, undefined, 'a reading, not a reduced checkout');
    // It disagrees again, so the pause goes on, from this reading.
    assertBuyLink(await tap(base, seed, await startBooking(base, seed)), 'paused again');
    assert.equal(relay.charges.length, 2);

    // The rate is put right; the next day's reading agrees and spending
    // resumes. It is another day for the address's count as well.
    await forgetAddress(db);
    relay.feeDefaultBps = 500;
    await db.query("update fee_checkout set answered_at = now() - interval '25 hours' where fee_bps is null and answered_at > now() - interval '1 hour'");
    hostedRef(await tap(base, seed, await startBooking(base, seed)), relay);
    assert.equal(relay.charges[2].feeBps, undefined);
    assert.equal(relay.charges[2].feeCents, 175);
    hostedRef(await tap(base, seed, await startBooking(base, seed)), relay);
    assert.equal(relay.charges[3].feeBps, 3);
    assert.equal(await usable(db, seed.coach.id), 500 - 174);
  });
});

test('while spending is paused a checkout under $20 is never the new reading', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { priceCents: 1500, creditCents: 500 });
    await rateReading(db, { feeCents: 98, ageMs: 2 * DAY_MS });
    assertBuyLink(await tap(base, seed, await startBooking(base, seed)), 'paused, and too small to be a reading');
    assert.equal(relay.charges.length, 0);
    assert.equal((await feeCheckouts(db)).length, 1);
  });
});

test('the rate guard reads the clock it is given: 30 days, 24 hours and 23 hours are counted from the time passed in, whatever day the test runs on', async () => {
  // A time long past and one far ahead: everything below is counted from
  // it, the fee credit included, so nothing depends on today's date.
  for (const start of ['2021-03-01T12:00:00Z', '2041-03-01T12:00:00Z']) {
    await scene(CREDIT, async ({ relay, db, base }) => {
      const t0 = new Date(start);
      const at = (ms: number) => new Date(t0.getTime() + ms);
      const seed = await payableCoach(db, relay);
      await grantFeeCredit(db, seed.coach.id, 100_000, { usableAt: at(-HOUR_MS) });
      const key = await startBooking(base, seed, { contact_email: 'clock@example.com' });
      const booking = await bookingByKey(db, key);
      const request = (mode: 'dropin' | 'package', amountCents: number, itemId?: number): FeeCheckoutRequest => ({
        coachId: seed.coach.id,
        seller: seed.coach.handle,
        amountCents,
        bookingId: booking.id,
        checkoutToken: key,
        mode,
        itemId,
        email: 'clock@example.com',
        handle: seed.coach.handle,
        description: 'Goalkeeper Group',
        clientKey: 'test-address',
      });

      // The credit cannot be used before its time, on the clock given.
      assert.equal(await availableFeeCredit(db, seed.coach.id, at(-HOUR_MS - 1000)), 0);
      assert.equal(await feeCreditCheckoutUrl(db, request('dropin', 3500), at(-HOUR_MS - 1000)), null);
      assert.equal(relay.charges.length, 0);

      // The reading, at t0.
      const reading = await feeCreditCheckoutUrl(db, request('dropin', 3500), t0);
      assert.match(reading ?? '', HOSTED_PAGE, start);
      assert.equal(relay.charges[0].feeBps, undefined);
      const rows = await feeCheckouts(db);
      assert.equal(new Date(rows[0].created_at).toISOString(), t0.toISOString());
      assert.equal(new Date(rows[0].answered_at!).toISOString(), t0.toISOString());
      assert.equal(new Date(rows[0].held_until).toISOString(), at(30 * HOUR_MS).toISOString());

      // Reused up to 23 hours, then not.
      assert.equal(await feeCreditCheckoutUrl(db, request('dropin', 3500), at(23 * HOUR_MS - 1000)), reading);
      assert.equal(relay.charges.length, 1);
      // Confirmed for 30 days: another purchase is reduced on day 30, and is a new reading after it.
      const reduced = await feeCreditCheckoutUrl(db, request('package', 30000, 1), at(30 * DAY_MS));
      assert.match(reduced ?? '', HOSTED_PAGE);
      assert.equal(relay.charges[1].feeBps, 1, 'a fee of 3 cents on $300.00');
      assert.equal(relay.charges[1].userId, buyerRef(booking.id, 'package', 1, 30000));
      const stale = await feeCreditCheckoutUrl(db, request('package', 30000, 2), at(30 * DAY_MS + 1000));
      assert.match(stale ?? '', HOSTED_PAGE);
      assert.equal(relay.charges[2].feeBps, undefined, 'the reading at t0 is too old now');
      // The booking has had its three. The address's count for the day is
      // started again first, so that count is not what refuses this one.
      await forgetAddress(db);
      assert.equal(await feeCreditCheckoutUrl(db, request('package', 30000, 3), at(30 * DAY_MS + 2000)), null);
      assert.equal(relay.charges.length, 3);
      assert.equal(await timesCounted(db, 'fee-checkout-coach-ip-day'), 1, 'counted, and within what the address may start');
      // What is reserved at each moment: the $14.97 from the second, for 30 hours.
      assert.equal(await availableFeeCredit(db, seed.coach.id, at(30 * DAY_MS + 30 * HOUR_MS - 1000)), 100_000 - 1497);
      assert.equal(await availableFeeCredit(db, seed.coach.id, at(30 * DAY_MS + 30 * HOUR_MS)), 100_000);
    });
  }
});

// ---- What a coach can use ----

test('what a coach can use: credit that can be used by now, less what is reserved or spent, and never below 0', async () => {
  await scene(CREDIT, async ({ relay, db }) => {
    const seed = await payableCoach(db, relay);
    const coach = seed.coach.id;
    const other = await payableCoach(db, relay);
    const bookingId = await seedBookedSession(db, seed.sessionId, 'Sam', '+15550001111');
    const now = new Date();
    assert.equal(await usable(db, coach, now), 0);
    await grantFeeCredit(db, coach, 100);
    await grantFeeCredit(db, coach, 250, { source: 'welcome' });
    await grantFeeCredit(db, coach, 60, { source: 'invite', paymentRef: 'ns_pay_theirs', live: false });
    await grantFeeCredit(db, other.coach.id, 9999);
    assert.equal(await usable(db, coach, now), 410, 'outside production every row counts, test or live');
    // Not usable yet.
    await grantFeeCredit(db, coach, 40, { usableAt: new Date(now.getTime() + 7 * DAY_MS) });
    assert.equal(await usable(db, coach, now), 410);
    assert.equal(await usable(db, coach, new Date(now.getTime() + 7 * DAY_MS)), 450);
    // A correction by hand may take credit away.
    await grantFeeCredit(db, coach, -110, { note: 'given twice' });
    assert.equal(await usable(db, coach, now), 300);

    const reserve = (useCents: number, status: string, heldUntil: Date, live: boolean, paymentRef: string | null = null) =>
      db.query(
        `insert into fee_checkout (coach_id, booking_id, buyer_ref, amount_cents, full_fee_cents, fee_bps, use_cents, status, idem_key, live, held_until, payment_ref)
         values ($1, $2, 'booking:1:dropin:amt3500', 3500, 175, 329, $3, $4, $5, $6, $7, $8)`,
        [coach, bookingId, useCents, status, `k-${Math.random()}`, live, heldUntil.toISOString(), paymentRef],
      );
    const later = new Date(now.getTime() + HOUR_MS);
    const earlier = new Date(now.getTime() - HOUR_MS);
    await reserve(60, 'held', later, false);
    await reserve(30, 'held', later, true);
    assert.equal(await usable(db, coach, now), 210, 'a reservation counts whether its account is test or live');
    await reserve(50, 'held', earlier, false);
    await reserve(70, 'void', later, false);
    assert.equal(await usable(db, coach, now), 210, 'a lapsed or void one does not');
    await reserve(100, 'spent', earlier, false, 'ns_pay_spent');
    assert.equal(await usable(db, coach, now), 110, 'a spent one counts for good');
    await reserve(500, 'spent', earlier, false, 'ns_pay_big');
    assert.equal(await usable(db, coach, now), 0, 'never below 0');
    assert.equal(await usable(db, other.coach.id, now), 9999, 'each coach has their own');
  });
});

test('refunds move what a coach can use only while a refund stands: requested, on its way and failed change nothing', async () => {
  await scene(CREDIT, async ({ relay, db }) => {
    const seed = await payableCoach(db, relay);
    const coach = seed.coach.id;
    const bookingId = await seedBookedSession(db, seed.sessionId, 'Sam', '+15550001111');
    await grantFeeCredit(db, coach, 200);
    // 60 cents that came from another coach's payment.
    await grantFeeCredit(db, coach, 60, { source: 'invite', paymentRef: 'ns_pay_source', live: false });
    // 100 cents spent on a payment to this coach.
    await db.query(
      `insert into fee_checkout (coach_id, booking_id, buyer_ref, amount_cents, full_fee_cents, fee_bps, fee_cents, use_cents, status, idem_key, live, held_until, payment_ref)
       values ($1, $2, 'booking:1:dropin:amt3500', 3500, 175, 215, 75, 100, 'spent', 'k-spent', false, now(), 'ns_pay_spent')`,
      [coach, bookingId],
    );
    assert.equal(await usable(db, coach), 160);

    const setRefund = async (paymentRef: string, status: string) => {
      await db.query(
        `insert into refund (coach_id, payment_ref, status) values ($1, $2, $3)
         on conflict (payment_ref) do update set status = excluded.status`,
        [coach, paymentRef, status],
      );
    };
    // The payment the credit came from.
    for (const status of ['requested', 'pending', 'failed', 'partial']) {
      await setRefund('ns_pay_source', status);
      assert.equal(await usable(db, coach), 160, `the source payment's refund is ${status}: the credit still counts`);
    }
    await setRefund('ns_pay_source', 'refunded');
    assert.equal(await usable(db, coach), 100, 'refunded: that credit stops counting');
    await setRefund('ns_pay_source', 'failed');
    assert.equal(await usable(db, coach), 160, 'the refund failed after all: it counts again');
    await setRefund('ns_pay_source', 'refunded');
    assert.equal(await usable(db, coach), 100, 'refunded again');

    // The payment the credit was spent on.
    for (const status of ['requested', 'pending', 'failed', 'partial']) {
      await setRefund('ns_pay_spent', status);
      assert.equal(await usable(db, coach), 100, `the spent payment's refund is ${status}: still spent`);
    }
    await setRefund('ns_pay_spent', 'refunded');
    assert.equal(await usable(db, coach), 200, 'refunded: what was spent on it can be used again');
    await setRefund('ns_pay_spent', 'failed');
    assert.equal(await usable(db, coach), 100);
    await setRefund('ns_pay_spent', 'refunded');
    assert.equal(await usable(db, coach), 200);
    // Nothing was written to the ledger or the reservations for any of it.
    assert.equal((await db.query('select 1 from fee_credit where coach_id = $1', [coach])).rows.length, 2);
    assert.deepEqual((await feeCheckouts(db)).map((r) => [r.status, r.use_cents]), [['spent', 100]]);
  });
});

test('refunding a payment made at a lower fee, from the coach\'s screen and by the relay\'s events: the credit comes back, goes again when the refund fails, and comes back', async (t) => {
  quiet(t);
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60 });
    await rateReading(db);
    const key = await startBooking(base, seed);
    hostedRef(await tap(base, seed, key), relay);
    assert.equal((await payHosted(base, relay, 'ns_pay_refundme')).status, 200);
    const booking = await bookingByKey(db, key);
    assert.equal(await usable(db, seed.coach.id), 0);

    // The coach refunds; Stripe has not confirmed yet.
    const cookie = await coachCookie(db, seed.coach.id);
    relay.refundStatus = 'pending';
    const sent = await postForm(base, '/app/payments/refund', cookie, { target: `b${booking.id}` });
    assert.equal(sent.headers.get('location'), '/app/payments?notice=refund-pending');
    assert.equal(await usable(db, seed.coach.id), 0, 'on its way: still spent');

    const refundId = relay.refunds[0].refundRef;
    const event = { paymentId: 'ns_pay_refundme', refundId, amountCents: 3500, sellerKey: seed.coach.handle };
    assert.equal((await postPaymentEvent(base, { type: 'marketplace.purchase.refunded', ...event })).status, 200);
    assert.equal(await usable(db, seed.coach.id), 60, 'refunded: the 60 cents can be used again');
    assert.equal((await postPaymentEvent(base, { type: 'marketplace.purchase.refund_failed', ...event })).status, 200);
    assert.equal(await usable(db, seed.coach.id), 0, 'the refund failed after all');
    assert.equal((await postPaymentEvent(base, { type: 'marketplace.purchase.refunded', ...event, eventId: 'rel_evt_refunded_again' })).status, 200);
    assert.equal(await usable(db, seed.coach.id), 60, 'refunded again');
    const row = (await feeCheckouts(db))[1];
    assert.deepEqual([row.status, row.payment_ref, row.use_cents], ['spent', 'ns_pay_refundme', 60], 'the reservation itself never changed');
  });
});

// ---- Production: test and live money never mix ----

test('in production a coach whose payment account is a test one, or not known to be live, gets no checkout of the app\'s own', async () => {
  for (const live of [false, null]) {
    await scene({ ...CREDIT_IN_PRODUCTION, ALLOW_TEST_PAYMENTS: '1' }, async ({ relay, db, base }) => {
      const seed = await payableCoach(db, relay, { creditCents: 500, live });
      await rateReading(db);
      const key = await startBooking(base, seed);
      assertBuyLink(await tap(base, seed, key), `an account whose mode is ${live === null ? 'not known' : 'test'}`);
      assert.equal(relay.charges.length, 0);
      assert.equal((await feeCheckouts(db)).length, 1, 'nothing reserved');
    });
  }
});

test('in production a live account is asked for in live mode, and an invite row that did not come from live money does not count', async () => {
  await scene(CREDIT_IN_PRODUCTION, async ({ relay, db, base }) => {
    relay.sellerMode = 'live';
    const seed = await payableCoach(db, relay, { live: true });
    await rateReading(db);
    await grantFeeCredit(db, seed.coach.id, 60, { source: 'invite', paymentRef: 'ns_pay_test_money', live: false });
    await grantFeeCredit(db, seed.coach.id, 60, { source: 'invite', paymentRef: 'ns_pay_unknown_money', live: null });
    assert.equal(await usable(db, seed.coach.id), 0, 'invite rows from test money, or from money of no known mode, do not count');
    const key = await startBooking(base, seed);
    assertBuyLink(await tap(base, seed, key), 'nothing that counts');
    assert.equal(relay.charges.length, 0);

    await grantFeeCredit(db, seed.coach.id, 40, { source: 'invite', paymentRef: 'ns_pay_live_money', live: true });
    assert.equal(await usable(db, seed.coach.id), 40);
    // A welcome or adjust row comes from no payment and counts everywhere.
    await grantFeeCredit(db, seed.coach.id, 15, { source: 'welcome' });
    await grantFeeCredit(db, seed.coach.id, 5);
    assert.equal(await usable(db, seed.coach.id), 60);

    const ref = hostedRef(await tap(base, seed, key), relay);
    assert.equal(relay.charges[0].modeHeader, 'live');
    assert.equal(relay.charges[0].feeBps, 329);
    const row = (await feeCheckouts(db))[1];
    assert.deepEqual([row.live, row.checked, row.checkout_ref, row.use_cents], [true, true, ref, 60]);

    // A live payment through it is recorded as live money.
    assert.equal((await payHosted(base, relay, 'ns_pay_live_reduced', { mode: 'live' })).status, 200);
    const fee = await paymentFee(db, 'ns_pay_live_reduced');
    assert.deepEqual([fee?.live, fee?.fee_cents, fee?.fee_source], [true, 115, 'checkout']);
    assert.equal((await bookingByKey(db, key)).status, 'booked');
  });
});

test('outside production too, an account whose mode the relay has not reported gets the signed buy link: the app never names a mode of its own choosing', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60, live: null });
    await rateReading(db);
    // As on a relay row that is not pinned to test: the buy link is a live
    // one there, and the seller has a live account and no test one.
    relay.seller('coachatron', seed.coach.handle)!.accountModes = ['live'];
    const key = await startBooking(base, seed);
    assertBuyLink(await tap(base, seed, key), 'a mode that is not known');
    assert.equal(relay.charges.length, 0, 'the relay is not asked');
    assert.equal((await feeCheckouts(db)).length, 1, 'nothing is reserved: only the reading on file');
    assert.equal(await usable(db, seed.coach.id), 60);
    const counted = await db.query("select 1 from request_limit where bucket like 'fee-checkout-%'");
    assert.equal(counted.rows.length, 0);

    // What a guess of "test" would have met at that relay: a refusal, since
    // the seller has no test account there.
    await assert.rejects(
      createSellerCheckout(seed.coach.handle, {
        userId: 'booking:1:dropin:amt3500',
        email: 'parent@example.com',
        returnUrl: checkoutReturnUrl(seed.coach.handle, key),
        idempotencyKey: 'guess-1',
        amountCents: 3500,
        description: 'Goalkeeper Group',
        live: false,
      }),
      (err: unknown) => err instanceof SellerError && err.status === 409 && err.code === 'SELLER_NOT_CONNECTED',
    );

    // Once the relay has said which it is, the checkout is asked for in that mode.
    await db.query('update coach_payments set test_mode = false where coach_id = $1', [seed.coach.id]);
    const ref = hostedRef(await tap(base, seed, key), relay);
    const call = relay.charges.at(-1)!;
    assert.deepEqual([call.modeHeader, call.mode, call.checkoutRef, call.feeBps], ['live', 'live', ref, 329]);
    const row = (await feeCheckouts(db))[1];
    assert.deepEqual([row.live, row.checked, row.checkout_ref], [true, true, ref]);
  });
});

test('outside production an invite row counts whatever money it came from, and in production a test-mode paid event is still not applied', async (t) => {
  quiet(t);
  t.mock.method(console, 'warn', () => {});
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay);
    await rateReading(db);
    await grantFeeCredit(db, seed.coach.id, 60, { source: 'invite', paymentRef: 'ns_pay_test_money', live: false });
    assert.equal(await usable(db, seed.coach.id), 60);
    const key = await startBooking(base, seed);
    hostedRef(await tap(base, seed, key), relay);
    await withEnv({ APP_ENV: 'production' }, async () => {
      assert.equal(await usable(db, seed.coach.id), 0, 'the same rows read in production: the invite row does not count, the reservation does');
      // The checkout was a test one: its paid event is test money, which production does not apply.
      assert.equal((await payHosted(base, relay, 'ns_pay_test_in_prod')).status, 200);
    });
    assert.equal((await bookingByKey(db, key)).status, 'pending');
    assert.equal(await paymentFee(db, 'ns_pay_test_in_prod'), null);
    assert.equal((await feeCheckouts(db))[1].status, 'held');
  });
});

// ---- The paid event never fails because of the fee record ----

test('when the fee record cannot be written the payment still books, the alert is raised, and the tick writes the record and marks the checkout spent', async (t) => {
  const logged = quiet(t);
  await scene({ ...CREDIT, ...SLACK }, async ({ relay, db, base, alerts }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60 });
    await rateReading(db);
    const key = await startBooking(base, seed, { contact_email: 'parent@example.com' });
    const ref = hostedRef(await tap(base, seed, key), relay);

    // The database refuses everything the fee record touches.
    const query = db.query.bind(db);
    const transaction = db.transaction!.bind(db);
    let refuse: RegExp | null = /fee_checkout|payment_fee/;
    const refusing = (run: DbClient['query']) =>
      (async (sql: string, params?: unknown[]) => {
        if (refuse && refuse.test(sql)) throw new Error('database unavailable');
        return run(sql, params);
      }) as DbClient['query'];
    db.query = refusing(query);
    db.transaction = <T>(fn: (tx: DbClient) => Promise<T>) => transaction((tx) => fn({ query: refusing(tx.query.bind(tx)) }));

    const paid = await payHosted(base, relay, 'ns_pay_unrecorded');
    assert.equal(paid.status, 200, 'the event is accepted');
    refuse = null;
    const booking = await bookingByKey(db, key);
    assert.deepEqual([booking.status, booking.charge_id, booking.gross_cents], ['booked', 'ns_pay_unrecorded', 3500]);
    assert.equal(relay.sms.filter((m) => /booked/i.test(m.body)).length, 1, 'the parent is told');
    assert.equal(relay.emails.length, 1);
    assert.equal(await paymentFee(db, 'ns_pay_unrecorded'), null);
    assert.equal((await feeCheckouts(db))[1].status, 'held');
    await alertsSettled();
    assert.deepEqual(alerts, ['Coachatron fee_settle_failed']);
    assert.ok(logged().some((line) => line.includes('payment-fee: the fee was not recorded: database unavailable')));
    const event = await query('select processed_at from store_event');
    assert.equal(event.rows.length, 1, 'handled once, not left for a retry');

    // The receipt kept what the event said, so the tick can settle it as the event would have.
    const receipt = (await db.query('select checkout_ref, order_ref, mode, from_payment_id from payment_receipt where payment_ref = $1', ['ns_pay_unrecorded'])).rows[0];
    assert.deepEqual(receipt, { checkout_ref: ref, order_ref: relay.charges[0].orderRef, mode: 'test', from_payment_id: true });
    assert.deepEqual(await runTick(db, new Date()), [], 'every tick step succeeds');
    const row = (await feeCheckouts(db))[1];
    assert.deepEqual([row.status, row.payment_ref], ['spent', 'ns_pay_unrecorded']);
    const fee = await paymentFee(db, 'ns_pay_unrecorded');
    assert.deepEqual(
      [fee?.coach_id, fee?.amount_cents, fee?.fee_cents, fee?.fee_source, fee?.fee_checkout_id, fee?.live, fee?.from_payment_id],
      [seed.coach.id, 3500, 115, 'checkout', row.id, false, true],
    );
    assert.equal(new Date(fee!.paid_at).toISOString(), new Date((await db.query<{ paid_at: string }>('select paid_at from payment_receipt')).rows[0].paid_at).toISOString());
    assert.equal(await usable(db, seed.coach.id), 0);
    // The next tick finds nothing to do.
    assert.equal(await repairPaymentFees(db, new Date()), 0);
  });
});

test('the tick repair settles a payment for several children, a kept payment and a buy-link payment, each as its event would have', async (t) => {
  quiet(t);
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 500, capacity: 10 });
    await rateReading(db);
    await db.query('update coach set children_per_booking = 3 where id = $1', [seed.coach.id]);
    const query = db.query.bind(db);
    const transaction = db.transaction!.bind(db);
    let refuse = true;
    const refusing = (run: DbClient['query']) =>
      (async (sql: string, params?: unknown[]) => {
        if (refuse && /payment_fee/.test(sql)) throw new Error('database unavailable');
        return run(sql, params);
      }) as DbClient['query'];
    db.query = refusing(query);
    db.transaction = <T>(fn: (tx: DbClient) => Promise<T>) => transaction((tx) => fn({ query: refusing(tx.query.bind(tx)) }));

    // Two children, one payment of $70.00 at a lower fee.
    const pair = await startBooking(base, seed, { athlete_name_2: 'Bo' });
    hostedRef(await tap(base, seed, pair), relay);
    assert.equal(relay.charges[0].amountCents, 7000);
    assert.equal((await payHosted(base, relay, 'ns_pay_pair')).status, 200);
    // A payment of the wrong amount through the buy link: kept for the coach.
    const short = await startBooking(base, seed);
    await db.query("update fee_checkout set status = 'void' where coach_id = $1 and status = 'held'", [seed.coach.id]);
    await db.query("delete from fee_credit where coach_id = $1", [seed.coach.id]);
    const shortUser = buyerFromLocation(await tap(base, seed, short));
    await postStorePaid(base, { userId: shortUser, amountCents: 1200, paymentId: 'ns_pay_kept' });
    // An ordinary buy-link payment.
    const plain = await startBooking(base, seed);
    await postStorePaid(base, { userId: buyerFromLocation(await tap(base, seed, plain)), amountCents: 3500, paymentId: 'ns_pay_plain' });
    assert.equal((await query('select 1 from payment_fee')).rows.length, 0);
    assert.equal((await query('select 1 from payment_receipt where mode is not null')).rows.length, 3);

    refuse = false;
    assert.equal(await repairPaymentFees(db, new Date()), 3);
    const pairFee = await paymentFee(db, 'ns_pay_pair');
    const pairRow = (await feeCheckouts(db))[1];
    assert.deepEqual([pairFee?.amount_cents, pairFee?.fee_cents, pairFee?.fee_source, pairFee?.fee_checkout_id], [7000, 1, 'checkout', pairRow.id]);
    assert.deepEqual([pairRow.status, pairRow.payment_ref, pairRow.use_cents], ['spent', 'ns_pay_pair', 349]);
    const kept = await paymentFee(db, 'ns_pay_kept');
    assert.deepEqual([kept?.coach_id, kept?.amount_cents, kept?.fee_cents, kept?.fee_source], [seed.coach.id, 1200, 60, 'rate']);
    const plainFee = await paymentFee(db, 'ns_pay_plain');
    assert.deepEqual([plainFee?.amount_cents, plainFee?.fee_cents, plainFee?.fee_source], [3500, 175, 'rate']);
    assert.equal(await repairPaymentFees(db, new Date()), 0);
  });
});

test('the tick repair does not guess either: a payment that named no checkout, for a booking with an answered lower-fee checkout, is recorded as unknown', async (t) => {
  quiet(t);
  await scene({ ...CREDIT, ...SLACK }, async ({ relay, db, base, alerts }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60 });
    await rateReading(db);
    const key = await startBooking(base, seed);
    const ref = hostedRef(await tap(base, seed, key), relay);
    const charge = relay.charges.at(-1)!;

    // The fee record cannot be written when the event arrives.
    const query = db.query.bind(db);
    const transaction = db.transaction!.bind(db);
    let refuse = true;
    const refusing = (run: DbClient['query']) =>
      (async (sql: string, params?: unknown[]) => {
        if (refuse && /payment_fee/.test(sql)) throw new Error('database unavailable');
        return run(sql, params);
      }) as DbClient['query'];
    db.query = refusing(query);
    db.transaction = <T>(fn: (tx: DbClient) => Promise<T>) => transaction((tx) => fn({ query: refusing(tx.query.bind(tx)) }));
    const paid = await postStorePaid(base, { userId: charge.userId, amountCents: 3500, paymentId: 'ns_pay_bare_unrecorded', checkoutId: null, orderId: null });
    assert.equal(paid.status, 200);
    refuse = false;
    assert.equal((await bookingByKey(db, key)).status, 'booked');
    assert.equal(await paymentFee(db, 'ns_pay_bare_unrecorded'), null);
    const receipt = (await db.query('select checkout_ref, order_ref, mode, from_payment_id from payment_receipt where payment_ref = $1', ['ns_pay_bare_unrecorded'])).rows[0];
    assert.deepEqual(receipt, { checkout_ref: null, order_ref: null, mode: 'test', from_payment_id: true });

    // The tick settles it as the event would have: the booking it paid for
    // has a lower-fee checkout that may be the one, so the fee is not
    // worked out from the standard rate.
    await alertsFromHere(alerts);
    assert.equal(await repairPaymentFees(db, new Date()), 1);
    const fee = await paymentFee(db, 'ns_pay_bare_unrecorded');
    assert.deepEqual([fee?.coach_id, fee?.amount_cents, fee?.fee_cents, fee?.fee_source, fee?.fee_checkout_id], [seed.coach.id, 3500, null, 'unknown', null]);
    const row = (await feeCheckouts(db)).find((r) => r.checkout_ref === ref)!;
    assert.deepEqual([row.status, row.payment_ref], ['held', null], 'nothing is marked spent');
    await alertsSettled();
    assert.deepEqual(alerts, ['Coachatron fee_checkout_unmatched']);
    assert.equal(await repairPaymentFees(db, new Date()), 0, 'a record that says unknown is a record: it is not looked at again');
  });
});

test("the tick repair settles a payment that named no amount when its refs name one of the coach's checkouts, and leaves alone one whose refs name none", async (t) => {
  quiet(t);
  await scene({ ...CREDIT, ...SLACK }, async ({ relay, db, base, alerts }) => {
    const seed = await payableCoach(db, relay, { creditCents: 500, capacity: 6 });
    await rateReading(db);
    // Two parents, each sent to a checkout of $35.00 at a fee of 1 cent.
    const keys = [await startBooking(base, seed), await startBooking(base, seed)];
    const refs: string[] = [];
    for (const key of keys) refs.push(hostedRef(await tap(base, seed, key), relay));
    const charges = relay.charges.slice(-2);
    assert.deepEqual(charges.map((c) => [c.amountCents, c.feeBps, c.feeCents]), [[3500, 3, 1], [3500, 3, 1]]);
    assert.equal(await usable(db, seed.coach.id), 500 - 2 * 174);
    const rowOf = async (ref: string) => (await feeCheckouts(db)).find((r) => r.checkout_ref === ref)!;
    /** A paid event that carries no amount and names its checkout by the
     * refs given: by both, or by one when the other is null. */
    const paidWithNoAmount = (charge: { userId: string; checkoutRef: string | null; orderRef: string | null }, paymentId: string, sellerKey: string) =>
      postStorePaid(base, { userId: charge.userId, amountCents: null, paymentId, checkoutId: charge.checkoutRef, orderId: charge.orderRef, sellerKey });

    const query = db.query.bind(db);
    const transaction = db.transaction!.bind(db);
    let refuse: RegExp | null = null;
    const refusing = (run: DbClient['query']) =>
      (async (sql: string, params?: unknown[]) => {
        if (refuse && refuse.test(sql)) throw new Error('database unavailable');
        return run(sql, params);
      }) as DbClient['query'];
    db.query = refusing(query);
    db.transaction = <T>(fn: (tx: DbClient) => Promise<T>) => transaction((tx) => fn({ query: refusing(tx.query.bind(tx)) }));

    // Each names its checkout by one ref only, so the repair has to find a
    // checkout by either. The first names it by its checkout ref, and
    // arrives while the database refuses every fee statement.
    refuse = /fee_checkout|payment_fee/;
    assert.equal((await paidWithNoAmount({ ...charges[0], orderRef: null }, 'ns_pay_no_amount_1', seed.coach.handle)).status, 200);
    // The second names it by its order ref, and arrives while only the
    // record cannot be written: its reservation is marked spent.
    refuse = /payment_fee/;
    assert.equal((await paidWithNoAmount({ ...charges[1], checkoutRef: null }, 'ns_pay_no_amount_2', seed.coach.handle)).status, 200);
    refuse = null;
    const receipts = await db.query<{ payment_ref: string; checkout_ref: string | null; order_ref: string | null }>(
      "select payment_ref, checkout_ref, order_ref from payment_receipt where payment_ref like 'ns_pay_no_amount_%' order by payment_ref",
    );
    assert.deepEqual(
      receipts.rows,
      [
        { payment_ref: 'ns_pay_no_amount_1', checkout_ref: refs[0], order_ref: null },
        { payment_ref: 'ns_pay_no_amount_2', checkout_ref: null, order_ref: charges[1].orderRef },
      ],
      'each receipt kept the one ref its event named',
    );

    // With no amount a payment cannot book. It is kept for the coach, and nothing says what was paid.
    for (const key of keys) assert.equal((await bookingByKey(db, key)).status, 'pending');
    const kept = await db.query<{ payment_ref: string; reason: string; amount_cents: number | null; coach_id: number }>(
      'select payment_ref, reason, amount_cents, coach_id from payment_attention order by id',
    );
    assert.deepEqual(kept.rows, [
      { payment_ref: 'ns_pay_no_amount_1', reason: 'amount_mismatch', amount_cents: null, coach_id: seed.coach.id },
      { payment_ref: 'ns_pay_no_amount_2', reason: 'amount_mismatch', amount_cents: null, coach_id: seed.coach.id },
    ]);
    assert.equal((await db.query('select 1 from payment_fee')).rows.length, 0);
    let rows = [await rowOf(refs[0]), await rowOf(refs[1])];
    assert.deepEqual(rows.map((r) => [r.status, r.payment_ref]), [['held', null], ['spent', 'ns_pay_no_amount_2']]);
    await alertsSettled();
    assert.deepEqual(alerts.filter((text) => text.includes('fee_')), ['Coachatron fee_settle_failed']);

    // The tick settles each as its event would have: the amount and the fee
    // are the checkout's, and the reservation is spent.
    assert.equal(await repairPaymentFees(db, new Date()), 2);
    rows = [await rowOf(refs[0]), await rowOf(refs[1])];
    assert.deepEqual(rows.map((r) => [r.status, r.payment_ref]), [['spent', 'ns_pay_no_amount_1'], ['spent', 'ns_pay_no_amount_2']]);
    for (const [i, paymentId] of ['ns_pay_no_amount_1', 'ns_pay_no_amount_2'].entries()) {
      const fee = await paymentFee(db, paymentId);
      assert.deepEqual(
        [fee?.coach_id, fee?.amount_cents, fee?.fee_cents, fee?.fee_source, fee?.fee_checkout_id, fee?.live, fee?.from_payment_id],
        [seed.coach.id, 3500, 1, 'checkout', rows[i].id, false, true],
        paymentId,
      );
    }
    // Spent for good: the cents do not come back when the reservations would have lapsed.
    assert.equal(await usable(db, seed.coach.id, new Date(Date.now() + FEE_HOLD_MS + 60_000)), 500 - 2 * 174);
    assert.equal(await repairPaymentFees(db, new Date()), 0, 'the next tick looks at nothing');

    // A payment of no amount whose refs name none of this coach's checkouts
    // has nothing to be settled from: a signed buy link's own refs, and
    // another coach's payment that names this coach's checkout.
    const third = await startBooking(base, seed);
    const thirdBooking = await bookingByKey(db, third);
    const byLink = await postStorePaid(base, {
      userId: buyerRef(thirdBooking.id, 'dropin', undefined, 3500),
      amountCents: null,
      paymentId: 'ns_pay_no_amount_link',
      checkoutId: 'ns_chk_fromthebuylink03',
      orderId: 'ns_ord_fromthebuylink03',
      sellerKey: seed.coach.handle,
    });
    assert.equal(byLink.status, 200);
    const other = await payableCoach(db, relay);
    const theirs = await bookingByKey(db, await startBooking(base, other));
    const named = await paidWithNoAmount({ userId: buyerRef(theirs.id, 'dropin', undefined, 3500), checkoutRef: refs[0], orderRef: charges[0].orderRef }, 'ns_pay_no_amount_theirs', other.coach.handle);
    assert.equal(named.status, 200);
    assert.equal((await db.query("select 1 from payment_receipt where payment_ref like 'ns_pay_no_amount_%' and mode = 'test'")).rows.length, 4, 'each has its receipt');
    for (let tick = 0; tick < 2; tick += 1) assert.equal(await repairPaymentFees(db, new Date()), 0, 'left alone, and not looked at again');
    assert.equal(await paymentFee(db, 'ns_pay_no_amount_link'), null);
    assert.equal(await paymentFee(db, 'ns_pay_no_amount_theirs'), null);
    assert.equal((await rowOf(refs[0])).payment_ref, 'ns_pay_no_amount_1', "the other coach's payment changed nothing");
    assert.deepEqual(await runTick(db, new Date()), [], 'every tick step succeeds');
  });
});

test('the tick repair leaves alone a receipt from before this code, one older than 7 days, and one whose coach cannot be found; on an empty database it does nothing', async () => {
  const empty = await freshDb();
  assert.equal(await repairPaymentFees(empty, new Date()), 0);
  assert.deepEqual(await runTick(empty, new Date()), []);

  await scene(CREDIT, async ({ relay, db }) => {
    const seed = await payableCoach(db, relay);
    const bookingId = await seedBookedSession(db, seed.sessionId, 'Sam', '+15550001111');
    await db.query("update booking set charge_id = 'ns_pay_old_build', gross_cents = 3500 where id = $1", [bookingId]);
    // As a build from before this change keeps a receipt: the time only.
    await db.query("insert into payment_receipt (payment_ref, paid_at) values ('ns_pay_old_build', now())");
    // Kept by this code, but for a payment no booking or kept payment names.
    await recordPaidAt(db, 'ns_pay_nowhere', new Date(), { checkoutRef: null, orderRef: null, mode: 'test', fromPaymentId: true });
    // Kept by this code eight days ago.
    const other = await seedBookedSession(db, seed.sessionId, 'Lee', '+15550002222');
    await db.query("update booking set charge_id = 'ns_pay_last_week', gross_cents = 3500 where id = $1", [other]);
    await recordPaidAt(db, 'ns_pay_last_week', new Date(), { checkoutRef: null, orderRef: 'ns_ord_lastweek0001', mode: 'test', fromPaymentId: true });
    await db.query("update payment_receipt set recorded_at = now() - interval '8 days' where payment_ref = 'ns_pay_last_week'");
    assert.equal(await repairPaymentFees(db, new Date()), 0);
    assert.equal((await db.query('select 1 from payment_fee')).rows.length, 0);
    // Six days old is repaired.
    await db.query("update payment_receipt set recorded_at = now() - interval '6 days' where payment_ref = 'ns_pay_last_week'");
    assert.equal(await repairPaymentFees(db, new Date()), 1);
    assert.deepEqual([(await paymentFee(db, 'ns_pay_last_week'))?.fee_cents, (await paymentFee(db, 'ns_pay_last_week'))?.fee_source], [175, 'rate']);
  });
});

test('the receipt keeps what the first paid event said; a later one fills in a missing ref and changes nothing else', async () => {
  await withEnv(CREDIT, receiptKeepsTheFirst);
});

async function receiptKeepsTheFirst(): Promise<void> {
  const db = await freshDb();
  const first = new Date('2026-06-01T10:00:00Z');
  await recordPaidAt(db, 'ns_pay_r', first, { checkoutRef: null, orderRef: 'ns_ord_first000001', mode: 'test', fromPaymentId: true });
  await recordPaidAt(db, 'ns_pay_r', new Date('2026-06-02T10:00:00Z'), {
    checkoutRef: 'ns_chk_second00001',
    orderRef: 'ns_ord_second00001',
    mode: 'live',
    fromPaymentId: false,
  });
  const read = async (ref: string) =>
    (await db.query<{ paid_at: string; checkout_ref: string | null; order_ref: string | null; mode: string | null; from_payment_id: boolean | null }>(
      'select paid_at, checkout_ref, order_ref, mode, from_payment_id from payment_receipt where payment_ref = $1',
      [ref],
    )).rows[0];
  const kept = await read('ns_pay_r');
  assert.equal(new Date(kept.paid_at).toISOString(), first.toISOString(), 'the first time stays');
  assert.deepEqual(
    [kept.checkout_ref, kept.order_ref, kept.mode, kept.from_payment_id],
    ['ns_chk_second00001', 'ns_ord_first000001', 'test', true],
    'the missing checkout ref is filled in; the order ref, mode and the rest are the first event\'s',
  );
  // Called the way it was before: the time only.
  await recordPaidAt(db, 'ns_pay_plain', first);
  assert.deepEqual(await read('ns_pay_plain').then((r) => [r.checkout_ref, r.order_ref, r.mode, r.from_payment_id]), [null, null, null, null]);
  // It still never throws.
  const broken: DbClient = { query: async () => Promise.reject(new Error('database unavailable')) };
  const original = console.error;
  console.error = () => {};
  try {
    await assert.doesNotReject(recordPaidAt(broken, 'ns_any', new Date(), { checkoutRef: null, orderRef: null, mode: 'test', fromPaymentId: false }));
    await assert.doesNotReject(
      settlePaidFee(
        broken,
        { coachId: 1, paymentRef: 'ns_any', amountCents: 3500, bookingIds: [], checkoutRef: null, orderRef: null, live: false, fromPaymentId: true, paidAt: new Date() },
        new Date(),
      ),
    );
    const request: FeeCheckoutRequest = { coachId: 1, seller: 's', amountCents: 3500, bookingId: 1, checkoutToken: 't', mode: 'dropin', email: 'e@example.com', handle: 'h', description: 'd', clientKey: 'a' };
    assert.equal(await feeCreditCheckoutUrl(broken, request, new Date()), null);
  } finally {
    console.error = original;
  }
}

// ---- The coach's screens ----

/** The Payments page as the browser gets it, entities and all. */
async function paymentsHtml(base: string, cookie: string): Promise<string> {
  const res = await fetch(`${base}/app/payments`, { headers: { cookie } });
  assert.equal(res.status, 200);
  return res.text();
}

/** The Payments page without its invite block. While the lower fee is
 * switched on, the block says in general how an invite lowers Coachatron's
 * fee. What is left is what the page says about this coach's own payments. */
function outsideInviteBlock(page: string): string {
  return page.replace(/<details id="invite"[\s\S]*?<\/details>/, '');
}

/** Puts the seeded session at the start of this week in the coach's zone,
 * so "This week" counts what was paid for it. A session counts whether it
 * is still to come or over, so this is called once the paying is done. */
async function intoThisWeek(db: DbClient, seed: SeededSession): Promise<void> {
  const start = new Date(startOfWeekUtc(new Date(), seed.coach.tz).getTime() + 60_000);
  await db.query('update session set starts_at_utc = $2 where id = $1', [seed.sessionId, start.toISOString()]);
}

/** Marks a payment refunded, as a refund that went through leaves it. */
async function markRefunded(db: DbClient, coachId: number, paymentRef: string): Promise<void> {
  const booking = (await db.query<{ id: number }>('select id from booking where charge_id = $1 order by id limit 1', [paymentRef])).rows[0];
  await db.query(
    "insert into refund (coach_id, payment_ref, booking_id, status, amount_cents, refunded_at) values ($1, $2, $3, 'refunded', 3500, now())",
    [coachId, paymentRef, booking.id],
  );
  await db.query("update booking set status = 'refunded' where charge_id = $1", [paymentRef]);
}

test('Payments in a week with a lower fee: the figure includes what came off, one line says so, and the fee line says "up to"', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { capacity: 6 });
    await rateReading(db);
    const cookie = await coachCookie(db, seed.coach.id);
    // One payment through the signed buy link, then one at a fee 60 cents lower.
    const plainKey = await startBooking(base, seed);
    await postStorePaid(base, { userId: buyerFromLocation(await tap(base, seed, plainKey)), amountCents: 3500, paymentId: 'ns_pay_week_plain' });
    await grantFeeCredit(db, seed.coach.id, 60);
    const key = await startBooking(base, seed);
    hostedRef(await tap(base, seed, key), relay);
    assert.equal((await payHosted(base, relay, 'ns_pay_week_reduced')).status, 200);
    await intoThisWeek(db, seed);

    const summary = await summarizeMoney(db, seed.coach.id, new Date());
    assert.deepEqual([summary.collectedThisWeekCents, summary.feeReducedThisWeekCents], [7000, 60]);
    let page = readable(await paymentsHtml(base, cookie));
    // $70.00 paid, 5% is $3.50, and 60 cents of it stayed with the coach.
    assert.match(
      page,
      /<p class="muted money-card-hero-label">You receive, after fees<\/p>\n {10}<p class="money-figure">\$67\.10<\/p>\n {10}<p class="muted">Includes \$0\.60 off Coachatron's fee\.<\/p>\n {10}<div class="meta"><span>Paid by clients<\/span><span>\$70\.00<\/span><\/div>/,
    );
    assert.match(page, /<p class="muted">Coachatron keeps up to 5% of each payment, plus the card company's processing fee from your account\.<\/p>/);
    assert.doesNotMatch(page, /Coachatron keeps 5% of each payment/);
    assert.equal(outsideInviteBlock(page).match(/off Coachatron's fee/g)?.length, 1, 'one line, once');
    for (const sentence of ["Includes $0.60 off Coachatron's fee.", "Coachatron keeps up to 5% of each payment, plus the card company's processing fee from your account."]) {
      assert.ok(page.includes(sentence), sentence);
      assert.doesNotMatch(sentence, NOT_SAID, sentence);
    }

    // Once that payment is refunded it is out of the week, and so are its line and "up to".
    // What came off is read from the refund itself, as what a coach can use is.
    await db.query("insert into refund (coach_id, payment_ref, status) values ($1, 'ns_pay_week_reduced', 'requested')", [seed.coach.id]);
    assert.equal((await summarizeMoney(db, seed.coach.id, new Date())).feeReducedThisWeekCents, 60, 'a refund that is only asked for changes nothing');
    await db.query("update refund set status = 'refunded' where payment_ref = 'ns_pay_week_reduced'");
    assert.equal((await summarizeMoney(db, seed.coach.id, new Date())).feeReducedThisWeekCents, 0, 'a refund that went through does');
    await db.query("delete from refund where payment_ref = 'ns_pay_week_reduced'");
    await markRefunded(db, seed.coach.id, 'ns_pay_week_reduced');
    assert.equal((await summarizeMoney(db, seed.coach.id, new Date())).feeReducedThisWeekCents, 0);
    page = readable(await paymentsHtml(base, cookie));
    assert.match(page, /<p class="money-figure">\$33\.25<\/p>\n {10}<div class="meta"><span>Paid by clients<\/span><span>\$35\.00<\/span><\/div>/);
    assert.match(page, /<p class="muted">Coachatron keeps 5% of each payment, plus the card company's processing fee from your account\.<\/p>/);
    assert.doesNotMatch(outsideInviteBlock(page), /off Coachatron's fee|up to 5%/);
  });
});

test('Payments counts what came off a payment once however many children it paid for, and only in the week of its session', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 100, capacity: 6 });
    await rateReading(db);
    await db.query('update coach set children_per_booking = 3 where id = $1', [seed.coach.id]);
    const key = await startBooking(base, seed, { athlete_name_2: 'Bo', athlete_name_3: 'Cy' });
    hostedRef(await tap(base, seed, key), relay);
    assert.equal(relay.charges[0].amountCents, 10500);
    // $105.00: the standard fee is $5.25, the rate asked for takes $4.25, and $1.00 comes off.
    assert.deepEqual(planFeeCheckout(10500, 100), { fullFeeCents: 525, feeBps: 405, feeCents: 425, useCents: 100, capOffCents: 0 });
    assert.equal(relay.charges[0].feeBps, 405);
    assert.equal((await payHosted(base, relay, 'ns_pay_three')).status, 200);
    assert.equal((await db.query("select 1 from booking where charge_id = 'ns_pay_three' and status = 'booked'")).rows.length, 3);
    await intoThisWeek(db, seed);
    assert.equal((await summarizeMoney(db, seed.coach.id, new Date())).feeReducedThisWeekCents, 100, 'once, not three times');
    const cookie = await coachCookie(db, seed.coach.id);
    // $105.00 less 5% is $99.75, as before, plus the $1.00.
    assert.match(readable(await paymentsHtml(base, cookie)), /<p class="money-figure">\$100\.75<\/p>\n {10}<p class="muted">Includes \$1\.00 off Coachatron's fee\.<\/p>/);

    // The session is in another week: this week has nothing, and no line.
    await db.query("update session set starts_at_utc = now() + interval '8 days' where id = $1", [seed.sessionId]);
    assert.equal((await summarizeMoney(db, seed.coach.id, new Date())).feeReducedThisWeekCents, 0);
    assert.doesNotMatch(outsideInviteBlock(readable(await paymentsHtml(base, cookie))), /off Coachatron's fee|up to 5%/);
  });
});

test('what came off a fee is on Payments only while its payment is counted in "Paid by clients": not once the booking reads refunded, whatever became of the refund', async (t) => {
  quiet(t);
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60, capacity: 6 });
    await rateReading(db);
    const cookie = await coachCookie(db, seed.coach.id);
    const key = await startBooking(base, seed);
    hostedRef(await tap(base, seed, key), relay);
    assert.equal((await payHosted(base, relay, 'ns_pay_counted')).status, 200);
    const booking = await bookingByKey(db, key);
    await intoThisWeek(db, seed);
    const week = async () => {
      const summary = await summarizeMoney(db, seed.coach.id, new Date());
      return [summary.collectedThisWeekCents, summary.feeReducedThisWeekCents];
    };
    assert.deepEqual(await week(), [3500, 60]);
    assert.match(readable(await paymentsHtml(base, cookie)), /Includes \$0\.60 off Coachatron's fee\./);

    // The coach refunds it and the refund goes through: the booking reads
    // refunded and the payment is out of the week.
    const sent = await postForm(base, '/app/payments/refund', cookie, { target: `b${booking.id}` });
    assert.equal(sent.status, 303);
    assert.equal((await bookingByKey(db, key)).status, 'refunded');
    assert.deepEqual(await week(), [0, 0]);

    // Then the refund fails after all. The booking still reads refunded and
    // the payment is still not in "Paid by clients", so what came off its
    // fee is not added to the figure either, and no line says it was.
    const refundId = relay.refunds[0].refundRef;
    const failed = await postPaymentEvent(base, { type: 'marketplace.purchase.refund_failed', paymentId: 'ns_pay_counted', refundId, amountCents: 3500, sellerKey: seed.coach.handle });
    assert.equal(failed.status, 200);
    assert.deepEqual((await db.query("select status from refund where payment_ref = 'ns_pay_counted'")).rows, [{ status: 'failed' }]);
    assert.equal((await bookingByKey(db, key)).status, 'refunded');
    assert.deepEqual(await week(), [0, 0]);
    const page = readable(await paymentsHtml(base, cookie));
    assert.match(page, /<p class="money-figure">\$0\.00<\/p>\n {10}<div class="meta"><span>Paid by clients<\/span><span>\$0\.00<\/span><\/div>/);
    assert.doesNotMatch(outsideInviteBlock(page), /off Coachatron's fee|up to 5%/);
    // The fee credit itself reads the refund, not the booking: spent again.
    assert.equal(await usable(db, seed.coach.id), 0);

    // The same for a cancelled booking whose payment did not stay with the coach.
    await db.query("delete from refund where payment_ref = 'ns_pay_counted'");
    await db.query("update booking set status = 'cancelled' where id = $1", [booking.id]);
    await db.query("insert into refund (coach_id, payment_ref, status) values ($1, 'ns_pay_counted', 'requested')", [seed.coach.id]);
    assert.deepEqual(await week(), [0, 0]);
    assert.doesNotMatch(outsideInviteBlock(readable(await paymentsHtml(base, cookie))), /off Coachatron's fee|up to 5%/);
    // A late cancel leaves the payment with the coach: it is back in the
    // week, and what came off its fee with it.
    await db.query('update booking set late_cancel = true where id = $1', [booking.id]);
    assert.deepEqual(await week(), [3500, 60]);
  });
});

test('with no payment at a lower fee the Payments page is byte for byte the same, whatever fee rows exist', async () => {
  // The switch is unset throughout: the screens read what is recorded.
  await scene({ ...CREDIT, COACH_INVITE_LINKS: undefined }, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { capacity: 6 });
    const cookie = await coachCookie(db, seed.coach.id);
    const key = await startBooking(base, seed);
    await postStorePaid(base, { userId: buyerFromLocation(await tap(base, seed, key)), amountCents: 3500, paymentId: 'ns_pay_same' });
    const other = await startBooking(base, seed);
    await postStorePaid(base, { userId: buyerFromLocation(await tap(base, seed, other)), amountCents: 3500, paymentId: 'ns_pay_gone' });
    await intoThisWeek(db, seed);
    const before = await paymentsHtml(base, cookie);
    assert.equal(await paymentsHtml(base, cookie), before, 'the page is the same from one request to the next');
    assert.match(before, /<p class="money-figure">\$66\.50<\/p>\n {10}<div class="meta"><span>Paid by clients<\/span><span>\$70\.00<\/span><\/div>/);
    assert.match(readable(before), /<p class="muted">Coachatron keeps 5% of each payment, plus the card company's processing fee from your account\.<\/p>/);

    // Fee credit, a reservation, a void one, a lapsed one, a spent rate
    // reading on this week's payment, and another coach's lower fee.
    const booking = await bookingByKey(db, key);
    await grantFeeCredit(db, seed.coach.id, 5000);
    const add = (coachId: number, bookingId: number, useCents: number, status: string, paymentRef: string | null, heldFor: string) =>
      db.query(
        `insert into fee_checkout (coach_id, booking_id, buyer_ref, amount_cents, full_fee_cents, fee_bps, fee_cents, use_cents, status, idem_key, live, held_until, payment_ref)
         values ($1, $2, 'booking:1:dropin:amt3500', 3500, 175, $3, 175, $4, $5, $6, false, now() + $7::interval, $8)`,
        [coachId, bookingId, useCents > 0 ? 329 : null, useCents, status, `k-${Math.random()}`, heldFor, paymentRef],
      );
    await add(seed.coach.id, booking.id, 60, 'held', null, '10 hours');
    await add(seed.coach.id, booking.id, 60, 'void', null, '10 hours');
    await add(seed.coach.id, booking.id, 60, 'held', null, '-1 hour');
    await add(seed.coach.id, booking.id, 0, 'spent', 'ns_pay_same', '10 hours');
    const elsewhere = await payableCoach(db, relay);
    const theirs = await seedBookedSession(db, elsewhere.sessionId, 'Sam', '+15550001111');
    await db.query("update booking set charge_id = 'ns_pay_theirs', gross_cents = 3500 where id = $1", [theirs]);
    await add(elsewhere.coach.id, theirs, 60, 'spent', 'ns_pay_theirs', '10 hours');
    assert.equal(await paymentsHtml(base, cookie), before);

    // A lower fee on a payment that stands does change the page.
    const gone = await bookingByKey(db, other);
    await add(seed.coach.id, gone.id, 60, 'spent', 'ns_pay_gone', '10 hours');
    const reduced = await paymentsHtml(base, cookie);
    assert.notEqual(reduced, before);
    assert.match(readable(reduced), /Includes \$0\.60 off Coachatron's fee\./);
    // Once it is refunded the page is the one a refund of an ordinary payment gives.
    await markRefunded(db, seed.coach.id, 'ns_pay_gone');
    const refunded = await paymentsHtml(base, cookie);
    await db.query("delete from fee_checkout where payment_ref = 'ns_pay_gone'");
    assert.equal(await paymentsHtml(base, cookie), refunded);
    assert.doesNotMatch(readable(refunded), /off Coachatron's fee|up to 5%/);
  });
});

test('a refund confirmation names 5% only for a payment that was charged it', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60, capacity: 6 });
    const cookie = await coachCookie(db, seed.coach.id);
    // The rate reading: a checkout the app asked for, at the standard fee.
    const readingKey = await startBooking(base, seed);
    hostedRef(await tap(base, seed, readingKey), relay);
    assert.equal(relay.charges[0].feeBps, undefined);
    assert.equal((await payHosted(base, relay, 'ns_pay_reading')).status, 200);
    // One at a fee 60 cents lower.
    const reducedKey = await startBooking(base, seed);
    hostedRef(await tap(base, seed, reducedKey), relay);
    assert.equal(relay.charges[1].feeBps, 329);
    assert.equal((await payHosted(base, relay, 'ns_pay_lower')).status, 200);
    // And one through the signed buy link.
    const plainKey = await startBooking(base, seed);
    await postStorePaid(base, { userId: buyerFromLocation(await tap(base, seed, plainKey)), amountCents: 3500, paymentId: 'ns_pay_standard' });
    const reduced = await bookingByKey(db, reducedKey);

    const lowered = "The whole $35 goes back to the card it came from. Coachatron's fee on this payment is returned with it; Stripe keeps its card processing fee.";
    const standard = "The whole $35 goes back to the card it came from. Coachatron's 5% fee is returned with it; Stripe keeps its card processing fee.";
    assert.doesNotMatch(lowered, NOT_SAID);
    for (const path of [`/app/payments?refund=b${reduced.id}`, `/app/sessions/${seed.sessionId}?refund=${reduced.id}`]) {
      const confirm = await getPage(base, path, cookie);
      assert.match(confirm, /Refund \$35\?/, path);
      assert.ok(confirm.includes(`<li>${lowered}</li>`), path);
      assert.ok(!confirm.includes('5% fee is returned'), path);
    }
    for (const key of [readingKey, plainKey]) {
      const booking = await bookingByKey(db, key);
      for (const path of [`/app/payments?refund=b${booking.id}`, `/app/sessions/${seed.sessionId}?refund=${booking.id}`]) {
        const confirm = await getPage(base, path, cookie);
        assert.ok(confirm.includes(`<li>${standard}</li>`), path);
        assert.ok(!confirm.includes('fee on this payment'), path);
      }
    }
  });
});

test("the Pricing screen's note on refunds names 5% unless a payment that stands was charged less", async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60, capacity: 6 });
    const cookie = await coachCookie(db, seed.coach.id);
    const standard = "The full payment returns to the client's card, including Coachatron's 5% fee. The card company keeps its own processing fee.</p>";
    const lowered = "The full payment returns to the client's card, including Coachatron's fee. The card company keeps its own processing fee.</p>";
    assert.doesNotMatch(lowered, NOT_SAID);
    const pricingFor = async (as: string) => (await fetch(`${base}/app/pricing?edit_policy=1`, { headers: { cookie: as } })).text();
    const pricing = () => pricingFor(cookie);
    assert.ok((await pricing()).includes(standard), 'the words as they were, apostrophes and all');

    // Another coach was paid at a lower fee. That changes their note, not this coach's.
    const other = await payableCoach(db, relay);
    const theirs = await seedBookedSession(db, other.sessionId, 'Sam', '+15550001111');
    await db.query("update booking set charge_id = 'ns_pay_policy_theirs', gross_cents = 3500 where id = $1", [theirs]);
    await db.query(
      `insert into fee_checkout (coach_id, booking_id, buyer_ref, amount_cents, full_fee_cents, fee_bps, fee_cents, use_cents, status, idem_key, live, held_until, payment_ref)
       values ($1, $2, 'booking:1:dropin:amt3500', 3500, 175, 329, 115, 60, 'spent', 'k-policy-theirs', false, now(), 'ns_pay_policy_theirs')`,
      [other.coach.id, theirs],
    );
    assert.ok((await pricingFor(await coachCookie(db, other.coach.id))).includes(lowered), "the other coach's own note");
    const mine = await pricing();
    assert.ok(mine.includes(standard), "this coach's note still names 5%");
    assert.ok(!mine.includes(lowered));

    // A payment through the rate reading was charged the standard fee: nothing changes.
    hostedRef(await tap(base, seed, await startBooking(base, seed)), relay);
    assert.equal((await payHosted(base, relay, 'ns_pay_policy_reading')).status, 200);
    assert.ok((await pricing()).includes(standard));
    // Nor does a reservation that nobody has paid.
    const key = await startBooking(base, seed);
    hostedRef(await tap(base, seed, key), relay);
    assert.equal((await feeCheckouts(db)).at(-1)!.use_cents, 60);
    assert.ok((await pricing()).includes(standard));
    // A payment at a lower fee does.
    assert.equal((await payHosted(base, relay, 'ns_pay_policy')).status, 200);
    const after = await pricing();
    assert.ok(after.includes(lowered));
    assert.ok(!after.includes('5% fee'));
    // And no longer once that payment is refunded.
    await db.query("insert into refund (coach_id, payment_ref, status) values ($1, 'ns_pay_policy', 'refunded')", [seed.coach.id]);
    assert.ok((await pricing()).includes(standard));
  });
});

// ---- Alerts ----

test('the four fee alerts each have their own ten minutes, and carry no name, contact, link or buyer ref', async (t) => {
  quiet(t);
  await scene({ ...CREDIT, ...SLACK }, async ({ relay, db, base, alerts }) => {
    const seed = await payableCoach(db, relay, { creditCents: 100_000, capacity: 12 });
    await rateReading(db);
    // fee_checkout_refused, twice: one alert.
    for (let i = 0; i < 2; i += 1) {
      relay.chargeNext = { status: 503, code: 'UNAVAILABLE' };
      assertBuyLink(await tap(base, seed, await startBooking(base, seed, { contact_email: 'parent@example.com' })), 'a 503');
    }
    // Those were the address's two for this coach today; the rest of the
    // test needs two more.
    await forgetAddress(db);
    // fee_rate_mismatch: the relay answers another fee than the one asked for.
    relay.chargeTamper = (v) => ({ ...v, feeCents: 2 });
    const key = await startBooking(base, seed, { contact_email: 'parent@example.com' });
    assertBuyLink(await tap(base, seed, key), 'a wrong fee');
    // fee_checkout_unmatched: that checkout exists, and a paid event names none.
    const charge = relay.charges.at(-1)!;
    await postStorePaid(base, { userId: charge.userId, amountCents: 3500, paymentId: 'ns_pay_alerts', checkoutId: null, orderId: null });
    // fee_settle_failed. The fee record is written in a transaction while
    // the lower fee is switched on, so the database refuses it there too.
    const next = await startBooking(base, seed);
    hostedRef(await tap(base, seed, next), relay);
    const query = db.query.bind(db);
    const transaction = db.transaction!.bind(db);
    const refusing = (run: DbClient['query']) =>
      (async (sql: string, params?: unknown[]) => {
        if (/payment_fee/.test(sql)) throw new Error('database unavailable');
        return run(sql, params);
      }) as DbClient['query'];
    db.query = refusing(query);
    db.transaction = <T>(fn: (tx: DbClient) => Promise<T>) => transaction((tx) => fn({ query: refusing(tx.query.bind(tx)) }));
    assert.equal((await payHosted(base, relay, 'ns_pay_alerts_2')).status, 200);
    db.query = query;
    db.transaction = transaction;
    await alertsSettled();
    assert.deepEqual(alerts, [
      'Coachatron fee_checkout_refused · status=503 · code=UNAVAILABLE',
      'Coachatron fee_rate_mismatch · expected_cents=1 · answered_cents=2 · amount_cents=3500',
      'Coachatron fee_checkout_unmatched',
      'Coachatron fee_settle_failed',
    ]);
    const all = alerts.join('\n');
    assert.doesNotMatch(all, /@|https?:|booking:|\/pay\/|ns_chk_|ns_pay_|Jamie|Alex|\+1555|555111/);
    assert.ok(!all.includes(seed.coach.handle));
  });
});

// ---- The database ----

test('migration 0047 can run again on a database that has it, every statement is guarded, and the tables refuse what the code never writes', async () => {
  const db = await freshDb();
  const sql = readFileSync(new URL('../src/db/migrations/0047_fee_credit.sql', import.meta.url), 'utf8')
    .split('\n')
    .map((line) => (line.includes('--') ? line.slice(0, line.indexOf('--')) : line))
    .join('\n');
  const statements = sql.split(';').map((s) => s.trim()).filter(Boolean);
  assert.equal(statements.length, 16);
  for (const statement of statements) {
    assert.match(statement, /^(?:create (?:table|index|unique index) if not exists |alter table \w+ add column if not exists )/, statement.slice(0, 60));
  }
  // The runner splits on every semicolon and cuts a line at two dashes, so
  // no string in the file may hold either.
  for (const literal of sql.match(/'[^']*'/g) ?? []) assert.doesNotMatch(literal, /;|--/, literal);

  const seed = await seedCoachWithSession(db);
  const bookingId = await seedBookedSession(db, seed.sessionId, 'Sam', '+15550001111');
  await grantFeeCredit(db, seed.coach.id, 60);
  await db.query("delete from schema_migrations where name = '0047_fee_credit.sql'");
  await runMigrations(db);
  assert.equal(await availableFeeCredit(db, seed.coach.id, new Date()), 60, 'what was there is kept');

  const checkout = (extra: string, values: string) =>
    db.query(
      `insert into fee_checkout (coach_id, booking_id, buyer_ref, amount_cents, full_fee_cents, live, held_until, ${extra}) values ($1, $2, 'b', 3500, 175, false, now(), ${values})`,
      [seed.coach.id, bookingId],
    );
  await checkout('idem_key, checkout_ref', "'k1', 'ns_chk_same0000001'");
  await assert.rejects(checkout('idem_key', "'k1'"), /fee_checkout_idem_key/, 'one row per idempotency key');
  await assert.rejects(checkout('idem_key, checkout_ref', "'k2', 'ns_chk_same0000001'"), /fee_checkout_checkout_ref/, 'one row per checkout');
  await checkout('idem_key', "'k3'");
  await checkout('idem_key', "'k4'");
  await assert.rejects(checkout('idem_key, status', "'k5', 'paid'"), /fee_checkout_status/);
  const defaults = (await db.query("select status, use_cents, checked, fee_bps, fee_cents from fee_checkout where idem_key = 'k3'")).rows[0];
  assert.deepEqual(defaults, { status: 'held', use_cents: 0, checked: false, fee_bps: null, fee_cents: null });

  const credit = (columns: string, values: string) =>
    db.query(`insert into fee_credit (coach_id, amount_cents, usable_at, ${columns}) values ($1, 10, now(), ${values})`, [seed.coach.id]);
  await assert.rejects(credit('source', "'gift'"), /fee_credit_source/);
  await assert.rejects(credit('source, level', "'invite', 2"), /fee_credit_one_level/, 'one level only');
  await credit('source, payment_ref', "'invite', 'ns_pay_one'");
  await assert.rejects(credit('source, payment_ref', "'invite', 'ns_pay_one'"), /fee_credit_payment_level/, 'one row per payment');
  await credit('source', "'welcome'");
  await assert.rejects(credit('source', "'welcome'"), /fee_credit_one_welcome/, 'one welcome per coach');
  await credit('source', "'adjust'");
  await credit('source', "'adjust'");

  const fee = (ref: string, source: string) =>
    db.query(
      `insert into payment_fee (payment_ref, coach_id, amount_cents, fee_cents, fee_source, live, from_payment_id, paid_at) values ($1, $2, 3500, 175, $3, false, true, now())`,
      [ref, seed.coach.id, source],
    );
  await fee('ns_pay_a', 'rate');
  await assert.rejects(fee('ns_pay_a', 'rate'), /payment_fee_pkey/);
  await assert.rejects(fee('ns_pay_b', 'guess'), /payment_fee_source/);
  const indexes = await db.query<{ indexname: string }>("select indexname from pg_indexes where tablename in ('fee_checkout', 'payment_fee', 'fee_credit') order by indexname");
  assert.deepEqual(
    indexes.rows.map((r) => r.indexname).sort(),
    [
      'fee_checkout_booking',
      'fee_checkout_checkout_ref',
      'fee_checkout_coach',
      'fee_checkout_idem_key',
      'fee_checkout_order_ref',
      'fee_checkout_pkey',
      'fee_credit_coach',
      // Migration 0050's, for the monthly cap.
      'fee_credit_one_cap_a_month',
      'fee_credit_one_welcome',
      'fee_credit_payment_level',
      'fee_credit_pkey',
      'payment_fee_cap_due',
      'payment_fee_coach',
      'payment_fee_pkey',
    ],
  );
});

test('a signed buy link and a checkout the app asks for carry the same return address, buyer ref and email', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60 });
    await rateReading(db);
    const key = await startBooking(base, seed, { contact_email: 'same@example.com' });
    const booking = await bookingByKey(db, key);
    hostedRef(await tap(base, seed, key), relay);
    const charge = relay.charges[0];
    const purchase = {
      seller: seed.coach.handle,
      amountCents: 3500,
      bookingId: booking.id,
      checkoutToken: key,
      mode: 'dropin' as const,
      email: 'same@example.com',
      handle: seed.coach.handle,
      description: charge.description ?? '',
    };
    const link = new URL(connectBuyUrl(purchase));
    assert.equal(charge.returnUrl, link.searchParams.get('return'));
    assert.equal(charge.userId, link.searchParams.get('user'));
    assert.equal(charge.email, link.searchParams.get('email'));
    assert.equal(String(charge.amountCents), link.searchParams.get('amount'));
    assert.equal(charge.description, link.searchParams.get('desc'));
    assert.match(charge.returnUrl, /\/c\/[^/]+\/checkout\/[^/?]+\?paid=1$/);
  });
});

// ---- The monthly cap (SPEC.md §9.3) ----

/** A monthly cap of $79 with the lower fee from invites switched on only as
 * links (the stage production is in), and with it switched on. */
const CAPPED: Record<string, string | undefined> = { ...CREDIT, COACH_INVITE_LINKS: 'on', PLATFORM_FEE_CAP_CENTS: '7900' };
const CAPPED_CREDIT: Record<string, string | undefined> = { ...CREDIT, PLATFORM_FEE_CAP_CENTS: '7900' };

/** The coach's own checkouts, oldest first: what each asked for and what came off. */
async function coachCheckouts(db: DbClient, coachId: number): Promise<Array<{ fee_bps: number | null; use_cents: number; cap_off_cents: number }>> {
  const rows = await db.query<{ fee_bps: number | null; use_cents: number; cap_off_cents: number }>(
    'select fee_bps, use_cents, cap_off_cents from fee_checkout where coach_id = $1 order by id',
    [coachId],
  );
  return rows.rows;
}

test('the plan with a cap: the fee is held to what is left under it, and credit comes off what remains', () => {
  assert.equal(platformFeeBps(), 500, 'the examples below are worked at 5%');
  // $35.00 with $1.00 left under the cap: the cap takes 75 cents off.
  assert.deepEqual(planFeeCheckout(3500, 0, 100), { fullFeeCents: 175, feeBps: 286, feeCents: 100, useCents: 0, capOffCents: 75 });
  // With 60 cents of credit too: the fee aimed at is 40, and the 60 cents are used on top.
  assert.deepEqual(planFeeCheckout(3500, 60, 100), { fullFeeCents: 175, feeBps: 115, feeCents: 40, useCents: 60, capOffCents: 75 });
  // At the cap: 1 cent of fee stays and no credit is used.
  assert.deepEqual(planFeeCheckout(3500, 0, 0), { fullFeeCents: 175, feeBps: 3, feeCents: 1, useCents: 0, capOffCents: 174 });
  assert.deepEqual(planFeeCheckout(3500, 60, -500), { fullFeeCents: 175, feeBps: 3, feeCents: 1, useCents: 0, capOffCents: 174 });
  // Room under the cap for the whole fee: only credit lowers it, as with no cap.
  assert.deepEqual(planFeeCheckout(3500, 60, 175), planFeeCheckout(3500, 60));
  assert.deepEqual(planFeeCheckout(3500, 60, 100_000), planFeeCheckout(3500, 60));
  assert.equal(planFeeCheckout(3500, 0, 175), null, 'nothing comes off');
  assert.equal(planFeeCheckout(3500, 0, null), null);
  assert.equal(planFeeCheckout(3500, 0, 100.5), null, 'not a whole number of cents');
});

test('with a monthly cap, a checkout that stays under it goes to the signed buy link and the relay is asked nothing', async () => {
  await scene(CAPPED, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay);
    await rateReading(db);
    await feeThisMonth(db, seed.coach.id, 7000);
    // $70.00 so far and $1.75 more is $71.75: under $79.
    assertBuyLink(await tap(base, seed, await startBooking(base, seed)), 'under the cap');
    assert.equal(relay.charges.length, 0);
    assert.deepEqual(await coachCheckouts(db, seed.coach.id), []);
  });
});

test('a checkout that would pass the cap asks the relay for the fee left under it, and once the cap is reached 1 cent a payment', async () => {
  await scene(CAPPED, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { capacity: 6 });
    await rateReading(db);
    await feeThisMonth(db, seed.coach.id, 7800);
    assert.deepEqual(await monthCapStanding(db, seed.coach.id, new Date()), { capCents: 7900, countedCents: 7800 });

    hostedRef(await tap(base, seed, await startBooking(base, seed)), relay);
    assert.equal(relay.charges[0].feeBps, 286);
    assert.equal(relay.charges[0].feeCents, 100);
    assert.deepEqual(await coachCheckouts(db, seed.coach.id), [{ fee_bps: 286, use_cents: 0, cap_off_cents: 75 }]);
    assert.equal((await payHosted(base, relay, 'ns_pay_to_the_cap')).status, 200);
    const fee = await paymentFee(db, 'ns_pay_to_the_cap');
    assert.equal(fee?.fee_cents, 100);
    assert.equal((await db.query<{ cap: number }>("select month_cap_cents as cap from payment_fee where payment_ref = 'ns_pay_to_the_cap'")).rows[0].cap, 7900);
    assert.equal(await paymentFeeWasReduced(db, 'ns_pay_to_the_cap'), true, 'a refund of it names no rate');
    assert.deepEqual(await monthCapStanding(db, seed.coach.id, new Date()), { capCents: 7900, countedCents: 7900 });

    // At the cap: the next payment takes 1 cent.
    hostedRef(await tap(base, seed, await startBooking(base, seed)), relay);
    assert.equal(relay.charges[1].feeBps, 3);
    assert.equal(relay.charges[1].feeCents, 1);
    assert.deepEqual((await coachCheckouts(db, seed.coach.id))[1], { fee_bps: 3, use_cents: 0, cap_off_cents: 174 });
  });
});

test('a coach near the cap with fee credit: the cap comes off first and the credit is used on what is left; at the cap the credit is kept', async () => {
  await scene(CAPPED_CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { creditCents: 60, capacity: 6 });
    await rateReading(db);
    await feeThisMonth(db, seed.coach.id, 7800);
    hostedRef(await tap(base, seed, await startBooking(base, seed)), relay);
    assert.equal(relay.charges[0].feeBps, 115);
    assert.deepEqual(await coachCheckouts(db, seed.coach.id), [{ fee_bps: 115, use_cents: 60, cap_off_cents: 75 }]);
    assert.equal(await usable(db, seed.coach.id), 0);
    assert.equal((await payHosted(base, relay, 'ns_pay_cap_and_credit')).status, 200);
    // The credit used counts toward the cap as the fee it paid: $78 + 40 cents + 60 cents.
    assert.deepEqual(await monthCapStanding(db, seed.coach.id, new Date()), { capCents: 7900, countedCents: 7900 });

    // At the cap, credit is not spent on a payment the cap already lowers to 1 cent.
    await grantFeeCredit(db, seed.coach.id, 60);
    hostedRef(await tap(base, seed, await startBooking(base, seed)), relay);
    assert.deepEqual((await coachCheckouts(db, seed.coach.id))[1], { fee_bps: 3, use_cents: 0, cap_off_cents: 174 });
    assert.equal(await usable(db, seed.coach.id), 60);
  });
});

test('while invites do not lower fees, a cap still does, and only credit the cap or a person gave can be used', async () => {
  await scene(CAPPED, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { capacity: 6 });
    await rateReading(db);
    await grantFeeCredit(db, seed.coach.id, 60, { source: 'invite', paymentRef: 'ns_pay_some_invited_coach', live: false });
    assert.equal(await usable(db, seed.coach.id), 60, 'all sources, as the screens read it');
    assert.equal(await availableFeeCredit(db, seed.coach.id, new Date(), { inviteSources: false }), 0);
    assertBuyLink(await tap(base, seed, await startBooking(base, seed)), 'invite credit waits for the switch');
    assert.equal(relay.charges.length, 0);

    await grantFeeCredit(db, seed.coach.id, 60, { source: 'cap' });
    assert.equal(await availableFeeCredit(db, seed.coach.id, new Date(), { inviteSources: false }), 60);
    hostedRef(await tap(base, seed, await startBooking(base, seed)), relay);
    assert.equal(relay.charges[0].feeBps, 329, 'the 60 cents the cap gave back come off');
  });
});

test('a checkout still open counts toward the cap: two parents in a row do not both get the room left under it', async () => {
  await scene(CAPPED, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { capacity: 6 });
    await rateReading(db);
    await feeThisMonth(db, seed.coach.id, 7800);
    hostedRef(await tap(base, seed, await startBooking(base, seed)), relay);
    hostedRef(await tap(base, seed, await startBooking(base, seed)), relay);
    assert.deepEqual(
      (await coachCheckouts(db, seed.coach.id)).map((k) => k.cap_off_cents),
      [75, 174],
      'the second sees the first holding $1.00 of the room',
    );
    // The Payments line counts payments only.
    assert.deepEqual(await monthCapStanding(db, seed.coach.id, new Date()), { capCents: 7900, countedCents: 7800 });
  });
});

test('without a cap, a coach with nothing to use goes to the signed buy link however much they were paid this month', async () => {
  await scene({ ...CAPPED, PLATFORM_FEE_CAP_CENTS: undefined }, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay);
    await rateReading(db);
    await feeThisMonth(db, seed.coach.id, 20_000, { capCents: null });
    assertBuyLink(await tap(base, seed, await startBooking(base, seed)), 'no cap');
    assert.equal(relay.charges.length, 0);
    assert.equal(await monthCapStanding(db, seed.coach.id, new Date()), null);
  });
});

test('Payments with a cap: the month so far, the cap in the fee line, and what the cap took off in the week', async () => {
  await scene(CAPPED, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay, { capacity: 6 });
    await rateReading(db);
    const cookie = await coachCookie(db, seed.coach.id);
    await feeThisMonth(db, seed.coach.id, 4210);
    let page = readable(await paymentsHtml(base, cookie));
    assert.match(page, /<p class="muted">Coachatron keeps 5% of each payment, never more than \$79 a month, plus the card company's processing fee from your account\.<\/p>/);
    assert.match(page, /<p class="muted fee-cap-line">Coachatron's fee this month: \$42\.10\. It never goes over \$79\.<\/p>/);

    await feeThisMonth(db, seed.coach.id, 3590);
    hostedRef(await tap(base, seed, await startBooking(base, seed)), relay);
    assert.equal((await payHosted(base, relay, 'ns_pay_week_capped')).status, 200);
    await intoThisWeek(db, seed);
    assert.equal((await summarizeMoney(db, seed.coach.id, new Date())).feeReducedThisWeekCents, 75);
    page = readable(await paymentsHtml(base, cookie));
    // $35.00 less 5% is $33.25, and the 75 cents the cap took off stayed with the coach.
    assert.match(page, /<p class="money-figure">\$34\.00<\/p>\n {10}<p class="muted">Includes \$0\.75 off Coachatron's fee\.<\/p>/);
    assert.match(page, /Coachatron keeps up to 5% of each payment, never more than \$79 a month,/);
    assert.match(
      page,
      /<p class="muted fee-cap-line">You reached \$79 this month\. Coachatron takes 1 cent a payment until next month\. If we ever take more, the difference comes off your next fees\.<\/p>/,
    );
    for (const line of page.match(/<p class="muted fee-cap-line">[^<]*<\/p>/g) ?? []) assert.doesNotMatch(line, NOT_SAID, line);
  });
});

test('Payments without a cap has no month line and names no cap', async () => {
  await scene(CREDIT, async ({ relay, db, base }) => {
    const seed = await payableCoach(db, relay);
    const page = readable(await paymentsHtml(base, await coachCookie(db, seed.coach.id)));
    assert.doesNotMatch(page, /fee-cap-line|never more than/);
    assert.match(page, /Coachatron keeps 5% of each payment, plus the card company's processing fee from your account\./);
  });
});
