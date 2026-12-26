import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { seedBookedSession, seedCoachWithSession, seedPackage, seedPlan } from './helpers/fixtures.js';
import { createCoachSession, updateCoachPublicPage } from '../src/domain/auth.js';
import { weekBoundsUtc } from '../src/domain/publicCoachPage.js';
import { zonedTimeToUtc } from '../src/domain/scheduling.js';

test('week 0 is the next 7 days from now, so a Saturday 9am next week is listed after 10:30', () => {
  const tz = 'America/Chicago';
  const now = zonedTimeToUtc(2026, 11, 28, 10, 30, tz);
  const { start, end } = weekBoundsUtc(tz, 0, now);
  assert.equal(start.getTime(), now.getTime());
  const todayNine = zonedTimeToUtc(2026, 11, 28, 9, 0, tz);
  const nextSaturdayNine = zonedTimeToUtc(2026, 12, 5, 9, 0, tz);
  assert.ok(todayNine < start, "today's 9am already passed");
  assert.ok(nextSaturdayNine >= start && nextSaturdayNine < end, "next Saturday's 9am is still this week");
  const week1 = weekBoundsUtc(tz, 1, now);
  assert.equal(week1.start.getTime(), end.getTime());
  assert.ok(nextSaturdayNine < week1.start, "next Saturday's 9am is not next week");
});

test('GET /c/:handle shows packs, policy, My bookings, and hides coach contact details', async () => {
  const db = await freshDb();
  const seed = await seedCoachWithSession(db, { priceCents: 1000, paymentsReady: true });
  await seedPackage(db, seed.coach.id, 10, 8500);
  await db.query('update coach set children_per_booking = 3 where id = $1', [seed.coach.id]);
  await withServer(async (base) => {
    const html = await (await fetch(`${base}/c/${seed.coach.handle}`)).text();
    assert.match(html, /<h2>Session packs<\/h2>/);
    assert.match(html, /Pay once, book them one at a time/);
    assert.match(html, /href="\/c\/[^/]+\/packages\/\d+\/book">Book<\/a>/);
    assert.match(html, /Save \$1\.50 per session/);
    assert.match(html, /compared with paying \$10\.00 each/);
    assert.match(html, new RegExp(`href="/c/${seed.coach.handle}/packages/`));
    assert.match(html, />Book<\/a>/);
    assert.match(html, /<div class="good-to-know">[\s\S]*Good to know[\s\S]*Cancel free up to 24 hours before[\s\S]*Up to 3 people per booking/);
    assert.match(html, /<a class="my-bookings" href="\/my">My bookings<\/a>/);
    assert.match(html, /<a class="public-inline-link" href="\/my">See all your sessions<\/a>/);
    assert.match(
      html,
      new RegExp(
        `<div class="public-top-actions">[\\s\\S]*<a class="action ghost" href="/c/${seed.coach.handle}/message">Message ${seed.coach.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
      ),
    );
    assert.match(html, /\$10\.00 per person/);
    assert.doesNotMatch(html, new RegExp(seed.coach.email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.doesNotMatch(html, /\+\d{10,}/);
  });
});

test('Save $X is omitted when the pack does not beat drop-in price', async () => {
  const db = await freshDb();
  const seed = await seedCoachWithSession(db, { priceCents: 1000, paymentsReady: true });
  await seedPackage(db, seed.coach.id, 10, 10000);
  await withServer(async (base) => {
    const html = await (await fetch(`${base}/c/${seed.coach.handle}`)).text();
    assert.match(html, /<h2>Session packs<\/h2>/);
    assert.doesNotMatch(html, /Save \$/);
    assert.doesNotMatch(html, /compared with paying/);
  });
});

test('payments closed shows banner, Not open buttons, and message link', async () => {
  const db = await freshDb();
  const seed = await seedCoachWithSession(db, { paymentsReady: false });
  await seedPackage(db, seed.coach.id, 10, 8500);
  await withServer(async (base) => {
    const html = await (await fetch(`${base}/c/${seed.coach.handle}`)).text();
    assert.match(html, /Booking is not open yet/);
    assert.match(html, /has not turned on payments/);
    assert.match(html, />Not open<\/button>/);
    assert.doesNotMatch(html, /href="[^"]+\/packages\/[^"]+\/book/);
    assert.doesNotMatch(html, /href="[^"]+\/book"/);
    assert.match(html, /\/c\/[^/]+\/message/);
  });
});

test('coach sets client contact channel on Pricing policy form', async () => {
  const db = await freshDb();
  const seed = await seedCoachWithSession(db);
  await withServer(async (base) => {
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    const saved = await fetch(`${base}/app/pricing/policy`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        cancel_window_hours: '24',
        children_per_booking: '2',
        client_contact_channel: 'email',
      }),
      redirect: 'manual',
    });
    assert.equal(saved.status, 303);
    const row = await db.query<{ client_contact_channel: string }>('select client_contact_channel from coach where id = $1', [
      seed.coach.id,
    ]);
    assert.equal(row.rows[0].client_contact_channel, 'email');
  });
});

test('POST /c/:handle/message delivers to the coach without exposing their address on the page', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { paymentsReady: false });
    await db.query('update coach set client_contact_channel = $2 where id = $1', [seed.coach.id, 'phone']);
    await withServer(async (base) => {
      const form = await (await fetch(`${base}/c/${seed.coach.handle}/message`)).text();
      assert.doesNotMatch(form, new RegExp(seed.coach.email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      if (seed.coach.phone) {
        assert.doesNotMatch(form, new RegExp(seed.coach.phone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      }

      const sent = await fetch(`${base}/c/${seed.coach.handle}/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          contact: 'pat@example.com',
          message: 'What age group is this for?',
        }),
      });
      assert.equal(sent.status, 200);
      assert.match(await sent.text(), /Message sent/);
      const toCoach = relay.sms.filter((m) => m.to === seed.coach.phone);
      assert.equal(toCoach.length, 1);
      assert.match(toCoach[0].body, /What age group/);
      assert.match(toCoach[0].body, /pat@example.com/);
    });
  });
});

