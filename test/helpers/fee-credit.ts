import type { DbClient } from '../../src/db/client.js';
import { calendarMonth } from '../../src/domain/feeCredit.js';

/** Fee credit for tests (SPEC.md §9.6). A test of the lower fee at checkout
 * starts by giving a coach some the way a person would by hand: an `adjust`
 * row in the ledger. What the app gives by itself (from a payment to an
 * invited coach, and the welcome) is tested in test/fee-credit-earn.test.ts. */

export interface GrantOptions {
  /** When it can first be used: an hour ago by default. */
  usableAt?: Date;
  /** `adjust` by default. */
  source?: 'adjust' | 'invite' | 'welcome' | 'cap';
  /** The payment the credit came from, when it came from one. */
  paymentRef?: string;
  /** Whether that payment was live money. Null (the default) for a row that
   * came from no payment. */
  live?: boolean | null;
  note?: string;
}

/** Adds one row to a coach's fee credit and returns its id. `cents` may be
 * negative for an `adjust` row. */
export async function grantFeeCredit(db: DbClient, coachId: number, cents: number, opts: GrantOptions = {}): Promise<number> {
  const result = await db.query<{ id: number }>(
    `insert into fee_credit (coach_id, source, payment_ref, amount_cents, live, usable_at, note)
     values ($1, $2, $3, $4, $5, $6, $7)
     returning id`,
    [
      coachId,
      opts.source ?? 'adjust',
      opts.paymentRef ?? null,
      cents,
      opts.live ?? null,
      (opts.usableAt ?? new Date(Date.now() - 60 * 60 * 1000)).toISOString(),
      opts.note ?? 'a test fixture',
    ],
  );
  return result.rows[0].id;
}

export interface FeeCheckoutRow {
  id: number;
  coach_id: number;
  booking_id: number;
  buyer_ref: string;
  amount_cents: number;
  full_fee_cents: number;
  fee_bps: number | null;
  fee_cents: number | null;
  use_cents: number;
  cap_off_cents: number;
  status: string;
  idem_key: string;
  checkout_ref: string | null;
  order_ref: string | null;
  live: boolean;
  checked: boolean;
  payment_ref: string | null;
  held_until: string | Date;
  created_at: string | Date;
  answered_at: string | Date | null;
  settled_at: string | Date | null;
}

/** Every checkout the app asked the relay for, oldest first. */
export async function feeCheckouts(db: DbClient): Promise<FeeCheckoutRow[]> {
  return (await db.query<FeeCheckoutRow>('select * from fee_checkout order by id')).rows;
}

export interface PaymentFeeRow {
  payment_ref: string;
  coach_id: number;
  amount_cents: number;
  fee_cents: number | null;
  fee_source: string;
  live: boolean;
  from_payment_id: boolean;
  fee_checkout_id: number | null;
  paid_at: string | Date;
  credit_decided_at: string | Date | null;
}

/** The fee record of one payment, or null when it has none. */
export async function paymentFee(db: DbClient, paymentRef: string): Promise<PaymentFeeRow | null> {
  const result = await db.query<PaymentFeeRow>(
    `select payment_ref, coach_id, amount_cents, fee_cents, fee_source, live, from_payment_id, fee_checkout_id, paid_at, credit_decided_at
     from payment_fee where payment_ref = $1`,
    [paymentRef],
  );
  return result.rows[0] ?? null;
}

let earlierFees = 0;

/** A payment the coach was already paid this month (in their time zone)
 * while a monthly cap of `capCents` (7900 by default) was in force, at a
 * fee of `feeCents`, through the signed buy link: what counts toward the
 * cap (SPEC.md §9.3). Paid an hour ago, or at the month's first moment when
 * the month is younger. Returns its payment ref. */
export async function feeThisMonth(
  db: DbClient,
  coachId: number,
  feeCents: number,
  opts: { capCents?: number | null; live?: boolean; paidAt?: Date } = {},
): Promise<string> {
  const tz = (await db.query<{ tz: string }>('select tz from coach where id = $1', [coachId])).rows[0].tz;
  const month = calendarMonth(new Date(), tz);
  const paidAt = opts.paidAt ?? new Date(Math.max(month.from.getTime(), Date.now() - 60 * 60 * 1000));
  earlierFees += 1;
  const ref = `ns_pay_earlier${String(earlierFees).padStart(5, '0')}`;
  await db.query(
    `insert into payment_fee
       (payment_ref, coach_id, amount_cents, fee_cents, fee_source, live, from_payment_id, paid_at, credit_decided_at, month_cap_cents)
     values ($1, $2, $3, $4, 'rate', $5, true, $6, $6, $7)`,
    [ref, coachId, feeCents * 20, feeCents, opts.live ?? false, paidAt.toISOString(), opts.capCents === undefined ? 7900 : opts.capCents],
  );
  return ref;
}
