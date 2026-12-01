import { createHmac } from 'node:crypto';

export const TEST_STORE_SECRET = 'test-store-secret';

export function storeEventHeaders(callbackUrl: string, body: string, secret = TEST_STORE_SECRET) {
  return {
    'content-type': 'application/json',
    'x-noctusoft-signature': createHmac('sha256', secret).update(body).digest('hex'),
    'x-relay-signature': createHmac('sha256', secret).update(callbackUrl).update(body).digest('base64'),
  };
}

export async function postStorePaid(
  base: string,
  args: {
    userId: string;
    /** What was paid. Null: the event names no amount, which the relay's
     * paid event for a hosted checkout always does today. */
    amountCents: number | null;
    /** The payment's ref. Null: the event names no payment of its own, as
     * one the relay could not tie to a payment ref. Defaults to one per buyer. */
    paymentId?: string | null;
    /** The ref of the hosted checkout the payment was made through, as the
     * relay's charge route answered it. Null by default. */
    checkoutId?: string | null;
    /** The ref of the order behind it. Defaults to one per buyer; null sends none. */
    orderId?: string | null;
    sellerKey?: string;
    /** Defaults to one id per payment. */
    eventId?: string;
    /** When the payment was made; defaults to now. */
    occurredAt?: Date;
    /** Test or live money; test by default, as the relay's rows are today. */
    mode?: 'test' | 'live';
    /** money.feeCents. The relay sends null on a paid event, so that is
     * the default; a number is for showing the app never reads the field. */
    feeCents?: number | null;
  },
): Promise<Response> {
  const callbackUrl = `${base}/webhooks/store`;
  const event = {
    id: args.eventId ?? `rel_evt_${args.paymentId ?? args.userId}`,
    type: 'marketplace.purchase.paid',
    version: 1,
    store: 'coachatron',
    product: 'coachatron',
    mode: args.mode ?? 'test',
    occurredAt: (args.occurredAt ?? new Date()).toISOString(),
    buyer: { userId: args.userId, email: 'parent@example.com' },
    item: { code: 'NOCTU-COACHATRON-CHARGE', key: 'charge', kind: 'sku', name: 'Charge', quantity: 1 },
    // The relay's paid event for a hosted checkout carries no fee
    // (store/event-v1.js: money.feeCents is null), so none is sent here
    // unless a test asks for one.
    money: {
      amountCents: args.amountCents,
      currency: 'USD',
      refundedCents: 0,
      feeCents: args.feeCents ?? null,
      discountCents: null,
      taxCents: null,
    },
    refs: {
      orderId: args.orderId === undefined ? `ord_${args.userId}` : args.orderId,
      paymentId: args.paymentId === undefined ? `ch_${args.userId}` : args.paymentId,
      subscriptionId: null,
      refundId: null,
      disputeId: null,
      checkoutId: args.checkoutId ?? null,
      paymentMethodRef: null,
    },
    subscription: null,
    seller: { ref: 'acct_test', key: args.sellerKey ?? 'seller' },
    entitlements: {},
  };
  const body = JSON.stringify(event);
  return fetch(callbackUrl, {
    method: 'POST',
    headers: storeEventHeaders(callbackUrl, body),
    body,
  });
}

/** A hosted checkout that expired unpaid, as the relay delivers it. */
export async function postCheckoutExpired(
  base: string,
  args: { checkoutId: string; eventId?: string; sellerKey?: string; mode?: 'test' | 'live'; type?: 'marketplace.checkout.expired' | 'checkout.expired' },
): Promise<Response> {
  const callbackUrl = `${base}/webhooks/store`;
  const type = args.type ?? 'marketplace.checkout.expired';
  const event = {
    id: args.eventId ?? `rel_evt_${type}_${args.checkoutId}`,
    type,
    version: 1,
    store: `coachatron@${args.sellerKey ?? 'seller'}`,
    product: 'coachatron',
    mode: args.mode ?? 'test',
    occurredAt: new Date().toISOString(),
    buyer: { userId: null, email: null },
    item: null,
    money: { amountCents: null, currency: 'USD', refundedCents: 0, feeCents: null, discountCents: null, taxCents: null },
    discount: null,
    refs: {
      orderId: null,
      paymentId: null,
      subscriptionId: null,
      refundId: null,
      disputeId: null,
      checkoutId: args.checkoutId,
      paymentMethodRef: null,
    },
    subscription: null,
    refund: null,
    dispute: null,
    paymentMethod: null,
    seller: { ref: 'acct_test', key: args.sellerKey ?? 'seller' },
    action: null,
    entitlements: {},
  };
  const body = JSON.stringify(event);
  return fetch(callbackUrl, { method: 'POST', headers: storeEventHeaders(callbackUrl, body), body });
}

