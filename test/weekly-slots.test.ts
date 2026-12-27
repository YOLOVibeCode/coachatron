import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { scheduleUrlFor, seedBookedSession, seedCoachWithSession } from './helpers/fixtures.js';
import { createCoachSession } from '../src/domain/auth.js';
import {
  createWeeklySlots,
  deactivateSlot,
  ensureSlotSessions,
  topUpAllSlots,
  zonedParts,
} from '../src/domain/scheduling.js';
import type { DbClient } from '../src/db/client.js';
import { clockTime } from '../src/lib/input.js';
import { WEEKLY_TIMES_COUNT_JS } from '../src/routes/coach.js';
import vm from 'node:vm';

const TZ = 'America/Chicago';
// Tuesday Oct 20 2026, 7am in Chicago. Chicago leaves daylight time on Nov 1.
const NOW = new Date('2026-10-20T12:00:00Z');

async function slotSessions(db: DbClient, slotId: number): Promise<Array<{ starts_at_utc: string; status: string }>> {
  const result = await db.query<{ starts_at_utc: string; status: string }>(
    'select starts_at_utc, status from session where weekly_slot_id = $1 order by starts_at_utc',
    [slotId],
  );
  return result.rows;
}

test('a weekly slot fills 8 weeks ahead at the same local time across the DST change', async () => {
  const db = await freshDb();
  const seed = await seedCoachWithSession(db);
  const [slot] = await createWeeklySlots(db, seed.sessionTypeId, TZ, [{ weekday: 2, timeLocal: '18:00' }], NOW);

  const sessions = await slotSessions(db, slot.id);
  // Oct 20 through Dec 15: nine Tuesdays inside the 56-day horizon.
  assert.equal(sessions.length, 9);
  for (const s of sessions) {
    const local = zonedParts(new Date(s.starts_at_utc), TZ);
    assert.equal(local.weekday, 2);
    assert.equal(local.hour, 18);
    assert.equal(local.minute, 0);
  }
  // Before and after Nov 1 the UTC hour differs by one; the local time does not.
  assert.equal(new Date(sessions[0].starts_at_utc).toISOString(), '2026-10-20T23:00:00.000Z');
  assert.equal(new Date(sessions[2].starts_at_utc).toISOString(), '2026-11-04T00:00:00.000Z');
});

test('top-up is idempotent and adds one more week as time passes', async () => {
  const db = await freshDb();
  const seed = await seedCoachWithSession(db);
  const [slot] = await createWeeklySlots(db, seed.sessionTypeId, TZ, [{ weekday: 4, timeLocal: '17:30' }], NOW);
  const before = (await slotSessions(db, slot.id)).length;

  assert.equal(await ensureSlotSessions(db, slot, TZ, NOW), 0);
  assert.equal(await topUpAllSlots(db, NOW), 0);
  assert.equal((await slotSessions(db, slot.id)).length, before);

  const weekLater = new Date(NOW.getTime() + 7 * 24 * 60 * 60 * 1000);
  assert.equal(await topUpAllSlots(db, weekLater), 1);
});

test('a time already past today is skipped', async () => {
  const db = await freshDb();
  const seed = await seedCoachWithSession(db);
  // 6am Tuesday has already passed at 7am Tuesday.
  const [slot] = await createWeeklySlots(db, seed.sessionTypeId, TZ, [{ weekday: 2, timeLocal: '06:00' }], NOW);
  const first = (await slotSessions(db, slot.id))[0];
  assert.equal(zonedParts(new Date(first.starts_at_utc), TZ).day, 27);
});

test('removing a slot cancels its empty sessions and keeps booked ones', async () => {
  const db = await freshDb();
  const seed = await seedCoachWithSession(db);
  const [slot] = await createWeeklySlots(db, seed.sessionTypeId, TZ, [{ weekday: 2, timeLocal: '18:00' }], NOW);
  const ids = await db.query<{ id: number }>('select id from session where weekly_slot_id = $1 order by starts_at_utc', [slot.id]);
  await seedBookedSession(db, ids.rows[1].id, 'Sam Reyes', '+15550000001');

  assert.equal(await deactivateSlot(db, seed.coach.id + 999, slot.id, NOW), null, 'another coach cannot remove it');
  assert.equal(await deactivateSlot(db, seed.coach.id, slot.id, NOW), 1);

  const sessions = await slotSessions(db, slot.id);
  assert.equal(sessions.filter((s) => s.status === 'scheduled').length, 1);
  assert.equal(sessions.filter((s) => s.status === 'cancelled').length, sessions.length - 1);
  assert.equal(await topUpAllSlots(db, new Date(NOW.getTime() + 14 * 24 * 60 * 60 * 1000)), 0);
});

