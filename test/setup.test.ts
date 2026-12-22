import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { fakeComplete } from './fakes/llm.js';
import { seedCoachWithSession } from './helpers/fixtures.js';
import { resetComplete, setComplete } from '../src/llm/complete.js';
import { createCoach, createCoachSession, type CoachRow } from '../src/domain/auth.js';
import { describeWeekly, renderSetupPreview, validateSetupPlan, type ExistingType } from '../src/domain/setup.js';
import type { ChatMessage } from '../src/llm/schema.js';
import type { DbClient } from '../src/db/client.js';
import { postSignedSms } from './helpers/sms-webhook.js';

const WEEK = {
  coach_timezone: null,
  session_types: [
    { key: 'keeper', name: 'Keeper Group', duration_min: 60, capacity: 8, price_cents: 3500, backup_pay_cents: 8000 },
    { key: 'private', name: 'Private Lesson', duration_min: 45, capacity: null, price_cents: 7000, backup_pay_cents: null },
  ],
  weekly: [
    { type_key: 'keeper', weekday: 2, time_local: '18:00', location: 'Field 3' },
    { type_key: 'keeper', weekday: 4, time_local: '18:00', location: 'Field 3' },
    { type_key: 'private', weekday: 6, time_local: '09:00', location: null },
    { type_key: 'private', weekday: 6, time_local: '10:00', location: null },
  ],
  packages: [{ name: '10-pack', credits: 10, price_cents: 30000, expires_days: null }],
  plans: [],
};

function withWeek(overrides: Record<string, unknown>) {
  return { ...structuredClone(WEEK), ...overrides };
}

async function newCoach(db: DbClient, phone = '+15550009999'): Promise<{ coach: CoachRow; cookie: string }> {
  const coach = await createCoach(db, { phone, name: 'Dana Keeper', email: '', tz: 'America/Chicago' });
  const { grantSmsConsent } = await import('../src/domain/sms-consent.js');
  await grantSmsConsent(db, phone);
  return { coach, cookie: `cx_session=${await createCoachSession(db, coach.id)}` };
}

async function post(base: string, path: string, cookie: string, body: Record<string, string>): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
    redirect: 'manual',
  });
}

async function count(db: DbClient, sql: string, params: unknown[] = []): Promise<number> {
  const result = await db.query<{ n: string }>(`select count(*)::text as n from ${sql}`, params);
  return Number(result.rows[0].n);
}

// ---- validateSetupPlan: the product decides what the model's output means ----

test('a full week validates with no questions; a private lesson defaults to 1 athlete', () => {
  const { plan, questions } = validateSetupPlan(WEEK, []);
  assert.deepEqual(questions, []);
  assert.equal(plan.session_types.length, 2);
  assert.equal(plan.session_types[1].capacity, 1);
  assert.equal(plan.session_types[1].duration_min, 45);
  assert.equal(plan.weekly.length, 4);
  assert.equal(plan.packages.length, 1);
});

test('a missing price or headcount becomes a question, never a guess', () => {
  const raw = withWeek({
    session_types: [
      { key: 'keeper', name: 'Keeper Group', duration_min: null, capacity: null, price_cents: null, backup_pay_cents: null },
    ],
    weekly: [{ type_key: 'keeper', weekday: 2, time_local: '18:00', location: null }],
  });
  const { plan, questions } = validateSetupPlan(raw, []);
  assert.deepEqual(questions, ['What do you charge for Keeper Group?', 'How many athletes fit in Keeper Group?']);
  assert.equal(plan.session_types[0].price_cents, null);
  assert.equal(plan.session_types[0].duration_min, 60);
});

test('bad days, bad times, unknown types, and duplicates are dropped; times are normalized', () => {
  const raw = withWeek({
    weekly: [
      { type_key: 'keeper', weekday: 9, time_local: '18:00', location: null },
      { type_key: 'keeper', weekday: 2, time_local: '25:00', location: null },
      { type_key: 'keeper', weekday: 2, time_local: '04:00', location: null },
      { type_key: 'nobody', weekday: 2, time_local: '18:00', location: null },
      { type_key: 'keeper', weekday: 3, time_local: '6:30', location: null },
      { type_key: 'keeper', weekday: 3, time_local: '06:30', location: null },
    ],
  });
  const { plan } = validateSetupPlan(raw, []);
  assert.deepEqual(
    plan.weekly.map((w) => [w.weekday, w.time_local]),
    [[3, '06:30']],
  );
});

