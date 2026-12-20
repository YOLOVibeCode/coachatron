import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { seedCoachWithSession, seedRosterMember, seedBookedSession, seedWaitlistEntry } from './helpers/fixtures.js';
import { weekWindowUtc } from '../src/lib/week.js';
import { checkOverflow } from '../src/domain/cascade.js';
import { weekWindowUtc } from '../src/lib/week.js';
import { buyerFromLocation, postStorePaid } from './helpers/store-event.js';
import { postSignedSms } from './helpers/sms-webhook.js';
import { weekWindowUtc } from '../src/lib/week.js';

/**
 * End-to-end smoke test for the three journeys named in the idea's "I will
 * judge it by" section. Each individual behavior already has focused unit
 * coverage elsewhere (test/coach-onboarding.test.ts, test/booking-payment.test.ts,
 * test/overflow-cascade.test.ts); this file proves the three journeys work
 * strung together end to end against the fakes, in one place, matching the
 * exact wording of the idea:
 *   1. coach signs in, creates a session type, generates a week, gets /c/<handle>
 *   2. parent books and pays a drop-in via the fake relay
 *   3. a full session with a waiter triggers the one-SMS overflow ask,
 *      coach Y, one roster member Y, offer accepted
 */

/** A start still in this Monday–Sunday week and still ahead of now, so
 * Payments counts the payment under "This week" on a Sunday too. A session
 * seeded "tomorrow" falls into next week on Sunday, and that line shows
 * the amount after the fee, not the $35 the parent paid. */
function startStillThisWeek(tz: string): Date {
  const now = new Date();
  const { to } = weekWindowUtc(now, tz, 0);
  for (const aheadMs of [2 * 60 * 60 * 1000, 20 * 60 * 1000, 60 * 1000]) {
    const start = new Date(now.getTime() + aheadMs);
    if (start < to) return start;
  }
  return new Date(to.getTime() - 1000);
}

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.getSetCookie?.() ?? [];
  const match = setCookie.map((c) => /^cx_session=([^;]+)/.exec(c)).find(Boolean);
  assert.ok(match, `expected a cx_session cookie in Set-Cookie headers: ${JSON.stringify(setCookie)}`);
  return `cx_session=${match![1]}`;
}

async function smsTo(base: string, from: string, body: string): Promise<Response> {
  return postSignedSms(base, { From: from, Body: body });
}

test('journey 1: coach signs in, creates a session type, generates a week, gets /c/<handle>', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();

    await withServer(async (base) => {
      const otpRes = await fetch(`${base}/signin/otp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contact: '+15551110001', sms_consent: '1' }),
        redirect: 'manual',
      });
      assert.equal(otpRes.status, 303);
      const phone = decodeURIComponent(new URL(otpRes.headers.get('location') ?? '', base).searchParams.get('to') ?? '');

      const sentSms = relay.sms.find((m) => m.to === phone);
      assert.ok(sentSms, 'coach should have received an OTP by SMS');
      const code = /code is (\d{6})/.exec(sentSms!.body)?.[1];
      assert.ok(code);

      const verifyRes = await fetch(`${base}/signin/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ to: phone, code }),
        redirect: 'manual',
      });
      assert.equal(verifyRes.status, 303);
      const pending = verifyRes.headers.getSetCookie?.().find((c) => c.startsWith('cx_signin='))?.split(';')[0];
      const profileRes = await fetch(`${base}/signin/profile`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: pending! },
        body: JSON.stringify({ name: 'Journey Coach', extra: 'journey@example.com', tz: 'America/Chicago' }),
        redirect: 'manual',
      });
      assert.equal(profileRes.status, 303, 'sign-in should redirect to /app/schedule');
      const cookie = extractSessionCookie(profileRes as unknown as Response);

      const createTypeRes = await fetch(`${base}/app/session-types`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ name: 'Goalkeeper Group', duration_min: '60', capacity: '8', price_dollars: '35' }),
        redirect: 'manual',
      });
      assert.equal(createTypeRes.status, 303);

      const typeRows = await db.query<{ id: number }>("select id from session_type where name = 'Goalkeeper Group'");
      const typeId = typeRows.rows[0].id;

      const genBody: Record<string, string> = {};
      for (let i = 0; i < 7; i += 1) {
        genBody[`day_${i}`] = '1';
        genBody[`time_${i}`] = '18:00';
      }
      const genRes = await fetch(`${base}/app/session-types/${typeId}/generate-week`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(genBody),
        redirect: 'manual',
      });
      assert.equal(genRes.status, 303);

      const coachRows = await db.query<{ handle: string }>('select handle from coach where phone = $1', [phone]);
      const handle = coachRows.rows[0].handle;

      const publicRes = await fetch(`${base}/c/${handle}`);
      assert.equal(publicRes.status, 200);
      const publicHtml = await publicRes.text();
      assert.match(publicHtml, /Goalkeeper Group/);
      assert.match(publicHtml, /\$35/);
    });
  });
});

