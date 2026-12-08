import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { fakeComplete } from './fakes/llm.js';
import { resetComplete, setComplete } from '../src/llm/complete.js';
import { createCoach, createCoachSession, type CoachRow } from '../src/domain/auth.js';
import { handleSetupMessage, validateSetupPlan } from '../src/domain/setup.js';
import { missingSetupDetails, parseSetupText } from '../src/domain/setupFallback.js';
import type { ChatMessage } from '../src/llm/schema.js';
import type { DbClient } from '../src/db/client.js';

/** When the setup model fails on a first description, or reads nothing
 * from it, the product reads the text itself into the same shape. Nothing
 * here calls a model. */

const JAM_TEXT =
  "Ako na ka, masin niyo, it's a thousand days, mga isang bata na binayo, please. Mondays and Wednesdays at 4 p.m., 45 minutes, up to 4 elementary students, $15 per student. Private Math Lessons on Saturdays at 10 a.m., 45 minutes, $25. 4 Lesson Package for $85. Lessons cover basic arithmetic, addition, subtraction, multiplication, division, fractions, and problem solving. Thank you. Thank you.";

async function newCoach(db: DbClient): Promise<{ coach: CoachRow; cookie: string }> {
  const coach = await createCoach(db, { phone: '+15550007777', name: 'Ana Tutor', email: '', tz: 'America/Chicago' });
  return { coach, cookie: `cx_session=${await createCoachSession(db, coach.id)}` };
}