test('limits hold, and garbage from the model is survivable', () => {
  const many = Array.from({ length: 10 }, (_, i) => ({
    key: `t${i}`,
    name: `Type ${i}`,
    duration_min: 60,
    capacity: 4,
    price_cents: 2000,
    backup_pay_cents: null,
  }));
  assert.equal(validateSetupPlan(withWeek({ session_types: many, weekly: [] }), []).plan.session_types.length, 6);
  for (const junk of [null, 'hello', 42, { session_types: 'nope' }]) {
    const { plan, questions } = validateSetupPlan(junk, []);
    assert.equal(plan.session_types.length, 0);
    assert.match(questions[0], /What do you coach/);
  }
  const noTimes = validateSetupPlan(withWeek({ weekly: [] }), []);
  assert.deepEqual(noTimes.questions, ['What days and times do you run each week?']);
});

test('a type the coach already has is reused, not duplicated or re-asked', () => {
  const existing: ExistingType[] = [
    { id: 5, name: 'Keeper Group', duration_min: 90, capacity: 10, price_cents: 4000, backup_pay_cents: null },
  ];
  const raw = withWeek({
    session_types: [
      { key: 'k', name: 'keeper group', duration_min: null, capacity: null, price_cents: null, backup_pay_cents: null },
    ],
    weekly: [{ type_key: 'k', weekday: 5, time_local: '17:00', location: null }],
  });
  const { plan, questions } = validateSetupPlan(raw, existing);
  assert.deepEqual(questions, []);
  assert.equal(plan.session_types[0].existing_id, 5);
  assert.equal(plan.session_types[0].price_cents, 4000);
});

test('a real time zone is kept; a made-up one becomes a question', () => {
  assert.equal(validateSetupPlan(withWeek({ coach_timezone: 'America/Denver' }), []).plan.coach_timezone, 'America/Denver');
  const bad = validateSetupPlan(withWeek({ coach_timezone: 'Mars/Olympus' }), []);
  assert.equal(bad.plan.coach_timezone, null);
  assert.match(bad.questions[0], /time zone/);
});

test('the preview is written by the product from the plan', () => {
  const { plan } = validateSetupPlan(WEEK, []);
  const coach = {
    id: 1,
    handle: 'dana-keeper',
    name: 'Dana',
    email: '',
    phone: '+1',
    tz: 'America/Chicago',
    connect_recipient_key: null,
    texts_consent_prompt_dismissed_at: null,
  };
  const preview = renderSetupPreview(plan, coach, new Date('2026-10-20T12:00:00Z')).value;
  assert.match(preview, /Keeper Group/);
  assert.match(preview, /60 min · 8 clients · \$35 · backup pays \$80/);
  assert.match(preview, /Tue &amp; Thu 6:00pm · Field 3/);
  assert.match(preview, /45 min · 1 client · \$70/);
  assert.match(preview, /Sat 9:00am/);
  assert.match(preview, /10-pack: 10 sessions for \$300/);
  assert.match(preview, /First session: Tue, Oct 20, 6:00 PM\. Times in Central Time\./);
  assert.match(preview, /\/c\/dana-keeper/);
  assert.deepEqual(describeWeekly(plan.weekly.filter((w) => w.type_key === 'private')), ['Sat 9:00am', 'Sat 10:00am']);
});

// ---- The screen and the SMS ----

