import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { inTransaction, type DbClient } from '../db/client.js';
import { appEnv, coachInviteStage, platformFeeBps, platformFeeCapCents } from '../config.js';
import { postAlert } from '../lib/alerts.js';
import { buyerRef, checkoutReturnUrl, storeBaseUrl, type CheckoutPurchase } from '../relay/buy-link.js';
import { CHECKOUT_TIMEOUT_MS, createSellerCheckout, SellerError, type SellerCheckout } from '../relay/seller.js';
import { giveInviteCredit } from './inviteCredit.js';
import { FEE_CHECKOUT_COACH_LIMITS, FEE_CHECKOUT_LIMITS, feeCheckoutCoachKey, takeRequest } from './requestLimits.js';
import { zonedParts, zonedTimeToUtc } from './scheduling.js';

/** A lower Coachatron fee at checkout (SPEC.md §9.6).
 *
 * A coach can hold fee credit (`fee_credit`). When a parent pays a coach who
 * has some to use, the app reserves part of it (`fee_checkout`), asks the
 * relay's authenticated charge route for that checkout with a lower
 * application fee, and sends the parent to the relay's page for it. In any
 * doubt the parent pays through the signed buy link at the standard fee, as
 * every parent did before, so paying is never held up by this.
 *
 * The same checkout keeps a coach's month at or under the monthly cap
 * (PLATFORM_FEE_CAP_CENTS): once a payment would take the month past it,
 * the fee is lowered to what is left under it. Every way that gives up
 * sends the parent to the signed buy link at the standard fee, so a week
 * after each month ends, whatever the month took above the cap becomes fee
 * credit (settleMonthlyCaps).
 *
 * Nothing here is money. Fee credit only lowers the fee Coachatron takes
 * from a payment made to the coach's own payment account: it is never paid
 * out, moved or held for anyone, and at least 1 cent of fee stays on every
 * payment. */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** How long a reservation nobody paid keeps counting. The payment provider
 * keeps a hosted checkout open for 24 hours, and the relay can take a few
 * hours more to deliver its paid event. */
export const FEE_HOLD_MS = 30 * HOUR_MS;
/** How long a checkout the parent was sent to is offered again on a second
 * tap: less than the 24 hours the hosted page stays open. */
export const FEE_REUSE_MS = 23 * HOUR_MS;
/** A rate reading confirms the relay's default fee for this long. */
export const RATE_READING_MAX_AGE_MS = 30 * DAY_MS;
/** While the newest reading disagrees, a new one is taken at most this often. */
export const RATE_READING_RETRY_MS = DAY_MS;
/** A rate reading is a checkout of at least this much. Fees are rounded
 * down to whole cents, so a smaller amount says too little about the rate. */
export const RATE_READING_MIN_CENTS = 2000;
/** Checkouts the app asks the relay for, for one booking, whatever became
 * of them. Past it the parent pays through the signed buy link. */
export const FEE_CHECKOUTS_PER_BOOKING = 3;
/** How long a checkout waits for any one lock while it reserves: for
 * another checkout of the same coach to finish reserving, or for a row its
 * insert names. Past it, it gives up and the signed buy link is used. A paid
 * event waits no longer than this for a lock, or for any one statement,
 * while its fee record is written with what it settles (writePaymentFee). */
const RESERVE_WAIT_MS = 3000;
/** How long one checkout may keep a parent waiting in all, from the tap on,
 * for the locks it takes while it reserves and for the relay's answer. They
 * share it, so together they are never longer than the relay call alone
 * may be. A statement outside the reservation that is slow, or a wait for a
 * free database connection, is not cut short by it. */
export const FEE_CHECKOUT_WAIT_MS = CHECKOUT_TIMEOUT_MS;
/** The relay is not asked with less than this left of that wait. A call
 * given so little would mostly run out and leave cents reserved for a
 * checkout nobody was sent to. */
export const RELAY_CALL_MIN_MS = 1500;

/** What is left of a wait, in milliseconds: 0 or less once it is over. */
export type TimeLeft = () => number;

/** Whether this much of the parent's wait is enough to ask the relay in. */
function enoughToAsk(leftMs: number): boolean {
  return leftMs >= RELAY_CALL_MIN_MS;
}

/** A wait of `ms` that starts now. It counts the time that passes, whatever
 * the date is, so it is apart from the `now` the functions here are given. */
export function waitOf(ms: number): TimeLeft {
  const started = performance.now();
  return () => ms - (performance.now() - started);
}

/** The fee at the standard rate (platformFeeBps), rounded down, as the
 * relay works it out. */
export function standardFeeCents(amountCents: number): number {
  return Math.floor((amountCents * platformFeeBps()) / 10000);
}

// ---- What a coach can use ----

/** Whether this deployment is production, where test and live money are
 * kept apart. */
function inProduction(): boolean {
  return appEnv() === 'production';
}

/**
 * What a coach can use right now, in whole cents. Worked out each time from
 * the rows and never stored:
 *
 * - credit that can be used by now, leaving out a row whose payment is
 *   refunded (it counts again if that refund turns out to have failed), and,
 *   in production, an `invite` row that did not come from live money;
 * - less what checkouts have reserved (`held`, until `held_until`, whether
 *   test or live) or spent (`spent`, unless that payment is refunded).
 *
 * A refund that is asked for, on its way or failed changes nothing: only a
 * refund that went through does, for as long as it stands. Never below 0.
 *
 * With `inviteSources` false only `cap` and `adjust` rows count: while the
 * lower fee from invites is not switched on (COACH_INVITE_LINKS is not
 * "credit"), what a month took above the cap still comes off.
 */
