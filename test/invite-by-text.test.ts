import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { fakeComplete } from './fakes/llm.js';
import { postSignedSms } from './helpers/sms-webhook.js';
import { seedCoachWithSession } from './helpers/fixtures.js';
import { resetComplete, setComplete } from '../src/llm/complete.js';
import { handleCoachMessage } from '../src/domain/assistant.js';
import { createCoach } from '../src/domain/auth.js';
import { grantSmsConsent } from '../src/domain/sms-consent.js';
import { makeInviteLink } from '../src/domain/invites.js';
import {
  INVITE_GET_LINK_FIRST,
  INVITE_HOW_TO,
  INVITE_LINK_FULL_COACH,
  INVITE_NOT_YET,
  INVITE_TRY_TOMORROW,
  inviteSmsBodyForPage,
} from '../src/domain/inviteByText.js';
import { isPrivateLinkPath, pathForLog } from '../src/lib/headers.js';
import { INVITE_LOOKUP_LIMITS } from '../src/domain/invites.js';
import type { LimitRule } from '../src/domain/requestLimits.js';
import type { DbClient } from '../src/db/client.js';
import type { CoachRow } from '../src/domain/auth.js';

const OTHER = '+15551239876';
const OTHER_NATIONAL = '5551239876';
const TZ = 'America/Chicago';
const LISTED = 'tester@example.com';

const BANNED = [
  'balance',
  'withdraw',
  'earn',
  'commission',
  'bonus',
  'reward',
  'recruit',
  'rank',
  'level',
  'income',
  'referral',
  'downline',
  'upline',
  'tier',
  'payout',
  'credit',
  'credits',
];
const BANNED_WORD = new RegExp(`\\b(?:${BANNED.join('|')})\\b`, 'i');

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

async function payableTexter(db: DbClient, name = 'Ricardo Diaz'): Promise<{ coach: CoachRow; code: string | null }> {
  const seed = await seedCoachWithSession(db);
  await db.query('update coach set name = $1 where id = $2', [name, seed.coach.id]);
  await db.query(
    'insert into coach_payments (coach_id, charges_enabled, checked_at) values ($1, true, now()) on conflict (coach_id) do update set charges_enabled = true',
    [seed.coach.id],
  );
  return { coach: { ...seed.coach, name }, code: null };
}

async function setHits(db: DbClient, rules: LimitRule[], key: string, hits: number): Promise<void> {
  for (const rule of rules) {
    const start = Math.floor(Date.now() / rule.windowMs) * rule.windowMs;
    for (const windowStart of [start, start + rule.windowMs]) {
      await db.query(
        `insert into request_limit (bucket, key, window_start, hits) values ($1, $2, $3, $4)
         on conflict (bucket, key, window_start) do update set hits = excluded.hits`,
        [rule.bucket, key, new Date(windowStart).toISOString(), hits],
      );
    }
  }
}

async function tablesHold(db: DbClient, needle: string): Promise<string[]> {
  const hits: string[] = [];
  const log = await db.query<{ n: string }>(
    "select count(*)::text as n from assistant_log where raw_message like $1 or coalesce(outcome, '') like $1",
    [`%${needle}%`],
  );
  if (Number(log.rows[0]?.n) > 0) hits.push('assistant_log');
  const messages = await db.query<{ n: string }>('select count(*)::text as n from message_log where body like $1', [`%${needle}%`]);
  if (Number(messages.rows[0]?.n) > 0) hits.push('message_log');
  const last = await db.query<{ n: string }>('select count(*)::text as n from assistant_last_reply where body like $1', [
    `%${needle}%`,
  ]);
  if (Number(last.rows[0]?.n) > 0) hits.push('assistant_last_reply');
  return hits;
}

const ON = { COACH_INVITE_LINKS: 'on', COACH_INVITE_BY_TEXT: 'on' as const };