test('journey 2: parent books and pays a drop-in via the fake relay', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { capacity: 2, priceCents: 3500 });
    await db.query('update session set starts_at_utc = $1 where id = $2', [
      startStillThisWeek('America/Chicago').toISOString(),
      seed.sessionId,
    ]);

    await withServer(async (base) => {
      const bookRes = await fetch(`${base}/c/${seed.coach.handle}/sessions/${seed.sessionId}/book`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ athlete_name: 'Parent Journey Athlete', contact_phone: '5552220001', sms_consent: '1' }),
        redirect: 'manual',
      });
      assert.equal(bookRes.status, 303);
      const checkoutKey = /\/checkout\/([^/?#]+)/.exec(bookRes.headers.get('location') ?? '')?.[1];
      assert.ok(checkoutKey);

      const checkoutRes = await fetch(`${base}/c/${seed.coach.handle}/checkout/${checkoutKey}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'dropin' }),
        redirect: 'manual',
      });
      assert.equal(checkoutRes.status, 303, 'a successful drop-in starts the hosted buy link');
      const location = checkoutRes.headers.get('location');
      assert.match(location ?? '', /\/buy\/connect\/coachatron\//);

      const hook = await postStorePaid(base, {
        userId: buyerFromLocation(location),
        amountCents: 3500,
        paymentId: 'ch_journey',
      });
      assert.equal(hook.status, 200);

      const bookingRows = await db.query<{ status: string; payment_source: string }>(
        'select status, payment_source from booking where checkout_token = $1',
        [checkoutKey],
      );
      assert.equal(bookingRows.rows[0].status, 'booked');
      assert.equal(bookingRows.rows[0].payment_source, 'DropIn');

      const now = new Date();
      const { from: weekFrom, to: weekTo } = weekWindowUtc(now, seed.coach.tz, 0);
      const sessionAt = new Date(Math.min(now.getTime() + 2 * 60 * 60 * 1000, weekTo.getTime() - 1000));
      if (sessionAt > weekFrom) {
        await db.query('update session set starts_at_utc = $2 where id = $1', [seed.sessionId, sessionAt.toISOString()]);
      }

      // The coach's Money screen reflects the collection (SPEC.md example).
      // It counts this week's sessions; the seeded one is a day out, which on
      // a Sunday is next week, so it moves inside this week first.
      const { from, to } = weekWindowUtc(new Date(), 'America/Chicago', 0);
      const midWeek = new Date((from.getTime() + to.getTime()) / 2);
      await db.query('update session set starts_at_utc = $1 where id = $2', [midWeek.toISOString(), seed.sessionId]);
      const token = await (await import('../src/domain/auth.js')).createCoachSession(db, seed.coach.id);
      const moneyRes = await fetch(`${base}/app/payments`, { headers: { cookie: `cx_session=${token}` } });
      assert.equal(moneyRes.status, 200);
      const moneyHtml = await moneyRes.text();
      assert.match(moneyHtml, /Paid by clients<\/span><span>\$35\.00/);
    });
  });
});

test('journey 3: full session + a waiter triggers the overflow ask, coach 2, roster Y, offer accepted', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { capacity: 1 });
    const backup = await seedRosterMember(db, seed.coach.id, 'Backup Bailey', 0);

    await seedBookedSession(db, seed.sessionId, 'Athlete One', '+15553330001');
    await seedWaitlistEntry(db, seed.sessionId, 'Athlete Two', '+15553330002');
    await checkOverflow(db, seed.sessionId);

    // Exactly one SMS to the coach, no offer yet - the system proposes,
    // the coach disposes (SPEC.md §7.3).
    const askToCoach = relay.sms.filter((m) => m.to === seed.coach.phone);
    assert.equal(askToCoach.length, 1);
    const offersBeforeYes = await db.query<{ id: number }>('select id from offer where session_id = $1', [seed.sessionId]);
    assert.equal(offersBeforeYes.rows.length, 0);

    await withServer(async (base) => {
      const yesRes = await smsTo(base, seed.coach.phone, '2');
      assert.equal(yesRes.status, 200);

      const offers = await db.query<{ id: number; roster_member_id: number; state: string; token: string }>(
        'select id, roster_member_id, state, token from offer where session_id = $1',
        [seed.sessionId],
      );
      assert.equal(offers.rows.length, 1, 'exactly one offer, to the highest-priority roster member');
      assert.equal(offers.rows[0].roster_member_id, backup.id);
      assert.equal(relay.sms.filter((m) => m.to === backup.phone).length, 1);

      const memberYesRes = await smsTo(base, backup.phone, 'Y');
      assert.equal(memberYesRes.status, 200);

      const acceptedOffer = await db.query<{ state: string }>('select state from offer where id = $1', [offers.rows[0].id]);
      assert.equal(acceptedOffer.rows[0].state, 'accepted');

      const sessionRows = await db.query<{ assigned_roster_member_id: number }>(
        'select assigned_roster_member_id from session where id = $1',
        [seed.sessionId],
      );
      assert.equal(sessionRows.rows[0].assigned_roster_member_id, backup.id);
    });
  });
});

test('journey 4: a new coach talks their week in and publishes it, three decisions from Start', async () => {
  const { setComplete, resetComplete } = await import('../src/llm/complete.js');
  const { fakeComplete } = await import('./fakes/llm.js');
  setComplete(
    fakeComplete({
      coach_timezone: null,
      session_types: [{ key: 'k', name: 'Keeper Group', duration_min: 60, capacity: 8, price_cents: 3500, backup_pay_cents: null }],
      weekly: [
        { type_key: 'k', weekday: 2, time_local: '18:00', location: 'Field 3' },
        { type_key: 'k', weekday: 4, time_local: '18:00', location: 'Field 3' },
      ],
      packages: [],
      plans: [],
    }),
  );
  try {
    await withRelay(async (relay) => {
      const db = await freshDb();
      await withServer(async (base) => {
        // Decision 1: Start.
        const landing = await (await fetch(`${base}/`)).text();
        assert.match(landing, /Set it up/);
        assert.match(landing, /href="\/signin">Sign in</);
        await fetch(`${base}/signin/otp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ contact: '+15550004444', sms_consent: '1' }),
          redirect: 'manual',
        });
        const code = /code is (\d{6})/.exec(relay.sms.find((m) => m.to === '+15550004444')!.body)![1];
        const verify = await fetch(`${base}/signin/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ to: '+15550004444', code }),
          redirect: 'manual',
        });
        const pending = verify.headers.getSetCookie?.().find((c) => c.startsWith('cx_signin='))?.split(';')[0];
        const profile = await fetch(`${base}/signin/profile`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: pending! },
          body: JSON.stringify({ name: 'Dana Keeper', tz: 'America/Chicago' }),
          redirect: 'manual',
        });
        const cookie = extractSessionCookie(profile as unknown as Response);
        assert.match(await (await fetch(`${base}/app/schedule`, { headers: { cookie } })).text(), /Edit schedule/);

        // Decision 2: say the week, then "Set it up".
        await fetch(`${base}/app/setup`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({ text: 'Keeper group Tuesdays and Thursdays at 6 at Field 3, an hour, 8 kids, $35' }),
          redirect: 'manual',
        });

        // Decision 3: Publish.
        const draft = await db.query<{ id: number }>('select id from setup_draft');
        const published = await fetch(`${base}/app/setup/publish`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({ id: String(draft.rows[0].id) }),
          redirect: 'manual',
        });
        assert.equal(published.headers.get('location'), '/app/schedule?published=1');

        const handle = (await db.query<{ handle: string }>('select handle from coach')).rows[0].handle;
        const publicPage = await (await fetch(`${base}/c/${handle}`)).text();
        assert.match(publicPage, /Keeper Group/);
        assert.match(publicPage, /8 spots left/);
      });
    });
  } finally {
    resetComplete();
  }
});
