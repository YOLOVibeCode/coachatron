import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { coachCookie, getPage, postForm, readable } from './helpers/refunds.js';
import { cookieJar, postVerify, signUpNewCoach } from './helpers/signin.js';
import { seedCoachWithSession } from './helpers/fixtures.js';
import { fakeComplete } from './fakes/llm.js';
import type { FakeRelay } from './fakes/relay.js';
import { createCoach, type CoachRow } from '../src/domain/auth.js';
import {
  canInvite,
  CoachInviteRequired,
  countAdmitted,
  findInvite,
  getInviteCode,
  INVITE_CODE_LIMITS,
  INVITE_COOKIE,
  INVITE_LINK_FULL,
  INVITE_LOOKUP_LIMITS,
  INVITE_ONLY_SIGNIN,
  inviteCodeKey,
  inviteFromCookies,
  makeInviteLink,
  replaceInviteLink,
  shownCoachName,
  turnOffInviteLink,
} from '../src/domain/invites.js';
import { chargesUsable, getPaymentsRow } from '../src/domain/payments.js';
import { createStartLink } from '../src/domain/startLink.js';
import { coachInviteLimit, coachInviteStage, INVITE_LINK_RULES_VERSION, visitorTextLimits } from '../src/config.js';
import { isPrivateLinkPath, pathForLog } from '../src/lib/headers.js';
import { encodeStartCookie } from '../src/lib/startCookie.js';
import { alertsSettled, resetAlerts, setAlertFetch } from '../src/lib/alerts.js';
import { PRODUCTION_ROBOTS } from '../src/routes/site.js';
import { runMigrations } from '../src/db/migrate.js';
import { resetComplete, setComplete } from '../src/llm/complete.js';
import { setDb, type DbClient } from '../src/db/client.js';
import type { LimitRule } from '../src/domain/requestLimits.js';
import { BANNED, BANNED_WORD } from './helpers/invite-words.js';

// The fees in this file were worked out by hand at 5%, before the rate became
// 2% (2026-12-03). The logic does not depend on the rate, so the file keeps
// working at 5%: each test file runs in its own process, and the rate is read
// at call time.
process.env.PLATFORM_FEE_BPS = '500';

/** A coach's invite link (SPEC.md §9.6): the address /i/<code>, the "Invite
 * a coach to Coachatron" block on Payments, the line the sign-up forms show
 * a person who opened a link, and the sign-up gates the link opens while
 * sign-up is invite-only. Everything here is behind COACH_INVITE_LINKS. */

const CODE = /^[A-Za-z0-9_-]{22}$/;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const TZ = 'America/Chicago';
/** While sign-up is invite-only in these tests, the one contact on the list. */
const LISTED = 'tester@example.com';
const INVITE_ONLY = { COACH_INVITE_LINKS: 'on', COACH_INVITES: LISTED, COACH_INVITE_LIMIT: undefined };
const OPEN = { COACH_INVITE_LINKS: 'on', COACH_INVITES: undefined, COACH_INVITE_LIMIT: undefined };


afterEach(() => {
  resetAlerts();
  setAlertFetch(null);
});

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

let made = 0;

/** A coach clients can pay: the saved answer and, when a relay is given,
 * the relay's too, so the Payments screen (which asks the relay each time)
 * keeps it. Call it while sign-up is open: the coach is not on the list. */
async function payableCoach(db: DbClient, relay: FakeRelay | null, name: string): Promise<CoachRow> {
  made += 1;
  const coach = await createCoach(db, { phone: null, email: `inviter${made}@example.com`, name, tz: TZ });
  await db.query('insert into coach_payments (coach_id, charges_enabled, checked_at) values ($1, true, now())', [coach.id]);
  relay?.enableCharges('coachatron', coach.handle);
  return coach;
}

/** The coach's link, made the way "Get your invite link" makes it. */
async function linkOf(db: DbClient, coachId: number): Promise<string> {
  const code = await makeInviteLink(db, coachId);
  assert.ok(code, 'the coach has a link');
  return code;
}

/** The cookie a browser carries after opening a link. */
const holding = (code: string) => `${INVITE_COOKIE}=${code}`;

/** A browser's cookies with the invite link's left out, as a request made
 * by hand can leave it out. */
const withoutInvite = (jar: string) =>
  jar
    .split('; ')
    .filter((c) => !c.startsWith(`${INVITE_COOKIE}=`))
    .join('; ');

function form(base: string, path: string, body: Record<string, string>, opts: { cookie?: string; address?: string } = {}): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
      // The app trusts one proxy hop, as on Railway: this is the address it
      // takes the request to come from.
      ...(opts.address ? { 'x-forwarded-for': opts.address } : {}),
    },
    body: new URLSearchParams(body),
    redirect: 'manual',
  });
}

async function pageAt(base: string, path: string, cookie = ''): Promise<string> {
  const res = await fetch(`${base}${path}`, { headers: cookie ? { cookie } : {} });
  assert.equal(res.status, 200, `${path} answers 200`);
  return readable(await res.text());
}

/** The invite line on a sign-up form, or null when the form shows none. */
function noticeOn(page: string): string | null {
  return /<p class="muted invite-notice">[\s\S]*?<\/p>/.exec(page)?.[0] ?? null;
}

/** The invite block on Payments: the whole <details> element. */
async function blockOn(base: string, cookie: string, query = ''): Promise<string> {
  const page = await getPage(base, `/app/payments${query}`, cookie);
  const block = /<details id="invite"[\s\S]*?<\/details>/.exec(page);
  assert.ok(block, 'Payments shows the invite block');
  return block[0];
}

/** What a person reads in a piece of a page: its text without the tags. */
const visible = (markup: string) => markup.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

function emailsTo(relay: FakeRelay, to: string): number {
  return relay.emails.filter((m) => m.to === to).length;
}

function emailedCode(relay: FakeRelay, to: string): string {
  const mail = relay.emails.filter((m) => m.to === to).at(-1);
  assert.ok(mail, `a code was emailed to ${to}`);
  return /(\d{6})/.exec(mail.subject)![1];
}

function textedCode(relay: FakeRelay, to: string): string {
  const text = relay.sms.filter((m) => m.to === to).at(-1);
  assert.ok(text, `a code was texted to ${to}`);
  return /code is (\d{6})/.exec(text.body)![1];
}

/** Asks for a code by email and finishes sign-up with it, the cookie along
 * at every step, as a browser would send it. */
async function signUpByEmail(base: string, relay: FakeRelay, email: string, name: string, cookie = ''): Promise<Response> {
  const asked = await form(base, '/signin/otp', { contact: email }, { cookie });
  assert.equal(asked.status, 303, `a code goes to ${email}`);
  return signUpNewCoach(base, email, emailedCode(relay, email), name, {}, cookie);
}

/** Asks for a code by email and enters it: the browser's cookies at the
 * profile step, with `cookie` along. */
async function reachProfileStep(base: string, relay: FakeRelay, email: string, cookie: string): Promise<string> {
  const asked = await form(base, '/signin/otp', { contact: email }, { cookie });
  assert.equal(asked.status, 303, `a code goes to ${email}`);
  const verified = await postVerify(base, email, emailedCode(relay, email), cookie);
  assert.equal(verified.headers.get('location'), '/signin/profile');
  return [cookieJar(verified), cookie].filter(Boolean).join('; ');
}

interface InviterRow {
  name: string;
  inviter_id: number;
  level: number;
  opened_gate: boolean;
  notice_version: string | null;
  notice_at: string | null;
  ended_at: string | null;
}

/** Who signed up with which coach's link, in the order they joined. */
async function inviterRows(db: DbClient): Promise<InviterRow[]> {
  const rows = await db.query<InviterRow>(
    `select c.name, r.inviter_id, r.level, r.opened_gate, r.notice_version, r.notice_at, r.ended_at
     from coach_inviter r join coach c on c.id = r.coach_id order by r.coach_id`,
  );
  return rows.rows;
}

const letIn = (name: string, inviterId: number, openedGate: boolean): InviterRow => ({
  name,
  inviter_id: inviterId,
  level: 1,
  opened_gate: openedGate,
  notice_version: null,
  notice_at: null,
  ended_at: null,
});

async function coachCount(db: DbClient): Promise<number> {
  return (await db.query<{ n: number }>('select count(*)::int as n from coach')).rows[0].n;
}

/** Sets a limit's counter for this window and the next, so a test reads the
 * same whether or not the window turns over while it runs. */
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

/** Every count kept under a key, by bucket, all windows together. */
async function hitsFor(db: DbClient, key: string): Promise<Record<string, number>> {
  const rows = await db.query<{ bucket: string; hits: number }>(
    'select bucket, sum(hits)::int as hits from request_limit where key = $1 group by bucket order by bucket',
    [key],
  );
  return Object.fromEntries(rows.rows.map((r) => [r.bucket, r.hits]));
}

const fullRefusal = (err: unknown) => err instanceof CoachInviteRequired && err.message === INVITE_LINK_FULL;

/** Runs `fn` with console.error (or console.info, where a visitor's bad
 * request is logged) collected instead of printed. */
async function quietly(fn: () => Promise<void>, method: 'error' | 'info' = 'error'): Promise<string[]> {
  const lines: string[] = [];
  const saved = console[method];
  console[method] = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  try {
    await fn();
  } finally {
    console[method] = saved;
  }
  return lines;
}

// ---- The switches ----

test('the switch is off unless it says on or credit, and the limit is a whole number from the environment', async () => {
  await withEnv({ COACH_INVITE_LINKS: undefined, COACH_INVITE_LIMIT: undefined }, async () => {
    assert.equal(coachInviteStage(), 'off');
    assert.equal(coachInviteLimit(), 5);
  });
  const stages: Array<[string, string]> = [
    ['on', 'on'],
    [' ON ', 'on'],
    ['credit', 'credit'],
    ['Credit', 'credit'],
    ['', 'off'],
    ['off', 'off'],
    ['1', 'off'],
    ['true', 'off'],
    ['yes', 'off'],
    ['links', 'off'],
  ];
  for (const [value, stage] of stages) {
    await withEnv({ COACH_INVITE_LINKS: value }, async () => assert.equal(coachInviteStage(), stage, JSON.stringify(value)));
  }
  const limits: Array<[string, number]> = [
    ['0', 0],
    ['1', 1],
    [' 12 ', 12],
    ['', 5],
    ['-1', 5],
    ['2.5', 5],
    ['many', 5],
  ];
  for (const [value, limit] of limits) {
    await withEnv({ COACH_INVITE_LIMIT: value }, async () => assert.equal(coachInviteLimit(), limit, JSON.stringify(value)));
  }
  assert.equal(INVITE_LINK_RULES_VERSION, 'links-1');
});

test('with the switch unset nothing is new: the address is not found, Payments has no block, and a link lets nobody in', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const dana = await payableCoach(db, relay, 'Dana Lopez');
    // A link left from a time the switch was on.
    const code = await linkOf(db, dana.id);
    const cookie = await coachCookie(db, dana.id);
    await withEnv({ COACH_INVITE_LINKS: undefined, COACH_INVITES: undefined }, async () => {
      await withServer(async (base) => {
        const notFound = await (await fetch(`${base}/no-such-page`)).text();
        for (const path of ['/i/x', `/i/${code}`, '/i/none']) {
          const res = await fetch(`${base}${path}`, { redirect: 'manual' });
          assert.equal(res.status, 404, path);
          assert.equal(await res.text(), notFound, `${path} is the ordinary Not found page`);
          assert.deepEqual(res.headers.getSetCookie(), [], path);
        }
        // The block's form is not found either, signed in or not.
        for (const who of [cookie, '']) {
          const res = await postForm(base, '/app/payments/invite', who, { action: 'get' });
          assert.equal(res.status, 404);
          assert.equal(await res.text(), notFound);
        }
        const payments = await getPage(base, '/app/payments', cookie);
        assert.doesNotMatch(payments, /Invite a coach|id="invite"|invite-link/);
        assert.equal(noticeOn(await pageAt(base, '/signin', holding(code))), null);
        assert.equal(await findInvite(db, code), null);
        assert.equal(await inviteFromCookies(db, holding(code)), null);

        // Open sign-up: a person who still carries the cookie signs up, and
        // nobody is recorded as having invited them.
        const joined = await signUpByEmail(base, relay, 'riley@example.com', 'Riley Park', holding(code));
        assert.equal(joined.status, 303);
        assert.deepEqual(await inviterRows(db), []);
      });
      // Invite-only, as test/coach-invites.test.ts has it: the list alone decides.
      await withEnv({ COACH_INVITES: LISTED }, async () => {
        await withServer(async (base) => {
          const signin = await pageAt(base, '/signin', holding(code));
          assert.match(signin, /Invite-only while we test\./);
          const refused = await form(base, '/signin/otp', { contact: 'casey@example.com' }, { cookie: holding(code) });
          assert.equal(refused.status, 422);
          assert.match(await refused.text(), new RegExp(INVITE_ONLY_SIGNIN));
          assert.equal(emailsTo(relay, 'casey@example.com'), 0);
          // A coach on the list gets a code, adds a mobile on the way in and
          // confirms it, as before, and nobody is recorded as having invited them.
          const jar = await reachProfileStep(base, relay, LISTED, holding(code));
          const added = await form(base, '/signin/profile', { name: 'Harper Quinn', extra: '5558009005', sms_consent: '1', tz: TZ }, { cookie: jar });
          assert.equal(added.status, 303);
          assert.equal(added.headers.get('location'), '/signin/confirm-phone');
          const confirmJar = [cookieJar(added), holding(code)].join('; ');
          const confirmed = await form(base, '/signin/confirm-phone', { code: textedCode(relay, '+15558009005') }, { cookie: confirmJar });
          assert.equal(confirmed.status, 303);
          assert.deepEqual(await inviterRows(db), []);
        });
        await assert.rejects(() => createCoach(db, { phone: null, email: 'casey@example.com', name: 'Casey Reed', tz: TZ }), CoachInviteRequired);
      });
    });
    const counted = await db.query("select 1 from request_limit where bucket like 'invite-%'");
    assert.equal(counted.rows.length, 0, 'no invite counter is touched while the switch is unset');
  });
});

// A route that is matched answers an OPTIONS request with the methods it
// takes, and refuses an address it cannot decode with a 400 and a log line,
// before its own code runs. So while the switch is unset the invite routes
// are not matched at all.
test('with the switch unset no route is matched under the invite addresses: OPTIONS and an address that cannot be decoded get the ordinary Not found page', async () => {
  await freshDb();
  await withServer(async (base) => {
    const notFound = await (await fetch(`${base}/no-such-page`)).text();
    const options = (path: string) => fetch(`${base}${path}`, { method: 'OPTIONS' });
    // A percent-escape that is cut short.
    const cutShort = () => fetch(`${base}/i/%E0%A4%A`, { redirect: 'manual' });

    await withEnv({ COACH_INVITE_LINKS: undefined }, async () => {
      for (const path of ['/i/x', '/I/x', '/i/none', '/app/payments/invite']) {
        const res = await options(path);
        assert.equal(res.status, 404, path);
        assert.equal(res.headers.get('allow'), null, `${path}: no Allow header`);
        assert.equal(await res.text(), notFound, `${path} is the ordinary Not found page`);
      }
      const logged = await quietly(async () => {
        const res = await cutShort();
        assert.equal(res.status, 404);
        assert.equal(await res.text(), notFound, 'the ordinary Not found page');
      }, 'info');
      assert.deepEqual(logged, [], 'and nothing is logged for it');
    });

    // With the switch on, the two routes answer as every other route does.
    await withEnv({ COACH_INVITE_LINKS: 'on' }, async () => {
      const link = await options('/i/x');
      assert.equal(link.status, 200);
      assert.equal(link.headers.get('allow'), 'GET, HEAD');
      const change = await options('/app/payments/invite');
      assert.equal(change.status, 200);
      assert.equal(change.headers.get('allow'), 'POST');
      const logged = await quietly(async () => {
        const res = await cutShort();
        assert.equal(res.status, 400);
        assert.notEqual(await res.text(), notFound);
      }, 'info');
      assert.deepEqual(logged, ['400 GET /i/:token URIError'], 'the line names the route, never the link');
    });
  });
});

// ---- The block on Payments ----

test('a coach clients cannot pay yet sees one line, and asking for a link makes none', async () => {
  await withRelay(async () => {
    const db = await freshDb();
    const seed = await seedCoachWithSession(db, { paymentsReady: false });
    const cookie = await coachCookie(db, seed.coach.id);
    // No payments row at all reads the same as "not yet".
    const never = await createCoach(db, { phone: null, email: 'never@example.com', name: 'Never Connected', tz: TZ });
    await withEnv(OPEN, async () => {
      await withServer(async (base) => {
        const block = await blockOn(base, cookie);
        assert.match(block, /^<details id="invite" class="invite-coach">/, 'closed until the coach opens it');
        assert.match(block, /<summary><h2>Invite a coach to Coachatron<\/h2><\/summary>/);
        assert.equal(visible(block), 'Invite a coach to Coachatron You can invite a coach once clients can pay you here.');
        assert.doesNotMatch(block, /<form|<input|<button|<a /);

        const res = await postForm(base, '/app/payments/invite', cookie, { action: 'get' });
        assert.equal(res.status, 303);
        assert.equal(res.headers.get('location'), '/app/payments?invite=open#invite');
        assert.equal((await db.query('select 1 from coach_invite')).rows.length, 0, 'no link was made');
        const back = await blockOn(base, cookie, '?invite=open');
        assert.match(back, /^<details id="invite" class="invite-coach" open>/, 'open: the request came back from its form');
        assert.equal(visible(back), visible(block));
      });
      for (const id of [seed.coach.id, never.id]) {
        assert.equal(await canInvite(db, id), false);
        assert.equal(await makeInviteLink(db, id), null);
        assert.equal(await replaceInviteLink(db, id), null);
        assert.equal(await getInviteCode(db, id), null);
      }
    });
  });
});

// A coach who had a link when clients stopped being able to pay them (a
// payment account under review, say). The link they sent keeps working, so
// the block keeps showing it with "Turn off". Only getting and replacing a
// link need payments.
test('a coach clients could pay and no longer can still sees the link they hold and can turn it off, and cannot get or replace one', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const dana = await payableCoach(db, relay, 'Dana Lopez');
    const cookie = await coachCookie(db, dana.id);
    await withEnv(OPEN, async () => {
      await withServer(async (base) => {
        const opens = async (code: string) => (await fetch(`${base}/i/${code}`, { redirect: 'manual' })).status;
        await postForm(base, '/app/payments/invite', cookie, { action: 'get' });
        const code = await getInviteCode(db, dana.id);
        assert.ok(code);
        assert.ok((await blockOn(base, cookie)).includes(`/i/${code}`));

        // The relay now answers that clients cannot pay this coach, and the
        // Payments screen saves that answer on its way to the block.
        const seller = relay.seller('coachatron', dana.handle);
        assert.ok(seller);
        seller.chargesEnabled = false;

        // The link they sent keeps working, so they still see it and can
        // turn it off. Replacing it is not offered, here or at its address.
        for (const query of ['', '?invite=new']) {
          const held = await blockOn(base, cookie, query);
          assert.match(held, /^<details id="invite" class="invite-coach" open>/, query);
          assert.ok(held.includes(`value="https://coachatron.com/i/${code}"`), query);
          assert.equal(
            visible(held),
            'Invite a coach to Coachatron ' +
              'Know a coach who could use Coachatron? Send them your link. ' +
              'Inviting a coach does not change your fee. ' +
              'Your invite link Copy invite link ' +
              'Send it yourself. Coachatron does not text or email anyone because you invited them. ' +
              'Turn off',
            query,
          );
          assert.doesNotMatch(held, /Get a new link|Get your invite link|value="new"|value="get"/, query);
          assert.match(held, /<a class="action ghost" href="\/app\/payments\?invite=off#invite">Turn off<\/a>/, query);
        }
        assert.equal(await canInvite(db, dana.id), false);

        // No link is made, and the one they have is not swapped for another.
        for (const action of ['get', 'new']) {
          assert.equal((await postForm(base, '/app/payments/invite', cookie, { action })).headers.get('location'), '/app/payments?invite=open#invite', action);
        }
        assert.equal(await getInviteCode(db, dana.id), code);
        // The link they sent before this still opens.
        assert.equal(await opens(code), 303);

        // Turn off: asked first, then done. It needs no payments.
        const askOff = await blockOn(base, cookie, '?invite=off');
        assert.match(askOff, /<p><strong>Turn off your invite link\?<\/strong><\/p>/);
        assert.match(askOff, /<button type="submit" name="action" value="off" class="action danger">Turn off<\/button>/);
        assert.equal(await getInviteCode(db, dana.id), code, 'asking changes nothing');
        const off = await postForm(base, '/app/payments/invite', cookie, { action: 'off' });
        assert.equal(off.headers.get('location'), '/app/payments?invite=turned-off#invite');
        assert.equal(await getInviteCode(db, dana.id), null);
        assert.equal(await opens(code), 410);

        // With no link and no payments: the one line, and nothing to press.
        for (const query of ['', '?invite=off', '?invite=new', '?invite=turned-off']) {
          const block = await blockOn(base, cookie, query);
          assert.equal(visible(block), 'Invite a coach to Coachatron You can invite a coach once clients can pay you here.', query);
          assert.doesNotMatch(block, /<form|<input|<button|<a /, query);
        }
        assert.equal((await postForm(base, '/app/payments/invite', cookie, { action: 'get' })).headers.get('location'), '/app/payments?invite=open#invite');
        assert.equal(await getInviteCode(db, dana.id), null, 'no link without payments');

        // Once clients can pay them again, the block offers a link as before.
        seller.chargesEnabled = true;
        const again = await blockOn(base, cookie);
        assert.match(again, /<button type="submit" name="action" value="get" class="ghost">Get your invite link<\/button>/);
      });
    });
  });
});