async function post(base: string, cookie: string, text: string): Promise<Response> {
  return fetch(`${base}/app/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ text }),
    redirect: 'manual',
  });
}

function startCookie(res: Response): string {
  return (res.headers.getSetCookie?.() ?? []).find((c) => c.startsWith('cx_start='))?.split(';')[0] ?? '';
}

test('the Jam tutor description reads into two session types, their times, and a pack, with nothing guessed', () => {
  const { plan, questions } = validateSetupPlan(parseSetupText(JAM_TEXT), []);
  assert.deepEqual(questions, []);
  assert.deepEqual(
    plan.session_types.map((t) => [t.name, t.duration_min, t.capacity, t.price_cents]),
    [
      ['Group session', 45, 4, 1500],
      ['Private Math Lessons', 45, 1, 2500],
    ],
  );
  assert.deepEqual(
    plan.weekly.map((w) => [w.weekday, w.time_local]),
    [
      [1, '16:00'],
      [3, '16:00'],
      [6, '10:00'],
    ],
  );
  assert.deepEqual(plan.packages.map((p) => [p.credits, p.price_cents]), [[4, 8500]]);
});

test('natural speech: weekday ranges, word numbers, half hours, windows, per-student and per-hour prices', () => {
  const tutor = validateSetupPlan(
    parseSetupText('Science/Math tutor, available from Monday to Friday between 5PM and 8PM. Can handle five students, $15 per hour'),
    [],
  );
  assert.equal(tutor.plan.session_types[0].name, 'Science/Math tutor');
  assert.equal(tutor.plan.session_types[0].capacity, 5);
  assert.equal(tutor.plan.session_types[0].price_cents, 1500);
  assert.deepEqual(
    tutor.plan.weekly.map((w) => [w.weekday, w.time_local]),
    [1, 2, 3, 4, 5].map((d) => [d, '17:00']),
    'a window is one start time, not a session at 8pm',
  );

  const pitching = validateSetupPlan(parseSetupText('Pitching lessons Wednesday six thirty, half an hour, one kid, sixty dollars'), []);
  assert.deepEqual(pitching.plan.weekly.map((w) => w.time_local), ['18:30']);
  assert.equal(pitching.plan.session_types[0].duration_min, 30);
  assert.equal(pitching.plan.session_types[0].price_cents, 6000);

  const privates = validateSetupPlan(parseSetupText('Privates Saturday morning at 9 10 and 11, 45 minutes, $70.'), []);
  assert.deepEqual(privates.plan.weekly.map((w) => w.time_local), ['09:00', '10:00', '11:00']);

  const short = validateSetupPlan(parseSetupText('keeper group tues and thurs at 6, an hour, 8 kids, $35'), []);
  assert.deepEqual(short.plan.weekly.map((w) => [w.weekday, w.time_local]), [
    [2, '18:00'],
    [4, '18:00'],
  ]);

  const each = validateSetupPlan(
    parseSetupText('One-on-one tutoring Saturdays at 9 AM. Each session is 1 hour and costs $10, or $85 for a 10-session package.'),
    [],
  );
  assert.equal(each.plan.session_types[0].price_cents, 1000, 'the per-session price is kept next to a pack');
  assert.deepEqual(each.plan.packages.map((p) => [p.credits, p.price_cents]), [[10, 8500]]);
});

test('a missing price or headcount stays a question, never a guess', () => {
  const { plan, questions } = validateSetupPlan(parseSetupText('Group training Tuesday and Thursday at six, an hour'), []);
  assert.equal(plan.session_types[0].price_cents, null);
  assert.equal(plan.session_types[0].capacity, null);
  assert.ok(questions.some((q) => /What do you charge/.test(q)));
  assert.ok(questions.some((q) => /How many/.test(q)));
});

test('every eval utterance reads into at least one session type', () => {
  const cases = (JSON.parse(readFileSync(new URL('../eval/setup-utterances.json', import.meta.url), 'utf8')) as {
    cases: Array<{ id: string; text: string; draft_text?: string }>;
  }).cases.filter((c) => !c.draft_text);
  for (const c of cases) {
    const { plan } = validateSetupPlan(parseSetupText(c.text), []);
    assert.ok(plan.session_types.length > 0, `${c.id}: ${c.text}`);
    assert.ok(plan.weekly.length > 0, `${c.id} has weekly times`);
  }
});

test('a description with no schedule in it names what is missing', () => {
  assert.deepEqual(missingSetupDetails('I coach soccer and the kids love it'), [
    'which days',
    'a start time with am or pm',
    'how long a session runs',
    'the price',
  ]);
  assert.deepEqual(missingSetupDetails('Keeper group Tuesdays at 6pm, an hour, $35'), []);
  assert.deepEqual(missingSetupDetails('Keeper group Tuesdays, an hour, $35'), ['a start time with am or pm']);
});

test('the model failing on a usable description still makes a draft from the text the coach submitted', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const { coach } = await newCoach(db);
    const llm = fakeComplete(new Error('timeout'));
    setComplete(llm);
    try {
      const result = await handleSetupMessage(db, coach, JAM_TEXT, 'web');
      assert.equal(result.kind, 'draft');
      assert.equal(result.kind === 'draft' && result.draft.plan.session_types.length, 2);
      const log = await db.query<{ outcome: string }>("select outcome from assistant_log where layer = 'setup' order by id");
      assert.deepEqual(log.rows.map((r) => r.outcome), ['error', 'fallback']);
    } finally {
      resetComplete();
    }
  });
});

test('the model reading nothing from a usable description falls back to the text too', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const { coach } = await newCoach(db);
    setComplete(fakeComplete({ coach_timezone: null, session_types: [], weekly: [], packages: [], plans: [] }));
    try {
      const result = await handleSetupMessage(db, coach, 'Swim lessons Tuesday at 4pm, 30 minutes, 4 kids, $25', 'web');
      assert.equal(result.kind, 'draft');
      assert.equal(result.kind === 'draft' && result.draft.plan.session_types[0].name, 'Swim lessons');
    } finally {
      resetComplete();
    }
  });
});

test('a refinement the model fails on does not replace the open draft', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const { coach } = await newCoach(db);
    setComplete(fakeComplete(new Error('timeout')));
    try {
      assert.equal((await handleSetupMessage(db, coach, 'Keeper group Tuesdays at 6pm, an hour, 8 kids, $35', 'web')).kind, 'draft');
      const again = await handleSetupMessage(db, coach, 'also add Thursdays at 7pm', 'web');
      assert.equal(again.kind, 'error');
      const plan = (await db.query<{ plan: string }>('select plan from setup_draft')).rows[0].plan;
      assert.match(plan, /Keeper group/);
    } finally {
      resetComplete();
    }
  });
});

test('Set it up sends the latest edited text, and a failed read says what that text is missing', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const { cookie } = await newCoach(db);
    const llm = fakeComplete(new Error('timeout'));
    setComplete(llm);
    try {
      await withServer(async (base) => {
        const first = await post(base, cookie, 'I tutor math and my students love it');
        assert.equal(first.headers.get('location'), '/app/schedule?setup=1&e=read');
        const edited = 'I tutor math and my students love it. $20 for an hour.';
        const second = await post(base, `${cookie}; ${startCookie(first)}`, edited);
        assert.equal(second.headers.get('location'), '/app/schedule?setup=1&e=read');
        assert.equal((llm.calls.at(-1) as { messages: ChatMessage[] }).messages[1].content, edited, 'the edit is what was read');

        const page = await (
          await fetch(`${base}/app/schedule?setup=1&e=read`, { headers: { cookie: `${cookie}; ${startCookie(second)}` } })
        ).text();
        assert.ok(page.includes(`>${edited}<`), 'the edit stays in the box');
        assert.match(page, /I didn&#39;t find which days and a start time with am or pm\./);
        assert.doesNotMatch(page, /I didn&#39;t find[^<]*the price/, 'the price the coach added is not asked for again');

        const fixed = await post(base, `${cookie}; ${startCookie(second)}`, 'I tutor math on Mondays at 4pm, an hour, 3 students, $20');
        assert.equal(fixed.headers.get('location'), '/app/schedule?setup=1', 'the same model failure now makes a draft');
        const preview = await (await fetch(`${base}/app/schedule?setup=1`, { headers: { cookie } })).text();
        assert.match(preview, />Publish</);
      });
    } finally {
      resetComplete();
    }
  });
});
