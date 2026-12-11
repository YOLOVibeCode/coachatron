import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { fakeComplete } from './fakes/llm.js';
import { scheduleUrlFor, seedBookedSession, seedCoachWithSession } from './helpers/fixtures.js';
import { handleCoachMessage } from '../src/domain/assistant.js';
import { createCoachSession } from '../src/domain/auth.js';
import { cancelScheduledSession, cancelSummary, previewSessionCancel } from '../src/domain/cancelSession.js';
import { addCalendarDays, zonedParts, zonedTimeToUtc } from '../src/domain/scheduling.js';
import { resetComplete, setComplete } from '../src/llm/complete.js';
import type { DbClient } from '../src/db/client.js';

/** QA on the Schedule and session pages: a cancel's result shows once and
 * names the session, the cancel looks and asks like the destructive action it
 * is, the listing checkbox is a normal checkbox, and the coach reads "clients". */

function tomorrowAt(tz: string, hour: number): Date {
  const p = zonedParts(new Date(), tz);
  const d = addCalendarDays(p.year, p.month, p.day, 1);
  return zonedTimeToUtc(d.year, d.month, d.day, hour, 0, tz);
}

async function bookWithCredit(db: DbClient, coachId: number, sessionId: number, athlete: string, phone: string): Promise<void> {
  const bookingId = await seedBookedSession(db, sessionId, athlete, phone);
  const credit = await db.query<{ id: number }>(
    "insert into credit (coach_id, contact_phone, remaining, source) values ($1, $2, 2, 'test') returning id",
    [coachId, phone],
  );
  await db.query("update booking set payment_source = 'PackageCredit', credit_id = $2 where id = $1", [bookingId, credit.rows[0].id]);
}

async function bookThree(db: DbClient, coachId: number, sessionId: number): Promise<void> {
  await bookWithCredit(db, coachId, sessionId, 'Sam Reyes', '+15550000101');
  await bookWithCredit(db, coachId, sessionId, 'Ana Diaz', '+15550000102');
  await bookWithCredit(db, coachId, sessionId, 'Lee Park', '+15550000103');
}

/** The words a coach reads: no styles, scripts or markup. */
function visibleText(page: string): string {
  return page
    .replace(/<style[\s\S]*?<\/style>/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<[^>]+>/g, ' ');
}

const post = (base: string, path: string, cookie: string, body: Record<string, string>) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
    redirect: 'manual',
  });

test('a cancel by text leaves no card on Schedule later', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { capacity: 6 });
    await db.query('update session set starts_at_utc = $1 where id = $2', [tomorrowAt(seed.coach.tz, 18).toISOString(), seed.sessionId]);
    setComplete(fakeComplete(new Error('the model must not run')));
    try {
      await handleCoachMessage(db, seed.coach, "cancel tomorrow's 6pm", 'sms');
      const done = await handleCoachMessage(db, seed.coach, 'Y', 'sms');
      assert.match(done.text, /^Goalkeeper Group, .+: Cancelled\. No clients had booked this session\.$/);
    } finally {
      resetComplete();
    }
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const schedule = await (await fetch(`${base}/app/schedule`, { headers: { cookie } })).text();
      assert.doesNotMatch(schedule, /class="card ask-reply"/);
      assert.doesNotMatch(schedule, /Cancelled\./);
      assert.doesNotMatch(schedule, /0 of 0/);
    });
  });
});

test('a cancel from Schedule shows its result once, naming the session, until the coach dismisses it or leaves', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { capacity: 6 });
    await db.query('update session set starts_at_utc = $1 where id = $2', [tomorrowAt(seed.coach.tz, 18).toISOString(), seed.sessionId]);
    await bookThree(db, seed.coach.id, seed.sessionId);
    // Another session keeps Schedule a schedule once this one is cancelled.
    await db.query("insert into session (session_type_id, starts_at_utc, tz, status) values ($1, $2, 'America/Chicago', 'scheduled')", [
      seed.sessionTypeId,
      new Date(tomorrowAt(seed.coach.tz, 9).getTime() + 2 * 24 * 3600 * 1000).toISOString(),
    ]);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    setComplete(fakeComplete(new Error('the model must not run')));
    try {
      await withServer(async (base) => {
        const ask = await post(base, '/app/schedule/ask', cookie, { text: "cancel tomorrow's 6pm" });
        assert.equal(ask.status, 303);
        assert.equal(ask.headers.get('location'), '/app/schedule?reply=1');

        const question = await (await fetch(`${base}/app/schedule?reply=1`, { headers: { cookie } })).text();
        assert.match(question, /Goalkeeper Group\? 3 clients, all will be texted\./);
        assert.match(question, /name="answer" value="yes"/);
        // A question waiting for Yes or No stays on Schedule until it is answered.
        assert.match(await (await fetch(`${base}/app/schedule`, { headers: { cookie } })).text(), /name="answer" value="yes"/);

        const pending = await db.query<{ id: number }>('select id from assistant_pending where coach_id = $1 and consumed_at is null', [
          seed.coach.id,
        ]);
        const yes = await post(base, '/app/schedule/confirm', cookie, { id: String(pending.rows[0].id), answer: 'yes' });
        assert.equal(yes.headers.get('location'), '/app/schedule?reply=1');

        const after = await (await fetch(`${base}/app/schedule?reply=1`, { headers: { cookie } })).text();
        assert.match(after, /class="card ask-reply"/);
        assert.match(after, /Goalkeeper Group, [^<]+: Cancelled\. 3 of 3 clients texted, 3 credits returned\./);
        assert.match(after, /<a href="\/app\/schedule">Dismiss<\/a>/);

        const left = await (await fetch(`${base}/app/schedule`, { headers: { cookie } })).text();
        assert.doesNotMatch(left, /class="card ask-reply"/);
        assert.doesNotMatch(left, /Cancelled\./);

        const empty = await post(base, '/app/schedule/ask', cookie, { text: '  ' });
        assert.equal(empty.headers.get('location'), '/app/schedule', 'an empty ask brings back no old reply');
      });
    } finally {
      resetComplete();
    }
    assert.equal(relay.sms.filter((m) => /cancelled/.test(m.body) && m.to !== seed.coach.phone).length, 3);
  });
});