test('weekly times screen: add with a location, list, remove; schedule links each session', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const addRes = await fetch(`${base}/app/session-types/${seed.sessionTypeId}/generate-week`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ day_2: '1', time_2: '18:00', day_4: '1', time_4: '18:00', location: 'Field 3' }),
        redirect: 'manual',
      });
      assert.equal(addRes.status, 303);
      const addLoc = addRes.headers.get('location') ?? '';
      assert.ok(addLoc.startsWith(`/app/session-types/${seed.sessionTypeId}/generate-week?`));
      assert.match(addLoc, /added=2/);
      assert.match(addLoc, /labels=Tue\+6%3A00pm%3B\+Thu\+6%3A00pm/);

      const slots = await db.query<{ id: number }>('select id from weekly_slot where session_type_id = $1 and active', [
        seed.sessionTypeId,
      ]);
      assert.equal(slots.rows.length, 2);
      const located = await db.query<{ n: string }>(
        "select count(*)::text as n from session where location_text = 'Field 3'",
      );
      assert.ok(Number(located.rows[0].n) >= 16, 'expected about 8 weeks of Tue and Thu sessions');

      const confirmPage = await (
        await fetch(`${base}${addRes.headers.get('location')}`, { headers: { cookie } })
      ).text();
      assert.match(confirmPage, /<strong>Added 2 weekly times\.<\/strong> Tue 6:00pm, Thu 6:00pm\./);
      assert.match(confirmPage, /<a href="\/app\/schedule">See your schedule<\/a>/);
      assert.match(confirmPage, /<a href="#weekly-times-form">Add more times<\/a>/);

      const page = await (await fetch(`${base}/app/session-types/${seed.sessionTypeId}/generate-week`, { headers: { cookie } })).text();
      assert.match(page, /class="screen-back" href="\/app\/session-types">‹ Session types/);
      assert.match(page, /class="weekly-type-name"><strong>/);
      assert.match(page, /class="muted weekly-policy-note"/);
      assert.match(page, /up to 2 spots/);
      assert.doesNotMatch(page, / athletes/);
      assert.match(page, /Sessions are created 8 weeks ahead and kept up to date\. Existing bookings are never changed\./);
      assert.match(page, /placeholder="e\.g\. Field 3, or Zoom link"/);
      assert.match(page, /id="weekly-times-form"/);
      assert.match(page, /Tap each day you run it, then pick its start time\./);
      assert.match(page, /<button type="submit" disabled>Choose a day and time<\/button>/);
      assert.doesNotMatch(page, /Tick each day you run it, then pick its start time\.\s*<\/p>\s*<div class="weekday-picker"[\s\S]*<ul class="weekly-chips" aria-label="Current weekly times"/);
      assert.match(page, /class="weekday-picker"/);
      assert.match(page, /class="weekday-pick weekday-pick--on"[\s\S]*data-day="2"/);
      assert.match(page, /class="weekday-times"[^>]*data-day="2"[^>]*data-label="Tue"[^>]*data-has-saved="1"[^>]*data-saved-times="1800"/);
      assert.match(page, /weekly-times-form/);
      assert.doesNotMatch(page, /<ul class="weekly-chips" aria-label="Current weekly times"/);
      assert.match(page, new RegExp(`class="weekday-saved-remove" href="/app/session-types/${seed.sessionTypeId}/slots/\\d+/remove" aria-label="Remove Tue 6:00pm">`));
      assert.doesNotMatch(page, /<form method="post" action="[^"]*\/slots\/\d+\/remove"/, 'removing starts with a confirmation, not a one-tap post');
      assert.match(page, /class="weekday-pick"[^>]*data-day="6"[^>]*aria-pressed="false"/);
      assert.match(page, /class="weekday-day-panel"[^>]*data-day="6"[^>]*hidden/);
      assert.match(page, /\+ Add time/);
      assert.match(page, /6:00pm · Field 3/);
      assert.match(
        page,
        new RegExp(`6:00pm · Field 3</span>\\s*<a class="weekday-saved-remove" href="/app/session-types/${seed.sessionTypeId}/slots/\\d+/remove" aria-label="Remove Thu 6:00pm">×</a>`),
        'each saved time on its day row opens the same remove confirmation',
      );
      assert.match(page, /<datalist id="weekly-start-times">/);
      for (const quarter of ['16:00', '16:15', '16:30', '16:45']) {
        assert.match(page, new RegExp(`<option value="${quarter}">`), quarter);
      }
      assert.doesNotMatch(page, /<option value="16:05">/);
      assert.doesNotMatch(page, /<input type="time"[^>]*\bstep=/, 'any minute can still be typed');
      assert.doesNotMatch(page, /has been removed/);
      assert.match(page, /<option value="18:00">6:00pm<\/option>/);
      assert.doesNotMatch(page.replace(/ value="\d\d:\d\d"/g, ''), /18:00/);

      const confirmRemove = await (
        await fetch(`${base}/app/session-types/${seed.sessionTypeId}/slots/${slots.rows[0].id}/remove`, {
          headers: { cookie },
        })
      ).text();
      assert.match(confirmRemove, /Remove weekly time\?/);
      assert.match(confirmRemove, /nobody booked are cancelled/);
      assert.match(confirmRemove, /already have bookings stay on your schedule/);
      assert.equal(
        (await db.query('select id from weekly_slot where session_type_id = $1 and active', [seed.sessionTypeId])).rows.length,
        2,
        'opening the confirmation removes nothing',
      );

      const schedule = await (await fetch(`${base}${await scheduleUrlFor(db, seed.sessionId)}`, { headers: { cookie } })).text();
      assert.match(schedule, /href="\/app\/sessions\/\d+"/);
      assert.match(schedule, /class="coach-nav"/);
      assert.match(schedule, /0 of 2 spots booked/);

      const removeRes = await fetch(`${base}/app/session-types/${seed.sessionTypeId}/slots/${slots.rows[0].id}/remove`, {
        method: 'POST',
        headers: { cookie },
        redirect: 'manual',
      });
      assert.equal(removeRes.status, 303);
      const active = await db.query<{ id: number }>('select id from weekly_slot where session_type_id = $1 and active', [
        seed.sessionTypeId,
      ]);
      assert.equal(active.rows.length, 1);

      const removedLoc = removeRes.headers.get('location') ?? '';
      assert.match(removedLoc, new RegExp(`removed=${slots.rows[0].id}`));
      const afterRemove = await (await fetch(`${base}${removedLoc}`, { headers: { cookie } })).text();
      const removedTime = await db.query<{ weekday: number }>('select weekday from weekly_slot where id = $1', [slots.rows[0].id]);
      const gone = removedTime.rows[0].weekday === 2 ? 'Tue' : 'Thu';
      const stays = gone === 'Tue' ? 'Thu' : 'Tue';
      assert.match(afterRemove, new RegExp(`<strong>${gone} 6:00pm has been removed\\.</strong>`));
      assert.doesNotMatch(afterRemove, new RegExp(`Remove ${gone} 6:00pm`));
      assert.match(afterRemove, new RegExp(`Remove ${stays} 6:00pm`));
      assert.match(afterRemove, /6:00pm · Field 3/);

      const stillActive = await (
        await fetch(`${base}/app/session-types/${seed.sessionTypeId}/generate-week?removed=${active.rows[0].id}`, { headers: { cookie } })
      ).text();
      assert.doesNotMatch(stillActive, /has been removed/, 'a time that is still on the schedule is never called removed');

      const empty = await fetch(`${base}/app/session-types/${seed.sessionTypeId}/generate-week`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({}),
      });
      assert.equal(empty.status, 422);
      assert.match(await empty.text(), /Pick at least one day and time\./);
    });
  });
});