test('one-time packs appear in the Session packs section with a book link', async () => {
  const db = await freshDb();
  const seed = await seedCoachWithSession(db, { paymentsReady: true });
  await seedPlan(db, seed.coach.id, 4, 3600);
  await withServer(async (base) => {
    const html = await (await fetch(`${base}/c/${seed.coach.handle}`)).text();
    assert.match(html, /Credits do not expire/);
    assert.match(html, /4 sessions for/);
    assert.match(html, new RegExp(`href="/c/${seed.coach.handle}/plans/`));
  });
});

test('public filters highlight the active type and session_packs hides sessions', async () => {
  const db = await freshDb();
  const seed = await seedCoachWithSession(db, { paymentsReady: true, priceCents: 3500 });
  await seedPackage(db, seed.coach.id, 5, 15000);
  await withServer(async (base) => {
    const path = `/c/${seed.coach.handle}`;
    const all = await (await fetch(`${base}${path}`)).text();
    assert.match(all, /aria-current="true">All</);
    assert.match(all, /Session packs/);
    // Four filters sit two by two on a narrow phone, never one per line.
    assert.match(all, /<nav class="btn-row public-filters public-filters--four" aria-label="Session type">/);
    assert.match(all, /\.public-filters \.action \{[^}]*width: auto;[^}]*white-space: nowrap;/);
    assert.match(all, /<h2 class="day-heading">/);
    assert.doesNotMatch(all, /GMT\+/);

    const packsOnly = await (await fetch(`${base}${path}?type=session_packs`)).text();
    assert.match(packsOnly, /aria-current="true">Session packs</);
    assert.doesNotMatch(packsOnly, /<h2 class="day-heading">/);
    assert.doesNotMatch(packsOnly, /Open sessions/);
    assert.match(packsOnly, /<h2>Session packs<\/h2>/);

    const coachNoPack = await seedCoachWithSession(db, { paymentsReady: true });
    const noPackHtml = await (await fetch(`${base}/c/${coachNoPack.coach.handle}`)).text();
    assert.doesNotMatch(noPackHtml, />Session packs<\/a>/);
    assert.match(noPackHtml, /<nav class="btn-row public-filters" aria-label="Session type">/);
  });
});

test('the booking and waitlist forms ask for the person coming, not an athlete or a child', async () => {
  const db = await freshDb();
  const seed = await seedCoachWithSession(db, { paymentsReady: true, priceCents: 3500, capacity: 1 });
  await withServer(async (base) => {
    const path = `${base}/c/${seed.coach.handle}/sessions/${seed.sessionId}/book`;
    const form = await (await fetch(path)).text();
    assert.match(form, /<label for="athlete_name">Name of the person coming<\/label>/);
    assert.doesNotMatch(form, /athlete(?!_name)/i);

    // A coach who takes several people per booking: any client, not only a parent.
    await db.query('update coach set children_per_booking = 3 where id = $1', [seed.coach.id]);
    await db.query('update session_type set capacity = 4 where coach_id = $1', [seed.coach.id]);
    const several = await (await fetch(path)).text();
    assert.match(several, /\$35 per person · up to 3 people \(\$105 total\)/);
    assert.match(several, /Booking for more than one person\? Up to 3 at once/);
    assert.match(several, /Each person takes a spot and is paid for separately/);
    assert.match(several, /<label for="athlete_name_2">Person 2 \(optional\)<\/label>/);
    const visible = several.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/class="[^"]*"/g, '');
    assert.doesNotMatch(visible, /\bchild(ren)?\b/i);
    await db.query('update coach set children_per_booking = 1 where id = $1', [seed.coach.id]);
    await db.query('update session_type set capacity = 1 where coach_id = $1', [seed.coach.id]);

    const missing = await fetch(path, { method: 'POST', body: new URLSearchParams({ athlete_name: '', contact_phone: '' }) });
    assert.equal(missing.status, 422);
    assert.match(await missing.text(), /Enter the name of the person coming and a valid phone number\./);

    await seedBookedSession(db, seed.sessionId, 'Sam Lee', '+15550000001');
    const waitlist = await (await fetch(path)).text();
    assert.match(waitlist, /Join the waitlist/);
    assert.match(waitlist, /<label for="athlete_name">Name of the person coming<\/label>/);
    assert.doesNotMatch(waitlist, /athlete(?!_name)/i);
  });
});