test('a coach gets a link, replaces it, and turns it off; each change stops the address before', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const dana = await payableCoach(db, relay, 'Dana Lopez');
    const morgan = await payableCoach(db, relay, 'Morgan Shaw');
    const cookie = await coachCookie(db, dana.id);
    const row = async () =>
      (
        await db.query<{ code: string | null; rules_version: string; admit_limit: number | null; off: boolean }>(
          'select code, rules_version, admit_limit, off_at is not null as off from coach_invite where coach_id = $1',
          [dana.id],
        )
      ).rows;
    await withEnv(OPEN, async () => {
      await withServer(async (base) => {
        const opens = async (code: string) => (await fetch(`${base}/i/${code}`, { redirect: 'manual' })).status;

        // Before: the rules, and one button.
        const before = await blockOn(base, cookie);
        assert.match(before, /^<details id="invite" class="invite-coach">/, 'closed while it holds no link');
        assert.equal(
          visible(before),
          'Invite a coach to Coachatron ' +
            'Know a coach who could use Coachatron? Send them your link. ' +
            'Inviting a coach does not change your fee. ' +
            'Invite only coaches you know. One account per coach. Do not post your link in public. Do not say what anyone will make or save. ' +
            'Get your invite link',
        );
        assert.equal((before.match(/<li>/g) ?? []).length, 4, 'four rules');
        assert.ok(before.indexOf('Do not say what anyone will make or save.') < before.indexOf('Get your invite link'), 'the rules are above the button');
        assert.match(before, /<form method="post" action="\/app\/payments\/invite">\s*<button type="submit" name="action" value="get" class="ghost">Get your invite link<\/button>/);
        assert.deepEqual(await row(), []);

        // Get your invite link.
        const got = await postForm(base, '/app/payments/invite', cookie, { action: 'get' });
        assert.equal(got.status, 303);
        assert.equal(got.headers.get('location'), '/app/payments?invite=open#invite');
        const first = await getInviteCode(db, dana.id);
        assert.ok(first);
        assert.match(first, CODE, '16 random bytes, URL-safe: 22 characters');
        assert.deepEqual(await row(), [{ code: first, rules_version: 'links-1', admit_limit: null, off: false }]);

        const withLink = await blockOn(base, cookie);
        assert.match(withLink, /^<details id="invite" class="invite-coach" open>/, 'open while it holds a link');
        assert.match(withLink, /<label for="invite-link">Your invite link<\/label>/);
        assert.ok(
          withLink.includes(`<input id="invite-link" type="text" readonly value="https://coachatron.com/i/${first}" onfocus="this.select()" />`),
          'the link, in a box that cannot be typed in',
        );
        assert.match(withLink, /<button type="button" class="ghost" onclick="[^"]*getElementById\('invite-link'\)[^"]*">Copy invite link<\/button>/);
        assert.equal(
          visible(withLink),
          'Invite a coach to Coachatron ' +
            'Know a coach who could use Coachatron? Send them your link. ' +
            'Inviting a coach does not change your fee. ' +
            'Your invite link Copy invite link ' +
            'Send it yourself. Coachatron does not text or email anyone because you invited them. ' +
            'Get a new link Turn off',
        );
        assert.match(withLink, /<a class="action ghost" href="\/app\/payments\?invite=new#invite">Get a new link<\/a>/);
        assert.match(withLink, /<a class="action ghost" href="\/app\/payments\?invite=off#invite">Turn off<\/a>/);

        // The row says which rules its coach read when they got or replaced
        // the link. As if this one was got under rules from before:
        const underOlderRules = () => db.query("update coach_invite set rules_version = 'links-0' where coach_id = $1", [dana.id]);
        await underOlderRules();

        // Sending the form again keeps the link a coach may already have
        // sent, and says nothing new about what they read.
        await postForm(base, '/app/payments/invite', cookie, { action: 'get' });
        assert.deepEqual(await row(), [{ code: first, rules_version: 'links-0', admit_limit: null, off: false }]);
        // A value the form does not send changes nothing.
        const odd = await postForm(base, '/app/payments/invite', cookie, { action: 'everything' });
        assert.equal(odd.status, 303);
        assert.deepEqual(await row(), [{ code: first, rules_version: 'links-0', admit_limit: null, off: false }]);
        assert.equal(await opens(first), 303);

        // Get a new link: asked first, then done.
        const askNew = await blockOn(base, cookie, '?invite=new');
        assert.match(askNew, /<p><strong>Get a new link\?<\/strong><\/p>/);
        assert.match(askNew, /<button type="submit" name="action" value="new" class="action danger">Get a new link<\/button>/);
        assert.match(askNew, /<a class="action ghost" href="\/app\/payments#invite">Keep this link<\/a>/);
        assert.doesNotMatch(askNew, /invite-link/, 'the confirmation stands in for the link');
        assert.equal(await getInviteCode(db, dana.id), first, 'asking changes nothing');

        const replaced = await postForm(base, '/app/payments/invite', cookie, { action: 'new' });
        assert.equal(replaced.status, 303);
        assert.equal(replaced.headers.get('location'), '/app/payments?invite=replaced#invite');
        const second = await getInviteCode(db, dana.id);
        assert.ok(second);
        assert.match(second, CODE);
        assert.notEqual(second, first);
        assert.deepEqual(
          await row(),
          [{ code: second, rules_version: 'links-1', admit_limit: null, off: false }],
          'the same row, a new code, and the rules as they read when they asked for it',
        );
        const after = await blockOn(base, cookie, '?invite=replaced');
        assert.match(after, /<p>This is your new link\. The one before no longer works\.<\/p>/);
        assert.ok(after.includes(`value="https://coachatron.com/i/${second}"`));
        assert.doesNotMatch(await blockOn(base, cookie), /This is your new link/, 'said once, on the way back from the form');

        // The address before is gone, and its cookie is worth nothing.
        const gone = await fetch(`${base}/i/${first}`, { redirect: 'manual' });
        assert.equal(gone.status, 410);
        assert.deepEqual(gone.headers.getSetCookie(), []);
        const gonePage = readable(await gone.text());
        assert.match(gonePage, /<h1>That invite link is not working\.<\/h1>/);
        assert.match(gonePage, /<p class="muted">Ask the coach who sent it for their current link\.<\/p>/);
        assert.match(gonePage, /<a class="action" href="\/signin">Sign in<\/a>/);
        assert.equal(await opens(second), 303);
        assert.equal(await findInvite(db, first), null);
        assert.equal(noticeOn(await pageAt(base, '/signin', holding(first))), null);
        await withEnv({ COACH_INVITES: LISTED }, async () => {
          const refused = await form(base, '/signin/otp', { contact: 'riley@example.com' }, { cookie: holding(first) });
          assert.equal(refused.status, 422, 'a cookie with the old code lets nobody in');
          assert.match(await refused.text(), new RegExp(INVITE_ONLY_SIGNIN));
          assert.equal(emailsTo(relay, 'riley@example.com'), 0);
        });

        // Turn off: asked first, then done.
        const askOff = await blockOn(base, cookie, '?invite=off');
        assert.match(askOff, /<p><strong>Turn off your invite link\?<\/strong><\/p>/);
        assert.match(askOff, /<button type="submit" name="action" value="off" class="action danger">Turn off<\/button>/);
        assert.match(askOff, /<a class="action ghost" href="\/app\/payments#invite">Keep it on<\/a>/);
        assert.equal(await opens(second), 303, 'asking changes nothing');

        await underOlderRules();
        const off = await postForm(base, '/app/payments/invite', cookie, { action: 'off' });
        assert.equal(off.status, 303);
        assert.equal(off.headers.get('location'), '/app/payments?invite=turned-off#invite');
        const turnedOffRow = [{ code: null, rules_version: 'links-0', admit_limit: null, off: true }];
        assert.deepEqual(await row(), turnedOffRow, 'the row is kept, with no code');
        assert.equal(await opens(second), 410);
        assert.equal(await opens(first), 410);
        const turnedOff = await blockOn(base, cookie, '?invite=turned-off');
        assert.match(turnedOff, /^<details id="invite" class="invite-coach" open>/);
        assert.match(turnedOff, /Get your invite link/);
        assert.doesNotMatch(turnedOff, /invite-link/);
        assert.match(await blockOn(base, cookie), /^<details id="invite" class="invite-coach">/, 'closed again: it holds no link');

        // A "Get a new link" form left open after Turn off makes nothing.
        const stale = await postForm(base, '/app/payments/invite', cookie, { action: 'new' });
        assert.equal(stale.headers.get('location'), '/app/payments?invite=open#invite');
        assert.equal(await replaceInviteLink(db, dana.id), null);
        assert.deepEqual(await row(), turnedOffRow);

        // Getting one again is a new code on the same row, never an old one
        // back, under the rules above the button they pressed.
        await postForm(base, '/app/payments/invite', cookie, { action: 'get' });
        const third = await getInviteCode(db, dana.id);
        assert.ok(third);
        assert.ok(third !== first && third !== second);
        assert.deepEqual(await row(), [{ code: third, rules_version: 'links-1', admit_limit: null, off: false }]);
        assert.equal(await opens(third), 303);

        // Only the signed-in coach changes their own link.
        for (const action of ['get', 'new', 'off']) {
          const res = await postForm(base, '/app/payments/invite', '', { action });
          assert.equal(res.status, 303, action);
          assert.equal(res.headers.get('location'), '/signin', action);
        }
        const otherCookie = await coachCookie(db, morgan.id);
        for (const action of ['new', 'off']) await postForm(base, '/app/payments/invite', otherCookie, { action });
        assert.equal(await getInviteCode(db, dana.id), third, "another coach changes only their own link");
        assert.equal(await getInviteCode(db, morgan.id), null);
        assert.ok(!(await getPage(base, '/app/payments', otherCookie)).includes(third), "another coach's screen never shows this link");
      });
    });
    assert.equal(INVITE_LINK_RULES_VERSION, 'links-1');
  });
});

test('the card that asks before a link is turned off says when a new one can be had: any time, or once clients can pay the coach', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const dana = await payableCoach(db, relay, 'Dana Lopez');
    const cookie = await coachCookie(db, dana.id);
    const card = (last: string) =>
      'Invite a coach to Coachatron ' +
      'Turn off your invite link? ' +
      'The link stops working at once. Coaches who already joined with it stay as they are. ' +
      `${last} ` +
      'Turn off Keep it on';
    await withEnv(OPEN, async () => {
      await withServer(async (base) => {
        await postForm(base, '/app/payments/invite', cookie, { action: 'get' });
        assert.ok(await getInviteCode(db, dana.id));
        assert.equal(visible(await blockOn(base, cookie, '?invite=off')), card('You can get a new link any time.'));

        // Clients cannot pay this coach for now, so after turning the link
        // off they could not get another: the card says what is true.
        const seller = relay.seller('coachatron', dana.handle);
        assert.ok(seller);
        seller.chargesEnabled = false;
        assert.equal(visible(await blockOn(base, cookie, '?invite=off')), card('You can get a new link once clients can pay you here.'));
        await postForm(base, '/app/payments/invite', cookie, { action: 'off' });
        await postForm(base, '/app/payments/invite', cookie, { action: 'get' });
        assert.equal(await getInviteCode(db, dana.id), null, 'and none is made until then');

        // Once they can, a new link is theirs to get, and the card says so again.
        seller.chargesEnabled = true;
        await blockOn(base, cookie);
        await postForm(base, '/app/payments/invite', cookie, { action: 'get' });
        assert.ok(await getInviteCode(db, dana.id));
        assert.equal(visible(await blockOn(base, cookie, '?invite=off')), card('You can get a new link any time.'));
      });
    });
  });
});

test('while sign-up is invite-only a coach whose link can let nobody in reads that, with a link or without one, and is not told it lets a coach sign up', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const dana = await payableCoach(db, relay, 'Dana Lopez');
    const cookie = await coachCookie(db, dana.id);
    const names = ['Avery Stone', 'Blake Ortiz', 'Casey Reed', 'Devon Hale', 'Emery Vance'];
    const TITLE = 'Invite a coach to Coachatron ';
    const INVITE_ONLY_LETS_IN = 'Coachatron is invite-only for now. Your link lets a coach you know sign up. ';
    const INVITE_ONLY_ALONE = 'Coachatron is invite-only for now. ';
    const FEE = 'Inviting a coach does not change your fee. ';
    const RULES = 'Invite only coaches you know. One account per coach. Do not post your link in public. Do not say what anyone will make or save. ';
    const HELD = 'Your invite link Copy invite link Send it yourself. Coachatron does not text or email anyone because you invited them. ';
    const JOINED = `Joined with your link: ${names.join(', ')}. `;
    const FULL = 'Your link has let in as many coaches as it can for now.';
    await withServer(async (base) => {
      // A limit of 0 lets nobody in, whoever the coach is. With no link yet:
      await withEnv({ ...INVITE_ONLY, COACH_INVITE_LIMIT: '0' }, async () => {
        assert.equal(visible(await blockOn(base, cookie)), TITLE + INVITE_ONLY_ALONE + FEE + RULES + 'Get your invite link ' + FULL);
      });
      // With room, the block reads as it did: the link lets a coach sign up.
      await withEnv(INVITE_ONLY, async () => {
        assert.equal(visible(await blockOn(base, cookie)), TITLE + INVITE_ONLY_LETS_IN + FEE + RULES + 'Get your invite link');
        await postForm(base, '/app/payments/invite', cookie, { action: 'get' });
        assert.equal(visible(await blockOn(base, cookie)), TITLE + INVITE_ONLY_LETS_IN + FEE + HELD + 'Get a new link Turn off');
      });
      // The same limit of 0, now with a link.
      await withEnv({ ...INVITE_ONLY, COACH_INVITE_LIMIT: '0' }, async () => {
        assert.equal(visible(await blockOn(base, cookie)), TITLE + INVITE_ONLY_ALONE + FEE + HELD + FULL + ' Get a new link Turn off');
      });

      await withEnv(INVITE_ONLY, async () => {
        // Four of the five places taken: still room.
        for (const [i, name] of names.slice(0, 4).entries()) {
          await createCoach(db, { phone: null, email: `joined${i}@example.com`, name, tz: TZ, invite: { inviterId: dana.id } });
        }
        assert.equal(
          visible(await blockOn(base, cookie)),
          TITLE + INVITE_ONLY_LETS_IN + FEE + HELD + `Joined with your link: ${names.slice(0, 4).join(', ')}. ` + 'Get a new link Turn off',
        );
        // The fifth takes the last one.
        await createCoach(db, { phone: null, email: 'joined4@example.com', name: names[4], tz: TZ, invite: { inviterId: dana.id } });
        assert.equal(visible(await blockOn(base, cookie)), TITLE + INVITE_ONLY_ALONE + FEE + HELD + JOINED + FULL + ' Get a new link Turn off');

        // Turned off, the places are still used: a new link would let in
        // nobody, and the card that offers one says so.
        await turnOffInviteLink(db, dana.id);
        const offered = await blockOn(base, cookie);
        assert.equal(visible(offered), TITLE + INVITE_ONLY_ALONE + FEE + RULES + 'Get your invite link ' + JOINED + FULL);
        assert.match(offered, /<p class="muted">Your link has let in as many coaches as it can for now\.<\/p>/);
        assert.doesNotMatch(offered, /lets a coach you know sign up/);
        // A limit of this coach's own stands in for the default, as at sign-up.
        await db.query('update coach_invite set admit_limit = 6 where coach_id = $1', [dana.id]);
        assert.equal(visible(await blockOn(base, cookie)), TITLE + INVITE_ONLY_LETS_IN + FEE + RULES + 'Get your invite link ' + JOINED.trim());
        await db.query('update coach_invite set admit_limit = null where coach_id = $1', [dana.id]);
      });

      // While sign-up is open to everyone the limit is not in play: the block
      // says nothing about it, and asks the database nothing about it.
      await withEnv({ ...OPEN, COACH_INVITE_LIMIT: '0' }, async () => {
        const OPEN_TO_ALL = 'Know a coach who could use Coachatron? Send them your link. ';
        const asked: string[] = [];
        setDb({
          query: (sql, params) => {
            asked.push(sql);
            return db.query(sql, params);
          },
          transaction: (fn) => db.transaction!(fn),
        });
        try {
          assert.equal(visible(await blockOn(base, cookie)), TITLE + OPEN_TO_ALL + FEE + RULES + 'Get your invite link ' + JOINED.trim());
          await postForm(base, '/app/payments/invite', cookie, { action: 'get' });
          assert.equal(visible(await blockOn(base, cookie)), TITLE + OPEN_TO_ALL + FEE + HELD + JOINED + 'Get a new link Turn off');
        } finally {
          setDb(db);
        }
        assert.ok(asked.some((sql) => sql.includes('coach_inviter')), 'the names of the coaches who joined are read');
        assert.deepEqual(
          asked.filter((sql) => /opened_gate|admit_limit/.test(sql)),
          [],
          'and nothing about the places a link has, with a link or without one',
        );
      });
    });
  });
});

test('the domain functions match what the address answers', async () => {
  const db = await freshDb();
  const dana = await payableCoach(db, null, 'Dana Lopez');
  await withEnv(OPEN, async () => {
    assert.equal(await canInvite(db, dana.id), true);
    assert.equal(await replaceInviteLink(db, dana.id), null, 'nothing to replace yet');
    const first = await linkOf(db, dana.id);
    assert.equal(await makeInviteLink(db, dana.id), first, 'first use twice is one link');
    assert.deepEqual(await findInvite(db, first), { inviterId: dana.id, inviterName: 'Dana Lopez', admitted: 0, limit: 5, full: false });
    assert.deepEqual(await inviteFromCookies(db, `other=1; ${holding(first)}`), await findInvite(db, first));
    assert.equal(await inviteFromCookies(db, undefined), null);
    assert.equal(await inviteFromCookies(db, 'other=1'), null);
    // Text not shaped like a code is never looked up.
    for (const odd of ['', 'none', 'short', `${first}x`, first.slice(1), `${first.slice(0, 21)}!`, "' or 1=1 --"]) {
      assert.equal(await findInvite(db, odd), null, JSON.stringify(odd));
    }
    const second = await replaceInviteLink(db, dana.id);
    assert.ok(second && second !== first);
    assert.equal(await findInvite(db, first), null);
    await turnOffInviteLink(db, dana.id);
    await turnOffInviteLink(db, dana.id);
    assert.equal(await findInvite(db, second), null);
    assert.equal(await getInviteCode(db, dana.id), null);
    // Clients can no longer pay this coach: no link is made or replaced.
    const third = await linkOf(db, dana.id);
    await db.query('update coach_payments set charges_enabled = false where coach_id = $1', [dana.id]);
    assert.equal(await makeInviteLink(db, dana.id), null);
    assert.equal(await replaceInviteLink(db, dana.id), null);
    assert.equal(await getInviteCode(db, dana.id), third, 'the link they had is left as it was');
  });
});

