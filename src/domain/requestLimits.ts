import type { Request } from 'express';
import type { DbClient } from '../db/client.js';

/** How often one client address, or one phone or email, may do something
 * that costs a text or an email, or try a sign-in code. Fixed windows in
 * the database, so a restart does not reset them. */

export interface LimitRule {
  /** Names the counter, e.g. "code-ip-10m". */
  bucket: string;
  windowMs: number;
  max: number;
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Requests from one address that send a sign-in code, by text or email.
 * The per-number and per-email ceiling is OTP_DAILY_MAX_PER_CONTACT. */
export const SIGNIN_CODE_LIMITS: LimitRule[] = [
  { bucket: 'code-ip-10m', windowMs: 10 * MINUTE, max: 10 },
  { bucket: 'code-ip-day', windowMs: DAY, max: 30 },
];

/** At most one new sign-in code per contact per minute (resend from verify). */
export const SIGNIN_RESEND_LIMITS: LimitRule[] = [{ bucket: 'code-resend-contact-1m', windowMs: MINUTE, max: 1 }];

/** Sign-in code checks from one address. */
export const CODE_CHECK_IP_LIMITS: LimitRule[] = [{ bucket: 'check-ip-10m', windowMs: 10 * MINUTE, max: 30 }];

/** Sign-in code checks for one phone or email. Each code also stops
 * working after OTP_MAX_ATTEMPTS wrong tries. */
export const CODE_CHECK_CONTACT_LIMITS: LimitRule[] = [{ bucket: 'check-contact-hour', windowMs: HOUR, max: 15 }];

/** Opt-ins at /sms from one address. Each number gets one confirmation a day. */
export const SMS_OPT_IN_LIMITS: LimitRule[] = [
  { bucket: 'opt-in-ip-hour', windowMs: HOUR, max: 5 },
  { bucket: 'opt-in-ip-day', windowMs: DAY, max: 20 },
];

/** Waitlist joins from one address. A join can send the coach a text or
 * an email asking whether to open a second group. */
export const WAITLIST_LIMITS: LimitRule[] = [
  { bucket: 'waitlist-ip-hour', windowMs: HOUR, max: 10 },
  { bucket: 'waitlist-ip-day', windowMs: DAY, max: 30 },
];

/** Booking forms sent from one address. Each one holds a spot for
 * BOOKING_HOLD_MINUTES while the parent pays, so many from one address
 * could keep a session looking full. A family booking a few sessions, even
 * fixing a typo or two, stays far below these. */
export const BOOKING_HOLD_LIMITS: LimitRule[] = [
  { bucket: 'hold-ip-hour', windowMs: HOUR, max: 20 },
  { bucket: 'hold-ip-day', windowMs: DAY, max: 60 },
];

/** Moves from one address (SPEC.md §7.2). Each move sends the parent a
 * confirmation that counts against the coach's daily text ceiling, which
 * every family of the coach shares, and frees a spot the waitlist is
 * offered. A parent who changes their mind once or twice stays far below. */
export const BOOKING_MOVE_LIMITS: LimitRule[] = [
  { bucket: 'move-ip-hour', windowMs: HOUR, max: 10 },
  { bucket: 'move-ip-day', windowMs: DAY, max: 30 },
];

/** Moves of one booking, from any address (keyed by the booking, see
 * bookingMoveKey). */
export const BOOKING_MOVE_PER_BOOKING_LIMITS: LimitRule[] = [{ bucket: 'move-booking-day', windowMs: DAY, max: 5 }];

/** The counter key for one booking's moves: its id, never its manage link. */
export function bookingMoveKey(bookingId: number): string {
  return `booking:${bookingId}`;
}

/** Checkouts the app asks the relay for itself, from one address: a
 * checkout with a lower fee, or a rate reading (SPEC.md §9.6). Each one is a
 * call to the relay and can keep some of a coach's fee credit reserved for
 * up to 30 hours. Past these the parent pays through the signed buy link at
 * the standard fee, so paying is never refused. A second tap on the same
 * purchase reuses its checkout and is not counted. */
export const FEE_CHECKOUT_LIMITS: LimitRule[] = [
  { bucket: 'fee-checkout-ip-hour', windowMs: HOUR, max: 10 },
  { bucket: 'fee-checkout-ip-day', windowMs: DAY, max: 30 },
];

/** The same checkouts, from one address for one coach (keyed by the coach
 * and the address, see feeCheckoutCoachKey). Each booking form is a new
 * booking, so without this one address could start one after another and
 * reserve all of a coach's fee credit, and tell from the answers about how
 * much there is. Past it the parent pays through the signed buy link at the
 * standard fee and the coach's fee credit stays for later payments, so
 * nothing is lost. A second tap on the same purchase reuses its checkout
 * and is not counted here either. */
export const FEE_CHECKOUT_COACH_LIMITS: LimitRule[] = [{ bucket: 'fee-checkout-coach-ip-day', windowMs: DAY, max: 2 }];

/** The counter key for one address's checkouts with one coach: the coach's
 * id, then the address. */
export function feeCheckoutCoachKey(coachId: number, clientKey: string): string {
  return `${coachId}:${clientKey}`;
}

/** A parent messaging a coach from the public page, from one address. */
export const CLIENT_MESSAGE_LIMITS: LimitRule[] = [
  { bucket: 'client-msg-ip-hour', windowMs: HOUR, max: 5 },
  { bucket: 'client-msg-ip-day', windowMs: DAY, max: 15 },
];

/** The landing page's week box, from one address. */
export const START_BOX_LIMITS: LimitRule[] = [{ bucket: 'start-ip-10m', windowMs: 10 * MINUTE, max: 30 }];

/** The longest window above; counters older than twice this are purged. */
const LONGEST_WINDOW_MS = DAY;

function windowStart(rule: LimitRule, now: Date): string {
  return new Date(Math.floor(now.getTime() / rule.windowMs) * rule.windowMs).toISOString();
}

/** The visitor's address. Express reads it through the trusted proxy hop
 * (server.ts), so it is the client's, not Railway's edge. */
export function clientKey(req: Request): string {
  return typeof req.ip === 'string' && req.ip ? req.ip : 'unknown';
}

async function addHit(db: DbClient, rule: LimitRule, key: string, now: Date): Promise<number> {
  const result = await db.query<{ hits: number }>(
    `insert into request_limit (bucket, key, window_start, hits) values ($1, $2, $3, 1)
     on conflict (bucket, key, window_start) do update set hits = request_limit.hits + 1
     returning hits`,
    [rule.bucket, key, windowStart(rule, now)],
  );
  return Number(result.rows[0]?.hits ?? 0);
}

/** Counts one request against every rule. False when any rule is over its
 * limit, and then the caller does not do the work. */
export async function takeRequest(db: DbClient, rules: LimitRule[], key: string, now: Date = new Date()): Promise<boolean> {
  let allowed = true;
  for (const rule of rules) {
    if ((await addHit(db, rule, key, now)) > rule.max) allowed = false;
  }
  return allowed;
}

/** Whether a request would be refused now, without counting it. */
export async function isOverLimit(db: DbClient, rules: LimitRule[], key: string, now: Date = new Date()): Promise<boolean> {
  for (const rule of rules) {
    const result = await db.query<{ hits: number }>(
      'select hits from request_limit where bucket = $1 and key = $2 and window_start = $3',
      [rule.bucket, key, windowStart(rule, now)],
    );
    if (Number(result.rows[0]?.hits ?? 0) >= rule.max) return true;
  }
  return false;
}

/** Drops counters whose windows ended long ago. Run by the tick. */
export async function purgeRequestLimits(db: DbClient, now: Date): Promise<void> {
  await db.query('delete from request_limit where window_start < $1', [new Date(now.getTime() - 2 * LONGEST_WINDOW_MS).toISOString()]);
}