export async function availableFeeCredit(
  db: DbClient,
  coachId: number,
  now: Date,
  opts: { inviteSources?: boolean } = {},
): Promise<number> {
  const result = await db.query<{ cents: number }>(
    `select greatest(
       coalesce((
         select sum(c.amount_cents) from fee_credit c
         where c.coach_id = $1 and c.usable_at <= $2
           and (c.payment_ref is null
                or not exists (select 1 from refund r where r.payment_ref = c.payment_ref and r.status = 'refunded'))
           and (not $3::boolean or c.source <> 'invite' or c.live is true)
           and ($4::boolean or c.source in ('cap', 'adjust'))
       ), 0)
       - coalesce((
         select sum(k.use_cents) from fee_checkout k
         where k.coach_id = $1
           and ((k.status = 'held' and k.held_until > $2)
             or (k.status = 'spent'
                 and not exists (select 1 from refund r where r.payment_ref = k.payment_ref and r.status = 'refunded')))
       ), 0),
       0)::int as cents`,
    [coachId, now.toISOString(), inProduction(), opts.inviteSources !== false],
  );
  return Number(result.rows[0]?.cents ?? 0);
}

// ---- The monthly cap ----

/** A calendar month in a time zone: its first moment, the first moment of
 * the next, and its name (YYYY-MM). */
export interface CalendarMonth {
  from: Date;
  until: Date;
  period: string;
}

/** The calendar month `at` falls in, as the calendar reads in `tz`. Each
 * edge is that zone's own midnight, so a month with a clock change in it is
 * still whole. */
export function calendarMonth(at: Date, tz: string): CalendarMonth {
  const { year, month } = zonedParts(at, tz);
  const next = month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };
  return {
    from: zonedTimeToUtc(year, month, 1, 0, 0, tz, 'earlier'),
    until: zonedTimeToUtc(next.year, next.month, 1, 0, 0, tz, 'earlier'),
    period: `${year}-${String(month).padStart(2, '0')}`,
  };
}

/**
 * What counts toward a coach's monthly cap in `month`, in cents: for each
 * payment recorded while a cap was in force (`month_cap_cents`) and paid in
 * the month, the fee Coachatron took plus the fee credit used on it, so
 * credit lowers what a coach at the cap pays too. A refunded payment does
 * not count, and in production a test one does not. A fee nobody could
 * name counts at the standard rate.
 *
 * With `held`, checkouts still reserved count as well, at the fee they ask
 * for plus the credit they use: two checkouts at once cannot both use the
 * room left under the cap.
 */
async function countedTowardCap(db: DbClient, coachId: number, month: CalendarMonth, now: Date, held: boolean): Promise<number> {
  const result = await db.query<{ cents: number }>(
    `select (
       coalesce((
         select sum(coalesce(f.fee_cents, (f.amount_cents * $5::int) / 10000) + coalesce(k.use_cents, 0))
         from payment_fee f
         left join fee_checkout k on k.id = f.fee_checkout_id and k.status = 'spent'
         where f.coach_id = $1 and f.paid_at >= $2 and f.paid_at < $3 and f.month_cap_cents is not null
           and not exists (select 1 from refund r where r.payment_ref = f.payment_ref and r.status = 'refunded')
           and (not $6::boolean or f.live)
       ), 0)
       + case when $7::boolean then coalesce((
         select sum(k.full_fee_cents - k.cap_off_cents) from fee_checkout k
         where k.coach_id = $1 and k.status = 'held' and k.held_until > $4
           and k.created_at >= $2 and k.created_at < $3
           and (not $6::boolean or k.live)
       ), 0) else 0 end
     )::int as cents`,
    [coachId, month.from.toISOString(), month.until.toISOString(), now.toISOString(), platformFeeBps(), inProduction(), held],
  );
  return Number(result.rows[0]?.cents ?? 0);
}

async function coachTz(db: DbClient, coachId: number): Promise<string | null> {
  const result = await db.query<{ tz: string }>('select tz from coach where id = $1', [coachId]);
  return result.rows[0]?.tz ?? null;
}

/** How much more Coachatron may take from this coach this month before the
 * cap, in cents (0 or less once it is reached), counting checkouts still
 * reserved. Null when no cap is set. */
async function capLeftCents(db: DbClient, coachId: number, now: Date): Promise<number | null> {
  const cap = platformFeeCapCents();
  if (cap === null) return null;
  const tz = await coachTz(db, coachId);
  if (!tz) return null;
  return cap - (await countedTowardCap(db, coachId, calendarMonth(now, tz), now, true));
}

/** The cap and what counts toward it so far this month, for the Payments
 * screen: payments only, not checkouts still open. Null when no cap is set. */
export async function monthCapStanding(db: DbClient, coachId: number, now: Date): Promise<{ capCents: number; countedCents: number } | null> {
  const cap = platformFeeCapCents();
  if (cap === null) return null;
  const tz = await coachTz(db, coachId);
  if (!tz) return null;
  return { capCents: cap, countedCents: await countedTowardCap(db, coachId, calendarMonth(now, tz), now, false) };
}

/** Whether a checkout has anything to lower its fee with: fee credit to
 * use, or a cap it would pass. */
function somethingComesOff(amountCents: number, availableCents: number, capLeft: number | null): boolean {
  return availableCents > 0 || (capLeft !== null && capLeft < standardFeeCents(amountCents));
}

// ---- The plan for one checkout ----

export interface FeePlan {
  /** The fee at the standard rate. */
  fullFeeCents: number;
  /** The fee to ask the relay for, in basis points. Never 0. */
  feeBps: number;
  /** The fee the relay takes at that rate. Never below 1 cent. */
  feeCents: number;
  /** How much of the coach's fee credit the checkout uses. */
  useCents: number;
  /** How much the monthly cap takes off, apart from fee credit. */
  capOffCents: number;
}

/**
 * How much less a checkout of `amountCents` takes when the coach can use
 * `availableCents`, in whole cents. The relay takes a rate, not an amount,
 * and rounds the fee down, so the rate asked for is the lowest one whose fee
 * is still at least the fee aimed at: the checkout never uses more than the
 * coach has, and at least 1 cent of fee always stays.
 *
 * With `capLeftCents` (what the coach's month may still take before the
 * monthly cap; null when no cap is set) the fee is first held to that, and
 * credit comes off what is left. The cap's part (`capOffCents`) is kept
 * apart from the credit used, and credit is never used for what the cap
 * already took off.
 *
 * Null when nothing would come off. Above $100 one basis point is more than
 * a cent, so a small credit cannot lower some amounts.
 *
 * $35.00 with 60 cents to use: the standard fee is 175, the fee aimed at
 * 115, the rate 329 basis points, the fee 115, and 60 cents are used. With
 * 100 cents left under the cap as well: the fee is held to 100, the fee
 * aimed at is 40, the rate 115 basis points, the fee 40, 60 cents are used
 * and the cap takes 75 off.
 */