test('a link needs charges switched on and nothing more: in production a coach whose payment account is a test one still gets it', async () => {
  const db = await freshDb();
  const dana = await payableCoach(db, null, 'Dana Lopez');
  await db.query('update coach_payments set test_mode = true where coach_id = $1', [dana.id]);
  await withEnv({ ...OPEN, APP_ENV: 'production', ALLOW_TEST_PAYMENTS: undefined }, async () => {
    // What decides whether a parent can pay here says no for this coach,
    // as it does for every coach in production until live payments are on.
    const payments = await getPaymentsRow(db, dana.id);
    assert.ok(payments);
    assert.equal(chargesUsable(payments), false, 'a parent cannot pay this coach in production');
    // The link asks only whether charges are switched on.
    assert.equal(await canInvite(db, dana.id), true);
    const first = await makeInviteLink(db, dana.id);
    assert.ok(first, 'a link is made');
    assert.match(first, CODE);
    const second = await replaceInviteLink(db, dana.id);
    assert.ok(second && second !== first, 'and replaced');
    assert.equal((await findInvite(db, second))?.inviterId, dana.id);
  });
});

// ---- Signing up with a link ----

test('while sign-up is invite-only, a link lets a coach who is not on the list sign up, and records who invited them', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const dana = await payableCoach(db, relay, 'Dana Lopez');
    const code = await linkOf(db, dana.id);
    await withEnv(INVITE_ONLY, async () => {
      await withServer(async (base) => {
        // Without the link, the list alone decides, as before.
        const signin = await pageAt(base, '/signin');
        assert.match(signin, /<p class="muted">Invite-only while we test\.<\/p>/);
        assert.equal(noticeOn(signin), null);
        const refused = await form(base, '/signin/otp', { contact: 'riley@example.com' });
        assert.equal(refused.status, 422);
        assert.match(await refused.text(), new RegExp(INVITE_ONLY_SIGNIN));
        assert.equal(emailsTo(relay, 'riley@example.com'), 0);

        // Opening the link leaves its code in a cookie and goes on to sign-in.
        const opened = await fetch(`${base}/i/${code}`, { redirect: 'manual' });
        assert.equal(opened.status, 303);
        assert.equal(opened.headers.get('location'), '/signin');
        assert.deepEqual(opened.headers.getSetCookie(), [`cx_invite=${code}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 24 * 60 * 60}`]);
        const invited = cookieJar(opened);
        assert.equal(invited, holding(code));

        // Sign-in says who invited them, in place of the invite-only line.
        const welcomed = await pageAt(base, '/signin', invited);
        assert.equal(noticeOn(welcomed), '<p class="muted invite-notice">Dana Lopez invited you to Coachatron.</p>');
        assert.doesNotMatch(welcomed, /Invite-only while we test/);
        assert.doesNotMatch(welcomed, /Sign up without this invite/, 'while invite-only there is no other way in to offer');
        // It says so again when the form comes back with something to fix.
        const typo = await form(base, '/signin/otp', { contact: 'not a contact' }, { cookie: invited });
        assert.equal(typo.status, 422);
        const typoPage = readable(await typo.text());
        assert.match(typoPage, /<p class="error">Enter an email address, or a phone number with its country code, like \+1 555 555 0100\.<\/p>/);
        assert.equal(noticeOn(typoPage), '<p class="muted invite-notice">Dana Lopez invited you to Coachatron.</p>');
        assert.doesNotMatch(typoPage, /Invite-only while we test/);

        // The same contact now gets a code and finishes sign-up.
        const asked = await form(base, '/signin/otp', { contact: 'riley@example.com' }, { cookie: invited });
        assert.equal(asked.status, 303);
        assert.match(asked.headers.get('location') ?? '', /^\/signin\/verify\?to=riley%40example\.com/);
        const done = await signUpNewCoach(base, 'riley@example.com', emailedCode(relay, 'riley@example.com'), 'Riley Park', {}, invited);
        assert.equal(done.status, 303);
        assert.equal(done.headers.get('location'), '/app/schedule?setup=1');
        const set = done.headers.getSetCookie();
        assert.match(set[0], /^cx_session=/, 'the session cookie is still the first one set');
        assert.equal(set.at(-1), 'cx_invite=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0', 'and the invite cookie is cleared, after the others');
        assert.deepEqual(await inviterRows(db), [letIn('Riley Park', dana.id, true)]);

        // A mobile works the same way.
        const texted = await form(base, '/signin/otp', { contact: '+15558009001', sms_consent: '1' }, { cookie: invited });
        assert.equal(texted.status, 303);
        const byPhone = await signUpNewCoach(base, '+15558009001', textedCode(relay, '+15558009001'), 'Casey Reed', { skip: '1' }, invited);
        assert.equal(byPhone.status, 303);
        assert.deepEqual(await inviterRows(db), [letIn('Riley Park', dana.id, true), letIn('Casey Reed', dana.id, true)]);

        // The coach who invited them sees their names, and nothing else.
        const block = await blockOn(base, await coachCookie(db, dana.id));
        assert.match(block, /<p>Joined with your link: Riley Park, Casey Reed\.<\/p>/);
        assert.match(block, /<p class="muted">Coachatron is invite-only for now\. Your link lets a coach you know sign up\.<\/p>/);
        assert.doesNotMatch(block, /Know a coach who could use Coachatron/);
        assert.doesNotMatch(block, /riley@example\.com|8009001/, 'never how to reach them');
      });
      // The list still rules where there is no link.
      await assert.rejects(() => createCoach(db, { phone: null, email: 'skip@example.com', name: 'Skip', tz: TZ }), CoachInviteRequired);
      await assert.rejects(
        () => createCoach(db, { phone: null, email: 'skip@example.com', name: 'Skip', tz: TZ, invite: null }),
        (err: unknown) => err instanceof CoachInviteRequired && err.message === INVITE_ONLY_SIGNIN,
      );
    });
  });
});

test('the line that says who invited them shows on the profile, confirm-mobile and start-link forms, and the cookie is cleared on each way in', async () => {
  setComplete(
    fakeComplete({
      coach_timezone: null,
      session_types: [{ key: 'g', name: 'Evening group', duration_min: 60, capacity: 8, price_cents: 3500, backup_pay_cents: null }],
      weekly: [{ type_key: 'g', weekday: 2, time_local: '18:00', location: 'Field 3' }],
      packages: [],
      plans: [],
    }),
  );
  try {
    await withRelay(async (relay) => {
      const db = await freshDb();
      const dana = await payableCoach(db, relay, 'Dana Lopez');
      const invited = holding(await linkOf(db, dana.id));
      const line = '<p class="muted invite-notice">Dana Lopez invited you to Coachatron.</p>';
      const cleared = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith('cx_invite='));
      await withEnv(INVITE_ONLY, async () => {
        await withServer(async (base) => {
          // The profile step, then a mobile to confirm.
          const jar = await reachProfileStep(base, relay, 'riley@example.com', invited);
          assert.equal(noticeOn(await pageAt(base, '/signin/profile', jar)), line);
          assert.equal(noticeOn(await pageAt(base, '/signin/profile', jar.replace(invited, 'other=1'))), null, 'only with the link');
          const noName = await form(base, '/signin/profile', { name: '', tz: TZ }, { cookie: jar });
          assert.equal(noName.status, 422);
          assert.equal(noticeOn(readable(await noName.text())), line, 'and when the form comes back with something to fix');

          const added = await form(base, '/signin/profile', { name: 'Riley Park', extra: '5558009002', sms_consent: '1', tz: TZ }, { cookie: jar });
          assert.equal(added.status, 303);
          assert.equal(added.headers.get('location'), '/signin/confirm-phone');
          const confirmJar = [cookieJar(added), invited].join('; ');
          assert.equal(noticeOn(await pageAt(base, '/signin/confirm-phone', confirmJar)), line);
          const wrong = await form(base, '/signin/confirm-phone', { code: '000000' }, { cookie: confirmJar });
          assert.equal(wrong.status, 401);
          assert.equal(noticeOn(readable(await wrong.text())), line);
          const confirmed = await form(base, '/signin/confirm-phone', { code: textedCode(relay, '+15558009002') }, { cookie: confirmJar });
          assert.equal(confirmed.status, 303);
          assert.equal(confirmed.headers.get('location'), '/app/schedule?setup=1');
          assert.match(cleared(confirmed) ?? '', /^cx_invite=; .*Max-Age=0$/);
          assert.deepEqual(await inviterRows(db), [letIn('Riley Park', dana.id, true)]);

          // A coach who texted their week, when the number is not on the list:
          // the link they opened lets the start link finish.
          const token = await createStartLink(db, '+15558009003', 'Tuesdays at 6, 60 min, 8 kids, $35');
          const startForm = await pageAt(base, `/start/${token}`, invited);
          assert.equal(noticeOn(startForm), line);
          const without = await form(base, `/start/${token}`, { name: 'Casey Reed', tz: TZ });
          assert.equal(without.status, 422, 'without the link the list still decides');
          const withoutPage = readable(await without.text());
          assert.match(withoutPage, new RegExp(INVITE_ONLY_SIGNIN));
          assert.equal(noticeOn(withoutPage), null);
          const blank = await form(base, `/start/${token}`, { name: '', tz: TZ }, { cookie: invited });
          assert.equal(blank.status, 422);
          assert.equal(noticeOn(readable(await blank.text())), line);

          const started = await form(base, `/start/${token}`, { name: 'Casey Reed', tz: TZ }, { cookie: invited });
          assert.equal(started.status, 303);
          assert.equal(started.headers.get('location'), '/app/schedule?setup=1');
          const startCookies = started.headers.getSetCookie();
          assert.match(startCookies[0], /^cx_session=/);
          assert.match(cleared(started) ?? '', /^cx_invite=; .*Max-Age=0$/, 'cleared on the start-link way in too');
          assert.deepEqual(await inviterRows(db), [letIn('Riley Park', dana.id, true), letIn('Casey Reed', dana.id, true)]);

          // A visitor who typed their week on the landing page and then
          // opened a link carries both cookies. Sign-in ends on the saved
          // week, and that way out clears the invite cookie as well.
          const week = `cx_start=${encodeStartCookie('Tuesdays at 6, 60 min, 8 kids, $35')}`;
          const saved = await signUpByEmail(base, relay, 'avery@example.com', 'Avery Stone', `${invited}; ${week}`);
          assert.equal(saved.status, 303);
          assert.equal(saved.headers.get('location'), '/app/schedule?setup=1');
          assert.match(saved.headers.getSetCookie()[0], /^cx_session=/, 'the session cookie is still the first one set');
          assert.match(cleared(saved) ?? '', /^cx_invite=; .*Max-Age=0$/, 'cleared on the saved-week way in too');
          assert.deepEqual((await inviterRows(db)).at(-1), letIn('Avery Stone', dana.id, true));

          // A start link opened without an invite sets no invite cookie.
          await withEnv({ COACH_INVITES: undefined }, async () => {
            const plain = await createStartLink(db, '+15558009004', 'Tuesdays at 6, 60 min, 8 kids, $35');
            const res = await form(base, `/start/${plain}`, { name: 'Jordan Pike', tz: TZ });
            assert.equal(res.status, 303);
            assert.equal(cleared(res), undefined);
          });
        });
      });
    });
  } finally {
    resetComplete();
  }
});

test('a link lets in five while sign-up is invite-only; the sixth is told it is full, and signs up once sign-up is open', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const dana = await payableCoach(db, relay, 'Dana Lopez');
    const code = await linkOf(db, dana.id);
    const invited = holding(code);
    const cookie = await coachCookie(db, dana.id);
    const names = ['Avery Stone', 'Blake Ortiz', 'Casey Reed', 'Devon Hale', 'Emery Vance'];
    await withEnv(INVITE_ONLY, async () => {
      await withServer(async (base) => {
        for (const [i, name] of names.slice(0, 4).entries()) {
          await createCoach(db, { phone: null, email: `joined${i}@example.com`, name, tz: TZ, invite: { inviterId: dana.id } });
        }
        assert.deepEqual(await findInvite(db, code), { inviterId: dana.id, inviterName: 'Dana Lopez', admitted: 4, limit: 5, full: false });
        assert.doesNotMatch(await blockOn(base, cookie), /as many coaches as it can/, 'nothing about the limit until it is reached');
        // The fifth takes the last place.
        assert.equal((await signUpByEmail(base, relay, 'joined4@example.com', names[4], invited)).status, 303);
        assert.deepEqual(
          await inviterRows(db),
          names.map((name) => letIn(name, dana.id, true)),
        );
        assert.deepEqual(await findInvite(db, code), { inviterId: dana.id, inviterName: 'Dana Lopez', admitted: 5, limit: 5, full: true });

        // The link still opens, and sign-in no longer says it lets them in.
        assert.equal((await fetch(`${base}/i/${code}`, { redirect: 'manual' })).status, 303);
        const signin = await pageAt(base, '/signin', invited);
        assert.equal(noticeOn(signin), null);
        assert.match(signin, /Invite-only while we test\./);

        // The sixth is told before a code is sent.
        const before = await coachCount(db);
        const sixth = await form(base, '/signin/otp', { contact: 'sixth@example.com' }, { cookie: invited });
        assert.equal(sixth.status, 422);
        const sixthPage = readable(await sixth.text());
        assert.ok(sixthPage.includes(`<p class="error">${INVITE_LINK_FULL}</p>`));
        assert.equal(INVITE_LINK_FULL, 'That invite link cannot let in more coaches right now. Ask for an invite at support@coachatron.com.');
        assert.equal(noticeOn(sixthPage), null);
        assert.equal(emailsTo(relay, 'sixth@example.com'), 0, 'no code is sent');
        assert.deepEqual(await hitsFor(db, inviteCodeKey(dana.id)), { 'invite-code-day': 1, 'invite-code-hour': 1 }, 'and none is counted: only the fifth asked');

        // createCoach itself refuses at the limit, and leaves nothing behind.
        await assert.rejects(
          () => createCoach(db, { phone: null, email: 'sixth@example.com', name: 'Finley Brooks', tz: TZ, invite: { inviterId: dana.id } }),
          fullRefusal,
        );
        assert.equal(await coachCount(db), before, 'no account was made');

        // A coach on the list does not need the link, and a full link names
        // nobody on the sign-up forms. They sign up as they would have
        // without it, and nobody is recorded as having invited them.
        const listedJar = await reachProfileStep(base, relay, LISTED, invited);
        assert.equal(noticeOn(await pageAt(base, '/signin/profile', listedJar)), null, 'no form said a coach invited them');
        const listed = await form(base, '/signin/profile', { name: 'Harper Quinn', tz: TZ }, { cookie: listedJar });
        assert.equal(listed.status, 303);
        assert.equal(listed.headers.get('location'), '/app/schedule?setup=1');
        assert.deepEqual(
          await inviterRows(db),
          names.map((name) => letIn(name, dana.id, true)),
          'the five the link let in, and nobody else',
        );
        assert.equal((await findInvite(db, code))?.admitted, 5);

        // The inviting coach reads who joined, that the link is full, and no number.
        const block = await blockOn(base, cookie);
        assert.match(block, /<p>Joined with your link: Avery Stone, Blake Ortiz, Casey Reed, Devon Hale, Emery Vance\.<\/p>/);
        assert.match(block, /<p class="muted">Your link has let in as many coaches as it can for now\.<\/p>/);
        assert.doesNotMatch(visible(block), /\d/, 'no count and no countdown');
      });
    });

    // Sign-up opens to everyone: the link no longer has to let anyone in.
    await withEnv(OPEN, async () => {
      await withServer(async (base) => {
        assert.equal((await findInvite(db, code))?.full, false);
        const signin = await pageAt(base, '/signin', invited);
        assert.equal(
          noticeOn(signin),
          '<p class="muted invite-notice">Dana Lopez invited you to Coachatron. <a href="/i/none">Sign up without this invite</a></p>',
        );
        assert.equal((await signUpByEmail(base, relay, 'sixth@example.com', 'Finley Brooks', invited)).status, 303);
        assert.deepEqual((await inviterRows(db)).at(-1), letIn('Finley Brooks', dana.id, false), 'recorded, and not as let in by the link');
        assert.equal((await findInvite(db, code))?.admitted, 5);

        // Signing up without the invite records nobody.
        const rows = (await inviterRows(db)).length;
        assert.equal((await signUpByEmail(base, relay, 'plain@example.com', 'Jordan Pike')).status, 303);
        assert.equal((await inviterRows(db)).length, rows);

        const block = await blockOn(base, cookie);
        assert.match(block, /<p class="muted">Know a coach who could use Coachatron\? Send them your link\.<\/p>/);
        assert.match(block, /Joined with your link: Avery Stone, Blake Ortiz, Casey Reed, Devon Hale, Emery Vance, Finley Brooks\./);
        assert.doesNotMatch(block, /as many coaches as it can|invite-only/);
        assert.doesNotMatch(visible(block), /\d/);
      });
    });
  });
});

test('a coach on the list who opened a link is recorded as invited only when the sign-up forms named the coach who invited them', async () => {
  setComplete(fakeComplete({ coach_timezone: null, session_types: [], weekly: [], packages: [], plans: [] }));
  try {
    await withRelay(async (relay) => {
      const db = await freshDb();
      const dana = await payableCoach(db, relay, 'Dana Lopez');
      const code = await linkOf(db, dana.id);
      const invited = holding(code);
      const line = '<p class="muted invite-notice">Dana Lopez invited you to Coachatron.</p>';
      const clearedInvite = (res: Response) => res.headers.getSetCookie().some((c) => /^cx_invite=; .*Max-Age=0$/.test(c));
      // Everyone who signs up here is on the list, so none of them needs the link.
      const onList = ['one@example.com', 'two@example.com', '+15558009061', 'four@example.com', 'five@example.com', '+15558009062'].join(', ');

      /** Signs three of them up with the link's cookie along, one by each
       * way in: the profile step, a mobile to confirm, and a start link.
       * `shown` is the invite line every form on the way has to show. */
      const threeWaysIn = async (base: string, who: { profile: string; mobile: [string, string]; start: string; names: string[] }, shown: string | null) => {
        // Finishing the profile.
        const profileJar = await reachProfileStep(base, relay, who.profile, invited);
        assert.equal(noticeOn(await pageAt(base, '/signin/profile', profileJar)), shown);
        const byProfile = await form(base, '/signin/profile', { name: who.names[0], tz: TZ }, { cookie: profileJar });
        assert.equal(byProfile.status, 303);
        assert.ok(clearedInvite(byProfile));

        // Adding a mobile and confirming it. Their email is on the list, so
        // the text is theirs to ask for whatever the link can do.
        const [email, mobile] = who.mobile;
        const mobileJar = await reachProfileStep(base, relay, email, invited);
        const added = await form(base, '/signin/profile', { name: who.names[1], extra: mobile, sms_consent: '1', tz: TZ }, { cookie: mobileJar });
        assert.equal(added.status, 303);
        assert.equal(added.headers.get('location'), '/signin/confirm-phone');
        const confirmJar = [cookieJar(added), invited].join('; ');
        assert.equal(noticeOn(await pageAt(base, '/signin/confirm-phone', confirmJar)), shown);
        const byMobile = await form(base, '/signin/confirm-phone', { code: textedCode(relay, mobile) }, { cookie: confirmJar });
        assert.equal(byMobile.status, 303);
        assert.ok(clearedInvite(byMobile));

        // The start link a text from their own number got them.
        const token = await createStartLink(db, who.start, 'Tuesdays at 6, 60 min, 8 kids, $35');
        assert.equal(noticeOn(await pageAt(base, `/start/${token}`, invited)), shown);
        const byStart = await form(base, `/start/${token}`, { name: who.names[2], tz: TZ }, { cookie: invited });
        assert.equal(byStart.status, 303);
        assert.ok(clearedInvite(byStart));
      };

      // A link that cannot let anyone in names nobody, and records nobody.
      await withEnv({ ...INVITE_ONLY, COACH_INVITES: onList, COACH_INVITE_LIMIT: '0' }, async () => {
        await withServer(async (base) => {
          assert.equal((await findInvite(db, code))?.full, true);
          const signin = await pageAt(base, '/signin', invited);
          assert.equal(noticeOn(signin), null);
          assert.match(signin, /Invite-only while we test\./);
          await threeWaysIn(
            base,
            { profile: 'one@example.com', mobile: ['two@example.com', '+15558009063'], start: '+15558009061', names: ['Avery Stone', 'Blake Ortiz', 'Casey Reed'] },
            null,
          );
          assert.deepEqual(await inviterRows(db), [], 'nobody was told a coach invited them, so nobody is recorded as invited');
          assert.doesNotMatch(await blockOn(base, await coachCookie(db, dana.id)), /Joined with your link/);
        });
      });

      // A link that can: every form names the coach, and the three are
      // recorded without taking any of the link's places.
      await withEnv({ ...INVITE_ONLY, COACH_INVITES: onList }, async () => {
        await withServer(async (base) => {
          assert.equal(noticeOn(await pageAt(base, '/signin', invited)), line);
          await threeWaysIn(
            base,
            { profile: 'four@example.com', mobile: ['five@example.com', '+15558009064'], start: '+15558009062', names: ['Devon Hale', 'Emery Vance', 'Finley Brooks'] },
            line,
          );
          assert.deepEqual(await inviterRows(db), [
            letIn('Devon Hale', dana.id, false),
            letIn('Emery Vance', dana.id, false),
            letIn('Finley Brooks', dana.id, false),
          ]);
          assert.deepEqual(await findInvite(db, code), { inviterId: dana.id, inviterName: 'Dana Lopez', admitted: 0, limit: 5, full: false });
          assert.deepEqual(await hitsFor(db, inviteCodeKey(dana.id)), {}, 'and none of their codes counts for the coach whose link it is');
          assert.match(await blockOn(base, await coachCookie(db, dana.id)), /<p>Joined with your link: Devon Hale, Emery Vance, Finley Brooks\.<\/p>/);
        });
      });
    });
  } finally {
    resetComplete();
  }
});

