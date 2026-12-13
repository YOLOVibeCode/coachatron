import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withRelay } from './helpers/relay.js';

// The fees in this file were worked out by hand at 5%, before the rate became
// 2% (2026-12-03). The logic does not depend on the rate, so the file keeps
// working at 5%: each test file runs in its own process, and the rate is read
// at call time.
process.env.PLATFORM_FEE_BPS = '500';

/** The test relay's seller charge route and its hosted checkout page, which
 * stand in for the Noctusoft relay's authenticated charge route
 * (connect/v1-routes.js sellerCharge, store/routes.js orderCheckout,
 * store/marketplace.js) wherever a test asks for a checkout. The fake has
 * to refuse and answer the way the relay does, or the tests built on it
 * prove nothing. */

test('the fake relay charge route answers as the relay does: required fields, the ceiling, an idempotent replay, floor arithmetic, the mode header, a row pinned to test, and a seller account per mode', async () => {
  await withRelay(async (relay) => {
    relay.enableCharges('coachatron', 'dana');
    const ask = (body: Record<string, unknown>, headers: Record<string, string> = {}, seller = 'dana') =>
      fetch(`${relay.url}/connect/coachatron/recipients/${seller}/charge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'k', ...headers },
        body: JSON.stringify(body),
      });
    const whole = { userId: 'booking:1:dropin:amt3500', email: 'p@example.com', returnUrl: 'https://coachatron.test/back', idempotencyKey: 'k1', amountCents: 3500 };

    // No key, an unknown seller, and each required field left out.
    assert.equal((await fetch(`${relay.url}/connect/coachatron/recipients/dana/charge`, { method: 'POST' })).status, 401);
    const unknown = await ask(whole, {}, 'nobody');
    assert.deepEqual([unknown.status, ((await unknown.json()) as { code: string }).code], [404, 'RECIPIENT_NOT_FOUND']);
    for (const field of ['userId', 'email', 'returnUrl', 'idempotencyKey', 'amountCents']) {
      const res = await ask({ ...whole, [field]: undefined });
      assert.deepEqual([res.status, ((await res.json()) as { code: string }).code], [422, 'INVALID_REQUEST'], field);
    }
    for (const amountCents of [49, 1_000_001, 35.5, '3500']) {
      assert.equal((await ask({ ...whole, amountCents })).status, 422, `amount ${amountCents}`);
    }
    for (const feeBps of [-1, 10_001, 1.5, '329']) assert.equal((await ask({ ...whole, feeBps })).status, 422, `feeBps ${feeBps}`);
    assert.equal((await ask(whole, { 'x-store-mode': 'sandbox' })).status, 422);
    const above = await ask({ ...whole, feeBps: 501 });
    assert.deepEqual([above.status, ((await above.json()) as { code: string }).code], [400, 'FEE_EXCEEDS_CEILING']);
    relay.feeCeilingBps = 1000;
    assert.equal((await ask({ ...whole, idempotencyKey: 'k-high', feeBps: 501 })).status, 200);
    relay.feeCeilingBps = 500;

    // The default fee, rounded down; the mode is the header's, else live.
    const first = (await (await ask(whole)).json()) as Record<string, unknown>;
    assert.match(String(first.checkoutRef), /^ns_chk_[a-z0-9]{8,}$/);
    assert.match(String(first.orderRef), /^ns_ord_[a-z0-9]{8,}$/);
    assert.equal(first.url, `${relay.url}/pay/${String(first.checkoutRef)}`);
    assert.deepEqual([first.mode, first.amountCents, first.currency, first.feeCents], ['live', 3500, 'USD', 175]);
    const odd = (await (await ask({ ...whole, idempotencyKey: 'k2', amountCents: 3333, feeBps: 329 }, { 'x-store-mode': 'test' })).json()) as Record<string, unknown>;
    assert.deepEqual([odd.mode, odd.feeCents], ['test', Math.floor((3333 * 329) / 10000)]);
    assert.equal(odd.feeCents, 109);
    relay.feeDefaultBps = 490;
    assert.equal(((await (await ask({ ...whole, idempotencyKey: 'k3', amountCents: 2000 })).json()) as { feeCents: number }).feeCents, 98);
    relay.feeDefaultBps = 500;

    // The same key and body: the same checkout again. The same key with
    // another body: refused.
    const again = (await (await ask(whole)).json()) as Record<string, unknown>;
    assert.deepEqual(again, first);
    const changed = await ask({ ...whole, amountCents: 3600 });
    assert.deepEqual([changed.status, ((await changed.json()) as { code: string }).code], [409, 'IDEMPOTENCY_CONFLICT']);

    // A seller who has not finished connecting.
    relay.seller('coachatron', 'dana')!.chargesEnabled = false;
    const pending = await ask({ ...whole, idempotencyKey: 'k4' });
    assert.deepEqual([pending.status, ((await pending.json()) as { code: string }).code], [409, 'SELLER_NOT_CONNECTED']);
    relay.seller('coachatron', 'dana')!.chargesEnabled = true;

    // A seller's account is one per mode. A seller with a live account only
    // is not connected for a call that asks in test mode, and is for one
    // that asks in live mode or names no mode.
    relay.seller('coachatron', 'dana')!.accountModes = ['live'];
    const inTest = await ask({ ...whole, idempotencyKey: 'k-mode-1' }, { 'x-store-mode': 'test' });
    assert.deepEqual([inTest.status, ((await inTest.json()) as { code: string }).code], [409, 'SELLER_NOT_CONNECTED']);
    assert.equal((await ask({ ...whole, idempotencyKey: 'k-mode-2' }, { 'x-store-mode': 'live' })).status, 200);
    assert.equal(((await (await ask({ ...whole, idempotencyKey: 'k-mode-3' })).json()) as { mode: string }).mode, 'live');
    // On a row pinned to test every call is a test one, whatever it asks for.
    relay.testPinned = true;
    relay.seller('coachatron', 'dana')!.accountModes = ['test'];
    for (const [key, headers] of [['k-pin-1', { 'x-store-mode': 'live' }], ['k-pin-2', { 'x-store-mode': 'test' }], ['k-pin-3', {}]] as const) {
      const pinned = (await (await ask({ ...whole, idempotencyKey: key }, headers)).json()) as { mode: string };
      assert.equal(pinned.mode, 'test', `pinned, asked with ${JSON.stringify(headers)}`);
    }
    relay.testPinned = false;
    relay.seller('coachatron', 'dana')!.accountModes = undefined;

    // The next call can be made to fail, once.
    relay.chargeNext = { status: 503, code: 'PLATFORM_NOT_CONFIGURED' };
    assert.equal((await ask({ ...whole, idempotencyKey: 'k5' })).status, 503);
    assert.equal((await ask({ ...whole, idempotencyKey: 'k5' })).status, 200);
    // Or left unanswered, once: the caller's own time limit ends the wait.
    relay.chargeNext = 'hang';
    await assert.rejects(
      fetch(`${relay.url}/connect/coachatron/recipients/dana/charge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'k' },
        body: JSON.stringify({ ...whole, idempotencyKey: 'k6' }),
        signal: AbortSignal.timeout(100),
      }),
      (err: unknown) => (err as { name?: string }).name === 'TimeoutError',
    );
    assert.equal((await ask({ ...whole, idempotencyKey: 'k6' })).status, 200);

    // Its page for a checkout sends the buyer on; an unknown ref is not found.
    const page = await fetch(`${relay.url}/pay/${String(first.checkoutRef)}`, { redirect: 'manual' });
    assert.deepEqual([page.status, page.headers.get('location')], [303, 'https://coachatron.test/back']);
    assert.equal((await fetch(`${relay.url}/pay/ns_chk_doesnotexist`, { redirect: 'manual' })).status, 404);
    assert.deepEqual(relay.payVisits, [first.checkoutRef]);
    assert.equal(relay.charges.filter((c) => c.status === 200).length, 12);
    assert.equal(relay.charges.filter((c) => c.replay).length, 1);
    assert.equal(relay.charges.filter((c) => c.status === 0).length, 1, 'the call left unanswered is recorded too');

    // Or answered once with text that is not JSON, which the relay never
    // sends: for a test of what the app does with an answer it cannot read.
    relay.chargeNext = { text: 'not json' };
    const text = await ask({ ...whole, idempotencyKey: 'k7' });
    assert.deepEqual([text.status, await text.text()], [200, 'not json']);
    assert.equal(relay.charges.at(-1)?.checkoutRef, null, 'no checkout was made for it');
    assert.equal((await ask({ ...whole, idempotencyKey: 'k7' })).status, 200);
  });
});