export function planFeeCheckout(amountCents: number, availableCents: number, capLeftCents: number | null = null): FeePlan | null {
  if (!Number.isInteger(amountCents) || amountCents <= 0) return null;
  if (!Number.isInteger(availableCents) || availableCents < 0) return null;
  if (capLeftCents !== null && !Number.isInteger(capLeftCents)) return null;
  const full = standardFeeCents(amountCents);
  const capped = capLeftCents === null ? full : Math.min(full, Math.max(capLeftCents, 0));
  const use = Math.min(availableCents, capped);
  const target = Math.max(capped - use, 1);
  if (target >= full) return null;
  const bps = Math.ceil((target * 10000) / amountCents);
  const fee = Math.floor((amountCents * bps) / 10000);
  // The relay rounds the fee down from a whole rate, so the fee can be a
  // little above the one aimed at: what credit pays shrinks by that, and
  // never grows.
  const useCents = Math.max(0, Math.min(use, capped - fee));
  const capOffCents = full - fee - useCents;
  if (useCents + capOffCents <= 0) return null;
  return { fullFeeCents: full, feeBps: bps, feeCents: fee, useCents, capOffCents };
}

// ---- The checkout ----

/** A relay ref for a hosted checkout: the only text that goes into the
 * address a parent is sent to. The relay's refs are 31 characters in all.
 * Text with more than 64 after the prefix is not taken for one, and is
 * neither stored nor put into an address. */
function isCheckoutRef(value: string | null): value is string {
  return value !== null && /^ns_chk_[a-z0-9]{8,64}$/.test(value);
}

function isOrderRef(value: string | null): value is string {
  return value !== null && /^ns_ord_[a-z0-9]{8,64}$/.test(value);
}

/** The relay's own page for a checkout it made. The address is built here
 * from the ref; the one the relay answers with is never used. */
function hostedCheckoutUrl(checkoutRef: string): string {
  return `${storeBaseUrl()}/pay/${checkoutRef}`;
}

/** The transaction lock that lets one checkout at a time read what a coach
 * can use and reserve from it: this number with the coach's id. Any fixed
 * number works; it only has to be the same everywhere, and differ from the
 * other two-number locks (INVITE_LOCK_CLASS in invites.ts). */
const FEE_CREDIT_LOCK_CLASS = 7_316_046;

/** Call inside a transaction: waits for any other checkout of the same
 * coach that is reserving, and holds until the transaction ends. */
export async function lockCoachFeeCredit(tx: DbClient, coachId: number): Promise<void> {
  await tx.query('select pg_advisory_xact_lock($1::int, $2::int)', [FEE_CREDIT_LOCK_CLASS, coachId]);
}

/** Call inside a transaction: sets two limits for the statements after it,
 * until the transaction ends. A statement waits for any one lock no longer
 * than RESERVE_WAIT_MS, or than what is left of the parent's wait when that
 * is less (lock_timeout). One statement can wait for more than one lock,
 * each for up to that long, so the statement as a whole is also cut off at
 * what is left of the wait (statement_timeout). Past either the statement
 * fails. Neither is ever 0, which Postgres reads as no limit, nor more than
 * FEE_CHECKOUT_WAIT_MS, whatever wait the caller counts. */
async function limitLockWait(tx: DbClient, left: TimeLeft): Promise<void> {
  const all = Math.max(1, Math.min(FEE_CHECKOUT_WAIT_MS, Math.floor(left())));
  const oneLock = Math.min(RESERVE_WAIT_MS, all);
  await tx.query("select set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)", [`${oneLock}ms`, `${all}ms`]);
}

type RateStanding =
  /** The newest reading is recent and is the standard rate. */
  | 'confirmed'
  /** There is no reading, or the newest is too old: the next checkout large enough is one. */
  | 'unread'
  /** The newest reading is not the standard rate, and is too recent to take another. */
  | 'paused'
  /** It is not the standard rate, and old enough to take another. */
  | 'retry';

/** What the newest rate reading says. A reading is a checkout asked for
 * without a fee, of RATE_READING_MIN_CENTS or more, that the relay answered:
 * its fee is the fee the relay takes by default. Any coach's reading counts
 * for every coach, since the rate is one number for the environment. Only
 * readings taken at the rate in force now count (fee_checkout.rate_bps):
 * one taken before the rate changed says nothing about the new one. */
async function rateStanding(db: DbClient, now: Date): Promise<RateStanding> {
  const result = await db.query<{ amount_cents: number; fee_cents: number | null; answered_at: string | Date }>(
    `select amount_cents, fee_cents, answered_at from fee_checkout
     where fee_bps is null and amount_cents >= $1 and answered_at is not null and rate_bps = $2
     order by answered_at desc, id desc limit 1`,
    [RATE_READING_MIN_CENTS, platformFeeBps()],
  );
  const newest = result.rows[0];
  if (!newest) return 'unread';
  const age = now.getTime() - new Date(newest.answered_at).getTime();
  if (age > RATE_READING_MAX_AGE_MS) return 'unread';
  if (newest.fee_cents === standardFeeCents(newest.amount_cents)) return 'confirmed';
  return age > RATE_READING_RETRY_MS ? 'retry' : 'paused';
}

/** Whether fee reductions are paused: the newest rate reading is not the
 * standard rate, so no checkout takes a lower fee until a reading agrees
 * again. The invite block on Payments says so. */
export async function feeReductionsPaused(db: DbClient, now: Date): Promise<boolean> {
  const standing = await rateStanding(db, now);
  return standing === 'paused' || standing === 'retry';
}

/** One purchase to try a checkout of the app's own for. */
export interface FeeCheckoutRequest extends CheckoutPurchase {
  /** The coach being paid. */
  coachId: number;
  /** The visitor's address, for the per-address limits (clientKey). */
  clientKey: string;
}

