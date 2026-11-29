import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buyerRef, parseBuyerRef } from '../src/relay/buy-link.js';

test('buyer refs carry the charged amount and still read the old format', () => {
  assert.equal(buyerRef(12, 'dropin', undefined, 6000), 'booking:12:dropin:amt6000');
  assert.equal(buyerRef(12, 'package', 34, 8500), 'booking:12:package:34:amt8500');
  assert.deepEqual(parseBuyerRef('booking:12:dropin:amt6000'), {
    bookingId: 12,
    mode: 'dropin',
    itemId: null,
    amountCents: 6000,
  });
  assert.deepEqual(parseBuyerRef('booking:12:package:34:amt8500'), {
    bookingId: 12,
    mode: 'package',
    itemId: 34,
    amountCents: 8500,
  });
  assert.deepEqual(parseBuyerRef('booking:12:dropin'), {
    bookingId: 12,
    mode: 'dropin',
    itemId: null,
    amountCents: null,
  });
  assert.deepEqual(parseBuyerRef('booking:12:package:34'), {
    bookingId: 12,
    mode: 'package',
    itemId: 34,
    amountCents: null,
  });
  assert.equal(parseBuyerRef('booking:12:gift'), null);
});