// "On the list" means a phone or an email the person has proved: the one
// their sign-in code went to, or the mobile their start link was texted to.
// An email typed on a sign-up form is saved unproved, and anyone can type an
// address that is on the list.
test('only a phone or an email the person has proved puts them on the list: an email that is on it, typed and never proved, lets nobody in', async () => {
  setComplete(fakeComplete({ coach_timezone: null, session_types: [], weekly: [], packages: [], plans: [] }));
  try {
    await withRelay(async (relay) => {
      const db = await freshDb();
      const dana = await payableCoach(db, relay, 'Dana Lopez');
      const first = await linkOf(db, dana.id);
      const ALSO_LISTED = 'second@example.com';
      const LISTED_MOBILE = '+15558009105';
      const WEEK = 'Tuesdays at 6, 60 min, 8 kids, $35';
      const notInvited = (err: unknown) => err instanceof CoachInviteRequired && err.message === INVITE_ONLY_SIGNIN;
      await withEnv({ ...INVITE_ONLY, COACH_INVITES: `${LISTED}, ${ALSO_LISTED}, ${LISTED_MOBILE}` }, async () => {
        // createCoach itself: an email counts only when the caller says it
        // was proved. Left unsaid beside a phone, it was not.
        await assert.rejects(
          () => createCoach(db, { phone: '+15558009103', email: ALSO_LISTED, emailVerified: false, name: 'Casey Reed', tz: TZ }),
          notInvited,
        );
        await assert.rejects(() => createCoach(db, { phone: '+15558009103', email: ALSO_LISTED, name: 'Casey Reed', tz: TZ }), notInvited);

        await withServer(async (base) => {
          // The link lets a person whose mobile is not on the list ask for a
          // text code. Entering it leaves them at the profile step, holding
          // the sign-up cookie.
          const asked = await form(base, '/signin/otp', { contact: '+15558009101', sms_consent: '1' }, { cookie: holding(first) });
          assert.equal(asked.status, 303);
          const verified = await postVerify(base, '+15558009101', textedCode(relay, '+15558009101'), holding(first));
          assert.equal(verified.headers.get('location'), '/signin/profile');
          const flow = cookieJar(verified);
          assert.match(flow, /^cx_signin=[^;]+$/, 'the sign-up cookie alone');
          // And a mobile that is not on the list either texted its week, at
          // a time sign-up was open, and holds the start link it was sent.
          const token = await createStartLink(db, '+15558009102', WEEK);
          const accounts = await coachCount(db);

          // Each gives, as their email, one that is on the list. No code
          // ever goes to it.
          const atProfile = (cookie: string) => form(base, '/signin/profile', { name: 'Avery Stone', extra: LISTED, tz: TZ }, { cookie });
          const atStart = (cookie: string) => form(base, `/start/${token}`, { name: 'Blake Ortiz', email: ALSO_LISTED, tz: TZ }, { cookie });
          const refused = async (res: Response, words: string, label: string) => {
            assert.equal(res.status, 422, label);
            assert.ok(readable(await res.text()).includes(`<p class="error">${words}</p>`), `${label}: ${words}`);
            assert.equal(await coachCount(db), accounts, `${label}: no account is made`);
            assert.deepEqual(await inviterRows(db), [], label);
          };

          // With no invite cookie.
          await refused(await atProfile(flow), INVITE_ONLY_SIGNIN, 'the profile form, no invite cookie');
          await refused(await atStart(''), INVITE_ONLY_SIGNIN, 'the start link, no invite cookie');
          // With invite links switched off, where the list alone decides and
          // the cookie of a link that would work changes nothing.
          await withEnv({ COACH_INVITE_LINKS: undefined }, async () => {
            await refused(await atProfile(`${flow}; ${holding(first)}`), INVITE_ONLY_SIGNIN, 'the profile form, invite links off');
            await refused(await atStart(holding(first)), INVITE_ONLY_SIGNIN, 'the start link, invite links off');
          });
          // With the cookie of a link that can let in nobody more.
          await db.query('update coach_invite set admit_limit = 0 where coach_id = $1', [dana.id]);
          await refused(await atProfile(`${flow}; ${holding(first)}`), INVITE_LINK_FULL, 'the profile form, a full link');
          await refused(await atStart(holding(first)), INVITE_LINK_FULL, 'the start link, a full link');
          await db.query('update coach_invite set admit_limit = null where coach_id = $1', [dana.id]);
          // After the coach turned the link off.
          await turnOffInviteLink(db, dana.id);
          await refused(await atProfile(`${flow}; ${holding(first)}`), INVITE_ONLY_SIGNIN, 'the profile form, the link turned off');
          await refused(await atStart(holding(first)), INVITE_ONLY_SIGNIN, 'the start link, the link turned off');
          assert.equal((await fetch(`${base}/start/${token}`)).status, 200, 'the start link is left open');

          // With a link that has room both sign up, and each takes one of
          // its places: the link is what let them in, not the email.
          const second = await linkOf(db, dana.id);
          const byProfile = await atProfile(`${flow}; ${holding(second)}`);
          assert.equal(byProfile.status, 303);
          assert.equal(byProfile.headers.get('location'), '/app/schedule?setup=1');
          const byStart = await atStart(holding(second));
          assert.equal(byStart.status, 303);
          assert.deepEqual(await inviterRows(db), [letIn('Avery Stone', dana.id, true), letIn('Blake Ortiz', dana.id, true)]);
          assert.equal((await findInvite(db, second))?.admitted, 2);
          // The email each typed is saved as before, unproved.
          const saved = await db.query<{ name: string; email: string; proved: boolean }>(
            "select name, email, email_verified_at is not null as proved from coach where name in ('Avery Stone', 'Blake Ortiz') order by name",
          );
          assert.deepEqual(saved.rows, [
            { name: 'Avery Stone', email: LISTED, proved: false },
            { name: 'Blake Ortiz', email: ALSO_LISTED, proved: false },
          ]);

          // The person that email belongs to proves it with the code sent
          // to it. They are on the list as before, and take no place.
          const listed = await signUpByEmail(base, relay, LISTED, 'Harper Quinn', holding(second));
          assert.equal(listed.status, 303);
          assert.deepEqual((await inviterRows(db)).at(-1), letIn('Harper Quinn', dana.id, false));
          assert.equal((await findInvite(db, second))?.admitted, 2);
        });

        // A mobile that is on the list is proved by the code or the text
        // sent to it, so it lets its coach in whatever email they type.
        await createCoach(db, { phone: LISTED_MOBILE, email: 'typed@example.com', emailVerified: false, name: 'Jordan Pike', tz: TZ, invite: { inviterId: dana.id } });
        assert.deepEqual((await inviterRows(db)).at(-1), letIn('Jordan Pike', dana.id, false));
        assert.equal(await countAdmitted(db, dana.id), 2);
      });
    });
  } finally {
    resetComplete();
  }
});

test("the limit is COACH_INVITE_LIMIT, or the coach's own when one is set, and 0 lets nobody in", async () => {
  const db = await freshDb();
  const dana = await payableCoach(db, null, 'Dana Lopez');
  const morgan = await payableCoach(db, null, 'Morgan Shaw');
  const code = await linkOf(db, dana.id);
  const other = await linkOf(db, morgan.id);
  let n = 0;
  const join = (inviterId: number) => {
    n += 1;
    return createCoach(db, { phone: null, email: `join${n}@example.com`, name: `Joined ${n}`, tz: TZ, invite: { inviterId } });
  };
  const state = async (c: string) => {
    const found = await findInvite(db, c);
    assert.ok(found);
    return [found.admitted, found.limit, found.full];
  };
  await withEnv({ ...INVITE_ONLY, COACH_INVITE_LIMIT: '2' }, async () => {
    await join(dana.id);
    assert.deepEqual(await state(code), [1, 2, false]);
    await join(dana.id);
    assert.deepEqual(await state(code), [2, 2, true]);
    await assert.rejects(() => join(dana.id), fullRefusal);
    // One coach's link being full holds back nobody else's.
    assert.deepEqual(await state(other), [0, 2, false]);
    await join(morgan.id);

    // A limit of the coach's own stands in for the default.
    await db.query('update coach_invite set admit_limit = 3 where coach_id = $1', [dana.id]);
    assert.deepEqual(await state(code), [2, 3, false]);
    await join(dana.id);
    await assert.rejects(() => join(dana.id), fullRefusal);
    await db.query('update coach_invite set admit_limit = 0 where coach_id = $1', [morgan.id]);
    assert.deepEqual(await state(other), [1, 0, true]);
    await assert.rejects(() => join(morgan.id), fullRefusal);
  });
  await db.query('update coach_invite set admit_limit = null');
  await withEnv({ ...INVITE_ONLY, COACH_INVITE_LIMIT: '0' }, async () => {
    const quinn = await db.query<{ id: number }>("select id from coach where name = 'Morgan Shaw'");
    assert.deepEqual(await state(other), [1, 0, true], 'with 0 no link lets anyone in');
    await assert.rejects(() => join(quinn.rows[0].id), fullRefusal);
  });
  // With sign-up open the limit is not in play, and who invited whom is still recorded.
  await withEnv({ ...OPEN, COACH_INVITE_LIMIT: '0' }, async () => {
    assert.deepEqual(await state(code), [3, 0, false]);
    const joined = await join(dana.id);
    const row = await db.query<{ inviter_id: number; opened_gate: boolean }>('select inviter_id, opened_gate from coach_inviter where coach_id = $1', [joined.id]);
    assert.deepEqual(row.rows, [{ inviter_id: dana.id, opened_gate: false }]);
    assert.deepEqual(await state(code), [3, 0, false], 'and does not count');
  });
});

test('when the link fills while a sign-up is under way, each form says so and no account is made', async () => {
  setComplete(fakeComplete({ coach_timezone: null, session_types: [], weekly: [], packages: [], plans: [] }));
  try {
    await withRelay(async (relay) => {
      const db = await freshDb();
      const dana = await payableCoach(db, relay, 'Dana Lopez');
      const invited = holding(await linkOf(db, dana.id));
      const fill = async () => {
        await db.query('update coach_invite set admit_limit = (select count(*) from coach_inviter where inviter_id = $1 and opened_gate) where coach_id = $1', [
          dana.id,
        ]);
      };
      const room = async () => {
        await db.query('update coach_invite set admit_limit = null where coach_id = $1', [dana.id]);
      };
      const shown = async (res: Response) => {
        assert.equal(res.status, 422);
        const page = readable(await res.text());
        assert.ok(page.includes(`<p class="error">${INVITE_LINK_FULL}</p>`), 'the form says the link is full');
        assert.equal(noticeOn(page), null, 'and no longer says the link lets them in');
      };
      await withEnv(INVITE_ONLY, async () => {
        await withServer(async (base) => {
          // Three people get part of the way while the link has room.
          const profileJar = await reachProfileStep(base, relay, 'p1@example.com', invited);
          const mobileJar = await reachProfileStep(base, relay, 'p2@example.com', invited);
          const confirmStep = await reachProfileStep(base, relay, 'p3@example.com', invited);
          const added = await form(base, '/signin/profile', { name: 'Blake Ortiz', extra: '5558009011', sms_consent: '1', tz: TZ }, { cookie: confirmStep });
          assert.equal(added.status, 303);
          const confirmJar = [cookieJar(added), invited].join('; ');
          const token = await createStartLink(db, '+15558009012', 'Tuesdays at 6, 60 min, 8 kids, $35');
          const before = await coachCount(db);

          await fill();
          // Finishing the profile.
          await shown(await form(base, '/signin/profile', { name: 'Avery Stone', tz: TZ }, { cookie: profileJar }));
          // Adding a mobile: told before a text is sent.
          const texts = relay.sms.length;
          await shown(await form(base, '/signin/profile', { name: 'Casey Reed', extra: '5558009013', sms_consent: '1', tz: TZ }, { cookie: mobileJar }));
          assert.equal(relay.sms.length, texts, 'no code is texted');
          // Confirming the mobile.
          await shown(await form(base, '/signin/confirm-phone', { code: textedCode(relay, '+15558009011') }, { cookie: confirmJar }));
          // The start link, which is left open to use again.
          await shown(await form(base, `/start/${token}`, { name: 'Devon Hale', tz: TZ }, { cookie: invited }));
          assert.equal((await fetch(`${base}/start/${token}`)).status, 200);
          assert.equal(await coachCount(db), before, 'no account was made');
          assert.deepEqual(await inviterRows(db), []);

          // With room again, the same start link finishes.
          await room();
          assert.equal((await form(base, `/start/${token}`, { name: 'Devon Hale', tz: TZ }, { cookie: invited })).status, 303);
          assert.deepEqual(await inviterRows(db), [letIn('Devon Hale', dana.id, true)]);
        });
      });
    });
  } finally {
    resetComplete();
  }
});

/** The same database, where another sign-up through the same coach's link
 * takes the last place just before this one's turn under the lock: the
 * moment between a form's own check and the account being made. */
function withLastPlaceJustTaken(db: DbClient, inviterId: number): DbClient {
  let pending = true;
  return {
    query: (sql, params) => db.query(sql, params),
    transaction: (fn) =>
      db.transaction!((tx) =>
        fn({
          query: async <T>(sql: string, params?: unknown[]) => {
            if (pending && sql.includes('pg_advisory_xact_lock($1::int, $2::int)')) {
              pending = false;
              await tx.query('update coach_invite set admit_limit = (select count(*) from coach_inviter where inviter_id = $1 and opened_gate) where coach_id = $1', [
                inviterId,
              ]);
            }
            return tx.query<T>(sql, params);
          },
        }),
      ),
  };
}

test('a sign-up that loses the last place at the very end gets its form back with the words, and its start link back', async () => {
  setComplete(fakeComplete({ coach_timezone: null, session_types: [], weekly: [], packages: [], plans: [] }));
  try {
    await withRelay(async (relay) => {
      const db = await freshDb();
      const dana = await payableCoach(db, relay, 'Dana Lopez');
      const invited = holding(await linkOf(db, dana.id));
      const lost = async (res: Response) => {
        assert.equal(res.status, 422);
        assert.ok(readable(await res.text()).includes(`<p class="error">${INVITE_LINK_FULL}</p>`));
      };
      const racing = async (send: () => Promise<Response>) => {
        await db.query('update coach_invite set admit_limit = null where coach_id = $1', [dana.id]);
        setDb(withLastPlaceJustTaken(db, dana.id));
        try {
          await lost(await send());
        } finally {
          setDb(db);
        }
      };
      await withEnv(INVITE_ONLY, async () => {
        await withServer(async (base) => {
          const profileJar = await reachProfileStep(base, relay, 'p1@example.com', invited);
          const confirmStep = await reachProfileStep(base, relay, 'p2@example.com', invited);
          const added = await form(base, '/signin/profile', { name: 'Blake Ortiz', extra: '5558009021', sms_consent: '1', tz: TZ }, { cookie: confirmStep });
          const confirmJar = [cookieJar(added), invited].join('; ');
          const token = await createStartLink(db, '+15558009022', 'Tuesdays at 6, 60 min, 8 kids, $35');
          const before = await coachCount(db);

          await racing(() => form(base, '/signin/profile', { name: 'Avery Stone', tz: TZ }, { cookie: profileJar }));
          await racing(() => form(base, '/signin/confirm-phone', { code: textedCode(relay, '+15558009021') }, { cookie: confirmJar }));
          await racing(() => form(base, `/start/${token}`, { name: 'Devon Hale', tz: TZ }, { cookie: invited }));
          assert.equal(await coachCount(db), before, 'no account was made');
          assert.deepEqual(await inviterRows(db), []);

          // The start link was used and put back, so it works once there is room.
          await db.query('update coach_invite set admit_limit = null where coach_id = $1', [dana.id]);
          assert.equal((await fetch(`${base}/start/${token}`)).status, 200);
          assert.equal((await form(base, `/start/${token}`, { name: 'Devon Hale', tz: TZ }, { cookie: invited })).status, 303);
        });
      });
    });
  } finally {
    resetComplete();
  }
});

test('a coach who already has an account opens a link and signs in: nobody is recorded as having invited them', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const dana = await payableCoach(db, relay, 'Dana Lopez');
    const invited = holding(await linkOf(db, dana.id));
    await createCoach(db, { phone: null, email: 'morgan@example.com', name: 'Morgan Shaw', tz: TZ });
    await withEnv(INVITE_ONLY, async () => {
      await withServer(async (base) => {
        const asked = await form(base, '/signin/otp', { contact: 'morgan@example.com' }, { cookie: invited });
        assert.equal(asked.status, 303);
        const done = await postVerify(base, 'morgan@example.com', emailedCode(relay, 'morgan@example.com'), invited);
        assert.equal(done.status, 303);
        assert.equal(done.headers.get('location'), '/app/schedule');
        const set = done.headers.getSetCookie();
        assert.match(set[0], /^cx_session=/);
        assert.match(set.find((c) => c.startsWith('cx_invite=')) ?? '', /^cx_invite=; .*Max-Age=0$/, 'the cookie is cleared all the same');
        assert.deepEqual(await inviterRows(db), []);
        // Their code was theirs to ask for, link or no link: it is not
        // counted for the coach whose link they opened.
        assert.deepEqual(await hitsFor(db, inviteCodeKey(dana.id)), {});

        // Signing in without ever opening a link sets nothing about one.
        await form(base, '/signin/otp', { contact: 'morgan@example.com' });
        const plain = await postVerify(base, 'morgan@example.com', emailedCode(relay, 'morgan@example.com'));
        assert.equal(plain.status, 303);
        assert.equal(plain.headers.getSetCookie().find((c) => c.startsWith('cx_invite=')), undefined);
      });
    });
  });
});

test('/i/none drops the invite: it clears the cookie and goes to sign-in, and needs no database to get there', async () => {
  const db = await freshDb();
  setDb({ query: () => Promise.reject(new Error('the database is away')) });
  try {
    await withEnv(OPEN, async () => {
      await withServer(async (base) => {
        const res = await fetch(`${base}/i/none`, { headers: { cookie: holding('a'.repeat(22)) }, redirect: 'manual' });
        assert.equal(res.status, 303);
        assert.equal(res.headers.get('location'), '/signin');
        assert.deepEqual(res.headers.getSetCookie(), ['cx_invite=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0']);
        // The same when it says which form to go back to.
        for (const [query, back] of [
          ['?step=profile', '/signin/profile'],
          ['?step=confirm', '/signin/confirm-phone'],
          [`?start=${'0123456789abcdef'.repeat(2)}`, `/start/${'0123456789abcdef'.repeat(2)}`],
        ]) {
          const to = await fetch(`${base}/i/none${query}`, { headers: { cookie: holding('a'.repeat(22)) }, redirect: 'manual' });
          assert.equal(to.status, 303, query);
          assert.equal(to.headers.get('location'), back, query);
          assert.deepEqual(to.headers.getSetCookie(), ['cx_invite=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0'], query);
        }
      });
    });
  } finally {
    setDb(db);
  }
});

