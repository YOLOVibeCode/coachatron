import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { clearOfWindowEdge } from './helpers/clock.js';
import { withRelay } from './helpers/relay.js';
import { readable } from './helpers/refunds.js';
import { fakeComplete } from './fakes/llm.js';
import type { FakeRelay } from './fakes/relay.js';
import { createCoach, type CoachRow } from '../src/domain/auth.js';
import {
  INVITE_CODE_LIMITS,
  INVITE_COOKIE,
  INVITE_LINK_FULL,
  INVITE_ONLY_SIGNIN,
  inviteCodeKey,
  makeInviteLink,
  replaceInviteLink,
  turnOffInviteLink,
} from '../src/domain/invites.js';
import { upsertOptOut } from '../src/domain/cascade.js';
import { platformFeePercent } from '../src/config.js';
import { isPrivateLinkPath, pathForLog } from '../src/lib/headers.js';
import { resetComplete, setComplete } from '../src/llm/complete.js';
import type { DbClient } from '../src/db/client.js';
import { BANNED_WORD } from './helpers/invite-words.js';

/** The invite page (SPEC.md §9.6): with COACH_INVITE_PAGE on, a coach's
 * invite link opens the landing page with the invite on it, and the person
 * can ask for a link to start, texted to their own mobile. The start link
 * carries the invite, so it counts on another phone, where the invite
 * cookie is not. */

const TZ = 'America/Chicago';
const LISTED = 'tester@example.com';
const PAGE_ON = { COACH_INVITE_LINKS: 'on', COACH_INVITE_PAGE: 'on', COACH_INVITES: LISTED, COACH_INVITE_LIMIT: undefined };
const PAGE_ON_OPEN = { ...PAGE_ON, COACH_INVITES: undefined };
const START_TOKEN = /\/start\/([0-9a-f]{32})/;

afterEach(() => {
  resetComplete();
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

/** A coach clients can pay, with an invite link. Made while sign-up is
 * open: the coach is not on the list. */
async function inviter(db: DbClient, relay: FakeRelay, name: string): Promise<{ coach: CoachRow; code: string }> {
  made += 1;
  const coach = await withOpenSignUp(() => createCoach(db, { phone: null, email: `inviter${made}@example.com`, name, tz: TZ }));
  await db.query('insert into coach_payments (coach_id, charges_enabled, checked_at) values ($1, true, now())', [coach.id]);
  relay.enableCharges('coachatron', coach.handle);
  const code = await makeInviteLink(db, coach.id);
  assert.ok(code, 'the coach has a link');
  return { coach, code };
}

async function withOpenSignUp<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env.COACH_INVITES;
  delete process.env.COACH_INVITES;
  try {
    return await fn();
  } finally {
    if (saved !== undefined) process.env.COACH_INVITES = saved;
  }
}

function form(base: string, path: string, body: Record<string, string>, cookie = ''): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams(body),
    redirect: 'manual',
  });
}

async function pageAt(base: string, path: string, cookie = ''): Promise<{ status: number; page: string; res: Response }> {
  const res = await fetch(`${base}${path}`, { headers: cookie ? { cookie } : {}, redirect: 'manual' });
  return { status: res.status, page: readable(await res.text()), res };
}

function textsTo(relay: FakeRelay, phone: string): string[] {
  return relay.sms.filter((m) => m.to === phone).map((m) => m.body);
}

/** The token of the start link in the last text to this number. */
function startTokenTexted(relay: FakeRelay, phone: string): string {
  const body = textsTo(relay, phone).at(-1);
  assert.ok(body, `a text went to ${phone}`);
  const match = START_TOKEN.exec(body);
  assert.ok(match, 'the text holds a start link');
  return match[1];
}

/** The hidden field a start form carries for the notice it showed. */
function noticeFieldIn(page: string): string | null {
  return /name="invite_notice" value="([^"]+)"/.exec(page)?.[1] ?? null;
}

function noticeOn(page: string): string | null {
  return /<p class="muted invite-notice">([\s\S]*?)<\/p>/.exec(page)?.[1] ?? null;
}

async function inviterOf(db: DbClient, name: string): Promise<{ inviter_id: number; opened_gate: boolean; notice_at: string | null } | null> {
  const rows = await db.query<{ inviter_id: number; opened_gate: boolean; notice_at: string | null }>(
    'select r.inviter_id, r.opened_gate, r.notice_at from coach_inviter r join coach c on c.id = r.coach_id where c.name = $1',
    [name],
  );
  return rows.rows[0] ?? null;
}