interface Reserved {
  id: number;
  idemKey: string;
  /** Null for a rate reading, which reserves nothing. */
  plan: FeePlan | null;
}

/** Reads what the coach can use and what is left under the monthly cap,
 * and reserves from them, one checkout at a time for the coach. Null when
 * the booking has had its checkouts, nothing would come off, or the wait
 * for the coach's lock left too little of the parent's wait (`left`) for
 * the relay to answer in. */
async function reserve(
  db: DbClient,
  args: FeeCheckoutRequest,
  row: { buyerRef: string; live: boolean; reading: boolean },
  now: Date,
  left: TimeLeft,
): Promise<Reserved | null> {
  return inTransaction(db, async (tx) => {
    // A checkout never waits long behind another one: past the limit the
    // statement fails, and the parent pays through the signed buy link.
    await limitLockWait(tx, left);
    await lockCoachFeeCredit(tx, args.coachId);
    // That wait was part of the parent's. With too little left for the
    // relay's answer, nothing is reserved.
    if (!enoughToAsk(left())) return null;
    const made = await tx.query<{ n: number }>('select count(*)::int as n from fee_checkout where booking_id = $1', [args.bookingId]);
    if (Number(made.rows[0]?.n ?? 0) >= FEE_CHECKOUTS_PER_BOOKING) return null;
    const available = await availableFeeCredit(tx, args.coachId, now, { inviteSources: coachInviteStage() === 'credit' });
    const capLeft = await capLeftCents(tx, args.coachId, now);
    if (!somethingComesOff(args.amountCents, available, capLeft)) return null;
    const plan = row.reading ? null : planFeeCheckout(args.amountCents, available, capLeft);
    if (!row.reading && !plan) return null;
    const idemKey = randomBytes(16).toString('hex');
    // The insert takes locks of its own, on the rows of the coach and the
    // booking it names. It can wait for more than one of them, and for one
    // row twice when another transaction is ahead of it in line, each time
    // up to the limit for one lock. So the limits are set again from what
    // is left by now: the insert as a whole is cut off at that, however
    // many locks it waits for.
    await limitLockWait(tx, left);
    const inserted = await tx.query<{ id: number }>(
      `insert into fee_checkout
         (coach_id, booking_id, buyer_ref, amount_cents, full_fee_cents, fee_bps, use_cents, status, idem_key, live, held_until, created_at, rate_bps,
          cap_off_cents)
       values ($1, $2, $3, $4, $5, $6, $7, 'held', $8, $9, $10, $11, $12, $13)
       returning id`,
      [
        args.coachId,
        args.bookingId,
        row.buyerRef,
        args.amountCents,
        standardFeeCents(args.amountCents),
        plan?.feeBps ?? null,
        plan?.useCents ?? 0,
        idemKey,
        row.live,
        new Date(now.getTime() + FEE_HOLD_MS).toISOString(),
        now.toISOString(),
        platformFeeBps(),
        plan?.capOffCents ?? 0,
      ],
    );
    return { id: inserted.rows[0].id, idemKey, plan };
  });
}

/** A relay code as it may be logged and sent in an alert: only text shaped
 * as the relay writes its codes, in capital letters, digits and
 * underscores, starting with a letter, and not long (INVALID_REQUEST,
 * FEE_EXCEEDS_CEILING). Anything else is not a code, and none of it is
 * passed on. That leaves out text with a lower-case letter in it or a
 * digit first, such as a link's token, a handle or a phone number. A word
 * written in capitals still has the shape of a code. */
function plainCode(code: string): string {
  return /^[A-Z][A-Z0-9_]{1,59}$/.test(code) ? code : '';
}

/** Whether a failed call ran out of time (AbortSignal.timeout). */
function timedOut(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === 'TimeoutError';
}

/** No checkout exists for this row and none can: its reservation ends at
 * once, not at `held_until`. */
async function endReservation(db: DbClient, rowId: number): Promise<void> {
  await db.query("update fee_checkout set status = 'void' where id = $1 and status = 'held'", [rowId]);
}

/** The relay made no checkout for this row, or did not say. A 400 or 422
 * means none exists, so the reservation ends at once. After anything else
 * (no answer in time, a network error, any other status, an answer that is
 * not JSON) a checkout may exist, so the row stays reserved until
 * `held_until`; it is never offered to a parent. Every case but a slow
 * relay raises the alert: with the status and the relay's code when it
 * refused, and with nothing when it could not be reached or its answer
 * could not be read.
 *
 * For a call that failed without a refusal, the log line names the kind of
 * error and nothing else: TimeoutError, TypeError when the relay could not
 * be reached, SyntaxError when its answer was not JSON. The error's message
 * is not logged, because a JSON error's message quotes the answer it could
 * not read. */
async function checkoutNotMade(db: DbClient, rowId: number, err: unknown): Promise<void> {
  if (!(err instanceof SellerError)) {
    console.error(`fee-checkout: the relay did not answer for checkout row ${rowId}: ${err instanceof Error ? err.name : 'error'}`);
    if (!timedOut(err)) postAlert('fee_checkout_refused');
    return;
  }
  const code = plainCode(err.code);
  console.error(`fee-checkout: the relay refused checkout row ${rowId}: ${err.status} ${code}`);
  postAlert('fee_checkout_refused', { status: err.status, code });
  if (err.status === 400 || err.status === 422) await endReservation(db, rowId);
}

/** Keeps the relay's answer on the row and says whether the parent may be
 * sent to the checkout: its ref has the right shape, it charges the amount
 * asked for, in the mode of the coach's payment account, and (when a fee
 * was asked for) takes exactly that fee. The refs are kept whatever the
 * outcome, so a payment made through the checkout can still be matched. */
