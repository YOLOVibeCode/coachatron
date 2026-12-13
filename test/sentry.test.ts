import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scrubEvent, sentryEnabled } from '../src/lib/sentry.js';

test('Sentry stays off when SENTRY_DSN is unset', () => {
  const previous = process.env.SENTRY_DSN;
  delete process.env.SENTRY_DSN;
  try {
    assert.equal(sentryEnabled(), false);
  } finally {
    if (previous === undefined) delete process.env.SENTRY_DSN;
    else process.env.SENTRY_DSN = previous;
  }
});

test('a Sentry event drops the query, cookie, and who the person is', () => {
  const event = scrubEvent({
    request: {
      url: 'https://coachatron.com/signin/verify?to=parent@example.com&code=123456',
      query_string: 'to=parent@example.com',
      cookies: { cx_session: 'secret' },
      data: { phone: '+15555550100' },
      headers: { cookie: 'cx_session=secret', authorization: 'Bearer x', 'content-type': 'text/html' },
    },
    user: { email: 'parent@example.com', ip_address: '203.0.113.5', username: 'Pat Parent', id: '42' },
  });
  assert.equal(event.request?.url, 'https://coachatron.com/signin/verify');
  assert.equal(event.request?.query_string, undefined);
  assert.equal(event.request?.cookies, undefined);
  assert.equal(event.request?.data, undefined);
  assert.equal(event.request?.headers?.cookie, undefined);
  assert.equal(event.request?.headers?.authorization, undefined);
  assert.equal(event.request?.headers?.['content-type'], 'text/html');
  assert.equal(event.user?.email, undefined);
  assert.equal(event.user?.ip_address, undefined);
  assert.equal(event.user?.username, undefined);
  assert.equal(event.user?.id, '42');
});
