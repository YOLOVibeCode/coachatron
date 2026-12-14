import type { DbClient } from '../db/client.js';

/** What a paid event says about where its payment came from, kept with the
 * time it was paid so the payment's fee record can be written later if it
 * was not written when the event arrived (repairPaymentFees). */
export interface PaidEventRefs {
  /** The event's refs.checkoutId and refs.orderId, when it carried them. */
  checkoutRef: string | null;
  orderRef: string | null;
  /** The event's mode: 'test' or 'live', or 'unknown' when it named neither. */
  mode: string;
  /** The event carried refs.paymentId. */
  fromPaymentId: boolean;
}

/** Keeps when a payment was made, as the store's paid event says, once per
 * payment (`payment_receipt`). The first time kept stays: a second event for
 * the same payment changes nothing, except that it may fill in a checkout or
 * order ref the first one did not carry. The payments download reads the
 * time.
 *
 * It never throws: the time is for the coach's records, and failing to keep
 * it must not stop the payment from booking. A payment with no time kept is
 * listed at the time its booking was made. */
export async function recordPaidAt(db: DbClient, paymentRef: string, paidAt: Date, refs?: PaidEventRefs): Promise<void> {
  try {
    await db.query(
      `insert into payment_receipt (payment_ref, paid_at, checkout_ref, order_ref, mode, from_payment_id)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (payment_ref) do update set
         checkout_ref = coalesce(payment_receipt.checkout_ref, excluded.checkout_ref),
         order_ref = coalesce(payment_receipt.order_ref, excluded.order_ref)`,
      [paymentRef, paidAt.toISOString(), refs?.checkoutRef ?? null, refs?.orderRef ?? null, refs?.mode ?? null, refs?.fromPaymentId ?? null],
    );
  } catch (err) {
    console.error('payment-receipt: the paid time was not kept:', err instanceof Error ? err.message : err);
  }
}
