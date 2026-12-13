import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { createCoach, createCoachSession } from '../src/domain/auth.js';
import { seedCoachWithSession } from './helpers/fixtures.js';

test('account page: view profile, edit name and time zone, formatted mobile, sign-in contacts', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const coach = await createCoach(db, {
      phone: '+12146200564',
      email: 'coach@example.com',
      emailVerified: true,
      name: 'Jam Coach',
      tz: 'America/Chicago',
    });
    const cookie = `cx_session=${await createCoachSession(db, coach.id)}`;
    await withServer(async (base) => {
      const view = await (await fetch(`${base}/app/account`, { headers: { cookie } })).text();
      assert.match(view, />Edit</);
      assert.match(view, /id="sign-in-contacts"/);
      assert.match(view, /href="tel:\+12146200564">\+1 214 620 0564/);
      assert.match(view, /Send code/);
      assert.doesNotMatch(view, /Manage sign-in contacts on Schedule/);

      const bad = await fetch(`${base}/app/account/profile`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
        body: 'name=&tz=America%2FChicago',
        redirect: 'manual',
      });
      assert.equal(bad.status, 422);
      assert.match(await bad.text(), /Enter your name/);

      const saved = await fetch(`${base}/app/account/profile`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
        body: 'name=Renamed%20Coach&tz=America%2FLos_Angeles',
        redirect: 'manual',
      });
      assert.equal(saved.headers.get('location'), '/app/account?saved=1');
      const after = await (await fetch(`${base}/app/account?saved=1`, { headers: { cookie } })).text();
      assert.match(after, /<strong>Saved<\/strong>/);
      assert.match(after, /Renamed Coach/);
      assert.match(after, /America\/Los_Angeles/);
    });
  });
});

test('account page: changing email requires a code on the new address', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const coach = await createCoach(db, {
      phone: '+15550001111',
      email: 'old@example.com',
      emailVerified: true,
      name: 'Pat',
      tz: 'America/Chicago',
    });
    const cookie = `cx_session=${await createCoachSession(db, coach.id)}`;
    await withServer(async (base) => {
      const sent = await fetch(`${base}/app/account/email-change`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
        body: 'email=new%40example.com',
        redirect: 'manual',
      });
      assert.match(sent.headers.get('location') ?? '', /email_change=sent/);
      const subject = relay.emails.at(-1)!.subject;
      const code = /(\d{6})/.exec(subject)![1];
      const ok = await fetch(`${base}/app/account/email-change/verify`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
        body: `email=new%40example.com&code=${code}`,
        redirect: 'manual',
      });
      assert.equal(ok.headers.get('location'), '/app/account?saved=1');
      const row = await db.query<{ email: string }>('select email from coach where id = $1', [coach.id]);
      assert.equal(row.rows[0].email, 'new@example.com');
    });
  });
});

test('schedule link from account opens public page editor', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db);
    const cookie = `cx_session=${await createCoachSession(db, seed.coach.id)}`;
    await withServer(async (base) => {
      const account = await (await fetch(`${base}/app/account`, { headers: { cookie } })).text();
      assert.match(account, /href="\/app\/schedule#public-page"/);
      const schedule = await (await fetch(`${base}/app/schedule#public-page`, { headers: { cookie } })).text();
      assert.match(schedule, /id="public-page"/);
    });
  });
});