test('talk, refine, publish: nothing is written until Publish, and Publish runs once', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const { coach, cookie } = await newCoach(db);
    const moved = withWeek({
      weekly: [...WEEK.weekly.slice(0, 1), { type_key: 'keeper', weekday: 4, time_local: '18:30', location: 'Field 3' }, ...WEEK.weekly.slice(2)],
    });
    const llm = fakeComplete((req: { messages: ChatMessage[] }) =>
      req.messages[1].content.includes('6:30') ? moved : WEEK,
    );
    setComplete(llm);
    try {
      await withServer(async (base) => {
        const empty = await (await fetch(`${base}/app/schedule`, { headers: { cookie } })).text();
        assert.match(empty, /Edit schedule/);
        assert.match(empty, /<textarea/);

        const said = await post(base, '/app/setup', cookie, { text: 'Keeper group Tuesdays and Thursdays at 6...' });
        assert.equal(said.status, 303);
        assert.equal(said.headers.get('location'), '/app/schedule?setup=1');
        assert.equal(await count(db, 'session'), 0, 'a draft writes nothing to the schedule');

        const preview = await (await fetch(`${base}/app/schedule`, { headers: { cookie } })).text();
        assert.match(preview, /Edit schedule/);
        assert.match(preview, /Tue &amp; Thu 6:00pm · Field 3/);
        assert.match(preview, /<button type="submit">Publish<\/button>/);

        await post(base, '/app/setup', cookie, { text: 'make Thursday 6:30' });
        const system = (llm.calls[1] as { messages: ChatMessage[] }).messages[0].content;
        assert.match(system, /Current setup: \{/);
        assert.match(system, /"Keeper Group"/);
        assert.equal(await count(db, 'setup_draft'), 1, 'a refinement updates the same draft');
        const refined = await (await fetch(`${base}/app/schedule`, { headers: { cookie } })).text();
        assert.match(refined, /Thu 6:30pm · Field 3/);

        const draftId = String((await db.query<{ id: number }>('select id from setup_draft')).rows[0].id);
        const published = await post(base, '/app/setup/publish', cookie, { id: draftId });
        assert.equal(published.headers.get('location'), '/app/schedule?published=1');
        assert.equal(await count(db, 'session_type where coach_id = $1', [coach.id]), 2);
        assert.equal(await count(db, 'weekly_slot'), 4);
        assert.equal(await count(db, 'package where coach_id = $1', [coach.id]), 1);
        assert.ok(await count(db, 'session') >= 32, 'about 8 weeks of four weekly times');
        const pay = await db.query<{ backup_pay_cents: number }>("select backup_pay_cents from session_type where name = 'Keeper Group'");
        assert.equal(pay.rows[0].backup_pay_cents, 8000);

        const sessionsBefore = await count(db, 'session');
        const again = await post(base, '/app/setup/publish', cookie, { id: draftId });
        assert.equal(again.headers.get('location'), '/app/schedule?setup=1&e=stale');
        assert.equal(await count(db, 'session'), sessionsBefore);
        assert.equal(await count(db, 'session_type'), 2);

        const live = await (await fetch(`${base}/app/schedule?published=1`, { headers: { cookie } })).text();
        assert.match(live, /You're live/);
        assert.match(live, /Clients can(&#39;|')t book yet/);
        assert.match(live, /<a class="action" href="\/app\/payments">Connect payments<\/a>/);
        assert.match(live, /<span class="action ghost" aria-disabled="true">Share<\/span>/);
        assert.doesNotMatch(live, /<a class="action" href="sms:\?&amp;body=Book%20with%20me/);

        const publicPage = await (await fetch(`${base}/c/${coach.handle}`)).text();
        assert.match(publicPage, /Keeper Group/);
        assert.match(publicPage, /Private Lesson/);
      });
    } finally {
      resetComplete();
    }
  });
});

test('an open question blocks Publish until it is answered', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const { cookie } = await newCoach(db);
    const noPrice = withWeek({
      session_types: [{ ...WEEK.session_types[0], price_cents: null }, WEEK.session_types[1]],
    });
    setComplete(fakeComplete(noPrice));
    try {
      await withServer(async (base) => {
        await post(base, '/app/setup', cookie, { text: 'keeper group tues and thurs at 6' });
        const page = await (await fetch(`${base}/app/schedule`, { headers: { cookie } })).text();
        assert.match(page, /<label for="setup-text">What do you charge for Keeper Group\?<\/label>/);
        assert.doesNotMatch(page, />Publish</);

        const draftId = String((await db.query<{ id: number }>('select id from setup_draft')).rows[0].id);
        const forced = await post(base, '/app/setup/publish', cookie, { id: draftId });
        assert.equal(forced.headers.get('location'), '/app/schedule?setup=1&e=stale');
        assert.equal(await count(db, 'session'), 0);

        await post(base, '/app/setup/discard', cookie, { id: draftId });
        const fresh = await (await fetch(`${base}/app/schedule`, { headers: { cookie } })).text();
        assert.match(fresh, /Edit schedule/);
      });
    } finally {
      resetComplete();
    }
  });
});

