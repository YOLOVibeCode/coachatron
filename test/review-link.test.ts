import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleCoachMessage } from '../src/domain/assistant.js';
import { resetComplete, setComplete } from '../src/llm/complete.js';
import { addCalendarDays, zonedParts, zonedTimeToUtc } from '../src/domain/scheduling.js';
import { freshDb } from './helpers/db.js';
import { seedCoachWithSession } from './helpers/fixtures.js';
import { withRelay } from './helpers/relay.js';
import { withServer } from './helpers/server.js';
import { fakeComplete } from './fakes/llm.js';
import type { ClassifiedIntent } from '../src/llm/schema.js';

function tomorrowAt(tz: string, hour: number): Date {
  const p = zonedParts(new Date(), tz);
  const d = addCalendarDays(p.year, p.month, p.day, 1);
  return zonedTimeToUtc(d.year, d.month, d.day, hour, 0, tz);
}

function addIntent(sessionTypeId: number, when: string): ClassifiedIntent {
  return {
    intent: 'session.add',
    confidence: 0.95,
    session_id: null,
    session_type_id: sessionTypeId,
    session_type: null,
    when,
    new_when: null,
    location: null,
    reason: null,
    source: 'model',
  };
}

test('a texted change links to the schedule, signed in, before it is kept', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    const when = tomorrowAt(seed.coach.tz, 18);
    await db.query('update session set starts_at_utc = $1 where id = $2', [when.toISOString(), seed.sessionId]);
    setComplete(fakeComplete(addIntent(seed.sessionTypeId, new Date(when.getTime() + 60 * 60_000).toISOString())));
    try {
      const ask = await handleCoachMessage(db, seed.coach, 'add another group at 7', 'sms');
      assert.equal(ask.kind, 'confirm');
      const token = /\/go\/([a-f0-9]{32})/.exec(ask.text)?.[1];
      assert.ok(token, ask.text);
      await withServer(async (base) => {
        const open = await fetch(`${base}/go/${token}`, { redirect: 'manual' });
        assert.equal(open.status, 303);
        assert.equal(open.headers.get('location'), '/app/schedule');
        const cookie = open.headers.getSetCookie().find((c) => c.startsWith('cx_session='));
        assert.ok(cookie);
        const schedule = await fetch(`${base}/app/schedule`, { headers: { cookie: cookie.split(';')[0] } });
        const html = await schedule.text();
        assert.match(html, /Proposed change/);
        assert.match(html, /Nothing changes until you choose/);
        assert.match(html, /name="answer" value="yes"/);
        assert.match(html, /name="answer" value="no"/);
        const expired = await fetch(`${base}/go/${'a'.repeat(32)}`, { redirect: 'manual' });
        assert.equal(expired.status, 404);
      });
      assert.equal(
        (await db.query<{ n: string }>('select count(*)::text as n from session where session_type_id = $1', [seed.sessionTypeId])).rows[0].n,
        '1',
        'opening the link does not add the session',
      );
    } finally {
      resetComplete();
    }
  });
});