async function keepAnswer(
  db: DbClient,
  reserved: Reserved,
  answer: SellerCheckout,
  asked: { amountCents: number; live: boolean },
  now: Date,
): Promise<string | null> {
  const failed: string[] = [];
  if (!isCheckoutRef(answer.checkoutRef)) failed.push('ref');
  if (answer.amountCents !== asked.amountCents) failed.push('amount');
  if (answer.mode !== (asked.live ? 'live' : 'test')) failed.push('mode');
  // A reading takes whatever fee the relay answers. That fee is the reading.
  const expectedFeeCents = reserved.plan ? reserved.plan.feeCents : standardFeeCents(asked.amountCents);
  if (reserved.plan && answer.feeCents !== expectedFeeCents) failed.push('fee');
  await db.query(
    `update fee_checkout
     set checkout_ref = coalesce(checkout_ref, $2), order_ref = coalesce(order_ref, $3), fee_cents = $4, answered_at = $5, checked = $6
     where id = $1`,
    [
      reserved.id,
      isCheckoutRef(answer.checkoutRef) ? answer.checkoutRef : null,
      isOrderRef(answer.orderRef) ? answer.orderRef : null,
      answer.feeCents,
      now.toISOString(),
      failed.length === 0,
    ],
  );
  if (answer.feeCents !== expectedFeeCents) {
    // Only the two fees and the amount: nothing about the coach or the parent.
    postAlert('fee_rate_mismatch', {
      expected_cents: expectedFeeCents,
      answered_cents: answer.feeCents ?? 'none',
      amount_cents: asked.amountCents,
    });
  }
  if (failed.length > 0 || !isCheckoutRef(answer.checkoutRef)) {
    console.error(`fee-checkout: the relay's answer for checkout row ${reserved.id} did not pass its check (${failed.join(', ')})`);
    // A fee that differs has raised its own alert above. Anything else the
    // app could not use is raised as a checkout that was not given.
    if (failed.some((check) => check !== 'fee')) postAlert('fee_checkout_refused');
    return null;
  }
  return hostedCheckoutUrl(answer.checkoutRef);
}

async function tryFeeCheckout(db: DbClient, args: FeeCheckoutRequest, now: Date, left: TimeLeft): Promise<string | null> {
  // 1. Only while the lower fee is switched on or a monthly cap is set,
  // and only for a coach whose payment account the relay has reported as a
  // test or a live one. The call below names that mode, so it only repeats
  // what the relay chooses by itself, as it does for a signed buy link. A
  // mode nobody has reported is never guessed: naming the wrong one would
  // ask the relay for a checkout in a mode the coach's other payments are
  // not in. In production the account must be a live one.
  if (coachInviteStage() !== 'credit' && platformFeeCapCents() === null) return null;
  const account = await db.query<{ test_mode: boolean | null }>('select test_mode from coach_payments where coach_id = $1', [args.coachId]);
  const testMode = account.rows[0]?.test_mode ?? null;
  if (testMode === null) return null;
  const live = testMode === false;
  if (inProduction() && !live) return null;

  // 2. A second tap on the same purchase goes back to the checkout the
  // first one was sent to. The buyer ref names the booking, the way to pay,
  // the item and the amount, so another way to pay never reuses it.
  const purchase = buyerRef(args.bookingId, args.mode, args.itemId, args.amountCents);
  const again = await db.query<{ checkout_ref: string }>(
    `select checkout_ref from fee_checkout
     where booking_id = $1 and buyer_ref = $2 and live = $3 and status = 'held' and checked
       and checkout_ref is not null and answered_at > $4
     order by id desc limit 1`,
    [args.bookingId, purchase, live, new Date(now.getTime() - FEE_REUSE_MS).toISOString()],
  );
  if (again.rows[0]) return hostedCheckoutUrl(again.rows[0].checkout_ref);

  // 3. Only a checkout that something would lower leaves the signed buy
  // link: fee credit the coach can use (an invite's only while the lower fee
  // is switched on), or a monthly cap the payment would pass.
  const available = await availableFeeCredit(db, args.coachId, now, { inviteSources: coachInviteStage() === 'credit' });
  const capLeft = await capLeftCents(db, args.coachId, now);
  if (!somethingComesOff(args.amountCents, available, capLeft)) return null;

  // 4. The rate guard. A lower fee is worked out from the standard rate, so
  // it is asked for only while a recent reading shows the relay still takes
  // that rate by default. Without one, a checkout large enough is sent
  // without a fee and becomes the reading. While the newest reading
  // disagrees nothing is reduced, and one checkout a day is a new reading.
  const standing = await rateStanding(db, now);
  if (standing === 'paused') return null;
  const reading = standing !== 'confirmed';
  if (reading && args.amountCents < RATE_READING_MIN_CENTS) return null;

  // 5. Nothing would come off this amount: nothing is reserved or asked.
  if (!reading && !planFeeCheckout(args.amountCents, available, capLeft)) return null;

  // 6. Reserve, then ask the relay once, outside any transaction. The
  // parent has been waiting since the tap, and the waits for locks while
  // reserving and the relay call share what is left of it (`left`): the
  // relay is given that and no more, and is not asked at all with too
  // little left.
  if (!enoughToAsk(left())) return null;
  // A new checkout is counted for the visitor's address: for this coach
  // first, then against the address's own limits, which a tap refused by
  // the first rule does not use up. Past either, the signed buy link at
  // the standard fee, and the coach's fee credit stays for later payments.
  if (!(await takeRequest(db, FEE_CHECKOUT_COACH_LIMITS, feeCheckoutCoachKey(args.coachId, args.clientKey), now))) return null;
  if (!(await takeRequest(db, FEE_CHECKOUT_LIMITS, args.clientKey, now))) return null;
  const reserved = await reserve(db, args, { buyerRef: purchase, live, reading }, now, left);
  if (!reserved) return null;
  const callMs = Math.min(CHECKOUT_TIMEOUT_MS, Math.floor(left()));
  if (!enoughToAsk(callMs)) {
    // Reserving took too long. The relay was never asked for this row.
    console.error(`fee-checkout: too little time was left to ask the relay for checkout row ${reserved.id}`);
    await endReservation(db, reserved.id);
    return null;
  }
  let answer: SellerCheckout;
  try {
    answer = await createSellerCheckout(args.seller, {
      userId: purchase,
      email: args.email,
      returnUrl: checkoutReturnUrl(args.handle, args.checkoutToken),
      idempotencyKey: reserved.idemKey,
      amountCents: args.amountCents,
      description: args.description,
      ...(reserved.plan ? { feeBps: reserved.plan.feeBps } : {}),
      live,
      timeoutMs: callMs,
    });
  } catch (err) {
    // 9. No checkout to send the parent to.
    await checkoutNotMade(db, reserved.id, err);
    return null;
  }

  // 7 and 8. Check the answer, then send the parent to the relay's page.
  return keepAnswer(db, reserved, answer, { amountCents: args.amountCents, live }, now);
}