// "Sign up without this invite" shows while sign-up is open to everyone. A
// person who presses it part of the way through has already proved a phone
// or an email, so it comes back to the form they were on.
test('signing up without the invite comes back to the form the person was on: no second code, and nobody is recorded as having invited them', async () => {
  setComplete(fakeComplete({ coach_timezone: null, session_types: [], weekly: [], packages: [], plans: [] }));
  try {
    await withRelay(async (relay) => {
      const db = await freshDb();
      const dana = await payableCoach(db, relay, 'Dana Lopez');
      const invited = holding(await linkOf(db, dana.id));
      const token = await createStartLink(db, '+15558009112', 'Tuesdays at 6, 60 min, 8 kids, $35');
      assert.match(token, /^[0-9a-f]{32}$/, "a start link's token: 16 random bytes in hex");
      await withEnv(OPEN, async () => {
        await withServer(async (base) => {
          /** Where the line's link points, on a form that shows it. */
          const withoutInviteLink = (page: string): string => {
            const line = noticeOn(page);
            assert.ok(line, 'the form says who invited them');
            const link = /^<p class="muted invite-notice">Dana Lopez invited you to Coachatron\. <a href="([^"]*)">Sign up without this invite<\/a><\/p>$/.exec(line);
            assert.ok(link, 'and offers to sign up without the invite');
            return link[1];
          };
          /** Follows it as a browser does: the cookies left afterwards. */
          const follow = async (href: string, jar: string, backTo: string) => {
            const res = await fetch(`${base}${href}`, { headers: { cookie: jar }, redirect: 'manual' });
            assert.equal(res.status, 303, href);
            assert.equal(res.headers.get('location'), backTo, href);
            assert.deepEqual(res.headers.getSetCookie(), ['cx_invite=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0'], href);
            return withoutInvite(jar);
          };

          // The sign-in page: nothing is under way, so it comes back there.
          assert.equal(withoutInviteLink(await pageAt(base, '/signin', invited)), '/i/none');

          // The profile form, after an emailed code.
          const profileJar = await reachProfileStep(base, relay, 'riley@example.com', invited);
          const fromProfile = withoutInviteLink(await pageAt(base, '/signin/profile', profileJar));
          assert.equal(fromProfile, '/i/none?step=profile');
          const profileLeft = await follow(fromProfile, profileJar, '/signin/profile');
          assert.equal(noticeOn(await pageAt(base, '/signin/profile', profileLeft)), null, 'the same form, without the line');
          const byProfile = await form(base, '/signin/profile', { name: 'Riley Park', tz: TZ }, { cookie: profileLeft });
          assert.equal(byProfile.status, 303);
          assert.equal(byProfile.headers.get('location'), '/app/schedule?setup=1');
          // It is on the form again when it comes back with something to fix.
          const fixJar = await reachProfileStep(base, relay, 'avery@example.com', invited);
          const noName = await form(base, '/signin/profile', { name: '', tz: TZ }, { cookie: fixJar });
          assert.equal(noName.status, 422);
          assert.equal(withoutInviteLink(readable(await noName.text())), '/i/none?step=profile');

          // The confirm-mobile form, after a texted code as well.
          const mobileJar = await reachProfileStep(base, relay, 'casey@example.com', invited);
          const added = await form(base, '/signin/profile', { name: 'Casey Reed', extra: '5558009111', sms_consent: '1', tz: TZ }, { cookie: mobileJar });
          assert.equal(added.headers.get('location'), '/signin/confirm-phone');
          const confirmJar = [cookieJar(added), invited].join('; ');
          const fromConfirm = withoutInviteLink(await pageAt(base, '/signin/confirm-phone', confirmJar));
          assert.equal(fromConfirm, '/i/none?step=confirm');
          const wrong = await form(base, '/signin/confirm-phone', { code: '000000' }, { cookie: confirmJar });
          assert.equal(wrong.status, 401);
          assert.equal(withoutInviteLink(readable(await wrong.text())), '/i/none?step=confirm');
          const confirmLeft = await follow(fromConfirm, confirmJar, '/signin/confirm-phone');
          assert.equal(noticeOn(await pageAt(base, '/signin/confirm-phone', confirmLeft)), null);
          const byMobile = await form(base, '/signin/confirm-phone', { code: textedCode(relay, '+15558009111') }, { cookie: confirmLeft });
          assert.equal(byMobile.status, 303);
          assert.equal(byMobile.headers.get('location'), '/app/schedule?setup=1');

          // The start form, which a text from their own number got them.
          const fromStart = withoutInviteLink(await pageAt(base, `/start/${token}`, invited));
          assert.equal(fromStart, `/i/none?start=${token}`);
          const blank = await form(base, `/start/${token}`, { name: '', tz: TZ }, { cookie: invited });
          assert.equal(blank.status, 422);
          assert.equal(withoutInviteLink(readable(await blank.text())), `/i/none?start=${token}`);
          const startLeft = await follow(fromStart, invited, `/start/${token}`);
          assert.equal(startLeft, '');
          assert.equal(noticeOn(await pageAt(base, `/start/${token}`)), null);
          const byStart = await form(base, `/start/${token}`, { name: 'Devon Hale', tz: TZ });
          assert.equal(byStart.status, 303);
          assert.equal(byStart.headers.get('location'), '/app/schedule?setup=1');

          // Each proved their phone or email once: no second code went out.
          for (const email of ['riley@example.com', 'casey@example.com']) assert.equal(emailsTo(relay, email), 1, email);
          assert.equal(relay.sms.filter((m) => m.to === '+15558009111').length, 1);
          // Three accounts, and nobody recorded as having invited them.
          const joined = await db.query<{ name: string }>("select name from coach where name in ('Riley Park', 'Casey Reed', 'Devon Hale') order by name");
          assert.deepEqual(joined.rows.map((r) => r.name), ['Casey Reed', 'Devon Hale', 'Riley Park']);
          assert.deepEqual(await inviterRows(db), []);

          // The address goes to those forms and to nowhere else. Anything
          // made by hand that is not one of them goes to sign-in.
          const other = await createStartLink(db, '+15558009113', 'Tuesdays at 6, 60 min, 8 kids, $35');
          const elsewhere = [
            '?',
            '?step=',
            '?step=signin',
            '?step=Profile',
            '?step=profile%20',
            '?step=profile%0A',
            '?step=confirm-phone',
            '?step=__proto__',
            '?step=constructor',
            '?step=toString',
            '?step=hasOwnProperty',
            '?step=profile&step=confirm',
            '?step[]=profile',
            '?step[profile]=1',
            '?step=/signin/profile',
            '?step=//example.com',
            '?step=https://example.com/signin/profile',
            '?start=',
            '?start=abc',
            `?start=${other.toUpperCase()}`,
            `?start=${other}0`,
            `?start=${other.slice(1)}`,
            `?start=${other}%0A`,
            `?start=${other}%2F..%2F..%2Fapp`,
            `?start=${other}&start=${other}`,
            `?start[]=${other}`,
            `?start=${'g'.repeat(32)}`,
            '?start=../signin',
            '?start=//example.com',
            '?start=https://example.com',
            '?start=%2F%2Fexample.com%2F0123456789abcdef0123456789abcdef',
            '?next=/app/payments',
            '?to=https://example.com',
            '?redirect=//example.com&return=//example.com',
          ];
          for (const query of elsewhere) {
            const res = await fetch(`${base}/i/none${query}`, { headers: { cookie: invited }, redirect: 'manual' });
            assert.equal(res.status, 303, query);
            assert.equal(res.headers.get('location'), '/signin', query);
            assert.deepEqual(res.headers.getSetCookie(), ['cx_invite=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0'], query);
          }
          // A start link's token wins over a step, and a value that is not
          // one leaves the step to decide.
          const both = await fetch(`${base}/i/none?step=profile&start=${other}`, { redirect: 'manual' });
          assert.equal(both.headers.get('location'), `/start/${other}`);
          const stepOnly = await fetch(`${base}/i/none?start=//example.com&step=confirm`, { redirect: 'manual' });
          assert.equal(stepOnly.headers.get('location'), '/signin/confirm-phone');
        });
      });
    });
  } finally {
    resetComplete();
  }
});

test('the sign-in page reads the database only for a visitor who carries an invite cookie', async () => {
  const db = await freshDb();
  setDb({ query: () => Promise.reject(new Error('the database is away')) });
  try {
    const lines = await quietly(async () => {
      await withEnv(OPEN, async () => {
        await withServer(async (base) => {
          assert.equal((await fetch(`${base}/signin`)).status, 200);
          assert.equal((await fetch(`${base}/signin`, { headers: { cookie: 'other=1; cx_return=abc' } })).status, 200);
          // A cookie not shaped like a code is never looked up.
          assert.equal((await fetch(`${base}/signin`, { headers: { cookie: holding('short') } })).status, 200);
          assert.equal((await fetch(`${base}/signin`, { headers: { cookie: holding('a'.repeat(22)) } })).status, 500, 'only this one reads it');
        });
      });
      // And not at all while invite links are off.
      await withEnv({ COACH_INVITE_LINKS: undefined }, async () => {
        await withServer(async (base) => {
          assert.equal((await fetch(`${base}/signin`, { headers: { cookie: holding('a'.repeat(22)) } })).status, 200);
        });
      });
    });
    assert.equal(lines.filter((line) => /^500 GET \/signin: /.test(line)).length, 1);
  } finally {
    setDb(db);
  }
});

// ---- Limits ----

test("codes asked for through one coach's link are counted for that coach, from every address together, and never under the link", async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const dana = await payableCoach(db, relay, 'Dana Lopez');
    const morgan = await payableCoach(db, relay, 'Morgan Shaw');
    await createCoach(db, { phone: null, email: 'existing@example.com', name: 'Jordan Pike', tz: TZ });
    const code = await linkOf(db, dana.id);
    const otherCode = await linkOf(db, morgan.id);
    const key = inviteCodeKey(dana.id);
    assert.equal(key, `inviter:${dana.id}`);
    assert.deepEqual(
      INVITE_CODE_LIMITS.map((r) => [r.bucket, r.windowMs, r.max]),
      [
        ['invite-code-hour', HOUR_MS, 10],
        ['invite-code-day', DAY_MS, 20],
      ],
      '10 an hour and 20 a day for one link',
    );
    const [hourly, daily] = INVITE_CODE_LIMITS;
    assert.ok(hourly.max < visitorTextLimits().hourly && daily.max < visitorTextLimits().daily, 'one link cannot use up the texts kept for every visitor');
    await withEnv(INVITE_ONLY, async () => {
      await withServer(async (base) => {
        const ask = (contact: string, link: string, address: string) =>
          form(base, '/signin/otp', { contact }, { cookie: holding(link), address });

        // One request, one count in each window.
        assert.equal((await ask('a1@example.com', code, '203.0.113.1')).status, 303);
        assert.deepEqual(await hitsFor(db, key), { 'invite-code-day': 1, 'invite-code-hour': 1 });
        // A new code for the same person counts again.
        assert.equal((await form(base, '/signin/otp', { contact: 'a1@example.com', resend: '1' }, { cookie: holding(code), address: '203.0.113.1' })).status, 303);
        assert.deepEqual(await hitsFor(db, key), { 'invite-code-day': 2, 'invite-code-hour': 2 });

        // The tenth this hour is answered and the eleventh is not, whatever
        // address it comes from. Each count is set for this window and the
        // next, so the hour turning over mid-test changes nothing.
        await setHits(db, [hourly], key, 9);
        assert.equal((await ask('a2@example.com', code, '203.0.113.2')).status, 303);
        await setHits(db, [hourly], key, 10);
        const over = await ask('a3@example.com', code, '203.0.113.3');
        assert.equal(over.status, 429);
        const overPage = readable(await over.text());
        assert.match(overPage, /<p class="error">Too many codes asked for with this invite link\. Try again later\.<\/p>/);
        assert.equal(noticeOn(overPage), '<p class="muted invite-notice">Dana Lopez invited you to Coachatron.</p>', 'the form still says who invited them');
        assert.doesNotMatch(overPage, /Invite-only while we test/);
        assert.equal(emailsTo(relay, 'a3@example.com'), 0, 'no code is sent');

        // Another coach's link is not held back.
        assert.equal((await ask('a4@example.com', otherCode, '203.0.113.3')).status, 303);
        assert.deepEqual(await hitsFor(db, inviteCodeKey(morgan.id)), { 'invite-code-day': 1, 'invite-code-hour': 1 });
        // Nor is anyone who could ask for a code without the link: a contact
        // on the list, and a coach who already has an account.
        assert.equal((await ask(LISTED, code, '203.0.113.4')).status, 303);
        assert.equal((await ask('existing@example.com', code, '203.0.113.5')).status, 303);

        // The day's window stops it the same way.
        await setHits(db, [hourly], key, 0);
        await setHits(db, [daily], key, 20);
        assert.equal((await ask('a5@example.com', code, '203.0.113.6')).status, 429);
        await setHits(db, [daily], key, 19);
        assert.equal((await ask('a5@example.com', code, '203.0.113.6')).status, 303);
      });
    });
    // The counters are kept by the coach and the address, never by the link.
    const keys = await db.query<{ bucket: string; key: string }>('select bucket, key from request_limit');
    assert.ok(keys.rows.some((r) => r.bucket === 'invite-code-hour'));
    for (const { bucket, key: k } of keys.rows) {
      if (bucket.startsWith('invite-')) assert.match(k, /^(inviter:\d+|[\d.]+)$/, bucket);
      assert.ok(!k.includes(code) && !k.includes(otherCode), bucket);
    }
  });
});

test('a mobile added during a sign-up the link lets in counts for the inviting coach too', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const dana = await payableCoach(db, relay, 'Dana Lopez');
    const invited = holding(await linkOf(db, dana.id));
    const key = inviteCodeKey(dana.id);
    const [hourly] = INVITE_CODE_LIMITS;
    await withEnv(INVITE_ONLY, async () => {
      await withServer(async (base) => {
        const first = await reachProfileStep(base, relay, 'p1@example.com', invited);
        const second = await reachProfileStep(base, relay, 'p2@example.com', invited);
        const listed = await reachProfileStep(base, relay, LISTED, invited);
        assert.deepEqual(await hitsFor(db, key), { 'invite-code-day': 2, 'invite-code-hour': 2 }, 'the two the link let ask, not the one on the list');

        // The text that confirms the mobile is one more code the link sets off.
        const added = await form(base, '/signin/profile', { name: 'Avery Stone', extra: '5558009031', sms_consent: '1', tz: TZ }, { cookie: first });
        assert.equal(added.status, 303);
        assert.equal(added.headers.get('location'), '/signin/confirm-phone');
        assert.deepEqual(await hitsFor(db, key), { 'invite-code-day': 3, 'invite-code-hour': 3 });

        // Once the hour's count is used up, no text goes out.
        await setHits(db, [hourly], key, 10);
        const texts = relay.sms.length;
        const over = await form(base, '/signin/profile', { name: 'Blake Ortiz', extra: '5558009032', sms_consent: '1', tz: TZ }, { cookie: second });
        assert.equal(over.status, 429);
        const overPage = readable(await over.text());
        assert.match(overPage, /<p class="error">Too many codes asked for with this invite link\. Try again later\.<\/p>/);
        assert.equal(noticeOn(overPage), '<p class="muted invite-notice">Dana Lopez invited you to Coachatron.</p>');
        assert.equal(relay.sms.length, texts);

        // A coach on the list adds a mobile as before: the link is not what
        // lets them in, so it is not counted or held back.
        const mine = await form(base, '/signin/profile', { name: 'Harper Quinn', extra: '5558009033', sms_consent: '1', tz: TZ }, { cookie: listed });
        assert.equal(mine.status, 303);
        assert.equal(relay.sms.length, texts + 1);
      });
    });
  });
});

test('a code for a person the list does not let in needs a working link at every step, whether or not the request carries its cookie', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const dana = await payableCoach(db, relay, 'Dana Lopez');
    const first = await linkOf(db, dana.id);
    const key = inviteCodeKey(dana.id);
    const counted = { 'invite-code-day': 1, 'invite-code-hour': 1 };
    await withEnv(INVITE_ONLY, async () => {
      await withServer(async (base) => {
        // The link lets a person who is not on the list ask for one emailed
        // code. Entering it gives the browser the sign-up cookie, which
        // works for 15 minutes and can be sent again and again by hand.
        const jar = await reachProfileStep(base, relay, 'p1@example.com', holding(first));
        const flow = withoutInvite(jar);
        assert.match(flow, /^cx_signin=[^;]+$/, 'the sign-up cookie alone');
        assert.deepEqual(await hitsFor(db, key), counted);
        const accounts = await coachCount(db);
        assert.equal(relay.sms.length, 0);

        const addMobile = (cookie: string, mobile: string, address?: string) =>
          form(base, '/signin/profile', { name: 'Avery Stone', extra: mobile, sms_consent: '1', tz: TZ }, { cookie, address });
        const refused = async (res: Response, label: string) => {
          assert.equal(res.status, 422, label);
          const page = readable(await res.text());
          assert.ok(page.includes(`<p class="error">${INVITE_ONLY_SIGNIN}</p>`), `${label}: the invite-only words`);
          assert.equal(noticeOn(page), null, label);
          assert.equal(relay.sms.length, 0, `${label}: no code is texted`);
          assert.deepEqual(await hitsFor(db, key), counted, `${label}: nothing more is counted for the coach`);
        };

        // The text that confirms an added mobile, asked for without the
        // link's cookie: to any number, from any address.
        await refused(await addMobile(flow, '5558009051'), 'no invite cookie');
        await refused(await addMobile(flow, '5558009052', '203.0.113.20'), 'no invite cookie, from another address');
        assert.deepEqual(await hitsFor(db, '203.0.113.20'), {}, 'refused before anything is counted');
        // With the cookie of a link its coach has replaced since.
        const second = await replaceInviteLink(db, dana.id);
        assert.ok(second);
        await refused(await addMobile(jar, '5558009051'), 'a link that was replaced');
        // And of one its coach has turned off.
        await turnOffInviteLink(db, dana.id);
        await refused(await addMobile(`${flow}; ${holding(second)}`, '5558009051'), 'a link that was turned off');
        // Finishing without a mobile is refused the same way.
        await refused(await form(base, '/signin/profile', { name: 'Avery Stone', tz: TZ }, { cookie: flow }), 'finishing the profile');
        // So is a request made while invite links are switched off, even
        // with the cookie of a link that would work: the list alone decides.
        const third = await linkOf(db, dana.id);
        await withEnv({ COACH_INVITE_LINKS: undefined }, async () => {
          await refused(await addMobile(`${flow}; ${holding(third)}`, '5558009051'), 'invite links switched off');
        });

        // With a link that works the same sign-up goes on, and the text
        // counts for the coach whose link it is.
        const added = await addMobile(`${flow}; ${holding(third)}`, '5558009051');
        assert.equal(added.status, 303);
        assert.equal(added.headers.get('location'), '/signin/confirm-phone');
        assert.equal(relay.sms.length, 1);
        assert.deepEqual(await hitsFor(db, key), { 'invite-code-day': 2, 'invite-code-hour': 2 });

        // Entering that code without the link's cookie makes no account.
        const confirmed = await form(base, '/signin/confirm-phone', { code: textedCode(relay, '+15558009051') }, { cookie: cookieJar(added) });
        assert.equal(confirmed.status, 422);
        assert.ok(readable(await confirmed.text()).includes(`<p class="error">${INVITE_ONLY_SIGNIN}</p>`));
        assert.equal(await coachCount(db), accounts, 'no account was made');
        assert.deepEqual(await inviterRows(db), []);
      });
    });
  });
});