async function startLinks(db: DbClient): Promise<Array<{ phone: string; text: string; inviter_id: number | null }>> {
  return (await db.query<{ phone: string; text: string; inviter_id: number | null }>('select phone, text, inviter_id from start_link order by id')).rows;
}

test('with the page switch unset, a link goes on to sign-in as before and /i/:code/text is not found', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const { code } = await inviter(db, relay, 'Dana Lopez');
    await withEnv({ ...PAGE_ON, COACH_INVITE_PAGE: undefined }, async () => {
      await withServer(async (base) => {
        const opened = await pageAt(base, `/i/${code}`);
        assert.equal(opened.status, 303);
        assert.equal(opened.res.headers.get('location'), '/signin');
        assert.equal((await form(base, `/i/${code}/text`, { phone: '2145550111' })).status, 404);
        assert.equal(relay.sms.length, 0);
      });
    });
    // On, but invite links off: nothing under /i/ is found at all.
    await withEnv({ ...PAGE_ON, COACH_INVITE_LINKS: undefined }, async () => {
      await withServer(async (base) => {
        assert.equal((await pageAt(base, `/i/${code}`)).status, 404);
        assert.equal((await form(base, `/i/${code}/text`, { phone: '2145550111' })).status, 404);
      });
    });
  });
});

test('the invite page is the landing page with the invite on it: who invited them, what it does and costs, and one field for their mobile', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const { code } = await inviter(db, relay, 'Dana Lopez');
    await withEnv(PAGE_ON, async () => {
      await withServer(async (base) => {
        const { status, page, res } = await pageAt(base, `/i/${code}`);
        assert.equal(status, 200);
        assert.match(page, /<title>Dana Lopez invited you to Coachatron<\/title>/);
        assert.match(page, /<div class="kicker">Dana Lopez invited you to Coachatron<\/div>/);
        assert.match(page, /Say your week\./);
        assert.ok(page.includes(`We only take ${platformFeePercent()} when a client pays you`), 'the price, from config');
        assert.match(page, new RegExp(`<form class="box invite-start" id="start-link" method="post" action="/i/${code}/text">`));
        assert.match(page, /<input id="mobile" name="phone" type="tel"/);
        assert.match(page, />Text me my link</);
        assert.match(page, /Prefer email\? <a href="\/signin">Sign up with email<\/a>/);
        // The landing page's week box, voice, text-us card and invite-only
        // notes are not on it, and nothing asks them to invite others.
        assert.doesNotMatch(page, /name="text"/);
        assert.doesNotMatch(page, /id="week-voice"/);
        assert.doesNotMatch(page, /class="sms-card"/);
        assert.doesNotMatch(page, /Invite-only while we test/);
        assert.doesNotMatch(page, /Bring a coach|Do I get paid for inviting coaches/);
        // Its address holds the link's code: no canonical address, no
        // visitor counter, and the private-link headers.
        assert.doesNotMatch(page, /rel="canonical"/);
        assert.doesNotMatch(page, /data-website-id/);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
        assert.ok(isPrivateLinkPath(`/i/${code}/text`));
        assert.equal(pathForLog(`/i/${code}/text`).includes(code), false);
        // The cookie is left as before, so the email way carries the invite.
        assert.ok(res.headers.getSetCookie().some((c) => c.startsWith(`${INVITE_COOKIE}=${code};`)));
        // While an invite changes no fee, nothing more is said about it.
        assert.doesNotMatch(page, /About Dana Lopez's invite/);
        assert.doesNotMatch(page, BANNED_WORD);

        assert.equal((await pageAt(base, '/i/AAAAAAAAAAAAAAAAAAAAAA')).status, 410);
        assert.equal((await form(base, '/i/AAAAAAAAAAAAAAAAAAAAAA/text', { phone: '2145550111' })).status, 410);
        // /i/none is still the coach routes': it clears the cookie.
        const none = await pageAt(base, '/i/none');
        assert.equal(none.status, 303);
        assert.equal(none.res.headers.get('location'), '/signin');
      });
    });
  });
});

test('while an invite can lower a fee, the page says what follows from signing up with it, in the sign-up forms\' own words', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    await withEnv({ ...PAGE_ON, COACH_INVITE_LINKS: 'credit' }, async () => {
      const { code } = await inviter(db, relay, 'Dana Lopez');
      await withServer(async (base) => {
        const { page } = await pageAt(base, `/i/${code}`);
        assert.match(page, /<h2>About Dana Lopez's invite<\/h2>/);
        const notice = noticeOn(page);
        assert.ok(notice?.startsWith("Dana Lopez invited you to Coachatron. If you sign up with this link, Dana Lopez's Coachatron fee goes down"));
        assert.match(notice ?? '', /It costs you nothing and your fee stays the same\./);
        assert.doesNotMatch(page, BANNED_WORD);
      });
    });
  });
});

