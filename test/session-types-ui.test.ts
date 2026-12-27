import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { seedBookedSession, seedCoachWithSession } from './helpers/fixtures.js';
import { createCoachSession } from '../src/domain/auth.js';
import { createWeeklySlots } from '../src/domain/scheduling.js';
import { POSTCARD_TOKENS_CSS } from '../src/lib/html.js';

function form(body: Record<string, string>, cookie?: string) {
  return {
    method: 'POST' as const,
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams(body),
    redirect: 'manual' as const,
  };
}

test('session types list shows card labels, pricing, and account chrome', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    await db.query(
      `insert into session_type (coach_id, name, duration_min, capacity, price_cents, active)
       values ($1, 'Solo tune-up', 60, 1, 1000, true)`,
      [seed.coach.id],
    );
    await createWeeklySlots(
      db,
      seed.sessionTypeId,
      seed.coach.tz,
      [
        { weekday: 2, timeLocal: '16:00' },
        { weekday: 4, timeLocal: '16:00' },
      ],
      new Date(),
    );
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const html = await (await fetch(`${base}/app/session-types`, { headers: { cookie } })).text();
      assert.match(html, /Edit details/);
      assert.match(html, /Set weekly times/);
      assert.match(html, /\$10 per session/);
      assert.match(html, /per person/);
      assert.match(html, /class="weekly-chips"/);
      assert.match(html, /type-delete-trigger/);
      assert.match(html, /Keep it/);
      assert.match(html, /coach-account-avatar/);
      const account = await (await fetch(`${base}/app/account`, { headers: { cookie } })).text();
      assert.equal((await fetch(`${base}/app/account`, { headers: { cookie } })).status, 200);
      assert.match(account, />Account</);
      assert.ok(account.includes(seed.coach.name));
    });
  });
});

test('session types list hides the create form until + New session type is opened', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const res = await fetch(`${base}/app/session-types`, { headers: { cookie } });
      const html = await res.text();
      assert.equal(res.status, 200);
      assert.match(html, /\+ New session type/);
      assert.match(html, /<details class="type-create">/);
      assert.doesNotMatch(html, /<details class="type-create" open/);
      assert.match(html, /one-on-one|up to \d+ spots/);
      assert.doesNotMatch(html, / athletes /);
      assert.match(html, /No weekly times yet/);
    });
  });
});

test('the tab, the page title, the new-type button and the back links all say Session types', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    const navOf = (page: string) => page.match(/<nav class="coach-nav"[^>]*>([\s\S]*?)<\/nav>/)?.[1] ?? '';
    await withServer(async (base) => {
      const list = await (await fetch(`${base}/app/session-types`, { headers: { cookie } })).text();
      assert.match(navOf(list), /<a href="\/app\/session-types" aria-current="page">Session types<\/a>/);
      assert.match(list, /<h1>Session types<\/h1>/);
      assert.match(list, /\+ New session type/);
      assert.doesNotMatch(navOf(list), />Types</);

      for (const path of ['/app/schedule', '/app/roster', '/app/pricing', '/app/payments']) {
        const nav = navOf(await (await fetch(`${base}${path}`, { headers: { cookie } })).text());
        assert.match(nav, /<a href="\/app\/session-types">Session types<\/a>/, path);
      }

      for (const path of [`/app/session-types/${seed.sessionTypeId}/edit`, `/app/session-types/${seed.sessionTypeId}/generate-week`]) {
        const page = await (await fetch(`${base}${path}`, { headers: { cookie } })).text();
        assert.match(page, /<a class="screen-back" href="\/app\/session-types">‹ Session types<\/a>/, path);
      }
    });
  });
});