test('a code that links a sign-up to an account a coach already has counts for the inviting coach too, and needs the link', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const dana = await payableCoach(db, relay, 'Dana Lopez');
    // A coach who already has an account, with a mobile on it and no email.
    const jordan = await createCoach(db, { phone: '+15558009070', email: '', name: 'Jordan Pike', tz: TZ });
    const invited = holding(await linkOf(db, dana.id));
    const key = inviteCodeKey(dana.id);
    const [hourly] = INVITE_CODE_LIMITS;
    const linkCode = () => {
      const text = relay.sms.filter((m) => m.to === '+15558009070').at(-1);
      assert.ok(text, 'a code was texted to the mobile on the account');
      return /code to link this mobile is (\d{6})/.exec(text.body)![1];
    };
    await withEnv(INVITE_ONLY, async () => {
      await withServer(async (base) => {
        // A person the link let ask for a code gives, as their mobile, the
        // one on that account. They are asked to show it is theirs.
        const jar = await reachProfileStep(base, relay, 'p1@example.com', invited);
        const toLink = await form(base, '/signin/profile', { name: 'Avery Stone', extra: '5558009070', sms_consent: '1', tz: TZ }, { cookie: jar });
        assert.equal(toLink.status, 303);
        assert.equal(toLink.headers.get('location'), '/signin/link');
        const linking = cookieJar(toLink);
        assert.match(linking, /^cx_signin=[^;]+$/);
        assert.equal(relay.sms.length, 0, 'nothing is sent until they ask');
        assert.deepEqual(await hitsFor(db, key), { 'invite-code-day': 1, 'invite-code-hour': 1 });

        // Asked for without the link's cookie, or while invite links are
        // switched off: no text to that coach, and nothing more counted.
        const refused = async (res: Response, label: string) => {
          assert.equal(res.status, 422, label);
          assert.ok(readable(await res.text()).includes(`<p class="error">${INVITE_ONLY_SIGNIN}</p>`), label);
          assert.equal(relay.sms.length, 0, label);
          assert.deepEqual(await hitsFor(db, key), { 'invite-code-day': 1, 'invite-code-hour': 1 }, label);
        };
        await refused(await form(base, '/signin/link', {}, { cookie: linking }), 'no invite cookie');
        await withEnv({ COACH_INVITE_LINKS: undefined }, async () => {
          await refused(await form(base, '/signin/link', {}, { cookie: `${linking}; ${invited}` }), 'invite links switched off');
        });

        // With it, the code goes out and counts for the coach whose link it is.
        const sent = await form(base, '/signin/link', {}, { cookie: `${linking}; ${invited}` });
        assert.equal(sent.status, 303);
        assert.equal(sent.headers.get('location'), '/signin/link');
        assert.equal(relay.sms.length, 1);
        assert.deepEqual(await hitsFor(db, key), { 'invite-code-day': 2, 'invite-code-hour': 2 });

        // Once the hour's count is used up, no text goes out.
        await setHits(db, [hourly], key, 10);
        const over = await form(base, '/signin/link', {}, { cookie: `${linking}; ${invited}` });
        assert.equal(over.status, 429);
        assert.match(readable(await over.text()), /<p class="error">Too many codes asked for with this invite link\. Try again later\.<\/p>/);
        assert.equal(relay.sms.length, 1);

        // A coach on the list links as before. The link is not what lets
        // them ask, so its cookie neither counts their code nor holds it back.
        const listedJar = await reachProfileStep(base, relay, LISTED, invited);
        const listedToLink = await form(base, '/signin/profile', { name: 'Harper Quinn', extra: '5558009070', sms_consent: '1', tz: TZ }, { cookie: listedJar });
        assert.equal(listedToLink.headers.get('location'), '/signin/link');
        const countedSoFar = await hitsFor(db, key);
        const listedSent = await form(base, '/signin/link', {}, { cookie: `${cookieJar(listedToLink)}; ${invited}` });
        assert.equal(listedSent.status, 303);
        assert.equal(relay.sms.length, 2);
        assert.deepEqual(await hitsFor(db, key), countedSoFar);

        // The code shows the account is theirs. The sign-in they proved is
        // added to it: no account is made, and nobody is recorded as invited.
        const accounts = await coachCount(db);
        const linked = await form(base, '/signin/link/verify', { code: linkCode() }, { cookie: `${linking}; ${invited}` });
        assert.equal(linked.status, 303);
        assert.equal(linked.headers.get('location'), '/app/schedule?linked=1');
        assert.ok(linked.headers.getSetCookie().some((c) => /^cx_invite=; .*Max-Age=0$/.test(c)), 'the invite cookie is cleared');
        assert.equal(await coachCount(db), accounts);
        assert.deepEqual(await inviterRows(db), []);
        const account = await db.query<{ email: string }>('select email from coach where id = $1', [jordan.id]);
        assert.equal(account.rows[0].email, 'p1@example.com', 'the email they proved is now on the account');
      });
    });
  });
});

test('links opened from one address are limited, whatever the link', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const dana = await payableCoach(db, relay, 'Dana Lopez');
    const code = await linkOf(db, dana.id);
    assert.deepEqual(
      INVITE_LOOKUP_LIMITS.map((r) => [r.bucket, r.windowMs, r.max]),
      [['invite-ip-hour', HOUR_MS, 60]],
    );
    await withEnv(OPEN, async () => {
      await withServer(async (base) => {
        const open = (c: string, address: string) => fetch(`${base}/i/${c}`, { headers: { 'x-forwarded-for': address }, redirect: 'manual' });
        // A link that works and one that does not both count.
        assert.equal((await open(code, '198.51.100.9')).status, 303);
        assert.equal((await open('B'.repeat(22), '198.51.100.9')).status, 410);
        assert.equal((await open('short', '198.51.100.9')).status, 410);
        assert.deepEqual(await hitsFor(db, '198.51.100.9'), { 'invite-ip-hour': 3 });
        // /i/none reads nothing and counts nothing.
        assert.equal((await open('none', '198.51.100.10')).status, 303);
        assert.deepEqual(await hitsFor(db, '198.51.100.10'), {});

        await setHits(db, INVITE_LOOKUP_LIMITS, '198.51.100.7', 59);
        assert.equal((await open(code, '198.51.100.7')).status, 303);
        await setHits(db, INVITE_LOOKUP_LIMITS, '198.51.100.7', 60);
        const over = await open(code, '198.51.100.7');
        assert.equal(over.status, 429);
        assert.deepEqual(over.headers.getSetCookie(), [], 'and no cookie is set');
        assert.match(await over.text(), /<h1>Too many tries<\/h1>/);
        assert.equal((await open(code, '198.51.100.8')).status, 303, 'another address is not held back');
      });
    });
    const keys = await db.query<{ key: string }>("select key from request_limit where bucket = 'invite-ip-hour'");
    for (const { key } of keys.rows) assert.match(key, /^[\d.]+$/);
  });
});

// ---- Ops, privacy, and the link as a private link ----

test('letting a sign-up in tells ops which coach and how many, and nothing about either coach', async () => {
  const posts: string[] = [];
  setAlertFetch(async (_input, init) => {
    posts.push((JSON.parse(String(init?.body ?? '{}')) as { text?: string }).text ?? '');
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  const db = await freshDb();
  const dana = await payableCoach(db, null, 'Dana Lopez');
  const code = await linkOf(db, dana.id);
  await withEnv({ ...OPEN, SLACK_ALERT_TOKEN: 'x', SLACK_ALERT_CHANNEL: 'C123' }, async () => {
    resetAlerts();
    // Open sign-up: recorded, and the link let nobody in.
    await createCoach(db, { phone: null, email: 'riley@example.com', name: 'Riley Park', tz: TZ, invite: { inviterId: dana.id } });
    await alertsSettled();
    assert.equal(posts.length, 0);
    await withEnv({ COACH_INVITES: LISTED }, async () => {
      await createCoach(db, { phone: '+15558009041', email: 'casey@example.com', name: 'Casey Reed', tz: TZ, invite: { inviterId: dana.id } });
    });
    await alertsSettled();
    assert.deepEqual(posts, [`Coachatron invite_admitted · inviter=${dana.id} · admitted=1`]);
    assert.ok(!posts[0].includes(code));
    assert.doesNotMatch(posts[0], /Dana|Lopez|Casey|Reed|@|\+1555/);
  });
});

test('the Privacy Policy says how invites between coaches work only while the switch is set', async () => {
  const pinned =
    'We do not share, sell, or provide your mobile phone number or SMS opt-in data to third parties or affiliates for marketing or promotional purposes.';
  const section = [
    'A coach can invite another coach with a link.',
    'When someone signs up with it, Coachatron keeps a record of which coach invited them, and the coach who invited them sees their name.',
    "Coachatron does not text or email anyone because a coach invited them, and no screen takes another person's phone number or email for an invite.",
    'When sign-up is open to everyone, a coach can sign up without the invite.',
  ];
  await withServer(async (base) => {
    for (const value of ['on', 'credit']) {
      await withEnv({ COACH_INVITE_LINKS: value }, async () => {
        const page = await pageAt(base, '/privacy');
        assert.match(page, /<h2>Invites between coaches<\/h2>/, value);
        assert.ok(page.includes(section.join(' ')), `${value}: the section's words`);
        assert.ok(page.includes(pinned), `${value}: the texting sentence stays`);
        assert.ok(page.indexOf('<h2>Text messages</h2>') < page.indexOf('<h2>Invites between coaches</h2>'));
      });
    }
    await withEnv({ COACH_INVITE_LINKS: undefined }, async () => {
      const page = await pageAt(base, '/privacy');
      // The page without its stylesheet, which is the same on every page.
      assert.doesNotMatch(page.replace(/<style>[\s\S]*?<\/style>/, ''), /invite/i);
      assert.ok(page.includes(pinned));
    });
  });
});

test('an invite link is a private link: not cached, not passed on, not crawled, and never written to a log line', async () => {
  for (const path of ['/i/abc', '/I/abc', '/i/abc/more']) assert.equal(isPrivateLinkPath(path), true, path);
  for (const path of ['/i', '/invite', '/info/abc', '/signin']) assert.equal(isPrivateLinkPath(path), false, path);
  assert.equal(pathForLog('/i/abc'), '/i/:token');
  assert.equal(pathForLog('/I/abc'), '/I/:token');
  assert.equal(pathForLog('/info'), '/info', 'only the link address is rewritten');
  assert.match(PRODUCTION_ROBOTS, /^Disallow: \/i\/$/m);

  const db = await freshDb();
  const dana = await payableCoach(db, null, 'Dana Lopez');
  const code = await linkOf(db, dana.id);
  await withEnv(OPEN, async () => {
    await withServer(async (base) => {
      for (const path of [`/i/${code}`, `/I/${code}`, `/i/${'B'.repeat(22)}`, '/i/none']) {
        const res = await fetch(`${base}${path}`, { redirect: 'manual' });
        assert.equal(res.headers.get('cache-control'), 'no-store', path);
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer', path);
      }
      await withEnv({ APP_ENV: 'production' }, async () => {
        assert.match(await (await fetch(`${base}/robots.txt`)).text(), /^Disallow: \/i\/$/m);
      });
    });
    // With the database down, the error line names the route and not the link.
    setDb({ query: () => Promise.reject(new Error('the database is away')) });
    try {
      const lines = await quietly(async () => {
        await withServer(async (base) => {
          const res = await fetch(`${base}/i/${code}`, { redirect: 'manual' });
          assert.equal(res.status, 500);
          assert.ok(!(await res.text()).includes(code));
        });
      });
      assert.ok(lines.some((line) => /^500 GET \/i\/:token: /.test(line)), 'the error line names the route');
      assert.ok(!lines.join('\n').includes(code), 'the link is not in the log');
    } finally {
      setDb(db);
    }
  });
});

test('the migration can run again without losing anything, and its checks hold', async () => {
  const db = await freshDb();
  const dana = await payableCoach(db, null, 'Dana Lopez');
  const morgan = await payableCoach(db, null, 'Morgan Shaw');
  const riley = await createCoach(db, { phone: null, email: 'riley@example.com', name: 'Riley Park', tz: TZ, invite: { inviterId: dana.id } });
  const code = await linkOf(db, dana.id);
  for (let run = 0; run < 2; run += 1) {
    await db.query("delete from schema_migrations where name = '0046_coach_invite.sql'");
    await runMigrations(db);
  }
  assert.equal(await getInviteCode(db, dana.id), code);
  assert.deepEqual(await inviterRows(db), [letIn('Riley Park', dana.id, false)]);

  // One level, and nobody invites themselves.
  await assert.rejects(() => db.query('update coach_inviter set level = 2 where coach_id = $1', [riley.id]), /coach_inviter_one_level/);
  await assert.rejects(
    () => db.query('insert into coach_inviter (coach_id, inviter_id, level) values ($1, $2, 2)', [morgan.id, dana.id]),
    /coach_inviter_one_level/,
  );
  await assert.rejects(() => db.query('insert into coach_inviter (coach_id, inviter_id) values ($1, $1)', [morgan.id]), /coach_inviter_not_self/);
  // One row per coach, and one coach per code.
  await assert.rejects(() => db.query('insert into coach_inviter (coach_id, inviter_id) values ($1, $2)', [riley.id, morgan.id]), /coach_inviter_pkey/);
  await assert.rejects(
    () => db.query("insert into coach_invite (coach_id, code, rules_version) values ($1, $2, 'links-1')", [morgan.id, code]),
    /coach_invite_code/,
  );
  // Links that are off hold no code, and do not collide.
  await db.query("insert into coach_invite (coach_id, code, rules_version, off_at) values ($1, null, 'links-1', now())", [morgan.id]);
  await turnOffInviteLink(db, dana.id);
  const off = await db.query<{ n: number }>('select count(*)::int as n from coach_invite where code is null and off_at is not null');
  assert.equal(off.rows[0].n, 2);

  // The file as the runner reads it: comments out, split on semicolons.
  // Every statement is safe to run again, and none holds a string literal
  // (which could hide a semicolon or two dashes from the runner).
  const sql = readFileSync(new URL('../src/db/migrations/0046_coach_invite.sql', import.meta.url), 'utf8')
    .split('\n')
    .map((line) => (line.includes('--') ? line.slice(0, line.indexOf('--')) : line))
    .join('\n');
  const statements = sql
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  assert.equal(statements.length, 4);
  for (const statement of statements) assert.match(statement, /^create (?:table|index|unique index) if not exists /, statement.slice(0, 50));
  assert.ok(!sql.includes("'"), 'no string literal');
});

// ---- Words ----

test("one coach is shown a short, cleaned form of another coach's name", () => {
  assert.equal(shownCoachName('Dana Lopez'), 'Dana Lopez');
  assert.equal(shownCoachName('  Dana \n  Lopez\t'), 'Dana Lopez', 'spaces are collapsed');
  assert.equal(shownCoachName("Séan O'Neil-Ruiz Jr."), "Séan O'Neil-Ruiz Jr.");
  assert.equal(shownCoachName('Dr. Lee'), 'Dr. Lee');
  assert.equal(shownCoachName('Coach 23'), 'Coach 23', 'a short number is not a phone number');

  // Names as people write them come out as they went in.
  const real = [
    // Latin, with accents, an apostrophe and a hyphen.
    "Zoë D'Arcy-Núñez",
    'Renée O’Brien-Åkesson',
    // Vietnamese.
    'Nguyễn Thị Minh Khai',
    // Chinese, Japanese and Korean.
    '王小明',
    '山田 太郎',
    'さとう ゆき',
    '김민준',
    // Arabic (Mohamed Ali) and Hebrew (Dana Levi), by code point so this
    // file holds no text that runs right to left.
    '\u0645\u062D\u0645\u062F \u0639\u0644\u064A',
    '\u05D3\u05E0\u05D4 \u05DC\u05D5\u05D9',
    // Devanagari, Greek and Cyrillic.
    'प्रिया शर्मा',
    'Γιώργος Παπαδόπουλος',
    'Анна Петрова',
    // A number that is not a phone number.
    'Coach 23',
  ];
  for (const name of real) assert.equal(shownCoachName(name), name, name);
  assert.equal(shownCoachName('D.J. Carter'), 'D. J. Carter', 'initials are kept; the dot between two letters gets a space');

  // Links.
  assert.equal(shownCoachName('Dana https://example.com/win Lopez'), 'Dana Lopez');
  assert.equal(shownCoachName('Dana HTTP://EXAMPLE.COM'), 'Dana');
  assert.equal(shownCoachName('Dana www.example.com'), 'Dana');
  assert.equal(shownCoachName('Dana example.com'), 'Dana');
  assert.equal(shownCoachName('Dana example.co.uk/join?x=1 Lopez'), 'Dana Lopez');
  assert.equal(shownCoachName('Dana (example.com), Lopez'), 'Dana Lopez');
  assert.equal(shownCoachName('Dana dana@example.com'), 'Dana');
  assert.equal(shownCoachName('J.Smith'), 'J. Smith', 'a name written with a dot is kept, and no longer reads as an address');
  assert.equal(shownCoachName('Dana Spam.Example'), 'Dana Spam. Example');

  // Phone numbers.
  assert.equal(shownCoachName('Dana 512-555-0142'), 'Dana');
  assert.equal(shownCoachName('Dana (512) 555 0142 Lopez'), 'Dana Lopez');
  assert.equal(shownCoachName('Dana +1 512.555.0142'), 'Dana');
  assert.equal(shownCoachName('Dana 5 1 2 5 5 5 0 1 4 2'), 'Dana');
  assert.equal(shownCoachName('Dana 5125550142 Lopez'), 'Dana Lopez');

  // The same things written another way. Whatever comes out has a letter
  // that draws something, and no character that draws nothing or turns the
  // line around.
  const shown = (name: string) => {
    const out = shownCoachName(name);
    assert.match(out, /\p{L}/u, JSON.stringify(name));
    assert.doesNotMatch(out, /[\p{C}\p{DI}]/u, JSON.stringify(name));
    return out;
  };
  const point = (char: string) => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
  const NUMBER = '5125550142';

  // Seven or more digits in the whole name are a phone number however the
  // groups are split: every run of digits is taken out. What stood between
  // the groups is left.
  for (const mark of ['\u2013', '\u2014', '\u2010', '\u2212', ',', '*', '~', '\u00B7', ' x ', ' then ']) {
    const out = shown(`Dana 512${mark}555${mark}0142 Lopez`);
    assert.doesNotMatch(out, /\p{N}/u, `split by ${JSON.stringify(mark)}`);
    assert.match(out, /^Dana .*Lopez$/, `split by ${JSON.stringify(mark)}`);
  }
  assert.equal(shown('Dana 512\u2013555\u20130142'), 'Dana \u2013 \u2013');
  assert.equal(shown('Room 12 and 34 and 567'), 'Room and and', 'seven digits across the whole name');
  assert.equal(shown('Coach 1234567'), 'Coach');
  // Fewer than seven stay, wherever they are.
  assert.equal(shown('Coach 123456'), 'Coach 123456');
  assert.equal(shown('Room 12 and 34 and 56'), 'Room 12 and 34 and 56');

  // Digits of another script or style.
  const digitsFrom = (zero: number) => Array.from(NUMBER, (d) => String.fromCodePoint(zero + Number(d))).join('');
  const digitsOf = (ten: string) => Array.from(NUMBER, (d) => ten[Number(d)]).join('');
  const styles: Array<[string, string]> = [
    ['fullwidth', digitsFrom(0xff10)],
    ['Arabic-Indic', digitsFrom(0x0660)],
    ['Devanagari', digitsFrom(0x0966)],
    ['circled', digitsOf('\u24EA\u2460\u2461\u2462\u2463\u2464\u2465\u2466\u2467\u2468')],
    ['superscript', digitsOf('\u2070\u00B9\u00B2\u00B3\u2074\u2075\u2076\u2077\u2078\u2079')],
  ];
  for (const [style, number] of styles) {
    assert.equal(number.length, 10, style);
    assert.doesNotMatch(number, /[0-9]/, `${style}: none of them is a plain digit`);
    assert.equal(shown(`Dana ${number} Lopez`), 'Dana Lopez', `${style} digits`);
    assert.equal(shown(`Dana ${number.slice(0, 3)}-${number.slice(3, 6)}-${number.slice(6)}`), 'Dana', `${style} digits in groups`);
    assert.equal(shown(`Dana 512 555 ${number.slice(6)}`), 'Dana', `${style} digits among plain ones`);
  }

  // Characters that draw nothing, between digits or beside a dot.
  for (const nothing of ['\u200B', '\u200C', '\u200D', '\u2060', '\u00AD']) {
    assert.equal(shown(`Dana ${Array.from(NUMBER).join(nothing)}`), 'Dana', `${point(nothing)} between digits`);
    assert.equal(shown(`Dana example${nothing}.com`), 'Dana', `${point(nothing)} before a dot`);
    assert.equal(shown(`Dana example.${nothing}com Lopez`), 'Dana Lopez', `${point(nothing)} after a dot`);
    assert.equal(shown(`Dana w${nothing}ww.example.com`), 'Dana', `${point(nothing)} in www`);
    assert.equal(shown(`Da${nothing}na Lo${nothing}pez`), 'Dana Lopez', `${point(nothing)} in a name`);
  }

  // A full stop, or an @, written another way.
  for (const stop of ['\u3002', '\uFF0E', '\uFF61']) {
    assert.equal(shown(`Dana example${stop}com`), 'Dana', `${point(stop)} for a dot`);
    assert.equal(shown(`Dana www${stop}example${stop}com/join Lopez`), 'Dana Lopez', `${point(stop)} for a dot`);
  }
  assert.equal(shown('Dana dana\uFF20example\uFF0Ecom'), 'Dana');
  assert.equal(shown('Dana dana\uFF20EXAMPLE Lopez'), 'Dana Lopez');

  // Characters that turn the line around: the sentence a name is put in
  // ("NAME invited you to Coachatron.") reads as it was written.
  for (const turn of ['\u202E', '\u202D', '\u2066', '\u2067', '\u2068', '\u2069']) {
    assert.equal(shown(`${turn}Dana Lopez`), 'Dana Lopez', point(turn));
    assert.equal(shown(`Dana ${turn}Lopez${turn}`), 'Dana Lopez', point(turn));
  }

  // Letters that draw nothing are not a name.
  for (const blank of ['\u3164', '\u115F', '\u1160', '\uFFA0']) {
    assert.equal(shown(blank.repeat(3)), 'A coach', point(blank));
    assert.equal(shown(`${blank} ${blank}`), 'A coach', point(blank));
    assert.equal(shown(`Dana${blank} Lopez`), 'Dana Lopez', point(blank));
  }

  // A control character is a space, so the words either side stay apart.
  // A code point that stands for no character is dropped: one kept for
  // private use, which draws whatever a font decides, or one not assigned.
  for (const control of [0x01, 0x07, 0x1b, 0x7f, 0x85].map((n) => String.fromCodePoint(n))) {
    assert.equal(shown(`Dana${control}Lopez`), 'Dana Lopez', point(control));
  }
  for (const none of [0xe000, 0xf8ff, 0x100000, 0xfdd0, 0xfffe].map((n) => String.fromCodePoint(n))) {
    assert.equal(shown(`Dana${none} Lo${none}pez`), 'Dana Lopez', point(none));
  }

  // 40 characters, whole ones.
  assert.equal(shownCoachName('x'.repeat(60)), 'x'.repeat(40));
  assert.equal(shownCoachName(`${'Dana '.repeat(7)}Lopez and more`), 'Dana Dana Dana Dana Dana Dana Dana Lopez');
  const faces = shownCoachName(`Dana ${'😀'.repeat(60)}`);
  assert.equal(Array.from(faces).length, 40);
  assert.ok(faces.isWellFormed(), 'never half of a character');
  assert.equal(shownCoachName(`${'a'.repeat(500_000)}.com`), 'a'.repeat(40), 'only the start of a long name is read');
  // That holds after the name is normalized as well, which can lengthen it:
  // U+3316 is one character that becomes six, the katakana for "kilometre".
  // What then lies past the first 200 characters is not read.
  const grown = '\u3316'.repeat(32).normalize('NFKC');
  assert.equal(grown.length, 192);
  const start = `Coach 23 ${'\u3316'.repeat(32)}`;
  assert.equal(shownCoachName(start), `Coach 23 ${grown}`.slice(0, 40));
  assert.equal(shownCoachName(`${start} 512 555 0142`), shownCoachName(start), 'a number past the start changes nothing');

  // Nothing left: a plain word stands in.
  for (const nothing of ['', '   ', 'https://example.com', '512-555-0142', 'dana@example.com 5125550142', '😀', '()', '2026']) {
    assert.equal(shownCoachName(nothing), 'A coach', JSON.stringify(nothing));
  }
});

const ZWNJ = '\u200C';
const ZWJ = '\u200D';

// A joiner (U+200C or U+200D) draws nothing itself and changes how the
// letters either side of it are drawn. Persian and Kurdish names in Arabic
// script, and names in the scripts of India and Sri Lanka, are spelled with
// one: without it the name is misspelled. They are written here by code
// point, so the joiner can be seen and this file holds no text that runs
// right to left.
const SPELLED_WITH_A_JOINER: Array<[string, string]> = [
  ['Persian, Fatemeh-Zahra', `\u0641\u0627\u0637\u0645\u0647${ZWNJ}\u0632\u0647\u0631\u0627`],
  ['Persian, Ali-Reza', `\u0639\u0644\u06CC${ZWNJ}\u0631\u0636\u0627`],
  ['Kurdish, Hejar', `\u0647\u0647${ZWNJ}\u0698\u0627\u0631`],
  ['Sinhala, Sri', `\u0DC1\u0DCA${ZWJ}\u0DBB\u0DD3`],
  ['Sinhala, Premadasa', `\u0DB4\u0DCA${ZWJ}\u0DBB\u0DDA\u0DB8\u0DAF\u0DCF\u0DC3`],
  ['Kannada, Rajkumar', `\u0CB0\u0CBE\u0C9C\u0CCD${ZWNJ}\u0C95\u0CC1\u0CAE\u0CBE\u0CB0\u0CCD`],
  ['Bengali, Rachel', `\u09B0${ZWJ}\u09CD\u09AF\u09BE\u099A\u09C7\u09B2`],
  ['Marathi, Karhade', `\u0915\u0930\u094D${ZWJ}\u0939\u093E\u0921\u0947`],
];

// Emoji that take several code points to draw one picture.

/** The flags of England, Scotland and Wales: a black flag and the letters of
 * a region, written in tag characters, which draw nothing by themselves. */
const ENGLAND = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
const SCOTLAND = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}';
const WALES = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}';
/** A family and a teacher, each joined into one picture with U+200D, and a
 * heart with the selector that gives it its colour. */