test('pack book GET returns a booking form when payments are open', async () => {
  const db = await freshDb();
  const seed = await seedCoachWithSession(db, { paymentsReady: true });
  await seedPackage(db, seed.coach.id, 10, 8500);
  const pkg = (await db.query<{ id: number }>('select id from package where coach_id = $1 order by id desc limit 1', [seed.coach.id])).rows[0];
  await withServer(async (base) => {
    const res = await fetch(`${base}/c/${seed.coach.handle}/packages/${pkg.id}/book`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /You are buying/);
    assert.match(body, new RegExp(`action="/c/${seed.coach.handle}/packages/${pkg.id}/book"`));
  });
});

test('public coach page shows the closed banner, coach copy, filters and week paging together', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { paymentsReady: false, priceCents: 3500, capacity: 1 });
    await updateCoachPublicPage(db, seed.coach.id, {
      publicBio: 'Elementary reading coach.',
      sessionsPlace: 'Online',
    });
    await seedPackage(db, seed.coach.id, 5, 15000);
    await withServer(async (base) => {
      const path = `/c/${seed.coach.handle}`;
      const html = await (await fetch(`${base}${path}`)).text();
      assert.match(html, /Booking is not open yet/);
      assert.match(html, /has not turned on payments/);
      assert.match(html, new RegExp(`<a class="action ghost" href="${path}/message">Message `));
      assert.doesNotMatch(html, /Ask a question/);
      assert.match(html, />Not open<\/button>/);
      assert.doesNotMatch(html, /Booking opens soon/);
      assert.match(html, /<a class="my-bookings" href="\/my">My bookings<\/a>/);
      assert.match(html, /<p class="public-bio">Elementary reading coach\.<\/p>/);
      assert.match(html, /\$35\.00 per session/);
      assert.match(html, /Sessions: Online/);
      assert.match(html, /Times are in /);
      assert.match(html, /<h2>Session packs<\/h2>/);
      assert.match(html, /Save \$5\.00 per session/);
      assert.match(html, /Cancel free up to 24 hours before/);
      assert.match(html, /<h2 class="day-heading">/);
      assert.match(html, /Available/);
      assert.match(html, /60 min/);
      assert.match(html, /Goalkeeper Group/);
      assert.match(html, new RegExp(`href="${path}\\?week=1">Show next week<`));

      const nextWeek = await (await fetch(`${base}${path}?week=1`)).text();
      assert.match(nextWeek, /No open sessions in this week/, "tomorrow's session is not in next week");
      assert.match(nextWeek, new RegExp(`href="${path}">Show this week<`));

      const groups = await (await fetch(`${base}${path}?type=group`)).text();
      assert.match(groups, /No open sessions in this week/, 'a one-on-one session is not a group');
      assert.match(groups, /Booking is not open yet/, 'the banner does not depend on the sessions shown');
      assert.doesNotMatch(groups, /<h2>Session packs<\/h2>/);
      const oneOnOne = await (await fetch(`${base}${path}?type=one_on_one`)).text();
      assert.match(oneOnOne, />Not open<\/button>/);
    });
  });
});

test('a weekly Saturday 9am still lists on the public page after 10:30 today', async () => {
  const db = await freshDb();
  const seed = await seedCoachWithSession(db, { paymentsReady: true, priceCents: 2500, capacity: 8 });
  const tz = 'America/Chicago';
  const inSixDays22h = new Date(Date.now() + (6 * 24 + 22) * 60 * 60 * 1000);
  await db.query('update session set starts_at_utc = $2, tz = $3 where id = $1', [
    seed.sessionId,
    inSixDays22h.toISOString(),
    tz,
  ]);
  await withServer(async (base) => {
    const html = await (await fetch(`${base}/c/${seed.coach.handle}`)).text();
    assert.match(html, /Goalkeeper Group/);
    assert.match(html, /\$25\.00 per person/);
    assert.doesNotMatch(html, /No open sessions in this week/);
  });
});

test('public coach page formats large one-on-one prices with commas and per session', async () => {
  const db = await freshDb();
  const seed = await seedCoachWithSession(db, { paymentsReady: true, priceCents: 400_000, capacity: 1 });
  await withServer(async (base) => {
    const html = await (await fetch(`${base}/c/${seed.coach.handle}`)).text();
    assert.match(html, /\$4,000\.00 per session/);
  });
});

test('coach can hide a session from the public page', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { paymentsReady: true });
    await db.query('update session set hide_from_public = true where id = $1', [seed.sessionId]);
    await withServer(async (base) => {
      const html = await (await fetch(`${base}/c/${seed.coach.handle}`)).text();
      assert.match(html, /No open sessions in this week/);
    });
  });
});