test('on a phone the coach tabs stay on one row, each label whole', () => {
  const phone = POSTCARD_TOKENS_CSS.match(/@media \(max-width: 767px\) \{([\s\S]*?)\n {2}\}/)?.[1] ?? '';
  assert.match(phone, /\.coach-nav \{[^}]*flex-wrap: nowrap/);
  assert.match(phone, /\.coach-header \.coach-nav \{ flex-basis: 100%; \}/);
  assert.match(POSTCARD_TOKENS_CSS, /\.coach-nav a \{[^}]*white-space: nowrap/);
  assert.match(POSTCARD_TOKENS_CSS, /@media \(max-width: 359px\) \{\s*\.coach-nav \{[^}]*font-size: 0\.7rem/);
});

test('create confirms the next step, defaults duration, and rejects duplicate names', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const omitted = await fetch(
        `${base}/app/session-types`,
        form({ name: 'Evening group', capacity: '6', price_dollars: '40' }, cookie),
      );
      assert.equal(omitted.status, 303);
      const createdLoc = omitted.headers.get('location') ?? '';
      const createdPage = await (await fetch(`${base}${createdLoc}`, { headers: { cookie } })).text();
      assert.match(createdPage, /Evening group added/);
      assert.match(createdPage, /\/app\/session-types\/\d+\/generate-week/);

      const dup = await fetch(
        `${base}/app/session-types`,
        form({ name: 'Evening group', duration_min: '60', capacity: '6', price_dollars: '40' }, cookie),
      );
      assert.equal(dup.status, 422);
      assert.match(await dup.text(), /already have a session type with this name/);
      const n = await db.query<{ c: string }>(
        `select count(*)::text as c from session_type where coach_id = $1 and lower(btrim(name)) = 'evening group' and active`,
        [seed.coach.id],
      );
      assert.equal(n.rows[0].c, '1');
    });
  });
});

test('weekly times page uses day picker and compact per-day rows', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const html = await (await fetch(`${base}/app/session-types/${seed.sessionTypeId}/generate-week`, { headers: { cookie } })).text();
      assert.match(html, /class="weekday-picker"/);
      assert.match(html, /class="weekday-pick"/);
      assert.match(html, /class="weekday-day-panel"/);
      assert.match(html, /id="weekly-no-days"/);
      assert.match(html, /class="screen-back" href="\/app\/session-types">‹ Session types/);
      assert.match(html, /<button type="submit" disabled>Choose a day and time<\/button>/);
    });
  });
});

test('weekly times page shows empty state when nothing is saved yet', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const created = await fetch(`${base}/app/session-types`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Empty weekly',
          duration_min: '45',
          capacity: '2',
          price_dollars: '25',
        }),
        redirect: 'manual',
      });
      assert.equal(created.status, 303);
      const id = Number(/created=(\d+)/.exec(created.headers.get('location') ?? '')![1]);
      const html = await (await fetch(`${base}/app/session-types/${id}/generate-week`, { headers: { cookie } })).text();
      assert.match(html, /No days picked yet\./);
      assert.doesNotMatch(html, /class="weekday-pick weekday-pick--on"/);
      assert.match(html, /<p id="weekly-no-days" class="muted weekly-no-days">No days picked yet\./);
    });
  });
});

test('delete retires an empty type but refuses when upcoming sessions are booked', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    await seedBookedSession(db, seed.sessionId, 'Sam', '+15550001111');
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const blocked = await fetch(`${base}/app/session-types/${seed.sessionTypeId}/delete`, form({}, cookie));
      assert.equal(blocked.status, 422);
      assert.match(await blocked.text(), /upcoming sessions with bookings/);

      const extra = await fetch(
        `${base}/app/session-types`,
        form({ name: 'Unused type', duration_min: '45', capacity: '4', price_dollars: '20' }, cookie),
      );
      assert.equal(extra.status, 303);
      const loc = extra.headers.get('location') ?? '';
      const idMatch = /created=(\d+)/.exec(loc);
      assert.ok(idMatch, loc);
      const typeId = Number(idMatch![1]);

      const removed = await fetch(`${base}/app/session-types/${typeId}/delete`, form({}, cookie));
      assert.equal(removed.status, 303);
      const active = await db.query<{ active: boolean }>('select active from session_type where id = $1', [typeId]);
      assert.equal(active.rows[0].active, false);
    });
  });
});