test('weekly times take a clock time from 00:00 to 23:59, and a time already there keeps its place', async () => {
  for (const [raw, read] of [['18:30', '18:30'], ['18:30:00', '18:30'], ['00:00', '00:00'], ['23:59', '23:59']]) {
    assert.equal(clockTime(raw), read, raw);
  }
  for (const raw of ['24:00', '25:99', '18:60', '6:30', '6pm', '', '18:30:61']) {
    assert.equal(clockTime(raw), null, raw);
  }
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    const slotRows = async () =>
      (
        await db.query<{ weekday: number; time_local: string; location_text: string | null }>(
          'select weekday, time_local, location_text from weekly_slot where session_type_id = $1 and active order by weekday',
          [seed.sessionTypeId],
        )
      ).rows;
    await withServer(async (base) => {
      const post = (body: Record<string, string>) =>
        fetch(`${base}/app/session-types/${seed.sessionTypeId}/generate-week`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify(body),
          redirect: 'manual',
        });

      const late = await post({ day_2: '1', time_2: '25:99' });
      assert.equal(late.status, 422);
      assert.match(await late.text(), /Tue: use a time from 00:00 to 23:59\./);
      assert.deepEqual(await slotRows(), []);

      assert.equal((await post({ day_2: '1', time_2: '18:00', location: 'Field 3' })).status, 303);
      const moved = await post({ day_2: '1', time_2: '18:00', day_4: '1', time_4: '18:00', location: 'Field 9' });
      assert.equal(moved.status, 422);
      assert.match(await moved.text(), /Tue 6:00pm \(at Field 3\) is already a weekly time and keeps its place, so nothing was added\./);
      assert.deepEqual(await slotRows(), [{ weekday: 2, time_local: '18:00', location_text: 'Field 3' }], 'Thursday was not added either');
      const placed = await db.query<{ location_text: string | null }>('select distinct location_text from session where weekly_slot_id is not null');
      assert.deepEqual(placed.rows, [{ location_text: 'Field 3' }]);

      for (const again of [{ day_2: '1', time_2: '18:00', location: 'Field 3' }, { day_2: '1', time_2: '18:00' }]) {
        const dup = await post(again);
        assert.equal(dup.status, 422);
        assert.match(await dup.text(), /Tue 6:00pm is already a weekly time, so nothing was added\./);
      }
      assert.equal((await slotRows()).length, 1);

      // Saturday at 9, 10 and 11, as on Tell me your week; a time entered twice counts once.
      assert.equal((await post({ day_6: '1', time_6: '09:00', time_6_1: '10:00', time_6_2: '11:00', time_6_3: '10:00' })).status, 303);
      assert.deepEqual(
        (await slotRows()).filter((r) => r.weekday === 6).map((r) => r.time_local.slice(0, 5)).sort(),
        ['09:00', '10:00', '11:00'],
      );
      // Extra times on a day that is not ticked are ignored.
      assert.equal((await post({ day_1: '1', time_1: '07:00', time_5_1: '08:00' })).status, 303);
      assert.equal((await slotRows()).filter((r) => r.weekday === 5).length, 0);
    });
  });
});