test('the cancel summary says no clients had booked, or how many were texted and credits returned', () => {
  const base = { athletesNotified: 0, athletesEmailed: 0, athletesTotal: 0, creditsReturned: 0, dropInCredits: 0, unreached: [] };
  assert.equal(cancelSummary(base), 'Cancelled. No clients had booked this session.');
  assert.equal(
    cancelSummary({ ...base, athletesNotified: 3, athletesTotal: 3, creditsReturned: 3 }),
    'Cancelled. 3 of 3 clients texted, 3 credits returned.',
  );
  assert.equal(
    cancelSummary({ ...base, athletesNotified: 1, athletesTotal: 1, creditsReturned: 1 }),
    'Cancelled. 1 of 1 client texted, 1 credit returned.',
  );
});

test('the session page: a normal checkbox before its label, a note for clients, and an outlined Cancel apart from Back', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { capacity: 6 });
    await bookThree(db, seed.coach.id, seed.sessionId);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const detail = await (await fetch(`${base}/app/sessions/${seed.sessionId}`, { headers: { cookie } })).text();
      // The input sits inside its label, so tapping the words ticks the box.
      assert.match(detail, /<label class="check-row"><input type="checkbox" name="hide_from_public" value="1" \/> Hide from your booking page<\/label>/);
      assert.match(detail, /\.check-row input\[type="checkbox"\] \{[^}]*width: 20px;[^}]*min-height: 0;/);
      assert.match(detail, /<label for="listing_note">Note for clients on this date \(optional\)<\/label>/);
      assert.ok(detail.indexOf('id="listing_note"') < detail.indexOf('Save listing'), 'Save listing stays below the note');

      assert.match(detail, /<a class="action danger-outline" href="\/app\/sessions\/\d+\/cancel">Cancel session<\/a>/);
      assert.match(detail, /\.action\.danger-outline \{ background: transparent; color: var\(--alert\); border: 1px solid var\(--alert\); \}/);
      assert.match(detail, /<a class="action" href="\/app\/schedule">Back to schedule<\/a>/);

      const save = await fetch(`${base}/app/sessions/${seed.sessionId}/listing`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
        body: 'hide_from_public=1&listing_note=Bring+water',
        redirect: 'manual',
      });
      assert.equal(save.status, 303);
      const saved = await (await fetch(`${base}/app/sessions/${seed.sessionId}`, { headers: { cookie } })).text();
      assert.match(saved, /name="hide_from_public" value="1" checked \/> Hide from your booking page/);
      assert.match(saved, /value="Bring water"/);
    });
  });
});

test('pressing Cancel session asks first, with how many clients are texted and credits returned', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { capacity: 6 });
    await bookThree(db, seed.coach.id, seed.sessionId);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const confirm = await (await fetch(`${base}/app/sessions/${seed.sessionId}/cancel`, { headers: { cookie } })).text();
      assert.match(confirm, /Cancel Goalkeeper Group on [^<]+\? 3 clients will be texted and 3 credits returned\./);
      assert.match(confirm, /Confirm cancel/);
      const status = await db.query<{ status: string }>('select status from session where id = $1', [seed.sessionId]);
      assert.equal(status.rows[0].status, 'scheduled', 'looking at the question cancels nothing');
    });
    const preview = await previewSessionCancel(db, seed.sessionId);
    const result = await cancelScheduledSession(db, seed.coach.id, seed.sessionId);
    assert.equal(result.kind, 'cancelled');
    if (result.kind === 'cancelled') assert.equal(preview.credits, result.creditsReturned, 'the question promises what the cancel returns');
  });
});

test('a session with nobody booked says so after the cancel', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { capacity: 6 });
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const confirm = await (await fetch(`${base}/app/sessions/${seed.sessionId}/cancel`, { headers: { cookie } })).text();
      assert.match(confirm, /0 clients will be texted and 0 credits returned\./);
      await fetch(`${base}/app/sessions/${seed.sessionId}/cancel`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
        body: '',
        redirect: 'manual',
      });
      const detail = await (await fetch(`${base}/app/sessions/${seed.sessionId}`, { headers: { cookie } })).text();
      assert.match(visibleText(detail), /Cancelled\.\s+No clients had booked this session\./);
      assert.doesNotMatch(detail, /0 of 0/);
    });
  });
});

test('Schedule and the session pages say clients, never parents or athletes', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { capacity: 6 });
    await bookThree(db, seed.coach.id, seed.sessionId);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const check = async (path: string) => {
        const text = visibleText(await (await fetch(`${base}${path}`, { headers: { cookie } })).text());
        assert.doesNotMatch(text, /\b(parents?|athletes?)\b/i, path);
      };
      await check(await scheduleUrlFor(db, seed.sessionId));
      await check(`/app/sessions/${seed.sessionId}`);
      await check(`/app/sessions/${seed.sessionId}/cancel`);
      await fetch(`${base}/app/sessions/${seed.sessionId}/cancel`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
        body: '',
        redirect: 'manual',
      });
      await check(`/app/sessions/${seed.sessionId}`);
    });
  });
});
