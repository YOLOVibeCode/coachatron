import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { fakeComplete } from './fakes/llm.js';
import { postSignedSms } from './helpers/sms-webhook.js';
import { seedCoachWithSession } from './helpers/fixtures.js';
import { resetComplete, setComplete } from '../src/llm/complete.js';
import { sendSms } from '../src/relay/sms.js';
import { sendEmail } from '../src/relay/email.js';
import { RelayHttpError } from '../src/relay/http.js';
import { createCoachSession } from '../src/domain/auth.js';
import { revokeConsent } from '../src/domain/sms-consent.js';
import { sendReadyTextIfDue, getPaymentsRow, recordChargesEnabled, sendPaymentReminders, notePublished } from '../src/domain/payments.js';
import { addCalendarDays, zonedParts, zonedTimeToUtc } from '../src/domain/scheduling.js';
import type { DbClient } from '../src/db/client.js';

function tomorrowAt(tz: string, hour: number, minute = 0): Date {
  const now = new Date();
  const p = zonedParts(now, tz);
  const d = addCalendarDays(p.year, p.month, p.day, 1);
  return zonedTimeToUtc(d.year, d.month, d.day, hour, minute, tz);
}

/** A coach's reply is still delivered when the send path fails; a hung
 * relay does not hang the process; payment texts are retried. */

function daytimeZone(now = new Date()): string {
  const zones = [
    'America/Chicago',
    'Pacific/Honolulu',
    'America/Los_Angeles',
    'Europe/London',
    'Asia/Kolkata',
    'Asia/Tokyo',
    'Pacific/Auckland',
  ];
  const zone = zones.find((tz) => {
    const hour = zonedParts(now, tz).hour;
    return hour >= 9 && hour <= 18;
  });
  assert.ok(zone, 'some zone is in the daytime');
  return zone;
}

async function statuses(db: DbClient, phone: string): Promise<string[]> {
  const rows = await db.query<{ status: string }>(
    'select status from message_log where to_phone = $1 order by id',
    [phone],
  );
  return rows.rows.map((r) => r.status);
}

test('a confirmed change still reaches the coach when the relay refuses the result text', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    await db.query('update session set starts_at_utc = $1 where id = $2', [
      tomorrowAt(seed.coach.tz, 18, 0).toISOString(),
      seed.sessionId,
    ]);
    setComplete(fakeComplete(new Error('pattern only')));
    try {
      await withServer(async (base) => {
        const ask = await postSignedSms(base, { From: seed.coach.phone!, Body: 'cancel tomorrow 6pm' });
        assert.equal(ask.status, 200);
        relay.failSmsTo.add(seed.coach.phone!);
        const yes = await postSignedSms(base, { From: seed.coach.phone!, Body: 'Y' });
        assert.equal(yes.status, 200);
        const xml = await yes.text();
        assert.match(xml, /<Message>/);
        assert.match(xml, /Cancelled|gone|already/i);
        assert.doesNotMatch(xml, /I didn't catch that/);
      });
    } finally {
      resetComplete();
    }
    const session = await db.query<{ status: string }>('select status from session where id = $1', [seed.sessionId]);
    assert.equal(session.rows[0].status, 'cancelled');
    const twiml = await db.query<{ provider_id: string | null }>(
      "select provider_id from message_log where to_phone = $1 and provider_id = 'twiml'",
      [seed.coach.phone],
    );
    assert.equal(twiml.rows.length, 1);
  });
});

test('"I didn\'t catch that" is not sent a second way when the relay is down', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    const llm = fakeComplete({ intent: 'unknown', confidence: 0.2, session_id: null, session_type_id: null, session_type: null, when: null, new_when: null, location: null, reason: null, source: 'model' });
    setComplete(llm);
    try {
      await withServer(async (base) => {
        relay.failSmsTo.add(seed.coach.phone!);
        const res = await postSignedSms(base, { From: seed.coach.phone!, Body: 'please invent a novel greeting for the till' });
        assert.equal(res.status, 200);
        const xml = await res.text();
        assert.equal(xml, '<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
        assert.equal(llm.calls.length, 1);
      });
    } finally {
      resetComplete();
    }
    assert.equal(relay.sms.filter((m) => m.to === seed.coach.phone).length, 0);
  });
});

test('a picture with no words from a coach gets a one-line answer, not a 400', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    await withServer(async (base) => {
      const res = await postSignedSms(base, { From: seed.coach.phone!, Body: '', NumMedia: '1' });
      assert.equal(res.status, 200);
      const reply = relay.sms.find((m) => m.to === seed.coach.phone);
      assert.ok(reply);
      assert.match(reply.body, /only read words/i);
      assert.match(reply.body, /\/app\/schedule/);
    });
  });
});