test('after a failed setup, the box keeps the latest text the coach submitted', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const { cookie } = await newCoach(db);
    // Neither names a day or a time, so the model's failure stands for both.
    const original = 'keeper group for the young ones';
    const edited = 'Keeper group for the young ones, an hour, 8 athletes, $35';
    setComplete(fakeComplete(new Error('timeout')));
    try {
      await withServer(async (base) => {
        const first = await post(base, '/app/setup', cookie, { text: original });
        assert.equal(first.headers.get('location'), '/app/schedule?setup=1&e=read');
        const start1 =
          (first.headers.getSetCookie?.() ?? []).find((c) => c.startsWith('cx_start='))?.split(';')[0] ?? '';
        assert.ok(start1, 'failed setup saves the week in cx_start');
        const joined = `${cookie}; ${start1}`;

        const second = await post(base, '/app/setup', joined, { text: edited });
        assert.equal(second.headers.get('location'), '/app/schedule?setup=1&e=read');
        const start2 =
          (second.headers.getSetCookie?.() ?? []).find((c) => c.startsWith('cx_start='))?.split(';')[0] ?? '';
        const page = await (
          await fetch(`${base}/app/schedule?setup=1&e=read`, {
            headers: { cookie: `${cookie}; ${start2}` },
          })
        ).text();
        assert.ok(page.includes(`>${edited}<`), 'the textarea shows the edited week');
        assert.ok(!page.includes(`>${original}<`), 'not the earlier attempt');
      });
    } finally {
      resetComplete();
    }
  });
});

const CONVERSATIONAL_TUTOR_WEEK = {
  coach_timezone: null,
  session_types: [
    {
      key: 'tutor',
      name: 'Science/Math tutor',
      duration_min: 60,
      capacity: 5,
      price_cents: 1500,
      backup_pay_cents: null,
    },
  ],
  weekly: [
    { type_key: 'tutor', weekday: 1, time_local: '17:00', location: null },
    { type_key: 'tutor', weekday: 2, time_local: '17:00', location: null },
    { type_key: 'tutor', weekday: 3, time_local: '17:00', location: null },
    { type_key: 'tutor', weekday: 4, time_local: '17:00', location: null },
    { type_key: 'tutor', weekday: 5, time_local: '17:00', location: null },
  ],
  packages: [],
  plans: [],
};

test('a conversational tutor week becomes a draft, not a read error', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const { cookie } = await newCoach(db);
    setComplete(fakeComplete(CONVERSATIONAL_TUTOR_WEEK));
    try {
      await withServer(async (base) => {
        const said = await post(base, '/app/setup', cookie, {
          text: 'Science/Math tutor, available from Monday to Friday between 5PM to 8PM. Can handle 5 students, $15 per hour',
        });
        assert.equal(said.headers.get('location'), '/app/schedule?setup=1');
        assert.equal(await count(db, 'setup_draft'), 1);
        const page = await (await fetch(`${base}/app/schedule?setup=1`, { headers: { cookie } })).text();
        assert.match(page, /Science\/Math tutor/);
        assert.doesNotMatch(page, /couldn&#39;t read that/);
      });
    } finally {
      resetComplete();
    }
  });
});

test('a model failure or a spent budget falls back to the forms, never a 500', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const { coach, cookie } = await newCoach(db);
    const broken = fakeComplete(new Error('timeout'));
    setComplete(broken);
    try {
      await withServer(async (base) => {
        // No day or time in it, so the text alone cannot make a draft either.
        const keeperText = 'keeper group for the young ones';
        const failed = await post(base, '/app/setup', cookie, { text: keeperText });
        assert.equal(failed.headers.get('location'), '/app/schedule?setup=1&e=read');
        const startCookie = failed.headers.get('set-cookie') ?? '';
        assert.match(startCookie, /cx_start=/);
        const mergedCookie = startCookie ? `${cookie}; ${startCookie.split(';')[0].trim()}` : cookie;
        const page = await (await fetch(`${base}/app/schedule?setup=1&e=read`, { headers: { cookie: mergedCookie } })).text();
        assert.match(page, /id="setup-form"/);
        assert.match(page, /class="error setup-field-error">I couldn&#39;t read that/);
        assert.match(page, new RegExp(`<textarea[^>]*>${keeperText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</textarea>`));
        assert.match(page, /class="text-link" href="\/app\/session-types">Set up with a form instead/);
        assert.match(page, /box above/);
        assert.doesNotMatch(page, /box below/);
        assert.equal(await count(db, 'setup_draft'), 0);

        for (let i = 0; i < 30; i += 1) {
          await db.query('insert into assistant_model_call (coach_id, called_at) values ($1, now())', [coach.id]);
        }
        const callsBefore = broken.calls.length;
        const capped = await post(base, '/app/setup', cookie, { text: 'keeper group' });
        assert.equal(capped.headers.get('location'), '/app/schedule?setup=1&e=cap');
        assert.equal(broken.calls.length, callsBefore, 'the model is not called past the cap');
      });
    } finally {
      resetComplete();
    }
  });
});