test('the add button counts only new day-and-time pairs, and says to choose one until there is one', () => {
  type Day = { ticked: boolean; saved: string[]; times: string[] };
  const run = (days: Array<Day | null>) => {
    const out = vm.runInNewContext(`${WEEKLY_TIMES_COUNT_JS}; var n = countNewTimes(days); ({ n: n, label: addButtonLabel(n) })`, { days });
    return { n: out.n as number, label: out.label as string };
  };
  const day = (ticked: boolean, times: string[], saved: string[] = []): Day => ({ ticked, saved, times });

  assert.deepEqual(run([]), { n: 0, label: 'Choose a day and time' });
  assert.deepEqual(run([day(true, [''])]), { n: 0, label: 'Choose a day and time' }, 'ticked with no time');
  assert.deepEqual(run([day(false, ['18:00'])]), { n: 0, label: 'Choose a day and time' }, 'a time on a day not ticked');
  // The Jam: every ticked day is already saved and nothing new is set.
  assert.deepEqual(
    run([day(false, [], ['1800']), day(false, [], ['1800', '1900'])]),
    { n: 0, label: 'Choose a day and time' },
  );
  assert.deepEqual(run([day(false, ['18:00'], ['1800'])]), { n: 0, label: 'Choose a day and time' }, 'a time the day already has');

  assert.deepEqual(run([day(true, ['18:00'])]), { n: 1, label: 'Add 1 time' });
  assert.deepEqual(run([day(true, ['18:00']), null, day(true, ['18:00', '19:30'])]), { n: 3, label: 'Add 3 times' });
  assert.deepEqual(run([day(true, ['18:00', '18:00'])]), { n: 1, label: 'Add 1 time' }, 'the same time twice is one');
  assert.deepEqual(run([day(false, ['18:00', '19:00'], ['1800'])]), { n: 1, label: 'Add 1 time' }, 'a new time on a saved day');
});