/**
 * Where to send a parent to pay for this purchase when the coach's fee
 * credit lowers the fee: the relay's page for a checkout the app asked for.
 * Null means "use the signed buy link", which is the answer in every case of
 * doubt: the lower fee is off and no cap is set, nothing would come off,
 * the mode of the coach's payment account is not known, the rate is
 * unconfirmed, the visitor's address has started as many checkouts as it
 * may, the relay refused or was slow, or its answer did not check out. It
 * never throws, so it cannot keep a parent from paying. What the buy link
 * takes above the monthly cap comes back with the month's settling
 * (settleMonthlyCaps).
 *
 * `left` is what remains of the parent's wait: FEE_CHECKOUT_WAIT_MS from
 * this call on, unless the caller counts it. The waits for the locks the
 * reservation takes (the coach's, behind another checkout, and the rows its
 * insert names) and the relay call are inside it. A database that is slow
 * for another reason, or has no free connection, is not cut short by it.
 */
export async function feeCreditCheckoutUrl(
  db: DbClient,
  args: FeeCheckoutRequest,
  now: Date,
  left: TimeLeft = waitOf(FEE_CHECKOUT_WAIT_MS),
): Promise<string | null> {
  try {
    return await tryFeeCheckout(db, args, now, left);
  } catch (err) {
    console.error('fee-checkout: not made, the signed buy link is used:', err instanceof Error ? err.message : err);
    return null;
  }
}

// ---- The fee a payment took ----

/** What a paid event says about a payment, for its fee record. */
export interface PaidFeeFacts {
  /** The coach who was paid. */
  coachId: number;
  paymentRef: string;
  /** What was paid. Null when the event named no amount. */
  amountCents: number | null;
  /** The booking the payment names; each child's booking when it is read
   * back from the bookings a payment bought. */
  bookingIds: number[];
  /** The event's refs.checkoutId and refs.orderId. */
  checkoutRef: string | null;
  orderRef: string | null;
  /** The event's mode is live. */
  live: boolean;
  /** The event carried refs.paymentId. */
  fromPaymentId: boolean;
  paidAt: Date;
}

interface MatchedCheckout {
  id: number;
  amount_cents: number;
  fee_cents: number | null;
}

/** The checkout the app asked for that this payment was made through: by
 * its checkout ref, else by its order ref, and only the same coach's. */
async function matchCheckout(db: DbClient, facts: PaidFeeFacts): Promise<MatchedCheckout | null> {
  for (const [column, ref] of [
    ['checkout_ref', facts.checkoutRef],
    ['order_ref', facts.orderRef],
  ] as const) {
    if (!ref) continue;
    const found = await db.query<MatchedCheckout>(
      `select id, amount_cents, fee_cents from fee_checkout where coach_id = $1 and ${column} = $2 order by id limit 1`,
      [facts.coachId, ref],
    );
    if (found.rows[0]) return found.rows[0];
  }
  return null;
}

interface FeeRecord {
  amountCents: number;
  feeCents: number | null;
  source: 'checkout' | 'rate' | 'unknown';
  feeCheckoutId: number | null;
}

/** Added to the statement below so it answers whether it inserted the row.
 * A row it only updated (an unknown fee filled in) carries the id of the
 * transaction that changed it in `xmax`. A row it inserted carries none. */
const WROTE_NEW_ROW_SQL = '\n     returning (xmax = 0) as inserted';

/** One row per payment: a second event for the same payment changes
 * nothing, except that a fee saved as unknown is filled in once an event
 * says which checkout was paid. With `saysIfNew` it answers whether this
 * call inserted the payment's row. */
async function insertPaymentFee(db: DbClient, facts: PaidFeeFacts, record: FeeRecord, now: Date, saysIfNew = false): Promise<boolean> {
  const written = await db.query<{ inserted: boolean }>(
    `insert into payment_fee
       (payment_ref, coach_id, amount_cents, fee_cents, fee_source, live, from_payment_id, fee_checkout_id, paid_at,
        credit_decided_at, recorded_at, month_cap_cents)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11)
     on conflict (payment_ref) do update set
       fee_cents = excluded.fee_cents, fee_source = excluded.fee_source, fee_checkout_id = excluded.fee_checkout_id
     where payment_fee.fee_source = 'unknown' and excluded.fee_source = 'checkout'${saysIfNew ? WROTE_NEW_ROW_SQL : ''}`,
    [
      facts.paymentRef,
      facts.coachId,
      record.amountCents,
      record.feeCents,
      record.source,
      facts.live,
      facts.fromPaymentId,
      record.feeCheckoutId,
      facts.paidAt.toISOString(),
      now.toISOString(),
      platformFeeCapCents(),
    ],
  );
  return written.rows[0]?.inserted === true;
}

/** Writes a payment's fee record, and settles whether the payment gives
 * fee credit to the coach who invited the coach who was paid
 * (giveInviteCredit). That is settled once, by the call that first writes
 * the payment's row and in the same transaction, so a fee record never
 * exists without it: `credit_decided_at` is when. A second event for the
 * payment, and the update that fills in an unknown fee, settle nothing.
 * While the lower fee is not switched on no payment gives any, and the row
 * is written as it was before there was anything to settle. */