const JAM_TUTOR_TEXT =
  'I tutor elementary students on Tuesdays and Thursdays at 4 PM. We work on multiplication, fractions, and word problems. Each group has up to 5 students, and sessions are 1 hour at $6 per student. I offer one-on-one high school tutoring on Saturdays at 9 AM, 10 AM, and 11 AM for algebra and geometry. Each session is 1 hour and costs $10, or $85 for a 10-session package.';

const TUTOR_WEEK = {
  coach_timezone: null,
  session_types: [
    {
      key: 'elem',
      name: 'Elementary group',
      duration_min: 60,
      capacity: 5,
      price_cents: 600,
      backup_pay_cents: null,
    },
    {
      key: 'hs',
      name: 'High school one-on-one',
      duration_min: 60,
      capacity: 1,
      price_cents: 1000,
      backup_pay_cents: null,
    },
  ],
  weekly: [
    { type_key: 'elem', weekday: 2, time_local: '16:00', location: null },
    { type_key: 'elem', weekday: 4, time_local: '16:00', location: null },
    { type_key: 'hs', weekday: 6, time_local: '09:00', location: null },
    { type_key: 'hs', weekday: 6, time_local: '10:00', location: null },
    { type_key: 'hs', weekday: 6, time_local: '11:00', location: null },
  ],
  packages: [{ name: '10-session package', credits: 10, price_cents: 8500, expires_days: null }],
  plans: [],
};

test('Jam tutor week: two session types, times, and 10-pack reach Publish', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const { cookie } = await newCoach(db);
    setComplete(fakeComplete(TUTOR_WEEK));
    try {
      await withServer(async (base) => {
        const said = await post(base, '/app/setup', cookie, { text: JAM_TUTOR_TEXT });
        assert.equal(said.status, 303);
        assert.equal(said.headers.get('location'), '/app/schedule?setup=1');
        const page = await (await fetch(`${base}/app/schedule?setup=1`, { headers: { cookie } })).text();
        assert.match(page, /Elementary group/);
        assert.match(page, /High school one-on-one/);
        assert.match(page, /Tue &amp; Thu 4:00pm/);
        assert.match(page, /Sat 9:00am/);
        assert.match(page, /10-session package: 10 sessions for \$85/);
        assert.match(page, /<button type="submit">Publish<\/button>/);
      });
    } finally {
      resetComplete();
    }
  });
});

test('a second publish does not duplicate an identical session package', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const { coach, cookie } = await newCoach(db);
    const dupPackWeek = {
      ...structuredClone(WEEK),
      packages: [{ name: 'Ten session bundle', credits: 10, price_cents: 30000, expires_days: null }],
    };
    setComplete(
      fakeComplete((req) => {
        const msg = (req as { messages: ChatMessage[] }).messages.at(-1)?.content ?? '';
        return msg.includes('again') ? dupPackWeek : WEEK;
      }),
    );
    try {
      await withServer(async (base) => {
        await post(base, '/app/setup', cookie, { text: 'week one' });
        const draftId = String((await db.query<{ id: number }>('select id from setup_draft')).rows[0].id);
        await post(base, '/app/setup/publish', cookie, { id: draftId });

        await post(base, '/app/setup', cookie, { text: 'add the ten pack again' });
        const draft2 = (await db.query<{ id: number }>('select id from setup_draft order by id desc')).rows[0];
        await post(base, '/app/setup/publish', cookie, { id: String(draft2.id) });

        const pricing = await (await fetch(`${base}/app/pricing`, { headers: { cookie } })).text();
        const removeButtons = pricing.match(/Yes, remove this package/g) ?? [];
        assert.equal(
          await count(db, 'package where coach_id = $1 and credits = 10 and price_cents = 30000', [coach.id]),
          1,
        );
        assert.ok(removeButtons.length <= 1, 'at most one session-package card on pricing');
      });
    } finally {
      resetComplete();
    }
  });
});