test('a link that cannot let in more coaches shows the page without the form, and asking anyway texts nothing', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const { code } = await inviter(db, relay, 'Dana Lopez');
    await withEnv({ ...PAGE_ON, COACH_INVITE_LIMIT: '0' }, async () => {
      await withServer(async (base) => {
        const { status, page } = await pageAt(base, `/i/${code}`);
        assert.equal(status, 200);
        assert.ok(page.includes(INVITE_LINK_FULL));
        assert.doesNotMatch(page, /name="phone"/);
        const asked = await form(base, `/i/${code}/text`, { phone: '2145550112' });
        assert.equal(asked.status, 422);
        assert.ok(readable(await asked.text()).includes(INVITE_LINK_FULL));
        assert.equal(relay.sms.length, 0);
        assert.deepEqual(await startLinks(db), []);
      });
    });
  });
});

test('a number that is not a US or Canadian mobile, or that opted out, is told so and texted nothing', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const { code } = await inviter(db, relay, 'Dana Lopez');
    await upsertOptOut(db, '+12145550119');
    await withEnv(PAGE_ON, async () => {
      await withServer(async (base) => {
        for (const [phone, words] of [
          ['call me', 'Enter your mobile number, like (555) 555-0100.'],
          ['+44 20 7946 0958', 'We text only US and Canadian mobile numbers. Sign up with email instead.'],
          ['+1 876 555 0100', 'We text only US and Canadian mobile numbers. Sign up with email instead.'],
          ['(214) 555-0119', 'That number opted out of Coachatron texts.'],
        ]) {
          const res = await form(base, `/i/${code}/text`, { phone });
          assert.equal(res.status, 422, phone);
          const page = readable(await res.text());
          assert.ok(page.includes(words), phone);
          assert.ok(page.includes(`value="${phone}"`), 'what they typed is kept');
        }
        assert.equal(relay.sms.length, 0);
        assert.deepEqual(await startLinks(db), []);
      });
    });
  });
});

test('"Text me my link" texts one link to start that carries the invite; tapped on another phone, the account is made with the invite and no model is called', async () => {
  const model = fakeComplete(new Error('the model is not called for a link with no week'));
  setComplete(model);
  await withRelay(async (relay) => {
    const db = await freshDb();
    const { coach: dana, code } = await inviter(db, relay, 'Dana Lopez');
    await withEnv({ ...PAGE_ON, APP_BASE_URL: 'https://dev.coachatron.com' }, async () => {
      await withServer(async (base) => {
        const sent = await form(base, `/i/${code}/text`, { phone: '(214) 555-0121' });
        assert.equal(sent.status, 200);
        const page = readable(await sent.text());
        assert.match(page, /Check your texts\./);
        assert.match(page, /We texted your link to \(214\) 555-0121\./);
        assert.doesNotMatch(page, /Texts are not delivered in development/, 'the link shows only where texts are captured');

        const texts = textsTo(relay, '+12145550121');
        assert.equal(texts.length, 1);
        const [body] = texts;
        assert.match(body, /^Coachatron: Here's your link to start\. It works once, for 24 hours: https:\/\/dev\.coachatron\.com\/start\/[0-9a-f]{32} Reply STOP to opt out\.$/);
        assert.ok(body.length <= 160, 'one segment, with the whole link');
        assert.doesNotMatch(body, /Dana|Lopez/, 'nothing a coach wrote is in it');
        assert.doesNotMatch(body, BANNED_WORD);
        const token = startTokenTexted(relay, '+12145550121');
        assert.deepEqual(await startLinks(db), [{ phone: '+12145550121', text: '', inviter_id: dana.id }]);
        const logged = await db.query<{ body: string }>("select body from message_log where template = 'invite-start'");
        assert.equal(logged.rows.length, 1);
        assert.doesNotMatch(logged.rows[0].body, new RegExp(token), 'message_log keeps the words, not the link');
        // The ask counted for the coach whose link it is: the number is not on the list.
        const counted = await db.query<{ hits: number }>('select sum(hits)::int as hits from request_limit where key = $1 and bucket = $2', [
          inviteCodeKey(dana.id),
          INVITE_CODE_LIMITS[0].bucket,
        ]);
        assert.equal(counted.rows[0].hits, 1);

        // On the phone: no invite cookie. The start form still names Dana.
        const startForm = await pageAt(base, `/start/${token}`);
        assert.equal(startForm.status, 200);
        assert.equal(noticeOn(startForm.page), 'Dana Lopez invited you to Coachatron.');
        const started = await form(base, `/start/${token}`, { name: 'Casey Reed', tz: TZ, sms_consent: '1' });
        assert.equal(started.status, 303);
        assert.equal(started.headers.get('location'), '/app/schedule?setup=1');
        assert.match(started.headers.getSetCookie()[0], /^cx_session=/);
        assert.deepEqual(await inviterOf(db, 'Casey Reed'), { inviter_id: dana.id, opened_gate: true, notice_at: null });
        assert.equal(model.calls.length, 0);
        assert.equal((await pageAt(base, `/start/${token}`)).status, 410, 'the link works once');
      });
    });
  });
});

test('in development, where texts are captured, the page also shows the link', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const { code } = await inviter(db, relay, 'Dana Lopez');
    await withEnv({ ...PAGE_ON, RELAY_APP_ENV: 'development' }, async () => {
      await withServer(async (base) => {
        const sent = await form(base, `/i/${code}/text`, { phone: '2145550122' });
        assert.equal(sent.status, 200);
        const page = readable(await sent.text());
        const token = startTokenTexted(relay, '+12145550122');
        assert.match(page, new RegExp(`Texts are not delivered in development\\. Your link: <a href="[^"]*/start/${token}">`));
      });
    });
  });
});