const FAMILY = `\u{1F468}${ZWJ}\u{1F469}${ZWJ}\u{1F467}${ZWJ}\u{1F466}`;
const TEACHER = `\u{1F9D1}${ZWJ}\u{1F3EB}`;
const RED_HEART = '\u2764\uFE0F';

/** The circled digits that have no plain form, 0 to 9 in each style. */
const tenFrom = (zero: string, one: number) => [zero, ...Array.from({ length: 9 }, (_, i) => String.fromCodePoint(one + i))];
const CIRCLED_WITH_NO_PLAIN_FORM: Array<[string, string[]]> = [
  ['negative circled', tenFrom('\u24FF', 0x2776)],
  ['circled sans-serif', tenFrom('\u{1F10B}', 0x2780)],
  ['negative circled sans-serif', tenFrom('\u{1F10C}', 0x278a)],
  // There is no double circled zero: the plain circled one stands in.
  ['double circled', tenFrom('\u24EA', 0x24f5)],
];

/** Each character of a text with a mark after it: U+0332 underlines it. */
const marked = (text: string, mark: string) => Array.from(text, (c) => c + mark).join('');

test('a name spelled with a joiner keeps it, and a joiner that spells nothing is still dropped', () => {
  for (const [label, name] of SPELLED_WITH_A_JOINER) {
    assert.equal(shownCoachName(name), name, label);
    assert.equal(shownCoachName(`Coach ${name} 23`), `Coach ${name} 23`, `${label}, among other words`);
  }

  const ali = SPELLED_WITH_A_JOINER[1][1];
  const joined = ali.replace(ZWNJ, '');
  for (const joiner of [ZWNJ, ZWJ]) {
    const hex = joiner === ZWNJ ? 'U+200C' : 'U+200D';
    // Between the digits of those scripts, which are not letters: the
    // number goes, and no joiner is left where it stood.
    for (const zero of [0x0660, 0x06f0, 0x0966, 0x09e6, 0x0ce6]) {
      const number = Array.from('5125550142', (d) => String.fromCodePoint(zero + Number(d))).join(joiner);
      assert.equal(shownCoachName(`Dana ${number}`), 'Dana', `${hex} between digits from U+${zero.toString(16)}`);
    }
    // Beside a dot, a Latin letter, a digit or a space, and at either end
    // of a word.
    assert.equal(shownCoachName(`Dana \u0645\u062B\u0627\u0644${joiner}.com`), 'Dana', `${hex} before a dot`);
    assert.equal(shownCoachName(`Dana example.${joiner}\u0645\u062B\u0627\u0644/join`), 'Dana', `${hex} after a dot`);
    assert.equal(shownCoachName(`${joined}${joiner}abc`), `${joined}abc`, `${hex} before a Latin letter`);
    assert.equal(shownCoachName(`${joined}${joiner}7`), `${joined}7`, `${hex} before a digit`);
    assert.equal(shownCoachName(`${joiner}${joined}${joiner} ${joiner}${joined}${joiner}`), `${joined} ${joined}`, `${hex} at the ends of a word`);
    assert.equal(shownCoachName(`Da${joiner}na Lo${joiner}pez`), 'Dana Lopez', `${hex} in a Latin name`);
    // Two in a row: neither stands between two letters.
    assert.equal(shownCoachName(ali.replace(ZWNJ, joiner + joiner)), joined, `${hex} twice`);
    // A joiner inside the ending of an address does not hide the address.
    assert.equal(shownCoachName(`Dana example.\u0645\u0648${joiner}\u0642\u0639/join Lopez`), 'Dana Lopez', `${hex} in an ending`);
  }
  // A name cut at 40 characters does not end on a joiner.
  const long = `${'\u0639'.repeat(38)}\u06CC${ZWNJ}\u0631\u0636\u0627`;
  assert.equal(shownCoachName(long), `${'\u0639'.repeat(38)}\u06CC`);
});

test('a name keeps its own spelling: only what could hide a number or an address is put in its plain form', () => {
  const kept: Array<[string, string]> = [
    ['Thai, sara am after a tone mark', '\u0E19\u0E49\u0E33\u0E1D\u0E19'],
    ['Lao, sara am', '\u0E84\u0EB3\u0EC4\u0E8A'],
    ['the Spanish short form of María', 'M\u00AA José García'],
    ['a Portuguese ordinal', 'João 1\u00BA'],
    ['an acute accent typed for an apostrophe', 'Sean O\u00B4Connor'],
    ['a trade mark sign', 'Elite Keepers\u2122'],
    ['Armenian, the letter ew', '\u053C\u0587\u0578\u0576'],
    ['Japanese, the old forms of two kanji', '\uFA4F\u592A \uFA19\u7530'],
    ['a letter typed as a letter and an accent', 'Jose\u0301 Garci\u0301a'],
  ];
  for (const [label, name] of kept) {
    assert.notEqual(name.normalize('NFKC'), name, `${label}: normalizing would change it`);
    assert.equal(shownCoachName(name), name, label);
  }

  // What the rules look for is still put in its plain form first: Latin
  // letters in another style, a full stop written another way, and a sign
  // that stands for letters.
  const styled = (text: string, a: number) => Array.from(text, (c) => (/[a-z]/.test(c) ? String.fromCodePoint(a + c.charCodeAt(0) - 97) : c)).join('');
  for (const [style, a] of [
    ['mathematical bold', 0x1d41a],
    ['circled', 0x24d0],
    ['fullwidth', 0xff41],
  ] as const) {
    assert.equal(shownCoachName(`Dana ${styled('example.com', a)}`), 'Dana', `${style} letters`);
    assert.equal(shownCoachName(`Dana ${styled('www', a)}.example Lopez`), 'Dana Lopez', `${style} www`);
    assert.equal(shownCoachName(`Dana ${styled('dana', a)}@example`), 'Dana', `${style} letters before an @`);
  }
  assert.equal(shownCoachName('Dana example\uFE12com'), 'Dana', 'the full stop set for vertical writing');
  assert.equal(shownCoachName('Dana example\u3291.com'), 'Dana', 'a circled ideograph before the dot is a letter');
  assert.equal(shownCoachName('\u2F45\u2F42'), '\u65B9\u6587', 'a name pasted as radical signs is its letters');
  assert.doesNotMatch(shownCoachName('Dana \u00BD\u2153\u00BC\u215B Lopez'), /\p{N}/u, 'four fractions are eight digits');

  // The signs that keep their form hide nothing: to decide whether a word
  // is an address it is read in its plain form.
  assert.equal(shownCoachName('Dana example.c\u00BAm'), 'Dana');
  assert.equal(shownCoachName('Dana ex\u00AAmple\u2122.com Lopez'), 'Dana Lopez');
  assert.equal(shownCoachName('Dana O\u00B4Connor.com'), 'Dana');
});

test('an emoji in a name stays whole, and what draws nothing outside one is still dropped', () => {
  for (const [label, emoji] of [
    ['the flag of England', ENGLAND],
    ['the flag of Scotland', SCOTLAND],
    ['the flag of Wales', WALES],
    ['a family', FAMILY],
    ['a teacher', TEACHER],
    ['a red heart', RED_HEART],
  ]) {
    assert.equal(shownCoachName(`Sam Carter ${emoji}`), `Sam Carter ${emoji}`, label);
    assert.equal(shownCoachName(`${emoji} Sam ${emoji}${emoji}`), `${emoji} Sam ${emoji}${emoji}`, `${label}, more than once`);
  }

  // A keycap is a digit in a box, so ten of them are a phone number.
  const keycaps = Array.from('5125550142', (d) => `${d}\uFE0F\u20E3`).join('');
  assert.doesNotMatch(shownCoachName(`Dana ${keycaps}`), /[\p{N}\uFE0F]/u);
  assert.match(shownCoachName(`Dana ${keycaps}`), /^Dana\b/);

  // Outside a whole emoji the same characters draw nothing, and are dropped
  // as before.
  assert.equal(shownCoachName(`Dana \u{1F600}${ZWJ}\u{1F600}`), 'Dana \u{1F600}\u{1F600}', 'two faces a joiner makes no one picture of');
  assert.equal(shownCoachName('Dana\uFE0F Lopez'), 'Dana Lopez', 'a selector after a letter');
  assert.equal(shownCoachName('Dana \u{E0067}\u{E0062} Lopez'), 'Dana Lopez', 'the letters of a flag with no flag');
  assert.equal(shownCoachName('Dana \u{1F3F4}\u{E0067}\u{E0062}'), 'Dana \u{1F3F4}', 'a flag that is not finished');
  assert.equal(shownCoachName('Dana example\uFE0F.com'), 'Dana', 'a selector before a dot');
  assert.equal(shownCoachName(`Dana ${Array.from('5125550142').join('\uFE0F')}`), 'Dana', 'a selector between digits');
  assert.equal(shownCoachName(`${FAMILY}${ENGLAND}${RED_HEART}`), 'A coach', 'pictures alone are not a name');

  // A name is cut at 40 characters with an emoji counted as one, and never
  // in the middle of one.
  assert.equal(shownCoachName(`${'x'.repeat(39)}${FAMILY}yz`), `${'x'.repeat(39)}${FAMILY}`);
  assert.equal(shownCoachName(`${'x'.repeat(40)}${FAMILY}`), 'x'.repeat(40));
  assert.equal(shownCoachName(`Sam ${ENGLAND.repeat(5)}`), `Sam ${ENGLAND.repeat(5)}`);
});

test('a mark drawn under, over or through the characters of an address hides nothing', () => {
  // An underline, a strike-through, a slash, a double underline, an overline
  // and a circle around each character.
  for (const mark of ['\u0332', '\u0336', '\u0338', '\u0333', '\u0305', '\u20DD']) {
    const hex = `U+${mark.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
    assert.equal(shownCoachName(`Lee ${marked('example.com', mark)}`), 'Lee', `${hex} after every character`);
    assert.equal(shownCoachName(`Lee example.${mark}com`), 'Lee', `${hex} after the dot`);
    assert.equal(shownCoachName(`Lee example${mark}.com Park`), 'Lee Park', `${hex} before the dot`);
    assert.equal(shownCoachName(`Lee ${marked('https://example.com', mark)}`), 'Lee', `${hex} in an address with a scheme`);
    assert.equal(shownCoachName(`Lee ${marked('www.example', mark)} Park`), 'Lee Park', `${hex} in www`);
    assert.equal(shownCoachName(`Lee ${marked('example.org/join', mark)}`), 'Lee', `${hex} in an address with a path`);
    // A name written with a dot keeps its marks, and its dot still gets a
    // space: this is "J.Smith" becoming "J. Smith".
    assert.equal(shownCoachName(marked('J.Smith', mark)), `${marked('J.', mark)} ${marked('Smith', mark)}`, `${hex} on a name with a dot`);
  }

  // A letter typed as a letter and an accent is that letter, so a word
  // reads the same whichever way its accents were typed.
  assert.equal(shownCoachName('Lee cafe\u0301.com'), 'Lee');
  assert.equal(shownCoachName('Lee caf\u00E9.com'), 'Lee');
  assert.equal(shownCoachName('jose\u0301.garci\u0301a'), 'jose\u0301. garci\u0301a');
  assert.equal(shownCoachName('jos\u00E9.garc\u00EDa'), 'jos\u00E9. garc\u00EDa');

  // Names written with marks come out as they went in: Hebrew with its
  // points, Arabic with its vowel signs, Hindi, and Yoruba with a tone on a
  // dotted letter.
  for (const name of [
    '\u05D3\u05B8\u05BC\u05E0\u05B8\u05D4',
    '\u0645\u064F\u062D\u064E\u0645\u064E\u0651\u062F',
    '\u0921\u0949. \u0936\u0930\u094D\u092E\u093E',
    '\u1ECCl\u00E1 Ad\u00E9b\u00E1y\u1ECD\u0300',
  ]) {
    assert.equal(shownCoachName(name), name, name);
  }
});

test('a web address typed in capitals is taken out when it ends in one of the usual endings', () => {
  assert.equal(shownCoachName('PAT GKACADEMY.COM'), 'PAT');
  assert.equal(shownCoachName('Pat GkAcademy.Com'), 'Pat');
  assert.equal(shownCoachName('Pat gkacademy.COM'), 'Pat');
  assert.equal(shownCoachName('PAT \uFF27\uFF2B\uFF21\uFF23\uFF21\uFF24\uFF25\uFF2D\uFF39\uFF0E\uFF23\uFF2F\uFF2D'), 'PAT', 'in fullwidth capitals');
  assert.equal(shownCoachName(`PAT ${marked('GKACADEMY.COM', '\u0332')}`), 'PAT', 'underlined');
  assert.equal(shownCoachName('Pat (GKACADEMY.COM), Lee'), 'Pat Lee');
  assert.equal(shownCoachName('PAT GKACADEMY.CO.UK'), 'PAT');
  for (const ending of ['COM', 'Net', 'ORG', 'Info', 'BIZ', 'Edu', 'GOV', 'IO', 'Co', 'US', 'CA']) {
    assert.equal(shownCoachName(`Pat Keepers.${ending} Lee`), 'Pat Lee', ending);
    assert.equal(shownCoachName(`Pat Keepers.${ending.toLowerCase()} Lee`), 'Pat Lee', ending.toLowerCase());
  }

  // Only those endings, and only a whole one. A name written with a dot and
  // a capital letter is kept, with a space after its dot, as before.
  assert.equal(shownCoachName('J.Smith'), 'J. Smith');
  assert.equal(shownCoachName('DR.SMITH'), 'DR. SMITH');
  assert.equal(shownCoachName('Dana Spam.Example'), 'Dana Spam. Example');
  assert.equal(shownCoachName('D.J. Carter'), 'D. J. Carter');
  assert.equal(shownCoachName('Team.USA'), 'Team. USA');
  assert.equal(shownCoachName('Pat Tele.Comm'), 'Pat Tele. Comm');
});

test('circled digits that have no plain form are digits too', () => {
  for (const [style, ten] of CIRCLED_WITH_NO_PLAIN_FORM) {
    const number = Array.from('5125550142', (d) => ten[Number(d)]);
    assert.equal(number.length, 10, style);
    assert.doesNotMatch(number.join(''), /[\p{Nd}]/u, `${style}: none of them is a decimal digit`);
    assert.equal(shownCoachName(`Kim ${number.join('')} Lee`), 'Kim Lee', style);
    assert.equal(shownCoachName(`Kim ${number.slice(0, 3).join('')}-${number.slice(3, 6).join('')}-${number.slice(6).join('')}`), 'Kim', `${style}, in groups`);
    assert.equal(shownCoachName(`Kim 512 555 ${number.slice(6).join('')}`), 'Kim', `${style}, among plain digits`);
    assert.equal(shownCoachName(`Kim ${number.slice(0, 4).join(' then ')} Lee 512`), 'Kim then then then Lee', `${style}, seven with plain ones`);
    // Fewer than seven stay, as plain digits do.
    assert.equal(shownCoachName(`Kim ${number[0]}${number[1]}`), `Kim ${number[0]}${number[1]}`, `${style}: two stay`);
  }
});

// Names put together from the parts the tests above take one at a time:
// numbers in every digit style, addresses in every letter style, names that
// keep a joiner, a spelling or an emoji, and marks and characters that draw
// nothing scattered through them. Each check reads what is shown the way a
// person would, without the function's own rules.
test('whatever a name is put together from, what is shown holds no number, no address and nothing unseen', () => {
  // A small generator with a fixed start, so every run makes the same names.
  let state = 20261130;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)];

  const digitStyles: string[][] = [
    Array.from('0123456789'),
    ...[0xff10, 0x0660, 0x0966, 0x1d7ce].map((zero) => Array.from({ length: 10 }, (_, d) => String.fromCodePoint(zero + d))),
    Array.from('\u24EA\u2460\u2461\u2462\u2463\u2464\u2465\u2466\u2467\u2468'),
    Array.from('\u2070\u00B9\u00B2\u00B3\u2074\u2075\u2076\u2077\u2078\u2079'),
    Array.from('0123456789', (d) => `${d}\uFE0F\u20E3`),
    ...CIRCLED_WITH_NO_PLAIN_FORM.map(([, ten]) => ten),
  ];
  const letterStyles: Array<(c: string) => string> = [
    (c) => c,
    (c) => c.toUpperCase(),
    ...[0xff41, 0xff21, 0x1d41a, 0x24d0].map((a) => (c: string) => String.fromCodePoint(a + c.charCodeAt(0) - 97)),
  ];
  const number = () => {
    const style = pick(digitStyles);
    const between = pick(['', '', '-', ' ', '.', '\u2013', ', ', ' x ', '/', '\u3000']);
    return Array.from({ length: 7 + Math.floor(next() * 5) }, () => pick(style) + (next() < 0.3 ? between : '')).join('');
  };
  const address = () => {
    const style = pick(letterStyles);
    const write = (word: string) => Array.from(word, (c) => (/[a-z]/.test(c) ? style(c) : c)).join('');
    const dot = pick(['.', '.', '.', '\u3002', '\uFF0E', '\uFF61', '\uFE12']);
    const host = `${write(pick(['example', 'gkacademy', 'caf\u00E9', 'cafe\u0301', 'x1']))}${dot}${write(pick(['com', 'net', 'org', 'io', 'co', 'us', 'ca', 'info', 'coach', 'academy']))}`;
    return pick([host, host, `${write('www')}${dot}${host}`, `${write('https')}://${host}/${write('join')}`, `${write('dana')}${pick(['@', '\uFF20'])}${host}`]);
  };
  const words = [
    'Dana',
    'Lopez',
    "O'Neil-Ruiz",
    'Jr.',
    'D.J.',
    'J.Smith',
    'Coach',
    '23',
    'M\u00AA',
    'O\u00B4Connor',
    'Keepers\u2122',
    '\u0E19\u0E49\u0E33\u0E1D\u0E19',
    '\u738B\u5C0F\u660E',
    '\uAE40\uBBFC\uC900',
    '\u05D3\u05E0\u05D4',
    ...SPELLED_WITH_A_JOINER.map(([, name]) => name),
    ENGLAND,
    FAMILY,
    TEACHER,
    RED_HEART,
    '\u26BD',
  ];
  const unseen = ['\u200B', ZWNJ, ZWJ, '\u2060', '\u00AD', '\uFEFF', '\u202E', '\u202D', '\u2066', '\u2069', '\u200F', '\uFE0F', '\u{E0067}', '\u{E007F}', '\u3164', '\uE000', '\uFFFE'];
  const marks = ['\u0332', '\u0336', '\u0338', '\u0305', '\u20DD', '\u0301', '\u0651'];
  const scattered = (text: string, from: string[], chance: number) => Array.from(text, (c) => (next() < chance ? c + pick(from) : c)).join('');

  // What is shown, read the way a person would read it.
  const wholeEmoji = /(?=[\p{Extended_Pictographic}\p{Regional_Indicator}])\p{RGI_Emoji}/gv;
  const character = /(?=[\p{Extended_Pictographic}\p{Regional_Indicator}])\p{RGI_Emoji}|[^]/gv;
  const anyDigit = /[\p{Nd}\u2776-\u2793\u24EB-\u24FF\u{1F10B}\u{1F10C}]/gu;
  let numbers = 0;
  let addresses = 0;
  for (let i = 0; i < 4000; i += 1) {
    let joinedUp = '';
    for (let part = 1 + Math.floor(next() * 4); part > 0; part -= 1) {
      const kind = next();
      // A space between the parts, and now and then none. A number always
      // has one before it: straight after an address the two are one word
      // that ends in digits, which the rules do not take for an address.
      if (joinedUp !== '' && (kind < 0.25 || next() < 0.9)) joinedUp += ' ';
      if (kind < 0.25) {
        numbers += 1;
        joinedUp += number();
      } else if (kind < 0.5) {
        addresses += 1;
        joinedUp += address();
      } else {
        joinedUp += pick(words);
      }
    }
    const sprinkle = next();
    const typed = sprinkle < 0.25 ? scattered(joinedUp, unseen, 0.15) : sprinkle < 0.45 ? scattered(joinedUp, marks, next() < 0.5 ? 1 : 0.2) : joinedUp;
    const out = shownCoachName(typed);
    const about = `${JSON.stringify(typed)} is shown as ${JSON.stringify(out)}`;

    assert.ok(out.isWellFormed() && out === out.trim() && !/\s{2}/.test(out), `tidy: ${about}`);
    assert.match(out, /\p{L}/u, `a letter: ${about}`);
    assert.ok((out.match(character) ?? []).length <= 40, `40 characters at most: ${about}`);
    // Nothing unseen: no character that draws nothing or turns the line
    // around, but for the parts of a whole emoji and a joiner between two
    // letters that are not Latin ones.
    const seen = out.replace(wholeEmoji, '').replace(/(?<=[\p{L}\p{M}])[\u200C\u200D](?=[\p{L}\p{M}])/gu, '');
    assert.doesNotMatch(seen, /[\p{C}\p{DI}]/u, `nothing unseen: ${about}`);
    assert.doesNotMatch(out, /\p{sc=Latn}[\u200C\u200D]|[\u200C\u200D]\p{sc=Latn}/u, `no joiner beside a Latin letter: ${about}`);
    // No number and no address, once every character is in its plain form
    // and the marks are off.
    const plain = out.normalize('NFKC').replace(/[\p{M}\p{Cf}]/gu, '');
    assert.ok((plain.match(anyDigit) ?? []).length < 7, `fewer than seven digits: ${about}`);
    assert.doesNotMatch(plain, /:\/\/|www\.|@/i, `no scheme, www. or @: ${about}`);
    assert.doesNotMatch(plain, /[\p{L}\p{N}]\.\p{L}/u, `no dot between letters: ${about}`);
    assert.doesNotMatch(plain, /\.\s?(?:com|net|org|io|co|us|ca|info)(?![\p{L}\p{N}])/iu, `no usual ending: ${about}`);
  }
  assert.ok(numbers > 1000 && addresses > 1000, 'the names held numbers and addresses');
});