test('schedule without payments shows a banner and does not promote sharing', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const { cookie } = await newCoach(db);
    setComplete(fakeComplete(WEEK));
    try {
      await withServer(async (base) => {
        await post(base, '/app/setup', cookie, { text: 'keeper group' });
        const draftId = String((await db.query<{ id: number }>('select id from setup_draft')).rows[0].id);
        await post(base, '/app/setup/publish', cookie, { id: draftId });
        const live = await (await fetch(`${base}/app/schedule`, { headers: { cookie } })).text();
        assert.match(live, /payments-banner/);
        assert.match(live, /Clients can(&#39;|')t book yet/);
        assert.match(live, /<button type="button" class="ghost" disabled>Copy link<\/button>/);
        assert.match(live, /<span class="action ghost" aria-disabled="true">Share<\/span>/);
        assert.doesNotMatch(live, /<a class="action" href="sms:\?/);
        assert.match(live, /schedule-edit/);
        assert.match(live, /Describe a whole new week/);
      });
    } finally {
      resetComplete();
    }
  });
});

test('setup with an existing schedule says it adds, not replaces', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seeded = await seedCoachWithSession(db);
    const cookie = `cx_session=${await createCoachSession(db, seeded.coach.id)}`;
    setComplete(fakeComplete(WEEK));
    try {
      await withServer(async (base) => {
        const page = await (await fetch(`${base}/app/schedule?setup=1`, { headers: { cookie } })).text();
        assert.match(page, /adds to your current schedule/);
        assert.match(page, /Edit schedule/);
      });
    } finally {
      resetComplete();
    }
  });
});

test('by SMS, a coach with no schedule gets a draft and one short reply; a scheduled coach does not', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const { coach } = await newCoach(db, '+15550008888');
    const llm = fakeComplete(WEEK);
    setComplete(llm);
    try {
      await withServer(async (base) => {
        const sms = (from: string, body: string) => postSignedSms(base, { From: from, Body: body });

        await sms(coach.phone, 'Keeper group Tuesdays and Thursdays at 6 at Field 3, an hour, 8 kids, $35');
        const replies = relay.sms.filter((m) => m.to === coach.phone);
        assert.equal(replies.length, 1);
        assert.match(replies[0].body, /Got it: 2 session types, 4 times a week\. Check it and tap Publish:/);
        assert.ok(replies[0].body.length <= 160);
        assert.equal(await count(db, 'setup_draft where coach_id = $1', [coach.id]), 1);
        assert.equal(await count(db, 'session'), 0);

        const scheduled = await seedCoachWithSession(db);
        const setupCalls = llm.calls.length;
        await sms(scheduled.coach.phone, 'what is my week');
        assert.equal(llm.calls.length, setupCalls, 'a scheduled coach goes to the assistant pattern layer');
        assert.equal(await count(db, 'setup_draft where coach_id = $1', [scheduled.coach.id]), 0);
      });
    } finally {
      resetComplete();
    }
  });
});

test('Edit schedule setup shows in-box voice control, neutral example, and no keyboard-mic hint', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const { cookie } = await newCoach(db);
    await withServer(async (base) => {
      const page = await (await fetch(`${base}/app/schedule`, { headers: { cookie } })).text();
      assert.doesNotMatch(page, /Tap the mic on your keyboard/);
      assert.match(page, /id="setup-voice"/);
      assert.match(page, /id="setup-voice-status"/);
      assert.match(page, /class="setup-week-field"/);
      assert.match(page, /SpeechRecognition/);
      assert.match(page, /Listening… tap the mic again when you.re done/);
      assert.match(page, /placeholder="Math tutoring Mondays and Wednesdays at 4pm/);
      assert.match(page, /class="text-link" href="\/app\/session-types">Set up with a form instead/);
    });
  });
});
