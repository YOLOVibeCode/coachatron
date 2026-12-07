import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { postSignedSms } from './helpers/sms-webhook.js';
import { createCoach } from '../src/domain/auth.js';
import {
  CoachInviteRequired,
  INVITE_ONLY_PAGE,
  INVITE_ONLY_SIGNIN,
  INVITE_ONLY_SMS,
  isInvited,
  signupAllowed,
} from '../src/domain/invites.js';
import { composeText, segmentCount } from '../src/domain/outbound.js';

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function form(base: string, path: string, body: Record<string, string>): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    redirect: 'manual',
  });
}

test('open mode, invited email, invited phone, and the invite-only reply', async () => {
  const composed = composeText(INVITE_ONLY_SMS, 'auto-reply');
  assert.equal(composed, "Coachatron: We're invite-only while we test. Ask for an invite at support@coachatron.com. Reply STOP to opt out.");
  assert.equal(segmentCount(composed), 1);

  await withEnv({ COACH_INVITES: undefined }, async () => {
    assert.equal(isInvited({ kind: 'email', email: 'anyone@example.com' }), true);
    assert.equal(signupAllowed('+15551230000', ''), true);
  });

  await withEnv({ COACH_INVITES: 'dana@example.com, (512) 555-0142' }, async () => {
    assert.equal(isInvited({ kind: 'email', email: 'dana@example.com' }), true);
    assert.equal(isInvited({ kind: 'email', email: 'Dana@Example.com' }), true);
    assert.equal(isInvited({ kind: 'phone', phone: '+15125550142' }), true);
    assert.equal(isInvited({ kind: 'email', email: 'other@example.com' }), false);
    assert.equal(signupAllowed('+15125550142', ''), true);
    assert.equal(signupAllowed(null, 'dana@example.com'), true);
    assert.equal(signupAllowed('+15550000000', 'other@example.com'), false);
  });
});

test('an uninvited contact is refused at sign-in and no code is sent', async () => {
  await withEnv({ COACH_INVITES: 'dana@example.com' }, async () => {
    await withRelay(async (relay) => {
      const db = await freshDb();
      await withServer(async (base) => {
        const landing = await (await fetch(`${base}/`)).text();
        assert.match(landing, new RegExp(INVITE_ONLY_PAGE));
        const signin = await (await fetch(`${base}/signin`)).text();
        assert.match(signin, new RegExp(INVITE_ONLY_PAGE));

        const email = await form(base, '/signin/otp', { contact: 'pat@example.com' });
        assert.equal(email.status, 422);
        assert.match(await email.text(), new RegExp(INVITE_ONLY_SIGNIN));
        assert.equal(relay.emails.length, 0);
        assert.equal((await db.query("select id from otp_code where email = 'pat@example.com'")).rows.length, 0);

        const phone = await form(base, '/signin/otp', { contact: '+15551112222', sms_consent: '1' });
        assert.equal(phone.status, 422);
        assert.equal(relay.sms.length, 0);
        assert.equal((await db.query("select id from otp_code where phone = '+15551112222'")).rows.length, 0);

        const invited = await form(base, '/signin/otp', { contact: 'dana@example.com' });
        assert.equal(invited.status, 303);
        assert.equal(relay.emails.length, 1);

        await assert.rejects(
          () => createCoach(db, { phone: '+15550001111', email: '', name: 'Skip', tz: 'America/Chicago' }),
          CoachInviteRequired,
        );
      });
    });
  });
});

test('an existing coach who is not on the list still signs in', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    await createCoach(db, { phone: '+15553334444', email: 'jamie@example.com', name: 'Jamie', tz: 'America/Chicago' });
    await withEnv({ COACH_INVITES: 'testers@example.com' }, async () => {
      await withServer(async (base) => {
        const res = await form(base, '/signin/otp', { contact: '+15553334444', sms_consent: '1' });
        assert.equal(res.status, 303);
        assert.equal(relay.sms.length, 1);
        assert.match(relay.sms[0].body, /code is \d{6}/);
      });
    });
  });
});

test('an uninvited text gets the invite-only reply and no start link', async () => {
  await withEnv({ COACH_INVITES: 'dana@example.com' }, async () => {
    await withRelay(async (relay) => {
      const db = await freshDb();
      await withServer(async (base) => {
        const res = await postSignedSms(base, { From: '+15125550199', Body: 'Tuesdays at 6pm, an hour, $35' });
        assert.equal(res.status, 200);
        assert.equal(relay.sms.length, 1);
        assert.equal(
          relay.sms[0].body,
          "Coachatron: We're invite-only while we test. Ask for an invite at support@coachatron.com. Reply STOP to opt out.",
        );
        assert.equal((await db.query('select id from start_link')).rows.length, 0);

        await postSignedSms(base, { From: '+15125550199', Body: 'again' });
        assert.equal(relay.sms.length, 1, 'still one reply per day');
      });
    });
  });
});

test('an invited number still gets a start link', async () => {
  await withEnv({ COACH_INVITES: '+15125550142' }, async () => {
    await withRelay(async (relay) => {
      const db = await freshDb();
      await withServer(async (base) => {
        const res = await postSignedSms(base, { From: '+15125550142', Body: 'Tuesdays at 6pm, an hour, $35' });
        assert.equal(res.status, 200);
        assert.equal(relay.sms.length, 1);
        assert.match(relay.sms[0].body, /\/start\/[a-f0-9]+/);
        assert.equal((await db.query('select id from start_link')).rows.length, 1);
      });
    });
  });
});