test('open session type edit: heading, compact fields, weekly panel, and footer', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    await createWeeklySlots(
      db,
      seed.sessionTypeId,
      seed.coach.tz,
      [
        { weekday: 1, timeLocal: '16:00' },
        { weekday: 3, timeLocal: '16:00' },
        { weekday: 5, timeLocal: '16:00' },
      ],
      new Date(),
    );
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const bad = await fetch(
        `${base}/app/session-types/${seed.sessionTypeId}/edit`,
        form(
          {
            name: 'Goalkeeper Group',
            duration_min: '60',
            capacity: '0',
            price_dollars: '35',
          },
          cookie,
        ),
      );
      assert.equal(bad.status, 422);
      const body = (await bad.text()).replace(/<style>[\s\S]*?<\/style>/, '');
      const cards = body.split('<div class="card">').slice(1);
      const card = cards.find((c) => c.includes(`edit-${seed.sessionTypeId}-name`)) ?? '';
      assert.match(card, /<details class="type-edit" open>/);
      assert.match(card, /<h2 class="type-edit-heading">Edit Goalkeeper Group<\/h2>/);
      assert.match(card, new RegExp(`<div class="type-form-row">[\\s\\S]*?edit-${seed.sessionTypeId}-duration_min`));
      assert.match(card, /class="muted type-spots-hint">1 means one-on-one\./);
      assert.match(card, /<div class="type-weekly-panel">[\s\S]*?Weekly times/);
      assert.match(
        card,
        new RegExp(
          `<strong>Mon, Wed, Fri · 4:00pm</strong>[\\s\\S]*?href="/app/session-types/${seed.sessionTypeId}/generate-week">Set weekly times`,
        ),
      );
      assert.doesNotMatch((card.match(/<details class="type-edit" open>[\s\S]*?<\/details>/) ?? [''])[0], /weekly-chips/);
      assert.match(
        card,
        new RegExp(
          `<div class="btn-row type-form-footer">[\\s\\S]*?Save changes[\\s\\S]*?href="/app/session-types">Cancel[\\s\\S]*?class="text-link text-link--hover" href="/app/session-types/${seed.sessionTypeId}/edit#locations">Saved locations`,
        ),
      );
    });
  });
});

test('session type edit styles hide summary chips and standalone weekly link while open', () => {
  const css = POSTCARD_TOKENS_CSS;
  assert.match(css, /\.card:has\(details\.type-edit\[open\]\) > \.type-summary \{ display: none; \}/);
  assert.match(css, /\.card:has\(details\.type-edit\[open\]\) \.type-weekly-standalone \{ display: none; \}/);
  assert.match(css, /details\.type-optional\[open\] > summary::after \{ content: '▴'; \}/);
  assert.match(css, /\.btn-row\.type-form-footer \.text-link--hover/);
});

test('deleting a type stops its weekly times and cancels its empty upcoming sessions', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await createWeeklySlots(db, seed.sessionTypeId, seed.coach.tz, [{ weekday: 3, timeLocal: '17:00' }], new Date());
    await withServer(async (base) => {
      const removed = await fetch(`${base}/app/session-types/${seed.sessionTypeId}/delete`, form({}, cookie));
      assert.equal(removed.status, 303);
    });
    const slots = await db.query<{ n: string }>(
      'select count(*)::text as n from weekly_slot where session_type_id = $1 and active',
      [seed.sessionTypeId],
    );
    assert.equal(slots.rows[0].n, '0');
    const bookable = await db.query<{ n: string }>(
      "select count(*)::text as n from session where session_type_id = $1 and status = 'scheduled' and starts_at_utc > now()",
      [seed.sessionTypeId],
    );
    assert.equal(bookable.rows[0].n, '0', 'no upcoming session of a removed type is left to book');
  });
});