test('with the switch unset a refer text is unchanged and the send page is not found', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const { coach } = await payableTexter(db);
    const llm = fakeComplete({
      intent: 'unknown',
      confidence: 0.2,
      session_id: null,
      session_type_id: null,
      session_type: null,
      when: null,
      new_when: null,
      location: null,
      reason: null,
      source: 'model',
    });
    setComplete(llm);
    try {
      let code: string | null = null;
      await withEnv({ COACH_INVITE_LINKS: 'on', COACH_INVITE_BY_TEXT: undefined }, async () => {
        const reply = await handleCoachMessage(db, coach, `refer ${OTHER_NATIONAL}`, 'sms');
        assert.equal(reply.kind, 'unknown');
        assert.equal(llm.calls.length, 1);
        code = await makeInviteLink(db, coach.id);
        assert.ok(code);
        await withServer(async (base) => {
          assert.equal((await fetch(`${base}/i/${code}/send`, { redirect: 'manual' })).status, 404);
        });
      });
      await withEnv({ COACH_INVITE_LINKS: undefined, COACH_INVITE_BY_TEXT: 'on' }, async () => {
        const reply = await handleCoachMessage(db, coach, `refer ${OTHER_NATIONAL}`, 'sms');
        assert.equal(reply.kind, 'unknown');
        await withServer(async (base) => {
          assert.equal((await fetch(`${base}/i/${code}/send`, { redirect: 'manual' })).status, 404);
        });
      });
    } finally {
      resetComplete();
    }
  });
});

test('refer with a number texts only the coach, calls no model, and masks the number', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const { coach } = await payableTexter(db);
    const code = await makeInviteLink(db, coach.id);
    assert.ok(code);
    const llm = fakeComplete(new Error('model must not run'));
    setComplete(llm);
    try {
      await withEnv(ON, async () => {
        await withServer(async (base) => {
          const res = await postSignedSms(base, { From: coach.phone!, Body: `refer ${OTHER_NATIONAL}` });
          assert.equal(res.status, 200);
        });
        assert.equal(llm.calls.length, 0);
        const toCoach = relay.sms.filter((m) => m.to === coach.phone);
        assert.equal(toCoach.length, 1);
        assert.match(toCoach[0].body, new RegExp(`/i/${code}/send#${OTHER.slice(1)}`));
        assert.equal(relay.sms.filter((m) => m.to === OTHER).length, 0);
        assert.deepEqual(await tablesHold(db, OTHER.slice(1)), []);
        assert.deepEqual(await tablesHold(db, OTHER_NATIONAL), []);
      });
    } finally {
      resetComplete();
    }
  });
});

test('refer with no number still opens Messages for the coach to pick the person', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const { coach } = await payableTexter(db);
    const code = await makeInviteLink(db, coach.id);
    assert.ok(code);
    setComplete(fakeComplete(new Error('model must not run')));
    try {
      await withEnv(ON, async () => {
        const reply = await handleCoachMessage(db, coach, 'invite', 'sms');
        assert.match(reply.text, new RegExp(`/i/${code}/send$`));
        assert.doesNotMatch(reply.text, /#/);
      });
    } finally {
      resetComplete();
    }
  });
});

test('an empty calendar still gets the command, with no model call', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const coach = await createCoach(db, {
      phone: '+15550112233',
      email: 'empty@example.com',
      name: 'Ricardo Diaz',
      tz: TZ,
    });
    await grantSmsConsent(db, coach.phone!);
    await db.query('insert into coach_payments (coach_id, charges_enabled, checked_at) values ($1, true, now())', [coach.id]);
    const code = await makeInviteLink(db, coach.id);
    assert.ok(code);
    const llm = fakeComplete(new Error('model must not run'));
    setComplete(llm);
    try {
      await withEnv(ON, async () => {
        const reply = await handleCoachMessage(db, coach, 'refer', 'sms');
        assert.match(reply.text, /Tap to send your invite/);
        assert.equal(llm.calls.length, 0);
      });
    } finally {
      resetComplete();
    }
  });
});

