import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { StoreEvent } from '@noctusoft/store-client';
import { getDb, type DbClient } from '../db/client.js';
import { createWebhookHandler } from '../lib/store-client.js';
import { parseBuyerRef, type PayMode } from '../relay/buy-link.js';
import {
  bookPendingBooking,
  cancelledSessionCreditSource,
  creditCancelledBooking,
  getBooking,
  getPackageForPayment,
  getPlanForPayment,
  grantBookingCredit,
  passBookings,
  type BookingRow,
  type CreditGrant,
} from '../domain/pricing.js';
import { checkOverflow } from '../domain/cascade.js';
import { findCoachBySellerKey } from '../domain/auth.js';
import { recordChargesEnabled, recordSellerMode, refreshPaymentsStatus } from '../domain/payments.js';
import { connectProduct, relayMode } from '../relay/seller.js';
import { appEnv, coachInviteStage, testPaymentsAllowed } from '../config.js';
import { recordReferralReward } from '../domain/referralRewards.js';
import { sendBookingConfirmation, sendPaymentCredited } from '../domain/bookingMessages.js';
import { recordPaymentAttention, type AttentionReason } from '../domain/paymentAttention.js';
import { applyRefundFailed, applyRefunded, recordDispute, type DisputeState, type RefundReport } from '../domain/refunds.js';
import { recordPaidAt } from '../domain/paymentReceipt.js';
import { settlePaidFee, voidExpiredCheckout } from '../domain/feeCredit.js';

export const storeWebhookRouter = Router();

/** A claim that never finished (the process stopped part way) is taken
 * again after this long. */
const STALE_CLAIM_MINUTES = 5;

/** Records the event id before handling it: 'claimed' to handle it now,
 * 'done' when it was handled already, 'busy' while another delivery is
 * handling it. */
async function claimEvent(db: DbClient, eventId: string, type: string): Promise<'claimed' | 'done' | 'busy'> {
  const result = await db.query<{ event_id: string }>(
    `insert into store_event (event_id, type) values ($1, $2)
     on conflict (event_id) do update set claimed_at = now()
       where store_event.processed_at is null
         and store_event.claimed_at < now() - make_interval(mins => $3::int)
     returning event_id`,
    [eventId, type, STALE_CLAIM_MINUTES],
  );
  if (result.rows.length === 1) return 'claimed';
  const existing = await db.query<{ processed_at: string | null }>('select processed_at from store_event where event_id = $1', [eventId]);
  return existing.rows[0]?.processed_at ? 'done' : 'busy';
}

async function finishEvent(db: DbClient, eventId: string): Promise<void> {
  await db.query('update store_event set processed_at = now() where event_id = $1', [eventId]);
}

/** Handling failed: let the relay's retry handle it again. */
async function releaseEvent(db: DbClient, eventId: string): Promise<void> {
  await db.query('delete from store_event where event_id = $1 and processed_at is null', [eventId]);
}