test('a text with no From is still refused', async () => {
  await withRelay(async () => {
    await freshDb();
    await withServer(async (base) => {
      const res = await postSignedSms(base, { Body: 'hello' });
      assert.equal(res.status, 400);
    });
  });
});

test('a start link the relay could not take does not spend the day\'s reply, and the webhook is 200', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    await withServer(async (base) => {
      relay.failSmsTo.add('+15559990011');
      const first = await postSignedSms(base, { From: '+15559990011', Body: 'Tuesdays at 6' });
      assert.equal(first.status, 200);
      assert.equal(relay.sms.length, 0);
      relay.failSmsTo.delete('+15559990011');
      const second = await postSignedSms(base, { From: '+15559990011', Body: 'Tuesdays at 6' });
      assert.equal(second.status, 200);
      assert.ok(relay.sms.some((m) => m.to === '+15559990011' && /\/start\//.test(m.body)));
    });
    assert.deepEqual(await statuses(db, '+15559990011'), ['failed', 'sent']);
  });
});

test('a hung relay times out a text send instead of waiting forever', async () => {
  await withRelay(async (relay) => {
    relay.hangSmsTo.add('+15551234999');
    const started = Date.now();
    const result = await sendSms({ to: '+15551234999', body: 'hello' }, 80);
    assert.ok(Date.now() - started < 2_000);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.status, 504);
  });
});

test('a hung relay times out an email send instead of waiting forever', async () => {
  await withRelay(async (relay) => {
    relay.hangEmail = true;
    const started = Date.now();
    await assert.rejects(() => sendEmail({ to: 'a@example.com', subject: 'Hi', text: 'Hi' }, 80), (err: unknown) => {
      assert.ok(err instanceof RelayHttpError);
      assert.equal(err.status, 504);
      return true;
    });
    assert.ok(Date.now() - started < 2_000);
  });
});

test('the payments-ready text is sent on a later try when the first send fails', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { paymentsReady: false });
    await db.query('update coach set tz = $1 where id = $2', [daytimeZone(), seed.coach.id]);
    const coach = { ...seed.coach, tz: daytimeZone() };
    await recordChargesEnabled(db, coach, false);
    relay.failSmsTo.add(coach.phone!);
    await recordChargesEnabled(db, coach, true);
    assert.equal(relay.sms.filter((m) => /You can take payments now/.test(m.body)).length, 0);
    const afterFail = await getPaymentsRow(db, coach.id);
    assert.equal(afterFail?.ready_texted_at, null);
    assert.ok(afterFail?.ready_due_at);
    relay.failSmsTo.delete(coach.phone!);
    assert.equal(await sendReadyTextIfDue(db, coach, new Date()), true);
    assert.equal(relay.sms.filter((m) => /You can take payments now/.test(m.body)).length, 1);
  });
});

test('a payment reminder is counted only when it went, so a failed send is retried', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { paymentsReady: false });
    const now = new Date();
    await notePublished(db, seed.coach, now);
    relay.failSmsTo.add(seed.coach.phone!);
    const later = new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000);
    // Quiet hours in Chicago at some later instants: pin a daytime hour.
    later.setUTCHours(15, 0, 0, 0);
    await sendPaymentReminders(db, later);
    assert.equal((await getPaymentsRow(db, seed.coach.id))?.reminders_sent, 0);
    relay.failSmsTo.delete(seed.coach.phone!);
    await sendPaymentReminders(db, later);
    assert.equal((await getPaymentsRow(db, seed.coach.id))?.reminders_sent, 1);
  });
});

test('an opted-out coach is told to reply START, and the texts box is refused until then', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    await revokeConsent(db, seed.coach.phone!);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    const prev = process.env.COACHATRON_SMS_NUMBER;
    process.env.COACHATRON_SMS_NUMBER = '+18333645083';
    try {
      await withServer(async (base) => {
        const schedule = await (await fetch(`${base}/app/schedule`, { headers: { cookie } })).text();
        assert.match(schedule, /Reply START to \(833\) 364-5083 to get texts about your sessions/);
        assert.doesNotMatch(schedule, /Turn on texts/);
        const post = await fetch(`${base}/app/phone/consent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({ sms_consent: '1' }),
          redirect: 'manual',
        });
        assert.equal(post.headers.get('location'), '/app/schedule?phone=stopped');
      });
    } finally {
      if (prev === undefined) delete process.env.COACHATRON_SMS_NUMBER;
      else process.env.COACHATRON_SMS_NUMBER = prev;
    }
  });
});