async function writePaymentFee(db: DbClient, facts: PaidFeeFacts, record: FeeRecord, now: Date): Promise<void> {
  if (coachInviteStage() !== 'credit') {
    await insertPaymentFee(db, facts, record, now);
    return;
  }
  await inTransaction(db, async (tx) => {
    // The payment is waiting to book behind this, so nothing here waits
    // long for a lock. Past the limit the statement fails, neither row is
    // written, and the tick settles the payment later.
    await limitLockWait(tx, () => RESERVE_WAIT_MS);
    const isNew = await insertPaymentFee(tx, facts, record, now, true);
    if (isNew) await giveInviteCredit(tx, { ...facts, feeCents: record.feeCents, feeSource: record.source }, now);
  });
}

async function settle(db: DbClient, facts: PaidFeeFacts, now: Date): Promise<void> {
  const matched = await matchCheckout(db, facts);
  if (matched) {
    // Paid through a checkout the app asked for: its reservation is spent,
    // whatever state it was in (reserved, lapsed or void), and the fee is
    // the one the relay answered for it.
    await db.query(
      "update fee_checkout set status = 'spent', payment_ref = coalesce(payment_ref, $2), settled_at = coalesce(settled_at, $3) where id = $1",
      [matched.id, facts.paymentRef, now.toISOString()],
    );
    await writePaymentFee(
      db,
      facts,
      { amountCents: facts.amountCents ?? matched.amount_cents, feeCents: matched.fee_cents, source: 'checkout', feeCheckoutId: matched.id },
      now,
    );
    return;
  }
  // Nothing to record for a payment of no known amount.
  if (facts.amountCents === null) return;
  const atStandardRate: FeeRecord = {
    amountCents: facts.amountCents,
    feeCents: standardFeeCents(facts.amountCents),
    source: 'rate',
    feeCheckoutId: null,
  };
  if (!facts.checkoutRef && !facts.orderRef) {
    // The event does not say which checkout was paid. When the booking has
    // one with a lower fee that could be it, the fee is not guessed.
    const open = await db.query(
      `select 1 from fee_checkout
       where coach_id = $1 and booking_id = any($2::int[]) and fee_bps is not null and checkout_ref is not null and status <> 'spent'
       limit 1`,
      [facts.coachId, facts.bookingIds],
    );
    if (open.rows.length > 0) {
      await writePaymentFee(db, facts, { amountCents: facts.amountCents, feeCents: null, source: 'unknown', feeCheckoutId: null }, now);
      postAlert('fee_checkout_unmatched');
      return;
    }
  }
  // Paid through the signed buy link, which takes the standard rate. A
  // reservation made for the same booking is left to lapse.
  await writePaymentFee(db, facts, atStandardRate, now);
}

/**
 * Records the fee Coachatron took from a payment, once (`payment_fee`), and
 * marks the checkout it was made through as spent. Called for every paid
 * event, whether or not the lower fee is switched on.
 *
 * It never throws: the record is for Coachatron's books, and failing to
 * write it must not stop the payment from booking. A record that was not
 * written is written later by the tick (repairPaymentFees).
 */
export async function settlePaidFee(db: DbClient, facts: PaidFeeFacts, now: Date): Promise<void> {
  try {
    await settle(db, facts, now);
  } catch (err) {
    console.error('payment-fee: the fee was not recorded:', err instanceof Error ? err.message : err);
    postAlert('fee_settle_failed');
  }
}

/** The hosted checkout expired unpaid: a reservation still standing for it
 * ends now, not at `held_until`. A spent one is left alone. */
export async function voidExpiredCheckout(db: DbClient, checkoutRef: string): Promise<void> {
  await db.query("update fee_checkout set status = 'void' where checkout_ref = $1 and status = 'held'", [checkoutRef]);
}

/** Fee records are repaired for payments received this recently. */
const REPAIR_WINDOW_MS = 7 * DAY_MS;
/** Payments repaired in one tick. */
const REPAIR_BATCH = 20;

/**
 * The tick's repair: a payment whose paid event was handled by this code
 * (`payment_receipt.mode` is set) but has no fee record gets one, settled
 * exactly as its event would have settled it, from the refs kept with the
 * receipt. The coach and the amount come from the bookings the payment is
 * on, or from the payment kept for the coach when it booked nothing. A
 * payment of no known amount is settled only when its refs name one of the
 * coach's checkouts, whose amount it then takes, as its event would have.
 * A payment whose coach cannot be found, or that has neither an amount nor
 * such a checkout, is left alone and is not read again. Returns how many
 * were looked at.
 */
export async function repairPaymentFees(db: DbClient, now: Date): Promise<number> {
  const due = await db.query<{
    payment_ref: string;
    paid_at: string | Date;
    checkout_ref: string | null;
    order_ref: string | null;
    mode: string;
    from_payment_id: boolean | null;
    coach_id: number;
    amount_cents: number | null;
    booking_ids: number[] | null;
  }>(
    `select pr.payment_ref, pr.paid_at, pr.checkout_ref, pr.order_ref, pr.mode, pr.from_payment_id,
            coalesce(paid.coach_id, kept.coach_id) as coach_id,
            coalesce(paid.amount_cents, kept.amount_cents) as amount_cents,
            coalesce(paid.booking_ids, kept.booking_ids) as booking_ids
     from payment_receipt pr
     left join lateral (
       select min(st.coach_id) as coach_id, sum(b.gross_cents)::int as amount_cents, array_agg(b.id order by b.id) as booking_ids
       from booking b
       join session s on s.id = b.session_id
       join session_type st on st.id = s.session_type_id
       where b.charge_id = pr.payment_ref
     ) paid on true
     left join lateral (
       select pa.coach_id, pa.amount_cents, case when pa.booking_id is null then null else array[pa.booking_id] end as booking_ids
       from payment_attention pa
       where pa.payment_ref = pr.payment_ref and pa.coach_id is not null
       order by pa.id limit 1
     ) kept on true
     where pr.mode is not null and pr.recorded_at > $1
       and not exists (select 1 from payment_fee f where f.payment_ref = pr.payment_ref)
       and coalesce(paid.coach_id, kept.coach_id) is not null
       and (coalesce(paid.amount_cents, kept.amount_cents) is not null
            or exists (select 1 from fee_checkout k
                       where k.coach_id = coalesce(paid.coach_id, kept.coach_id)
                         and (k.checkout_ref = pr.checkout_ref or k.order_ref = pr.order_ref)))
     order by pr.recorded_at, pr.payment_ref
     limit ${REPAIR_BATCH}`,
    [new Date(now.getTime() - REPAIR_WINDOW_MS).toISOString()],
  );
  for (const row of due.rows) {
    await settlePaidFee(
      db,
      {
        coachId: row.coach_id,
        paymentRef: row.payment_ref,
        amountCents: row.amount_cents,
        bookingIds: row.booking_ids ?? [],
        checkoutRef: row.checkout_ref,
        orderRef: row.order_ref,
        live: row.mode === 'live',
        fromPaymentId: row.from_payment_id === true,
        paidAt: new Date(row.paid_at),
      },
      now,
    );
  }
  return due.rows.length;
}