test('each refusal: no link, not yet, full, a number that does not parse, and the day cap', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    setComplete(fakeComplete(new Error('model must not run')));
    try {
      await withEnv(ON, async () => {
        const { coach } = await payableTexter(db, 'Pat Coach');
        assert.equal((await handleCoachMessage(db, coach, 'refer', 'sms')).text, INVITE_GET_LINK_FIRST);

        const noPay = await seedCoachWithSession(db, { paymentsReady: false });
        assert.equal((await handleCoachMessage(db, noPay.coach, 'refer', 'sms')).text, INVITE_NOT_YET);

        assert.equal((await handleCoachMessage(db, coach, 'refer not-a-number', 'sms')).text, INVITE_HOW_TO);

        const code = await makeInviteLink(db, coach.id);
        assert.ok(code);
        await withEnv({ COACH_INVITES: LISTED, COACH_INVITE_LIMIT: '1' }, async () => {
          await createCoach(db, {
            phone: null,
            email: 'joined@example.com',
            name: 'Joined One',
            tz: TZ,
            invite: { inviterId: coach.id },
          });
          assert.equal((await handleCoachMessage(db, coach, 'refer', 'sms')).text, INVITE_LINK_FULL_COACH);
        });
      });

      await withEnv(ON, async () => {
        const { coach } = await payableTexter(db, 'Cap Coach');
        const code = await makeInviteLink(db, coach.id);
        assert.ok(code);
        for (let i = 0; i < 10; i += 1) {
          assert.match((await handleCoachMessage(db, coach, 'refer', 'sms')).text, /Tap to send your invite/);
        }
        assert.equal((await handleCoachMessage(db, coach, 'refer', 'sms')).text, INVITE_TRY_TOMORROW);
      });
    } finally {
      resetComplete();
    }
  });
});

test('the send page has the sms: link, private headers, 410 and the lookup limit', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const { coach } = await payableTexter(db);
    const code = await makeInviteLink(db, coach.id);
    assert.ok(code);
    await withEnv(ON, async () => {
      await withServer(async (base) => {
        const res = await fetch(`${base}/i/${code}/send`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
        const html = await res.text();
        assert.match(html, /href="sms:\?body=/);
        assert.match(html, /Open Messages/);
        assert.match(html, /iPhone\|iPad\|iPod/);
        assert.doesNotMatch(html, /#1555/);
        assert.doesNotMatch(html, BANNED_WORD);
        const message = inviteSmsBodyForPage(coach.name, code);
        assert.match(html, /Here&#39;s my invite:/);
        assert.match(message, /It's Ricardo/);
        assert.doesNotMatch(message, BANNED_WORD);

        const gone = await fetch(`${base}/i/${'A'.repeat(22)}/send`);
        assert.equal(gone.status, 410);
        assert.match(await gone.text(), /not working/);

        const addr = '198.51.100.77';
        await setHits(db, INVITE_LOOKUP_LIMITS, addr, 60);
        assert.equal((await fetch(`${base}/i/${code}/send`, { headers: { 'x-forwarded-for': addr } })).status, 429);
      });
    });
  });
});

test('credit adds the fee sentence; on does not', async () => {
  await withEnv({ COACH_INVITE_LINKS: 'credit', COACH_INVITE_BY_TEXT: 'on' }, async () => {
    const message = inviteSmsBodyForPage('Ricardo Diaz', 'abcdefghijabcdefghijab');
    assert.match(message, /Coachatron lowers my fee if you join/);
    assert.doesNotMatch(message, BANNED_WORD);
  });
  await withEnv({ COACH_INVITE_LINKS: 'on', COACH_INVITE_BY_TEXT: 'on' }, async () => {
    const message = inviteSmsBodyForPage('Ricardo Diaz', 'abcdefghijabcdefghijab');
    assert.doesNotMatch(message, /lowers my fee/);
    assert.doesNotMatch(message, BANNED_WORD);
  });
});

test('/go/ is a private link in the header list and the log mask', () => {
  assert.equal(isPrivateLinkPath('/go/abc'), true);
  assert.equal(isPrivateLinkPath('/GO/abc'), true);
  assert.equal(pathForLog('/go/deadbeef'), '/go/:token');
});