export function buyerFromLocation(location: string | null): string {
  if (!location) throw new Error('missing Location');
  const url = new URL(location, 'http://relay.test');
  const user = url.searchParams.get('user');
  if (!user) throw new Error(`buy link has no user: ${location}`);
  return user;
}

/** A seller event as the relay forwards a payment account update. */
export async function postSellerEvent(
  base: string,
  args: {
    sellerKey: string;
    chargesEnabled?: boolean | null;
    type?: 'seller.updated' | 'seller.disconnected';
    product?: string;
    id?: string;
    secret?: string;
    /** The seller account's mode; test by default. */
    mode?: 'test' | 'live';
  },
): Promise<Response> {
  const callbackUrl = `${base}/webhooks/store`;
  const type = args.type ?? 'seller.updated';
  const charges = args.chargesEnabled === undefined ? true : args.chargesEnabled;
  const event = {
    id: args.id ?? `rel_evt_${type}_${args.sellerKey}_${Math.random().toString(36).slice(2)}`,
    type,
    version: 1,
    store: `${args.product ?? 'coachatron'}@${args.sellerKey}`,
    product: args.product ?? 'coachatron',
    mode: args.mode ?? 'test',
    occurredAt: new Date().toISOString(),
    buyer: null,
    item: null,
    money: null,
    refs: { orderId: null, paymentId: null, subscriptionId: null, refundId: null, disputeId: null },
    subscription: null,
    seller: {
      ref: 'acct_test',
      key: args.sellerKey,
      status: type === 'seller.disconnected' ? 'disconnected' : charges ? 'active' : 'restricted',
      chargesEnabled: charges,
      payoutsEnabled: charges,
      requirementsDue: [],
    },
    entitlements: {},
  };
  const body = JSON.stringify(event);
  return fetch(callbackUrl, {
    method: 'POST',
    headers: storeEventHeaders(callbackUrl, body, args.secret),
    body,
  });
}

export type PaymentEventType =
  | 'marketplace.purchase.refunded'
  | 'marketplace.purchase.refund_failed'
  | 'marketplace.purchase.disputed'
  | 'marketplace.purchase.dispute_won'
  | 'marketplace.purchase.dispute_lost';

/** A refund or dispute event on a seller's payment, shaped as the relay's
 * event v1 (store/event-v1.js): `money.amountCents` is what the refund or
 * dispute is for, and the payment is named by its ref. */
export async function postPaymentEvent(
  base: string,
  args: {
    type: PaymentEventType;
    paymentId: string;
    amountCents: number | null;
    refundId?: string | null;
    disputeId?: string | null;
    eventId?: string;
    sellerKey?: string;
    /** Test or live money; test by default. */
    mode?: 'test' | 'live';
  },
): Promise<Response> {
  const callbackUrl = `${base}/webhooks/store`;
  const refund = args.type === 'marketplace.purchase.refunded' || args.type === 'marketplace.purchase.refund_failed';
  const disputeState =
    args.type === 'marketplace.purchase.disputed' ? 'open' : args.type === 'marketplace.purchase.dispute_won' ? 'won' : args.type === 'marketplace.purchase.dispute_lost' ? 'lost' : null;
  const event = {
    id: args.eventId ?? `rel_evt_${args.type}_${args.refundId ?? args.disputeId ?? args.paymentId}`,
    type: args.type,
    version: 1,
    store: `coachatron@${args.sellerKey ?? 'seller'}`,
    product: 'coachatron',
    mode: args.mode ?? 'test',
    occurredAt: new Date().toISOString(),
    buyer: { userId: null, email: null },
    item: null,
    money: {
      amountCents: args.amountCents,
      currency: 'USD',
      refundedCents: refund && args.amountCents !== null ? args.amountCents : 0,
      feeCents: null,
      discountCents: null,
      taxCents: null,
    },
    discount: null,
    refs: {
      orderId: null,
      paymentId: args.paymentId,
      subscriptionId: null,
      refundId: refund ? (args.refundId ?? null) : null,
      disputeId: disputeState ? (args.disputeId ?? null) : null,
      checkoutId: null,
      paymentMethodRef: null,
    },
    subscription: null,
    refund: refund ? { status: args.type === 'marketplace.purchase.refunded' ? 'succeeded' : 'failed' } : null,
    dispute: disputeState ? { state: disputeState } : null,
    paymentMethod: null,
    seller: { ref: 'acct_test', key: args.sellerKey ?? 'seller' },
    action: null,
    entitlements: {},
  };
  const body = JSON.stringify(event);
  return fetch(callbackUrl, {
    method: 'POST',
    headers: storeEventHeaders(callbackUrl, body),
    body,
  });
}