// ---- Settling each month against the cap ----

/** How long after a month ends it is settled against the cap: by then the
 * refunds asked for in it have mostly gone through, and the relay has
 * delivered any paid event it was retrying. */
export const CAP_SETTLE_WAIT_MS = 7 * DAY_MS;
/** Payments looked at in one tick. */
const CAP_SETTLE_BATCH = 500;

/**
 * The tick's month-end step for the monthly cap. A week after a coach's
 * month ends (in the coach's time zone), whatever counted toward the cap in
 * it (countedTowardCap: payments, not checkouts) above the lowest cap in
 * force on any of its payments becomes one fee credit row, source `cap`,
 * usable at once, in test and live alike. That is what the signed buy link
 * took above the cap whenever the lower checkout gave up. It comes off the
 * coach's next fees and is never paid out.
 *
 * Each month is settled once (`fee_cap_month`), whether or not it went
 * over, and its payments are marked. A payment recorded after its month was
 * settled, or a refund that goes through after it, changes nothing. Returns
 * how many months were settled.
 */
export async function settleMonthlyCaps(db: DbClient, now: Date): Promise<number> {
  const due = await db.query<{ coach_id: number; tz: string; paid_at: string | Date }>(
    `select f.coach_id, c.tz, f.paid_at
     from payment_fee f
     join coach c on c.id = f.coach_id
     where f.month_cap_cents is not null and f.cap_settled_at is null and f.paid_at < $1
     order by f.paid_at, f.payment_ref
     limit ${CAP_SETTLE_BATCH}`,
    [new Date(now.getTime() - CAP_SETTLE_WAIT_MS).toISOString()],
  );
  const months = new Map<string, { coachId: number; month: CalendarMonth }>();
  for (const row of due.rows) {
    const month = calendarMonth(new Date(row.paid_at), row.tz);
    if (month.until.getTime() + CAP_SETTLE_WAIT_MS > now.getTime()) continue;
    months.set(`${row.coach_id} ${month.period}`, { coachId: row.coach_id, month });
  }
  for (const { coachId, month } of months.values()) await settleCapMonth(db, coachId, month, now);
  return months.size;
}

/** Settles one coach's month, under the coach's fee credit lock. */
async function settleCapMonth(db: DbClient, coachId: number, month: CalendarMonth, now: Date): Promise<void> {
  await inTransaction(db, async (tx) => {
    await lockCoachFeeCredit(tx, coachId);
    const range = [coachId, month.from.toISOString(), month.until.toISOString()];
    const caps = await tx.query<{ cap_cents: number | null }>(
      `select min(month_cap_cents)::int as cap_cents from payment_fee
       where coach_id = $1 and paid_at >= $2 and paid_at < $3 and month_cap_cents is not null`,
      range,
    );
    const cap = caps.rows[0]?.cap_cents ?? null;
    if (cap !== null) {
      const counted = await countedTowardCap(tx, coachId, month, now, false);
      const over = Math.max(counted - cap, 0);
      const settled = await tx.query(
        `insert into fee_cap_month (coach_id, period, counted_cents, cap_cents, over_cents, settled_at)
         values ($1, $2, $3, $4, $5, $6)
         on conflict do nothing
         returning coach_id`,
        [coachId, month.period, counted, cap, over, now.toISOString()],
      );
      if (settled.rows.length > 0 && over > 0) {
        await tx.query(
          `insert into fee_credit (coach_id, source, amount_cents, usable_at, note, period, created_at)
           values ($1, 'cap', $2, $3, $4, $5, $3)
           on conflict do nothing`,
          [coachId, over, now.toISOString(), `Above the monthly cap of ${cap} cents in ${month.period}`, month.period],
        );
      }
    }
    await tx.query(
      `update payment_fee set cap_settled_at = $4
       where coach_id = $1 and paid_at >= $2 and paid_at < $3 and month_cap_cents is not null and cap_settled_at is null`,
      [...range, now.toISOString()],
    );
  });
}

// ---- What the coach's screens say ----

/** A payment that was charged less than the standard fee: the checkout it
 * was made through used some fee credit, or the monthly cap took some off.
 * `k` is the fee_checkout alias. */
export function feeWasReducedSql(k: string): string {
  return `(${k}.status = 'spent' and (${k}.use_cents > 0 or ${k}.cap_off_cents > 0))`;
}

/** Whether this payment was charged less than the standard fee, so no
 * screen names the standard rate (platformFeePercent) for it. */
export async function paymentFeeWasReduced(db: DbClient, paymentRef: string): Promise<boolean> {
  const result = await db.query(`select 1 from fee_checkout k where k.payment_ref = $1 and ${feeWasReducedSql('k')} limit 1`, [paymentRef]);
  return result.rows.length > 0;
}

/** Whether any payment to this coach that still stands was charged less
 * than the standard fee. A refunded one cannot be refunded again. */
export async function coachHasReducedFeePayment(db: DbClient, coachId: number): Promise<boolean> {
  const result = await db.query(
    `select 1 from fee_checkout k
     where k.coach_id = $1 and ${feeWasReducedSql('k')}
       and not exists (select 1 from refund r where r.payment_ref = k.payment_ref and r.status = 'refunded')
     limit 1`,
    [coachId],
  );
  return result.rows.length > 0;
}
