import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { createCoach, createCoachSession } from '../src/domain/auth.js';
import { clearOfWindowEdge } from './helpers/clock.js';

function post(base: string, path: string, body: Record<string, string>): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    redirect: 'manual',
  });
}

test('verify step: short code, resend notice, and resend cooldown', async () => {
  // The resend wait counts within a clock minute; keep both resends in one.
  await clearOfWindowEdge(60_000);
  await withRelay(async () => {
    await freshDb();
    await withServer(async (base) => {
      const first = await post(base, '/signin/otp', { contact: 'pat@example.com' });
      assert.equal(first.status, 303);

      const short = await post(base, '/signin/verify', { to: 'pat@example.com', code: '12' });
      assert.equal(short.status, 422);
      assert.match(await short.text(), /Enter all 6 digits/);

      const once = await post(base, '/signin/otp', { contact: 'pat@example.com', resend: '1' });
      assert.equal(once.status, 303);
      assert.match(once.headers.get('location') ?? '', /sent=1/);

      const tooSoon = await post(base, '/signin/otp', { contact: 'pat@example.com', resend: '1' });
      assert.equal(tooSoon.status, 429);
      assert.match(await tooSoon.text(), /Wait about a minute/);

      const page = await (await fetch(`${base}/signin/verify?to=pat%40example.com&sent=1`)).text();
      assert.match(page, /We sent a new code\. Use the latest one/);
    });
  });
});

test('an expired sign-in code shows the expired message', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    await withServer(async (base) => {
      await post(base, '/signin/otp', { contact: 'pat@example.com' });
      await db.query(`update otp_code set expires_at = now() - interval '1 minute' where email = 'pat@example.com'`);
      const res = await post(base, '/signin/verify', { to: 'pat@example.com', code: '123456' });
      assert.equal(res.status, 401);
      assert.match(await res.text(), /has expired/);
    });
  });
});

const OPERATOR = 'Coachatron is operated by <a href="https://noctusoft.com">Noctusoft, Inc.</a>';

test('coach app pages include Contact in the footer', async () => {
  const db = await freshDb();
  await createCoach(db, { phone: '+15550008888', email: 'footer@example.com', name: 'Footer', tz: 'America/Chicago' });
  const cookie = `cx_session=${await createCoachSession(db, (await db.query<{ id: number }>('select id from coach limit 1')).rows[0].id)}`;
  await withServer(async (base) => {
    for (const path of ['/app/schedule', '/app/session-types', '/app/pricing', '/app/roster', '/app/payments']) {
      const html = await (await fetch(`${base}${path}`, { headers: { cookie } })).text();
      assert.match(html, /mailto:support@coachatron\.com">Contact</, path);
    }
  });
});

test('coach app pages name the operator in the footer without a bare URL', async () => {
  const db = await freshDb();
  await createCoach(db, { phone: '+15550009999', email: 'op@example.com', name: 'Operator', tz: 'America/Chicago' });
  const cookie = `cx_session=${await createCoachSession(db, (await db.query<{ id: number }>('select id from coach limit 1')).rows[0].id)}`;
  await withServer(async (base) => {
    for (const path of ['/app/schedule', '/app/session-types', '/app/pricing', '/app/roster', '/app/payments']) {
      const html = await (await fetch(`${base}${path}`, { headers: { cookie } })).text();
      const footer = html.slice(html.lastIndexOf('<footer class="site-footer">'));
      assert.ok(footer.includes(OPERATOR), path);
      assert.doesNotMatch(footer, /(?<!href=")https:\/\/noctusoft\.com/, path);
    }
  });
});

test('coach app pages show account pill on the header row', async () => {
  const db = await freshDb();
  await createCoach(db, {
    phone: '+15550007777',
    email: 'chrome@example.com',
    name: 'Alex Patricio',
    tz: 'America/Chicago',
  });
  const cookie = `cx_session=${await createCoachSession(db, (await db.query<{ id: number }>('select id from coach limit 1')).rows[0].id)}`;
  await withServer(async (base) => {
    for (const path of ['/app/schedule', '/app/session-types', '/app/pricing', '/app/roster', '/app/payments']) {
      const html = await (await fetch(`${base}${path}`, { headers: { cookie } })).text();
      assert.match(html, /class="coach-header"/, path);
      assert.match(html, /class="coach-account"/, path);
      assert.match(html, /coach-account-avatar/, path);
      assert.match(html, /Account ▾/, path);
      assert.match(html, />AP</, path);
    }
  });
});