// Only the first 200 characters of a name are read, so what cleaning costs
// has a ceiling whatever is typed. These are the slowest names of that
// length a search over letters, dots, digits, brackets, marks, joiners and
// emoji found, with the characters that become several in their plain
// form. What is shown is cut back to 200 after that; a word is read in its
// plain form once more, at whatever length that is, to see whether it is an
// address.
test('cleaning a name stays fast for the slowest names that can be typed', () => {
  const fill = (unit: string) => unit.repeat(200).slice(0, 200);
  const slowest: Array<[string, string]> = [
    ['one long word', fill('w')],
    ['one long word in katakana', fill('\u30AD')],
    ['a letter and a dot, over and over', fill('\u30AD.')],
    ['the same with runs of w', fill(`${'\u30AD.'.repeat(33)}aa${'w'.repeat(22)}`)],
    ['dots between letters and digits', fill('\u30AD\u30AD.\u30AD\u30AD\u30AD1')],
    ['a sign that becomes six letters, over and over', fill('\u3316')],
    ['the same among ones that become "a.m."', fill('\u33C2\u3316\u3316')],
    ['a letter whose plain form is eighteen, over and over, the slowest found', fill('\uFDFA')],
    ['the same with a dot after each', fill('\uFDFA.')],
    ['brackets after a phone number', `1234567${'('.repeat(193)}`],
    ['digits with every mark between them', fill('\u0966 (.-/_+) ')],
    ['marks on a letter and on the dot after it', fill(`a${'\u0332'.repeat(20)}.${'\u0332'.repeat(20)}`)],
    ['an emoji of seven code points, over and over', fill(FAMILY)],
    ['the same with its last part missing, so none is whole', fill(`\u{1F468}${ZWJ}\u{1F469}${ZWJ}\u{1F467}${ZWJ}`)],
    ['a joiner after every letter', fill(`\u0639${ZWNJ}`)],
  ];
  for (const [label, name] of slowest) {
    assert.equal(name.length, 200, label);
    // The best of five, so a pause in the test run is not counted.
    let best = Infinity;
    for (let run = 0; run < 5; run += 1) {
      const from = performance.now();
      shownCoachName(name);
      best = Math.min(best, performance.now() - from);
    }
    assert.ok(best < 50, `${label}: ${best.toFixed(2)} ms`);
  }
});

test('names are cleaned wherever one coach reads another coach, on sign-in and in the block', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const dana = await payableCoach(db, relay, 'Dana Lopez call 512-555-0142 or https://example.com/dana');
    const code = await linkOf(db, dana.id);
    await createCoach(db, { phone: null, email: 'a@example.com', name: 'Riley <b>Park</b> riley@example.com', tz: TZ, invite: { inviterId: dana.id } });
    await createCoach(db, { phone: null, email: 'b@example.com', name: '512 555 0142', tz: TZ, invite: { inviterId: dana.id } });
    // A name spelled with a joiner and an emoji drawn with several code
    // points reach the page as they were typed; an address in capitals does
    // not reach it.
    const ali = SPELLED_WITH_A_JOINER[1][1];
    const third = await createCoach(db, { phone: null, email: 'c@example.com', name: `${ali} ${ENGLAND} GKACADEMY.COM`, tz: TZ, invite: { inviterId: dana.id } });
    await withEnv(OPEN, async () => {
      await withServer(async (base) => {
        const signin = await (await fetch(`${base}/signin`, { headers: { cookie: holding(code) } })).text();
        assert.equal(
          noticeOn(signin),
          '<p class="muted invite-notice">Dana Lopez call or invited you to Coachatron. <a href="/i/none">Sign up without this invite</a></p>',
          'the number and the address are gone',
        );
        const page = await (await fetch(`${base}/app/payments`, { headers: { cookie: await coachCookie(db, dana.id) } })).text();
        const block = /<details id="invite"[\s\S]*?<\/details>/.exec(page)?.[0] ?? '';
        assert.ok(
          block.includes(`<p>Joined with your link: Riley &lt;b&gt;Park&lt;/b&gt;, A coach, ${ali} ${ENGLAND}.</p>`),
          `cleaned, and written as text: ${/<p>Joined with your link:[^<]*(?:<(?!\/p>)[^<]*)*<\/p>/.exec(block)?.[0] ?? block}`,
        );
        assert.doesNotMatch(block, /riley@example\.com|512 555 0142|GKACADEMY/);
      });
    });

    // The same on the sign-in page, for a person that coach invites in turn.
    await db.query('insert into coach_payments (coach_id, charges_enabled, checked_at) values ($1, true, now())', [third.id]);
    const theirs = await linkOf(db, third.id);
    await withEnv(OPEN, async () => {
      await withServer(async (base) => {
        const signin = await (await fetch(`${base}/signin`, { headers: { cookie: holding(theirs) } })).text();
        assert.equal(
          noticeOn(signin),
          `<p class="muted invite-notice">${ali} ${ENGLAND} invited you to Coachatron. <a href="/i/none">Sign up without this invite</a></p>`,
        );
      });
    });
  });
});

test('the block and the sign-up line keep to plain words, and the block writes or sends nothing for the coach', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const dana = await payableCoach(db, relay, 'Dana Lopez');
    const cookie = await coachCookie(db, dana.id);
    const seed = await seedCoachWithSession(db, { paymentsReady: false });
    const pieces = new Map<string, string>();
    const keep = (label: string, markup: string | null) => {
      assert.ok(markup, label);
      pieces.set(label, markup);
    };
    const blocks = async (base: string, mode: string) => {
      keep(`${mode}: no link yet`, await blockOn(base, cookie));
      await postForm(base, '/app/payments/invite', cookie, { action: 'get' });
      keep(`${mode}: with a link`, await blockOn(base, cookie));
      keep(`${mode}: asked to replace`, await blockOn(base, cookie, '?invite=new'));
      keep(`${mode}: asked to turn off`, await blockOn(base, cookie, '?invite=off'));
      await postForm(base, '/app/payments/invite', cookie, { action: 'new' });
      keep(`${mode}: replaced`, await blockOn(base, cookie, '?invite=replaced'));
      const code = await getInviteCode(db, dana.id);
      assert.ok(code);
      keep(`${mode}: the sign-up line`, noticeOn(await pageAt(base, '/signin', holding(code))));
      await postForm(base, '/app/payments/invite', cookie, { action: 'off' });
      keep(`${mode}: turned off`, await blockOn(base, cookie, '?invite=turned-off'));
      keep(`${mode}: not connected`, await blockOn(base, await coachCookie(db, seed.coach.id)));
    };
    await withEnv(OPEN, async () => {
      await withServer(async (base) => {
        await blocks(base, 'open');
        // Someone joins, and then the link is full.
        const code = await linkOf(db, dana.id);
        await withEnv({ COACH_INVITES: LISTED, COACH_INVITE_LIMIT: '1' }, async () => {
          await createCoach(db, { phone: null, email: 'riley@example.com', name: 'Riley Park', tz: TZ, invite: { inviterId: dana.id } });
          const full = await blockOn(base, cookie);
          assert.match(full, /Joined with your link: Riley Park\./);
          assert.match(full, /Your link has let in as many coaches as it can for now\./);
          keep('invite-only: joined and full', full);
        });
        assert.ok(code);
        await turnOffInviteLink(db, dana.id);
        await withEnv({ COACH_INVITES: LISTED }, async () => blocks(base, 'invite-only'));
      });
    });
    assert.equal(pieces.size, 17);

    for (const [label, markup] of pieces) {
      // The link's own code is random letters: it is left out of the reading.
      const read = markup.replace(/\/i\/[A-Za-z0-9_-]{22}/g, '/i/');
      assert.doesNotMatch(read, BANNED_WORD, label);
      assert.doesNotMatch(visible(read), /\$|%|\d/, `${label}: no amount, rate or count`);
      // Nothing that starts a text or an email, and nothing written for the
      // coach to send.
      assert.doesNotMatch(read, /sms:|mailto:|tel:/i, label);
      assert.doesNotMatch(read, /<textarea|type="(?:tel|email)"|name="(?:to|phone|email|contact|message|body)"/i, label);
      // The only box is the link itself, which cannot be typed in.
      for (const input of read.match(/<input[^>]*>/g) ?? []) {
        assert.match(input, /^<input id="invite-link" type="text" readonly value="https:\/\/coachatron\.com\/i\/" onfocus="this\.select\(\)" \/>$/, label);
      }
      // Every link stays on Coachatron's own pages.
      for (const href of [...read.matchAll(/href="([^"]*)"/g)].map((m) => m[1])) {
        assert.match(href, /^\/(?:app\/payments(?:\?invite=(?:new|off))?#invite|i\/none)$/, `${label}: ${href}`);
      }
      // Every form is the block's own, and sends one of its three actions.
      for (const action of [...read.matchAll(/<form[^>]*action="([^"]*)"/g)].map((m) => m[1])) assert.equal(action, '/app/payments/invite', label);
      for (const value of [...read.matchAll(/name="action" value="([^"]*)"/g)].map((m) => m[1])) assert.match(value, /^(?:get|new|off)$/, label);
    }
    // The fixture names here hold none of the words either, so a name is
    // not what keeps a piece clean.
    for (const name of ['Dana Lopez', 'Riley Park']) assert.doesNotMatch(name, BANNED_WORD);
    // And the list is the one the plan sets.
    assert.equal(BANNED.length, 17);
    for (const word of BANNED) assert.match(`a ${word.toUpperCase()} b`, BANNED_WORD, word);
    assert.doesNotMatch('learning a frank lesson about earnings', BANNED_WORD, 'whole words only');
  });
});

test('once an invite can lower a fee, the link works as it did, and the sign-up notice and the block say what changes', async () => {
  // The fee picture comes first: the fixed $100 example, only while an
  // invite can lower a fee.
  const lowerFee =
    "Coachatron's fee on a $100 payment A client pays the coach you invited $5 A week later, a client pays you $3.75 $1.25 off " +
    "While you both take payments on Coachatron, 25% of Coachatron's fee on each payment their clients make comes off Coachatron's fee on your own client payments, starting a week after each payment. " +
    'It only lowers your fee. It is never paid out, and you get nothing for a sign-up alone. A payment that is refunded stops counting. At most 25 coaches you invited count. ' +
    'Coachatron may change or end this and will say so here first.';
  const sameFee = 'Inviting a coach does not change your fee.';
  const fifthRule = 'Tell them your fee goes down if they join. ';
  await withRelay(async (relay) => {
    const db = await freshDb();
    const dana = await payableCoach(db, relay, 'Dana Lopez');
    const cookie = await coachCookie(db, dana.id);
    // With no monthly cap: the block's sentence about one is read in
    // test/fee-credit-earn.test.ts.
    await withEnv({ COACH_INVITE_LINKS: 'credit', COACH_INVITES: LISTED, COACH_INVITE_LIMIT: undefined, PLATFORM_FEE_CAP_CENTS: undefined }, async () => {
      await withServer(async (base) => {
        const before = await blockOn(base, cookie);
        // The form says it listed the five rules, and a browser sends that
        // back with the button.
        const rulesListed = /<input type="hidden" name="rules" value="([^"]*)" \/>/.exec(before)?.[1];
        assert.ok(rulesListed, 'the form says which rules it listed');
        await postForm(base, '/app/payments/invite', cookie, { action: 'get', rules: rulesListed });
        const code = await getInviteCode(db, dana.id);
        assert.ok(code);
        const withLink = await blockOn(base, cookie);

        // The link is got, opened and used as with "on": it lets a coach
        // who is not on the list sign up, and records who invited them.
        const opened = await fetch(`${base}/i/${code}`, { redirect: 'manual' });
        assert.equal(opened.status, 303);
        assert.deepEqual(opened.headers.getSetCookie(), [`cx_invite=${code}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 24 * 60 * 60}`]);
        // Sign-in says more than who invited them: what that coach gets,
        // what that coach can tell from it, and what comes off their own fee.
        const notice = noticeOn(await pageAt(base, '/signin', holding(code)));
        assert.equal(
          notice,
          "<p class=\"muted invite-notice\">Dana Lopez invited you to Coachatron. If you sign up with this link, Dana Lopez's Coachatron fee goes down: " +
            "25% of Coachatron's fee on each payment your clients make to you comes off Dana Lopez's own fee. It costs you nothing and your fee stays the same. " +
            'From it, Dana Lopez can tell about how much you are paid in total, and nothing else about your clients or sessions. ' +
            'Coachatron also takes $10 off its own fee on your first client payments.</p>',
        );
        // This helper sends the profile form by hand, without the field the
        // page carried, so the sign-up is recorded as it was with "on": who
        // invited them, and no notice (test/fee-credit-earn.test.ts sends
        // the forms as a browser does).
        assert.equal((await signUpByEmail(base, relay, 'riley@example.com', 'Riley Park', holding(code))).status, 303);
        assert.deepEqual(await inviterRows(db), [letIn('Riley Park', dana.id, true)]);
        assert.equal((await db.query('select 1 from fee_credit')).rows.length, 0);

        // The block says how an invite lowers the fee, where it said it
        // does not, and there are five rules above the button.
        assert.ok(visible(before).includes(lowerFee));
        assert.ok(visible(withLink).includes(lowerFee));
        assert.doesNotMatch(visible(before) + visible(withLink), /Inviting a coach does not change your fee/);
        assert.equal((before.match(/<li>/g) ?? []).length, 5);
        assert.ok(visible(before).includes(`Invite only coaches you know. ${fifthRule}One account per coach.`));
        const rules = await db.query<{ rules_version: string }>('select rules_version from coach_invite where coach_id = $1', [dana.id]);
        assert.deepEqual(rules.rows, [{ rules_version: 'v1' }], 'the five rules are the ones recorded');

        // Set back to "on", the same coach, who holds no fee credit, reads
        // the block as "on" has it: the fee sentence and four rules. That
        // paragraph and the fifth rule are all that differ.
        await withEnv({ COACH_INVITE_LINKS: 'on' }, async () => {
          await db.query('delete from coach_inviter');
          assert.equal(visible(await blockOn(base, cookie)), visible(withLink).replace(lowerFee, sameFee));
          await turnOffInviteLink(db, dana.id);
          assert.equal(visible(await blockOn(base, cookie)), visible(before).replace(lowerFee, sameFee).replace(fifthRule, ''));
          assert.equal(noticeOn(await pageAt(base, '/signin', holding(code))), null, 'the link was turned off');
        });
        assert.match(
          visible(before),
          /^Invite a coach to Coachatron Coachatron is invite-only for now\. Your link lets a coach you know sign up\. Coachatron's fee on a \$100 payment .* While you both take payments/,
        );
      });
    });
  });
});