function headerValue(headers: unknown, name: string): string {
  const value = (headers as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' ? value : '';
}

/** Split one charge across children so the cents add up to the amount the
 * buy link charged. Remainder cents go to the first children. */
function shareCents(totalCents: number, n: number): number[] {
  const count = Math.max(1, n);
  const base = Math.floor(totalCents / count);
  const rem = totalCents - base * count;
  return Array.from({ length: count }, (_, i) => base + (i < rem ? 1 : 0));
}

interface PaidSession {
  coach_id: number;
  status: string;
  starts_at_utc: string;
  capacity: number;
  price_cents: number;
}

async function loadPaidSession(db: DbClient, sessionId: number): Promise<PaidSession | null> {
  const result = await db.query<PaidSession>(
    `select st.coach_id, s.status, s.starts_at_utc, coalesce(s.capacity_override, st.capacity) as capacity, st.price_cents
     from session s join session_type st on st.id = s.session_type_id
     where s.id = $1`,
    [sessionId],
  );
  return result.rows[0] ?? null;
}

/** The coach a payment's seller key names, the same way a seller event is
 * matched to its coach. */
async function coachIdForSeller(db: DbClient, sellerKey: string | null | undefined): Promise<number | null> {
  if (!sellerKey) return null;
  return (await findCoachBySellerKey(db, sellerKey))?.id ?? null;
}

/** What the buyer ref says was bought, priced and credited as it stands. */
interface PaidItem {
  mode: PayMode;
  /** A plan is a one-time pack (SPEC.md §9.2), recorded as 'Pack': like a
   * package, on the booking and the credit it leaves, and nothing that
   * renews. */
  paymentSource: 'DropIn' | 'PackageCredit' | 'Pack';
  priceCents: number;
  /** Sessions the purchase is worth, the first of which is this booking. */
  sessions: number;
  packageId: number | null;
  planId: number | null;
  source: string;
  expiresAt: Date | null;
}

/** What was bought, for a pass of `children` (SPEC.md §9.5): a drop-in is
 * one charge of the price for each child; a package or pack must hold a
 * session for each of them. */
async function paidItem(
  db: DbClient,
  coachId: number,
  session: PaidSession,
  sessionId: number,
  mode: PayMode,
  itemId: number | null,
  children: number,
): Promise<PaidItem | null> {
  const item = await priceItem(db, coachId, session, sessionId, mode, itemId, children);
  return item && item.sessions >= children ? item : null;
}

async function priceItem(
  db: DbClient,
  coachId: number,
  session: PaidSession,
  sessionId: number,
  mode: PayMode,
  itemId: number | null,
  children: number,
): Promise<PaidItem | null> {
  if (mode === 'dropin') {
    return {
      mode,
      paymentSource: 'DropIn',
      priceCents: session.price_cents * children,
      sessions: children,
      packageId: null,
      planId: null,
      source: cancelledSessionCreditSource(sessionId),
      expiresAt: null,
    };
  }
  if (itemId === null) return null;
  if (mode === 'package') {
    const pkg = await getPackageForPayment(db, coachId, itemId);
    if (!pkg) return null;
    return {
      mode,
      paymentSource: 'PackageCredit',
      priceCents: pkg.price_cents,
      sessions: pkg.credits,
      packageId: pkg.id,
      planId: null,
      source: `package:${pkg.id}`,
      expiresAt: pkg.expires_days ? new Date(Date.now() + pkg.expires_days * 24 * 60 * 60 * 1000) : null,
    };
  }
  const plan = await getPlanForPayment(db, coachId, itemId);
  if (!plan) return null;
  return {
    mode,
    paymentSource: 'Pack',
    priceCents: plan.price_cents,
    sessions: plan.credits_per_month,
    packageId: null,
    planId: plan.id,
    source: `plan:${plan.id}`,
    expiresAt: null,
  };
}

/** The credit left after this pass's own sessions (package or pack). */
async function grantRemainder(db: DbClient, booking: BookingRow, coachId: number, item: PaidItem, children: number): Promise<void> {
  if (item.mode === 'dropin') return;
  const grant: CreditGrant = {
    coachId,
    contactPhone: booking.contact_phone,
    packageId: item.packageId,
    source: item.source,
    remaining: item.sessions - children,
    expiresAt: item.expiresAt,
  };
  await grantBookingCredit(db, booking.id, grant);
}

/** When the parent paid: the event's own time, never later than now. A
 * payment made before the session started counts as made in time even when
 * its event arrives after the start. */
function paidAt(event: StoreEvent): Date {
  const now = new Date();
  const at = new Date(typeof event.occurredAt === 'string' ? event.occurredAt : '');
  return Number.isNaN(at.getTime()) || at > now ? now : at;
}

/** A relay ref an event carries, or null. */
function eventRef(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

async function handlePaid(db: DbClient, event: StoreEvent, eventId: string): Promise<void> {
  const parsed = parseBuyerRef(event.buyer?.userId);
  const paymentRef = event.refs?.paymentId || event.refs?.orderId || event.id || eventId;
  const amount = typeof event.money?.amountCents === 'number' ? event.money.amountCents : null;
  const paid = paidAt(event);
  // The checkout the payment came from, as the event names it. The fee is
  // never read from the event (money.feeCents): the relay does not send it.
  const checkoutRef = eventRef(event.refs?.checkoutId);
  const orderRef = eventRef(event.refs?.orderId);
  const fromPaymentId = eventRef(event.refs?.paymentId) !== null;
  const mode = relayMode(event.mode);
  // Kept whatever the payment turns out to be, for the payments download
  // and for the payment's fee record.
  await recordPaidAt(db, paymentRef, paid, { checkoutRef, orderRef, mode: mode ?? 'unknown', fromPaymentId });
  const attention = async (
    reason: AttentionReason,
    who: { coachId: number | null; booking?: BookingRow | null },
    extra: { expectedCents?: number | null; outcome?: string | null } = {},
  ) =>
    recordPaymentAttention(db, {
      eventId,
      reason,
      coachId: who.coachId,
      bookingId: who.booking?.id ?? null,
      amountCents: amount,
      paymentRef,
      athleteName: who.booking?.athlete_name ?? null,
      contactPhone: who.booking?.contact_phone ?? null,
      ...extra,
    });

  const booking = parsed ? await getBooking(db, parsed.bookingId) : null;
  const session = booking ? await loadPaidSession(db, booking.session_id) : null;
  // Who was paid: the session's coach, else the coach the seller key names.
  const payee = session ? session.coach_id : await coachIdForSeller(db, event.seller?.key);
  // The fee Coachatron took is recorded for every payment, whatever becomes
  // of the booking below. It never throws and changes nothing the booking
  // reads.
  if (payee !== null) {
    await settlePaidFee(
      db,
      {
        coachId: payee,
        paymentRef,
        amountCents: amount,
        bookingIds: booking ? [booking.id] : [],
        checkoutRef,
        orderRef,
        live: mode === 'live',
        fromPaymentId,
        paidAt: paid,
      },
      new Date(),
    );
    if (coachInviteStage() === 'referral') {
      await recordReferralReward(db, payee, paymentRef, amount, paid);
    }
  }
  if (!parsed || !booking || !session) {
    await attention('booking_missing', { coachId: payee });
    return;
  }
  const who = { coachId: session.coach_id, booking };
  const pass = await passBookings(db, booking);
  const children = Math.max(1, pass.length);
  const item = await paidItem(db, session.coach_id, session, booking.session_id, parsed.mode, parsed.itemId, children);

  /** The booking is no longer pending. When this payment is the one on it
   * (another event for the same payment, perhaps handled at the same
   * moment), finish what that began; otherwise it is a second payment. */
  const settled = async (current: BookingRow | null): Promise<void> => {
    if (current && current.charge_id === paymentRef) {
      if (current.status === 'booked' && item && current.credit_id === null) {
        await grantRemainder(db, current, session.coach_id, item, children);
      }
      return;
    }
    await attention(current?.status === 'cancelled' ? 'booking_cancelled' : 'already_booked', who);
  };

  if (booking.status !== 'pending') {
    await settled(booking);
    return;
  }
  if (!item) {
    await attention('item_missing', who);
    return;
  }
  const expectedCents = parsed.amountCents ?? item.priceCents;
  if (amount === null || amount !== expectedCents) {
    await attention('amount_mismatch', who, { expectedCents });
    return;
  }

  // The coach cancelled the session while this parent was paying: the whole
  // payment becomes credit with the coach, the same as a coach's cancel
  // gives back, and the parent is told.
  const creditInstead = async (): Promise<void> => {
    const grant: CreditGrant = {
      coachId: session.coach_id,
      contactPhone: booking.contact_phone,
      packageId: item.packageId,
      source: item.source,
      remaining: item.sessions,
      expiresAt: item.expiresAt,
    };
    const creditId = await creditCancelledBooking(db, booking.id, grant, {
      paymentSource: item.paymentSource,
      chargeId: paymentRef,
      grossCents: amount,
    });
    if (creditId === null) {
      await settled(await getBooking(db, booking.id));
      return;
    }
    const told = await sendPaymentCredited(db, booking.id, item.sessions);
    const reached = told.text === 'sent' || told.email === 'sent';
    await attention('session_cancelled', who, { outcome: `credit:${item.sessions}:${reached ? 'told' : 'not-told'}` });
  };

  if (session.status === 'cancelled') {
    await creditInstead();
    return;
  }
  if (session.status !== 'scheduled' || new Date(session.starts_at_utc) <= paidAt(event)) {
    await attention('session_started', who);
    return;
  }

  // Books while the hold stands, or after it lapsed while there is still room:
  // the payment is already taken, so a spot nobody has been offered yet is
  // the payer's. A drop-in for several children is one payment, recorded as
  // each child's share, so each child's cancel or no-show is one session.
  const dropInTotal = parsed.amountCents ?? session.price_cents * children;
  const rows = item.mode === 'dropin' ? shareCents(dropInTotal, children).map((grossCents) => ({ creditId: null, grossCents })) : undefined;
  const result = await bookPendingBooking(
    db,
    booking,
    session.capacity,
    { paymentSource: item.paymentSource, creditId: null, chargeId: paymentRef, grossCents: amount },
    rows,
    { paid: true },
  );
  if (result === 'closed') {
    // Cancelled since it was read above.
    await creditInstead();
    return;
  }
  if (result === 'not_pending') {
    await settled(await getBooking(db, booking.id));
    return;
  }
  if (result === 'full') {
    await attention('session_full', who);
    return;
  }
  await grantRemainder(db, booking, session.coach_id, item, children);
  for (const child of pass) await sendBookingConfirmation(db, child.id);
  void checkOverflow(db, booking.session_id);
}

/** The relay forwards the payment provider's account updates as
 * seller.updated (and seller.disconnected), keyed by the coach's seller key. */
async function onSellerEvent(event: StoreEvent): Promise<void> {
  const key = event.seller?.key;
  if (!key) return;
  // Each environment sells through its own Connect app; another one's seller
  // with the same key is a different coach.
  if (event.product && event.product !== connectProduct()) return;
  const db = getDb();
  const coach = await findCoachBySellerKey(db, key);
  if (!coach) return;
  await recordSellerMode(db, coach.id, relayMode(event.mode));
  if (event.type === 'seller.disconnected') {
    await recordChargesEnabled(db, coach, false);
    return;
  }
  const charges = event.seller?.chargesEnabled;
  if (typeof charges === 'boolean') await recordChargesEnabled(db, coach, charges);
  else await refreshPaymentsStatus(db, coach);
}

/** A test-mode payment, refund or dispute moved no real money. In
 * production it is not applied: nothing is booked, no credit is given, and
 * nothing shows on Money, unless test payments are allowed there
 * (ALLOW_TEST_PAYMENTS). It is logged and answered 2xx without being
 * claimed, so a replay after that setting changes is handled. Elsewhere it
 * is handled like any event. */
function testMoneyRefused(event: StoreEvent, eventId: string): boolean {
  if (testPaymentsAllowed() || relayMode(event.mode) === 'live') return false;
  console.warn(`store: ${relayMode(event.mode) ?? 'unknown'}-mode ${String(event.type ?? 'event')} ${eventId} not applied in ${appEnv()}`);
  return true;
}

/** Runs a store event's handler once: the event is claimed in the
 * database first (`store_event`), so a redelivery or a restart never
 * handles it twice. While another delivery is handling it, the app answers
 * with an error so the relay retries; a handler that fails releases the
 * claim for the retry. */
function handledOnce(
  handle: (db: DbClient, event: StoreEvent, eventId: string) => Promise<void>,
  fallbackId: (event: StoreEvent) => string | null,
): (event: StoreEvent, context: { headers: unknown }) => Promise<void> {
  return async (event, context) => {
    const db = getDb();
    const eventId = event.id || headerValue(context.headers, 'x-relay-event-id') || fallbackId(event) || `unidentified:${randomUUID()}`;
    if (testMoneyRefused(event, eventId)) return;
    const claim = await claimEvent(db, eventId, String(event.type ?? ''));
    if (claim === 'done') return;
    // Not a 2xx, so the relay delivers it again later: by then it is either
    // handled, or its unfinished claim can be taken over.
    if (claim === 'busy') throw new Error(`store event ${eventId} is being handled by another delivery`);
    try {
      await handle(db, event, eventId);
      await finishEvent(db, eventId);
    } catch (err) {
      await releaseEvent(db, eventId);
      throw err;
    }
  };
}

/** Every paid event is either booked or kept for the coach with a reason. */
const onPaid = handledOnce(handlePaid, (event) => {
  const paymentRef = event.refs?.paymentId || event.refs?.orderId || null;
  return paymentRef ? `payment:${paymentRef}` : null;
});

function refundReport(event: StoreEvent): RefundReport | null {
  const paymentRef = event.refs?.paymentId || null;
  if (!paymentRef) return null;
  const money = event.money;
  const refunded = typeof money?.refundedCents === 'number' && money.refundedCents > 0 ? money.refundedCents : null;
  return {
    paymentRef,
    refundRef: event.refs?.refundId || null,
    amountCents: refunded ?? (typeof money?.amountCents === 'number' ? money.amountCents : null),
    sellerKey: event.seller?.key ?? null,
  };
}

const refundEventId = (event: StoreEvent): string | null =>
  event.refs?.refundId ? `${String(event.type ?? '')}:${event.refs.refundId}` : null;

/** The money went back: the booking it bought is refunded, its credits are
 * withdrawn, and the parent is told (src/domain/refunds.ts). */
const onRefunded = handledOnce(async (db, event) => {
  const report = refundReport(event);
  if (report) await applyRefunded(db, report);
}, refundEventId);

/** The refund did not go through: the coach sees it on Money. */
const onRefundFailed = handledOnce(async (db, event) => {
  const report = refundReport(event);
  if (report) await applyRefundFailed(db, report);
}, refundEventId);

const DISPUTE_STATES: Record<string, DisputeState> = {
  'purchase.disputed': 'open',
  'purchase.dispute_won': 'won',
  'purchase.dispute_lost': 'lost',
};

/** A card dispute opened or was decided. Stripe handles it; the coach sees
 * it on Money. */
const onDispute = handledOnce(
  async (db, event) => {
    const state = DISPUTE_STATES[String(event.type ?? '').replace(/^marketplace\./, '')];
    if (!state) return;
    await recordDispute(db, {
      disputeRef: event.refs?.disputeId || null,
      paymentRef: event.refs?.paymentId || null,
      state,
      amountCents: typeof event.money?.amountCents === 'number' ? event.money.amountCents : null,
      sellerKey: event.seller?.key ?? null,
    });
  },
  (event) => (event.refs?.disputeId ? `${String(event.type ?? '')}:${event.refs.disputeId}` : null),
);

/** A hosted checkout expired without being paid. When it is one the app
 * asked the relay for (SPEC.md §9.6), the fee credit reserved for it is free
 * again at once. An expired checkout from a signed buy link has no row, and
 * nothing changes. */
const onCheckoutExpired = handledOnce(
  async (db, event) => {
    const checkoutRef = eventRef(event.refs?.checkoutId);
    if (checkoutRef) await voidExpiredCheckout(db, checkoutRef);
  },
  (event) => (event.refs?.checkoutId ? `${String(event.type ?? '')}:${event.refs.checkoutId}` : null),
);

storeWebhookRouter.post('/', (req, res) => {
  const secret = process.env.RELAY_WEBHOOK_SECRET ?? '';
  if (!secret) {
    res.status(503).json({ error: 'Webhook secret not configured' });
    return;
  }
  const callbackUrl =
    process.env.STORE_WEBHOOK_URL ?? `${process.env.APP_BASE_URL ?? 'https://coachatron.com'}/webhooks/store`;
  const handler = createWebhookHandler({
    secret,
    callbackUrl,
    on: {
      'marketplace.purchase.paid': onPaid,
      'purchase.paid': onPaid,
      'marketplace.purchase.refunded': onRefunded,
      'purchase.refunded': onRefunded,
      'marketplace.purchase.refund_failed': onRefundFailed,
      'purchase.refund_failed': onRefundFailed,
      'marketplace.purchase.disputed': onDispute,
      'purchase.disputed': onDispute,
      'marketplace.purchase.dispute_won': onDispute,
      'purchase.dispute_won': onDispute,
      'marketplace.purchase.dispute_lost': onDispute,
      'purchase.dispute_lost': onDispute,
      'marketplace.checkout.expired': onCheckoutExpired,
      'checkout.expired': onCheckoutExpired,
      'seller.updated': onSellerEvent,
      'seller.disconnected': onSellerEvent,
    },
  });
  void handler.node(req, res);
});
