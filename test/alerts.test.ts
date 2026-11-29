import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { seedCoachWithSession } from './helpers/fixtures.js';
import {
  alertsSettled,
  postAlert,
  resetAlerts,
  setAlertFetch,
  setAlertNow,
} from '../src/lib/alerts.js';
import { recordPaymentAttention } from '../src/domain/paymentAttention.js';

afterEach(() => {
  resetAlerts();
  setAlertFetch(null);
  setAlertNow(null);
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

interface SlackPost {
  url: string;
  text: string;
  channel: string;
}

function captureSlack(): SlackPost[] {
  const posts: SlackPost[] = [];
  setAlertFetch(async (input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { channel?: string; text?: string };
    posts.push({ url: String(input), text: body.text ?? '', channel: body.channel ?? '' });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  return posts;
}

test('alerts do nothing when Slack is unset, and skip names and phones', async () => {
  resetAlerts();
  const posts = captureSlack();
  postAlert('server_error', { path: '/app/schedule' });
  await alertsSettled();
  assert.equal(posts.length, 0);

  await withEnv({ SLACK_ALERT_TOKEN: 'x', SLACK_ALERT_CHANNEL: 'C123' }, async () => {
    resetAlerts();
    postAlert('payment_attention', {
      reason: 'amount_mismatch',
      contactPhone: '+15551112222',
      athleteName: 'Sam Lee',
    });
    await alertsSettled();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].channel, 'C123');
    assert.match(posts[0].text, /Coachatron payment_attention/);
    assert.match(posts[0].text, /reason=amount_mismatch/);
    assert.doesNotMatch(posts[0].text, /15551112222|Sam Lee|contactPhone|athleteName/);
  });
});

test('each kind of alert fires at most once per ten minutes', async () => {
  await withEnv({ SLACK_ALERT_TOKEN: 'x', SLACK_ALERT_CHANNEL: 'C123' }, async () => {
    resetAlerts();
    const posts = captureSlack();
    let now = 1_000_000;
    setAlertNow(() => now);
    postAlert('webhook_401', { status: 401 });
    postAlert('webhook_401', { status: 401 });
    postAlert('webhook_5xx', { status: 500 });
    await alertsSettled();
    assert.equal(posts.length, 2, 'same kind is coalesced; a different kind still goes');
    now += 10 * 60 * 1000 + 1;
    postAlert('webhook_401', { status: 401 });
    await alertsSettled();
    assert.equal(posts.length, 3);
    setAlertNow(null);
  });
});

test('an unsigned store webhook is 401 and alerts Slack', async () => {
  await withEnv({ SLACK_ALERT_TOKEN: 'x', SLACK_ALERT_CHANNEL: 'C123' }, async () => {
    resetAlerts();
    const posts = captureSlack();
    await withRelay(async () => {
      await freshDb();
      await withServer(async (base) => {
        const res = await fetch(`${base}/webhooks/store`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        assert.equal(res.status, 401);
        await alertsSettled();
        assert.equal(posts.length, 1);
        assert.match(posts[0].text, /webhook_401/);
        assert.match(posts[0].text, /status=401/);
        assert.doesNotMatch(posts[0].text, /@|phone|\+/);
      });
    });
  });
});

test('a payment kept for the coach alerts without the parent contact', async () => {
  await withEnv({ SLACK_ALERT_TOKEN: 'x', SLACK_ALERT_CHANNEL: 'C123' }, async () => {
    resetAlerts();
    const posts = captureSlack();
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    await recordPaymentAttention(db, {
      eventId: 'rel_evt_alert',
      reason: 'amount_mismatch',
      coachId: seed.coach.id,
      bookingId: null,
      amountCents: 1,
      expectedCents: 3500,
      paymentRef: 'ch_alert',
      athleteName: 'Pat Parent',
      contactPhone: '+15551110000',
    });
    await alertsSettled();
    assert.equal(posts.length, 1);
    assert.match(posts[0].text, /payment_attention/);
    assert.doesNotMatch(posts[0].text, /Pat Parent|15551110000/);
  });
});