test('a number that already has an account is texted a way to sign in, no start link, and the page says the same', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    const { code } = await inviter(db, relay, 'Dana Lopez');
    await withOpenSignUp(() => createCoach(db, { phone: '+12145550123', email: '', name: 'Sam Ortiz', tz: TZ }));
    await withEnv(PAGE_ON, async () => {
      await withServer(async (base) => {
        const sent = await form(base, `/i/${code}/text`, { phone: '2145550123' });
        assert.equal(sent.status, 200);
        assert.match(readable(await sent.text()), /We texted your link to \(214\) 555-0123\./);
        const [body] = textsTo(relay, '+12145550123');
        assert.match(body, /^Coachatron: You already have an account\. Sign in here: \S+\/signin Reply STOP to opt out\.$/);
        assert.deepEqual(await startLinks(db), []);
      });
    });
  });
});

test('sending it again waits a minute, and texts held back by the visitor ceiling leave no start link behind', async () => {
  // The resend wait counts within a clock minute; keep both sends in one.
  await clearOfWindowEdge(60_000);
  await withRelay(async (relay) => {
    const db = await freshDb();
    const { code } = await inviter(db, relay, 'Dana Lopez');
    await withEnv(PAGE_ON, async () => {
      await withServer(async (base) => {
        assert.equal((await form(base, `/i/${code}/text`, { phone: '2145550124', resend: '1' })).status, 200);
        const again = await form(base, `/i/${code}/text`, { phone: '+12145550124', resend: '1' });
        assert.equal(again.status, 429);
        assert.match(readable(await again.text()), /Wait about a minute before sending another\./);
        assert.equal(textsTo(relay, '+12145550124').length, 1);
      });
    });
    await withEnv({ ...PAGE_ON, SMS_VISITOR_HOURLY_CAP: '1' }, async () => {
      await withServer(async (base) => {
        const busy = await form(base, `/i/${code}/text`, { phone: '2145550125' });
        assert.equal(busy.status, 429);
        assert.match(readable(await busy.text()), /We can't text right now\. Try again later, or sign up with email\./);
        assert.equal(textsTo(relay, '+12145550125').length, 0);
        assert.equal((await startLinks(db)).length, 1, 'only the first link was kept');
      });
    });
  });
});

test("the start link's own invite comes first: over another coach's cookie, after the link was replaced, and not once it was turned off", async () => {
  setComplete(fakeComplete(new Error('not called')));
  await withRelay(async (relay) => {
    const db = await freshDb();
    const { coach: dana, code } = await inviter(db, relay, 'Dana Lopez');
    const sam = await inviter(db, relay, 'Sam Ortiz');
    await withEnv(PAGE_ON, async () => {
      await withServer(async (base) => {
        // Asked on Dana's page; the browser it is opened in holds Sam's link.
        await form(base, `/i/${code}/text`, { phone: '2145550131' });
        const first = startTokenTexted(relay, '+12145550131');
        const samCookie = `${INVITE_COOKIE}=${sam.code}`;
        assert.equal(noticeOn((await pageAt(base, `/start/${first}`, samCookie)).page), 'Dana Lopez invited you to Coachatron.');
        assert.equal((await form(base, `/start/${first}`, { name: 'Riley Park', tz: TZ }, samCookie)).status, 303);
        assert.equal((await inviterOf(db, 'Riley Park'))?.inviter_id, dana.id);

        // Dana replaces her link after the text went out: it still names her.
        await form(base, `/i/${code}/text`, { phone: '2145550132' });
        const second = startTokenTexted(relay, '+12145550132');
        await replaceInviteLink(db, dana.id);
        assert.equal((await form(base, `/start/${second}`, { name: 'Avery Stone', tz: TZ })).status, 303);
        assert.equal((await inviterOf(db, 'Avery Stone'))?.inviter_id, dana.id);

        // Sam turns his link off: it names nobody, and while sign-up is
        // invite-only the list decides, as with the cookie.
        await form(base, `/i/${sam.code}/text`, { phone: '2145550133' });
        const third = startTokenTexted(relay, '+12145550133');
        await turnOffInviteLink(db, sam.coach.id);
        assert.equal(noticeOn((await pageAt(base, `/start/${third}`)).page), null);
        const refused = await form(base, `/start/${third}`, { name: 'Jordan Pike', tz: TZ });
        assert.equal(refused.status, 422);
        assert.ok(readable(await refused.text()).includes(INVITE_ONLY_SIGNIN));
      });
    });
  });
});

test('while an invite can lower a fee, signing up with a texted link records the notice its form showed, and the welcome', async () => {
  setComplete(fakeComplete(new Error('not called')));
  await withRelay(async (relay) => {
    const db = await freshDb();
    await withEnv({ ...PAGE_ON, COACH_INVITE_LINKS: 'credit' }, async () => {
      const { coach, code } = await inviter(db, relay, 'Dana Lopez');
      await withServer(async (base) => {
        await form(base, `/i/${code}/text`, { phone: '2145550141' });
        const token = startTokenTexted(relay, '+12145550141');
        const startForm = (await pageAt(base, `/start/${token}`)).page;
        const field = noticeFieldIn(startForm);
        assert.ok(field, 'the start form says which notice it showed');
        // A field made for another start link counts as no notice shown.
        await form(base, `/i/${code}/text`, { phone: '2145550142' });
        const other = startTokenTexted(relay, '+12145550142');
        assert.notEqual(noticeFieldIn((await pageAt(base, `/start/${other}`)).page), field);

        assert.equal((await form(base, `/start/${token}`, { name: 'Casey Reed', tz: TZ, invite_notice: field })).status, 303);
        const row = await inviterOf(db, 'Casey Reed');
        assert.equal(row?.inviter_id, coach.id);
        assert.ok(row?.notice_at, 'told before the account was made');
        const welcome = await db.query("select 1 from fee_credit f join coach c on c.id = f.coach_id where c.name = 'Casey Reed' and f.source = 'welcome'");
        assert.equal(welcome.rows.length, 1);
      });
    });
  });
});

test('"Sign up without this invite" on a texted link\'s form stops it naming the coach', async () => {
  setComplete(fakeComplete(new Error('not called')));
  await withRelay(async (relay) => {
    const db = await freshDb();
    const { code } = await inviter(db, relay, 'Dana Lopez');
    await withEnv(PAGE_ON_OPEN, async () => {
      await withServer(async (base) => {
        await form(base, `/i/${code}/text`, { phone: '2145550151' });
        const token = startTokenTexted(relay, '+12145550151');
        const startForm = (await pageAt(base, `/start/${token}`)).page;
        assert.match(startForm, new RegExp(`<a href="/i/none\\?start=${token}">Sign up without this invite</a>`));
        const without = await pageAt(base, `/i/none?start=${token}`);
        assert.equal(without.status, 303);
        assert.equal(without.res.headers.get('location'), `/start/${token}`);
        assert.deepEqual((await startLinks(db)).map((l) => l.inviter_id), [null]);
        assert.equal(noticeOn((await pageAt(base, `/start/${token}`)).page), null);
        assert.equal((await form(base, `/start/${token}`, { name: 'Casey Reed', tz: TZ })).status, 303);
        assert.equal(await inviterOf(db, 'Casey Reed'), null);
      });
    });
  });
});
