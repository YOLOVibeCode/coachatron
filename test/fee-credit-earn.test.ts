import { afterEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { seedBookedSession, seedCoachWithSession, seedPackage, type SeededSession } from './helpers/fixtures.js';
import { bookOnline, postCheckout } from './helpers/booking.js';
import { buyerFromLocation, postPaymentEvent, postSellerEvent, postStorePaid } from './helpers/store-event.js';
import { coachCookie, getPage, postForm, readable } from './helpers/refunds.js';
import { cookieJar, postVerify } from './helpers/signin.js';
import { feeCheckouts, grantFeeCredit, paymentFee } from './helpers/fee-credit.js';
import { fakeComplete } from './fakes/llm.js';
import type { FakeRelay } from './fakes/relay.js';
import { createCoach, findCoachByContact, type CoachRow } from '../src/domain/auth.js';
import {
  availableFeeCredit,
  feeReductionsPaused,
  planFeeCheckout,
  repairPaymentFees,
  settlePaidFee,
  standardFeeCents,
  type PaidFeeFacts,
} from '../src/domain/feeCredit.js';
import { FEE_PICTURE_CENTS, feePicture } from '../src/routes/coachInvite.js';
import {
  answerInviteNotice,
  fiveRulesShown,
  giveInviteCredit,
  hasFeeCreditRow,
  inviteCreditCents,
  inviterToAnswer,
  noticeField,
  noticeShown,
  rulesField,
  tellAtSignUp,
  type NoticeShown,
} from '../src/domain/inviteCredit.js';
import {
  acceptInviteRules,
  countCounted,
  findInvite,
  getInviteCode,
  getInviteLink,
  INVITE_COOKIE,
  listJoined,
  makeInviteLink,
  replaceInviteLink,
  turnOffInviteLink,
} from '../src/domain/invites.js';
import { createStartLink } from '../src/domain/startLink.js';
import { startOfWeekUtc } from '../src/lib/week.js';
import { runMigrations } from '../src/db/migrate.js';
import { runTick } from '../src/jobs/tick.js';
import { buyerRef, parseBuyerRef } from '../src/relay/buy-link.js';
import { alertsSettled, resetAlerts, setAlertFetch } from '../src/lib/alerts.js';
import { resetComplete, setComplete } from '../src/llm/complete.js';
import {
  platformFeeBps,
  INVITE_COUNTED_MAX,
  INVITE_CREDIT_BPS,
  INVITE_CREDIT_WAIT_DAYS,
  INVITE_LINK_RULES_VERSION,
  INVITE_NOTICE_OWN_FEE_VERSION,
  INVITE_NOTICE_VERSION,
  INVITE_RULES_VERSION,
  INVITE_WELCOME_CENTS,
} from '../src/config.js';
import { inTransaction, setDb, type DbClient } from '../src/db/client.js';
import { BANNED, BANNED_WORD } from './helpers/invite-words.js';

// The fees in this file were worked out by hand at 5%, before the rate became
// 2% (2026-12-03). The logic does not depend on the rate, so the file keeps
// working at 5%: each test file runs in its own process, and the rate is read
// at call time.
process.env.PLATFORM_FEE_BPS = '500';

/** Fee credit from invited coaches, and the welcome (SPEC.md §9.6). While
 * COACH_INVITE_LINKS is "credit", a payment made to a coach who was invited
 * and told gives the coach who invited them a share of the fee Coachatron
 * took, as fee credit to use a week later, and an invited coach gets $10 of
 * their own. Fee credit only lowers the fee Coachatron takes from payments
 * made to the coach who holds it (test/fee-credit-checkout.test.ts): nothing
 * here is paid out, moved or held. With the switch unset or "on" none of it
 * happens, and the sign-up forms, the block on Payments and the statements
 * run are what they were. */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const TZ = 'America/Chicago';

/** An invite can lower a fee, outside production, with open sign-up, no
 * monthly cap and no Slack channel: an alert then goes nowhere. */
const CREDIT: Record<string, string | undefined> = {
  COACH_INVITE_LINKS: 'credit',
  PLATFORM_FEE_CAP_CENTS: undefined,
  COACH_INVITES: undefined,
  COACH_INVITE_LIMIT: undefined,
  APP_ENV: undefined,
  RAILWAY_ENVIRONMENT_NAME: undefined,
  ALLOW_TEST_PAYMENTS: undefined,
  SLACK_ALERT_TOKEN: undefined,
  SLACK_ALERT_CHANNEL: undefined,
};
/** Links only: an invite changes no fee. */
const ON = { ...CREDIT, COACH_INVITE_LINKS: 'on' };
const UNSET = { ...CREDIT, COACH_INVITE_LINKS: undefined };
/** The same as CREDIT in production, where only live money counts. */
const CREDIT_IN_PRODUCTION = { ...CREDIT, APP_ENV: 'production' };
/** A Slack channel to alert, as production has. Only ever used inside
 * scene(), which catches every alert before it is sent. */
const SLACK = { SLACK_ALERT_TOKEN: 'x', SLACK_ALERT_CHANNEL: 'C123' };


afterEach(() => {
  resetAlerts();
  setAlertFetch(null);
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

interface Scene {
  relay: FakeRelay;
  db: DbClient;
  base: string;
  /** The text of each alert that would have gone to Slack, in order. */
  alerts: string[];
}

/** A relay, a fresh database and the app, under the given environment.
 * Alerts are always caught here and never leave the test, whether or not
 * the environment names a Slack channel, and the model is a fake. */
async function scene(env: Record<string, string | undefined>, fn: (s: Scene) => Promise<void>): Promise<void> {
  await withEnv(env, async () => {
    const alerts = captureAlerts();
    setComplete(fakeComplete({ coach_timezone: null, session_types: [], weekly: [], packages: [], plans: [] }));
    try {
      await withRelay(async (relay) => {
        const db = await freshDb();
        await withServer(async (base) => {
          await fn({ relay, db, base, alerts });
        });
      });
    } finally {
      // Nothing still on its way is left for the next test.
      await alertsSettled();
    }
  });
}

/** Alerts as they would reach Slack: the text of each. */
function captureAlerts(): string[] {
  const posts: string[] = [];
  setAlertFetch(async (_input, init) => {
    posts.push(String((JSON.parse(String(init?.body ?? '{}')) as { text?: string }).text ?? ''));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  return posts;
}

function quiet(t: TestContext): () => string[] {
  const mock = t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  return () => mock.mock.calls.map((c) => c.arguments.map(String).join(' '));
}

// ---- Coaches ----

interface CoachOptions {
  priceCents?: number;
  capacity?: number;
  /** A live payment account: a test one by default, as in development. */
  live?: boolean;
  invite?: { inviterId: number; shown?: NoticeShown | null } | null;
  /** When they signed up, and when they got their link: now by default. A
   * payment counts only when it was made after its coach was told and after
   * the inviting coach accepted the rules, so a test that posts a payment
   * made days ago puts both before it. */
  at?: Date;
}

/** Nine days ago: before a payment made eight days ago. */
const nineDaysAgo = () => new Date(Date.now() - 9 * DAY_MS);

/** A coach clients can pay, known to the relay as a seller who can take
 * charges, with one session. */
async function payable(s: Scene, name: string, opts: CoachOptions = {}): Promise<SeededSession> {
  const seed = await seedCoachWithSession(s.db, { capacity: opts.capacity ?? 8, priceCents: opts.priceCents ?? 3500, name, invite: opts.invite, joinedAt: opts.at });
  await s.db.query('update coach_payments set test_mode = $2 where coach_id = $1', [seed.coach.id, !(opts.live ?? false)]);
  s.relay.enableCharges('coachatron', seed.coach.handle);
  return seed;
}

type Inviting = SeededSession & { code: string };

/** A coach who invites: clients can pay them ($35.00 sessions), and they
 * hold a link got from a form that listed the rules of the stage the test
 * is in (the five rules while an invite can lower a fee). */
async function inviting(s: Scene, name: string, opts: CoachOptions = {}): Promise<Inviting> {
  const seed = await payable(s, name, opts);
  const code = await makeInviteLink(s.db, seed.coach.id, true, opts.at);
  assert.ok(code, 'the coach has a link');
  return { ...seed, code };
}

/** An invited coach's welcome, put aside as if it were used up: their
 * client payments then go through the signed buy link at the standard fee.
 * A correction by hand of the same size, so nothing the app wrote changes. */
async function welcomeAside(db: DbClient, coachId: number): Promise<void> {
  await db.query(
    `insert into fee_credit (coach_id, source, amount_cents, usable_at, note)
     select coach_id, 'adjust', -amount_cents, usable_at, 'a test fixture: the welcome, as if used up'
     from fee_credit where coach_id = $1 and source = 'welcome'`,
    [coachId],
  );
}

interface InvitedOptions extends CoachOptions {
  /** The notice their sign-up form showed: the long one by default. Null: none. */
  shown?: NoticeShown | null;
  /** Leave the welcome to be used. By default it is put aside. */
  keepWelcome?: boolean;
}

/** A coach who signed up with that coach's link ($60.00 sessions). */
async function invitedBy(s: Scene, inviter: SeededSession, name: string, opts: InvitedOptions = {}): Promise<SeededSession> {
  const shown = opts.shown === undefined ? 'long' : opts.shown;
  const seed = await payable(s, name, { priceCents: 6000, ...opts, invite: { inviterId: inviter.coach.id, shown } });
  if (!opts.keepWelcome) await welcomeAside(s.db, seed.coach.id);
  return seed;
}

let joined = 0;

/** `n` coaches who signed up with the link and read the long notice, each
 * through createCoach, as a sign-up form makes them. */
async function joinTold(db: DbClient, inviterId: number, n: number): Promise<CoachRow[]> {
  const made: CoachRow[] = [];
  for (let i = 0; i < n; i += 1) {
    joined += 1;
    made.push(await createCoach(db, { phone: null, email: `told${joined}@example.com`, name: `Told Coach ${joined}`, tz: TZ, invite: { inviterId, shown: 'long' } }));
  }
  return made;
}

let readings = 0;

/** A rate reading already on file, taken by another coach's checkout: by
 * default a minute old and at the standard rate ($20.00, fee $1.00). */
async function rateReading(db: DbClient, opts: { feeCents?: number; ageMs?: number } = {}): Promise<void> {
  readings += 1;
  const other = await seedCoachWithSession(db, { name: 'Reading Taker' });
  const bookingId = await seedBookedSession(db, other.sessionId, 'Reading Payer', `+1555000${String(1000 + readings)}`);
  const at = new Date(Date.now() - (opts.ageMs ?? 60_000)).toISOString();
  await db.query(
    `insert into fee_checkout
       (coach_id, booking_id, buyer_ref, amount_cents, full_fee_cents, fee_bps, fee_cents, use_cents, status, idem_key, checkout_ref,
        order_ref, live, checked, held_until, created_at, answered_at, rate_bps)
     values ($1, $2, $3, 2000, 100, null, $4, 0, 'held', $5, $6, $7, false, true, $8, $8, $8, ${platformFeeBps()})`,
    [
      other.coach.id,
      bookingId,
      buyerRef(bookingId, 'dropin', undefined, 2000),
      opts.feeCents ?? standardFeeCents(2000),
      `earn-reading-${readings}`,
      `ns_chk_earnread${String(readings).padStart(8, '0')}`,
      `ns_ord_earnread${String(readings).padStart(8, '0')}`,
      at,
    ],
  );
}

// ---- Paying ----

let phones = 0;

/** A parent starts a booking: its checkout key. */
async function startBooking(base: string, seed: SeededSession, extra: Record<string, string> = {}): Promise<string> {
  phones += 1;
  const booked = await bookOnline(base, seed.coach.handle, seed.sessionId, 'Alex', `555333${String(2000 + phones)}`, extra);
  assert.ok(booked.key, `booked (${booked.status})`);
  return booked.key;
}

/** The parent picks a way to pay: where they are sent. */
async function tap(base: string, seed: SeededSession, key: string, fields: Record<string, string> = { mode: 'dropin' }): Promise<string> {
  const res = await postCheckout(base, seed.coach.handle, key, fields);
  assert.equal(res.status, 303, 'the parent is always sent on to pay');
  const location = res.headers.get('location');
  assert.ok(location);
  return location;
}

const HOSTED_PAGE = /\/pay\/(ns_chk_[a-z0-9]+)$/;

interface PayOptions {
  /** When the parent paid: now by default. */
  occurredAt?: Date;
  mode?: 'test' | 'live';
  /** More fields of the booking form: a second child, say. */
  extra?: Record<string, string>;
  /** The way to pay: a drop-in by default. */
  fields?: Record<string, string>;
  eventId?: string;
  /** What the event says was paid, when not what the checkout asked for. */
  amountCents?: number;
}

interface Payment {
  status: number;
  /** Paid on the relay's page for a checkout the app asked for, not through the signed buy link. */
  hosted: boolean;
  userId: string;
  amountCents: number;
  key: string;
  checkoutRef: string | null;
  orderRef: string | null;
}

/** A parent books with this coach and pays: the booking, the tap on a way
 * to pay, and the paid event the relay then delivers, for whichever
 * checkout the app sent the parent to. */
async function pay(s: Scene, seed: SeededSession, paymentId: string, opts: PayOptions = {}): Promise<Payment> {
  const key = await startBooking(s.base, seed, opts.extra);
  const location = await tap(s.base, seed, key, opts.fields);
  const charge = HOSTED_PAGE.test(location) ? s.relay.charges.at(-1) : undefined;
  const userId = charge ? charge.userId : buyerFromLocation(location);
  const asked = parseBuyerRef(userId)?.amountCents;
  assert.ok(asked, 'the checkout names its amount');
  const amountCents = opts.amountCents ?? asked;
  const res = await postStorePaid(s.base, {
    userId,
    amountCents,
    paymentId,
    sellerKey: seed.coach.handle,
    occurredAt: opts.occurredAt,
    mode: opts.mode,
    eventId: opts.eventId,
    ...(charge ? { checkoutId: charge.checkoutRef, orderId: charge.orderRef } : {}),
  });
  return { status: res.status, hosted: Boolean(charge), userId, amountCents, key, checkoutRef: charge?.checkoutRef ?? null, orderRef: charge?.orderRef ?? null };
}

/** What a paid event says about a payment, for settling it by hand. */
function facts(seed: SeededSession, paymentRef: string, amountCents: number, more: Partial<PaidFeeFacts> = {}): PaidFeeFacts {
  return {
    coachId: seed.coach.id,
    paymentRef,
    amountCents,
    bookingIds: [],
    checkoutRef: null,
    orderRef: null,
    live: false,
    fromPaymentId: true,
    paidAt: new Date(),
    ...more,
  };
}

/** Lets a test have the database refuse the statements a pattern picks,
 * inside a transaction and outside one, until the pattern is null again. */
function refusable(db: DbClient): (pattern: RegExp | null) => void {
  const query = db.query.bind(db);
  const transaction = db.transaction!.bind(db);
  let refuse: RegExp | null = null;
  const refusing = (run: DbClient['query']) =>
    (async (sql: string, params?: unknown[]) => {
      if (refuse && refuse.test(sql)) throw new Error('database unavailable');
      return run(sql, params);
    }) as DbClient['query'];
  db.query = refusing(query);
  db.transaction = <T>(fn: (tx: DbClient) => Promise<T>) => transaction((tx) => fn({ query: refusing(tx.query.bind(tx)) }));
  return (pattern) => {
    refuse = pattern;
  };
}

// ---- Reading what was written ----

interface CreditRow {
  coach_id: number;
  source: string;
  source_coach_id: number | null;
  payment_ref: string | null;
  level: number;
  fee_cents: number | null;
  rate_bps: number | null;
  amount_cents: number;
  live: boolean | null;
  usable_at: string | Date;
  created_at: string | Date;
}

/** Fee credit rows of one source, oldest first. */
async function creditRows(db: DbClient, source: 'invite' | 'welcome'): Promise<CreditRow[]> {
  const rows = await db.query<CreditRow>(
    `select coach_id, source, source_coach_id, payment_ref, level, fee_cents, rate_bps, amount_cents, live, usable_at, created_at
     from fee_credit where source = $1 order by id`,
    [source],
  );
  return rows.rows;
}

/** What payments gave: who holds it, from whose payment, which payment, the
 * fee taken, and the cents. */
async function given(db: DbClient): Promise<Array<[number, number | null, string | null, number | null, number]>> {
  return (await creditRows(db, 'invite')).map((r) => [r.coach_id, r.source_coach_id, r.payment_ref, r.fee_cents, r.amount_cents]);
}

interface ToldRow {
  inviter_id: number;
  level: number;
  notice_version: string | null;
  told: boolean;
  ended: boolean;
}

/** What a coach's own row says about the coach who invited them. */
async function toldRow(db: DbClient, coachId: number): Promise<ToldRow | null> {
  const rows = await db.query<ToldRow>(
    'select inviter_id, level, notice_version, notice_at is not null as told, ended_at is not null as ended from coach_inviter where coach_id = $1',
    [coachId],
  );
  return rows.rows[0] ?? null;
}

/** When a coach's own row says they were told, or null. */
async function toldAt(db: DbClient, coachId: number): Promise<string | null> {
  const rows = await db.query<{ notice_at: string | Date | null }>('select notice_at from coach_inviter where coach_id = $1', [coachId]);
  const at = rows.rows[0]?.notice_at ?? null;
  return at === null ? null : new Date(at).toISOString();
}

/** The rules on a coach's link, and when they accepted them. */
async function rulesOn(db: DbClient, coachId: number): Promise<[string, string | null]> {
  const row = (await db.query<{ rules_version: string; rules_at: string | Date | null }>('select rules_version, rules_at from coach_invite where coach_id = $1', [coachId])).rows[0];
  return [row.rules_version, row.rules_at === null ? null : new Date(row.rules_at).toISOString()];
}

const usable = (db: DbClient, coachId: number, now = new Date()) => availableFeeCredit(db, coachId, now);

async function bookingByKey(db: DbClient, key: string): Promise<{ id: number; status: string; charge_id: string | null }> {
  const r = await db.query<{ id: number; status: string; charge_id: string | null }>('select id, status, charge_id from booking where checkout_token = $1', [key]);
  return r.rows[0];
}

// ---- Pages ----

function form(base: string, path: string, body: Record<string, string>, cookie = ''): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams(body),
    redirect: 'manual',
  });
}

async function pageAt(base: string, path: string, cookie = ''): Promise<string> {
  const res = await fetch(`${base}${path}`, { headers: cookie ? { cookie } : {} });
  assert.equal(res.status, 200, `${path} answers 200`);
  return readable(await res.text());
}

/** The cookie a browser carries after opening a link. */
const holding = (code: string) => `${INVITE_COOKIE}=${code}`;

/** The invite notice on a sign-up form, or null when the form shows none. */
function noticeOn(page: string): string | null {
  return /<p class="muted invite-notice">[\s\S]*?<\/p>/.exec(page)?.[0] ?? null;
}

/** The hidden field a form carries to say which notice it showed, as a
 * browser sends it back with the form. Nothing when the form has none. */
function noticeFieldOn(page: string): Record<string, string> {
  const field = /<input type="hidden" name="invite_notice" value="([^"]*)" \/>/.exec(page);
  return field ? { invite_notice: field[1] } : {};
}

/** The invite block on Payments: the whole <details> element. */
async function blockOn(base: string, cookie: string, query = ''): Promise<string> {
  const page = await getPage(base, `/app/payments${query}`, cookie);
  const block = /<details id="invite"[\s\S]*?<\/details>/.exec(page);
  assert.ok(block, 'Payments shows the invite block');
  return block[0];
}

type BlockButton = 'get' | 'new' | 'off' | 'rules';

/** The hidden fields of the form a button of the block is in, as a browser
 * sends them with that button. */
function fieldsWith(block: string, action: BlockButton): Record<string, string> {
  const forms = [...block.matchAll(/<form method="post" action="\/app\/payments\/invite">([\s\S]*?)<\/form>/g)].map((m) => m[1]);
  const form = forms.find((inner) => inner.includes(`name="action" value="${action}"`));
  assert.ok(form, `the block has a "${action}" button`);
  return Object.fromEntries([...form.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)" \/>/g)].map((m) => [m[1], m[2]]));
}

/** Presses a button of the block as a coach does: opens the page that
 * shows it ("Get a new link" and "Turn off" are on the card that asks
 * first) and sends its form, hidden fields and all. */
async function press(base: string, cookie: string, action: BlockButton): Promise<Response> {
  const query = action === 'new' || action === 'off' ? `?invite=${action}` : '';
  const fields = fieldsWith(await blockOn(base, cookie, query), action);
  return postForm(base, '/app/payments/invite', cookie, { ...fields, action });
}

/** The card that asks a coach who joined before an invite could lower a
 * fee, or null when Payments shows none. */
function cardOn(page: string): string | null {
  return /<div class="card" id="invite-ask">[\s\S]*?<\/form>\s*<\/div>/.exec(page)?.[0] ?? null;
}

/** What a person reads in a piece of a page: its text without the tags. */
const visible = (markup: string) => markup.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

/** `markup` with the fee picture taken out, after checking that each one in
 * it is exactly the fixed example (feePicture), so it carries nothing about
 * any coach. */
function withoutFeePicture(markup: string): string {
  // As the pages here are read (getPage decodes entities).
  const shared = readable(feePicture("Coachatron's fee").value);
  for (const shown of markup.match(/<figure class="fee-picture">[\s\S]*?<\/figure>/g) ?? []) assert.equal(shown, shared, 'the fee picture is the fixed example');
  return markup.split(shared).join('');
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

/** Asks for a code by email and enters it: the browser's cookies at the
 * profile step, with `cookie` along. */
async function reachProfileStep(base: string, relay: FakeRelay, email: string, cookie: string): Promise<string> {
  const asked = await form(base, '/signin/otp', { contact: email }, cookie);
  assert.equal(asked.status, 303, `a code goes to ${email}`);
  const verified = await postVerify(base, email, emailedCode(relay, email), cookie);
  assert.equal(verified.headers.get('location'), '/signin/profile');
  return [cookieJar(verified), cookie].filter(Boolean).join('; ');
}

/** Starts the count of codes asked for from one address again, for a test
 * that signs up more people than one address may in ten minutes. */
async function forgetCodeCounts(db: DbClient): Promise<void> {
  await db.query('delete from request_limit');
}

/** The three forms that can make an account. Each opens its form as a
 * person who holds the cookie would, and then sends it: with the hidden
 * field the page carried, as a browser does, or with `fields` instead. */
interface SignUpForm {
  /** The form's page. */
  page: string;
  /** Sends the form; `fields` stands in for the hidden field the page carried. */
  send: (fields?: Record<string, string>) => Promise<Response>;
}

let people = 0;

async function openProfileForm(s: Scene, cookie: string, name: string): Promise<SignUpForm> {
  people += 1;
  const jar = await reachProfileStep(s.base, s.relay, `person${people}@example.com`, cookie);
  const page = await pageAt(s.base, '/signin/profile', jar);
  return { page, send: (fields = noticeFieldOn(page)) => form(s.base, '/signin/profile', { name, tz: TZ, ...fields }, jar) };
}

async function openConfirmForm(s: Scene, cookie: string, name: string): Promise<SignUpForm> {
  people += 1;
  const mobile = `555700${String(1000 + people)}`;
  const jar = await reachProfileStep(s.base, s.relay, `person${people}@example.com`, cookie);
  const added = await form(s.base, '/signin/profile', { name, extra: mobile, sms_consent: '1', tz: TZ }, jar);
  assert.equal(added.status, 303);
  assert.equal(added.headers.get('location'), '/signin/confirm-phone');
  const confirmJar = [cookieJar(added), cookie].filter(Boolean).join('; ');
  const page = await pageAt(s.base, '/signin/confirm-phone', confirmJar);
  return {
    page,
    send: (fields = noticeFieldOn(page)) => form(s.base, '/signin/confirm-phone', { code: textedCode(s.relay, `+1${mobile}`), ...fields }, confirmJar),
  };
}

async function openStartForm(s: Scene, cookie: string, name: string): Promise<SignUpForm> {
  people += 1;
  const token = await createStartLink(s.db, `+1555701${String(1000 + people)}`, 'Tuesdays at 6, 60 min, 8 kids, $35');
  const page = await pageAt(s.base, `/start/${token}`, cookie);
  return { page, send: (fields = noticeFieldOn(page)) => form(s.base, `/start/${token}`, { name, tz: TZ, ...fields }, cookie) };
}

const SIGN_UP_FORMS = { profile: openProfileForm, 'confirm mobile': openConfirmForm, 'start link': openStartForm } as const;

async function coachNamed(db: DbClient, name: string): Promise<number> {
  const rows = await db.query<{ id: number }>('select id from coach where name = $1', [name]);
  assert.equal(rows.rows.length, 1, `one coach named ${name}`);
  return rows.rows[0].id;
}

// ---- The words ----

const SHARE = `${INVITE_CREDIT_BPS / 100}%`;
const WELCOME = `$${INVITE_WELCOME_CENTS / 100}`;

const longNotice = (name: string) =>
  `${name} invited you to Coachatron. If you sign up with this link, ${name}'s Coachatron fee goes down: ${SHARE} of Coachatron's fee on each payment your clients make to you comes off ${name}'s own fee. ` +
  `It costs you nothing and your fee stays the same. From it, ${name} can tell about how much you are paid in total, and nothing else about your clients or sessions. ` +
  `Coachatron also takes ${WELCOME} off its own fee on your first client payments.`;
const shortNotice = (name: string) => `${name} invited you to Coachatron. Coachatron also takes ${WELCOME} off its own fee on your first client payments.`;
const cardWords = (name: string) =>
  `${name} invited you to Coachatron. From now on, ${SHARE} of Coachatron's fee on each payment your clients make to you can come off ${name}'s own fee. ` +
  `It costs you nothing and your fee stays the same. From it, ${name} can tell about how much you are paid in total. ` +
  `If you agree, Coachatron also takes ${WELCOME} off its own fee on your next client payments.`;

const TITLE = 'Invite a coach to Coachatron ';
const INTRO_OPEN = 'Know a coach who could use Coachatron? Send them your link. ';
const SAME_FEE = 'Inviting a coach does not change your fee. ';
/** The fee picture, as the block reads: it comes before the words. */
const PICTURE =
  "Coachatron's fee on a $100 payment A client pays the coach you invited $5 A week later, a client pays you $3.75 $1.25 off ";
const LOWER_FEE =
  PICTURE +
  `While you both take payments on Coachatron, ${SHARE} of Coachatron's fee on each payment their clients make comes off Coachatron's fee on your own client payments, starting a week after each payment. ` +
  `It only lowers your fee. It is never paid out, and you get nothing for a sign-up alone. A payment that is refunded stops counting. At most ${INVITE_COUNTED_MAX} coaches you invited count. ` +
  'Coachatron may change or end this and will say so here first. ';
const PAUSED = 'Fee reductions are paused right now. ';
const FOUR_RULES = 'Invite only coaches you know. One account per coach. Do not post your link in public. Do not say what anyone will make or save. ';
const FIVE_RULES =
  'Invite only coaches you know. Tell them your fee goes down if they join. One account per coach. Do not post your link in public. Do not say what anyone will make or save. ';
const HELD = 'Your invite link Copy invite link Send it yourself. Coachatron does not text or email anyone because you invited them. ';

test('the fee picture draws what the checkout arithmetic gives, to scale', () => {
  const full = standardFeeCents(FEE_PICTURE_CENTS);
  const plan = planFeeCheckout(FEE_PICTURE_CENTS, inviteCreditCents(full));
  assert.ok(plan);
  // $100: a $5 fee on the invited coach's payment, a quarter of it ($1.25)
  // off the inviting coach's own $100 payment, which leaves $3.75.
  assert.deepEqual([FEE_PICTURE_CENTS, full, plan.feeCents, plan.useCents], [10_000, 500, 375, 125]);
  const picture = feePicture("Coachatron's fee").value;
  assert.equal(readable(visible(picture)) + ' ', PICTURE);
  // The bars are drawn against the full fee: theirs whole, yours the part
  // still paid, and the part that came off as the dashed outline.
  assert.match(picture, /<span class="fee-picture-fee" style="width:100%"><\/span><\/div>/);
  assert.match(picture, /<span class="fee-picture-fee" style="width:75%"><\/span><span class="fee-picture-off" style="width:25%"><\/span>/);
  assert.equal((picture.match(/aria-hidden="true"/g) ?? []).length, 2, 'the bars are drawing only: the figures beside them are the words');
  assert.doesNotMatch(visible(picture), BANNED_WORD);
  assert.match(visible(feePicture('Our fee').value), /^Our fee on a \$100 payment /);
});

test('the numbers the screens say are the ones the code works with', () => {
  assert.deepEqual(
    [INVITE_CREDIT_BPS, INVITE_CREDIT_WAIT_DAYS, INVITE_WELCOME_CENTS, INVITE_COUNTED_MAX, platformFeeBps()],
    [2500, 7, 1000, 25, 500],
    'the sentences above are written for these',
  );
  assert.deepEqual([SHARE, WELCOME], ['25%', '$10']);
  assert.deepEqual([INVITE_RULES_VERSION, INVITE_LINK_RULES_VERSION, INVITE_NOTICE_VERSION, INVITE_NOTICE_OWN_FEE_VERSION], ['v1', 'links-1', 'v2', 'v1-nofee']);
  // A quarter of the fee, rounded down to whole cents: Coachatron never
  // gives out more than a quarter of what it took.
  assert.deepEqual([0, 1, 3, 4, 7, 8, 115, 175, 299, 300, 1000].map(inviteCreditCents), [0, 0, 0, 1, 1, 2, 28, 43, 74, 75, 250]);
  for (let fee = 0; fee <= 5000; fee += 1) {
    const cents = inviteCreditCents(fee);
    assert.ok(Number.isInteger(cents) && cents >= 0 && cents * 4 <= fee && (cents + 1) * 4 > fee, `a fee of ${fee} gives ${cents}`);
  }
});

// ---- Fee credit from a payment to an invited coach ----

test('a $60.00 payment to a coach who was invited and told gives the inviting coach one row of 75 cents, to use a week after the payment', async () => {
  await scene(CREDIT, async (s) => {
    const { db } = s;
    // Dana got the link, and Riley signed up with it, nine days ago.
    const dana = await inviting(s, 'Dana Lopez', { at: nineDaysAgo() });
    const riley = await invitedBy(s, dana, 'Riley Park', { at: nineDaysAgo() });
    assert.deepEqual(await toldRow(db, riley.coach.id), { inviter_id: dana.coach.id, level: 1, notice_version: 'v2', told: true, ended: false });

    // The parent paid eight days ago, and the event arrives now.
    const paidAt = new Date(Date.now() - 8 * DAY_MS);
    const before = Date.now();
    const paid = await pay(s, riley, 'ns_pay_sixty', { occurredAt: paidAt });
    assert.deepEqual([paid.status, paid.hosted, paid.amountCents], [200, false, 6000], 'paid through the signed buy link, at the standard fee');
    assert.equal((await bookingByKey(db, paid.key)).status, 'booked');

    const rows = await creditRows(db, 'invite');
    assert.equal(rows.length, 1, 'one row');
    const [row] = rows;
    assert.deepEqual(
      {
        coach: row.coach_id,
        from: row.source_coach_id,
        payment: row.payment_ref,
        level: row.level,
        fee: row.fee_cents,
        share: row.rate_bps,
        cents: row.amount_cents,
        live: row.live,
      },
      { coach: dana.coach.id, from: riley.coach.id, payment: 'ns_pay_sixty', level: 1, fee: 300, share: 2500, cents: 75, live: false },
    );
    const usableFrom = new Date(paidAt.getTime() + 7 * DAY_MS);
    assert.equal(new Date(row.usable_at).toISOString(), usableFrom.toISOString(), 'a week after the payment, not after the event');
    const written = new Date(row.created_at).getTime();
    assert.ok(written >= before - 1000 && written <= Date.now() + 1000, 'written now');

    // Not before the week is over, and from then on.
    assert.equal(await usable(db, dana.coach.id, new Date(usableFrom.getTime() - 1000)), 0);
    assert.equal(await usable(db, dana.coach.id, usableFrom), 75);
    assert.equal(await usable(db, dana.coach.id), 75);
    // The coach who was paid holds nothing from it, and the payment's fee is the standard one.
    assert.equal(await usable(db, riley.coach.id), 0);
    const fee = await paymentFee(db, 'ns_pay_sixty');
    assert.deepEqual([fee?.coach_id, fee?.amount_cents, fee?.fee_cents, fee?.fee_source], [riley.coach.id, 6000, 300, 'rate']);
    assert.notEqual(fee?.credit_decided_at, null);

    // A payment made today can be used in a week, and not a day sooner.
    await pay(s, riley, 'ns_pay_today');
    assert.equal(await usable(db, dana.coach.id), 75);
    assert.equal(await usable(db, dana.coach.id, new Date(Date.now() + 6 * DAY_MS)), 75);
    assert.equal(await usable(db, dana.coach.id, new Date(Date.now() + 7 * DAY_MS + 60_000)), 150);
    // A payment to the inviting coach gives nobody anything: nobody invited them.
    await pay(s, dana, 'ns_pay_to_dana');
    assert.deepEqual((await given(db)).map((r) => r[2]), ['ns_pay_sixty', 'ns_pay_today']);
  });
});

test('the same event delivered again, and a second event for the same payment, still give one row', async () => {
  await scene(CREDIT, async (s) => {
    const { db, base } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const riley = await invitedBy(s, dana, 'Riley Park');
    const paid = await pay(s, riley, 'ns_pay_twice', { eventId: 'rel_evt_twice' });
    const one = [[dana.coach.id, riley.coach.id, 'ns_pay_twice', 300, 75]];
    assert.deepEqual(await given(db), one);
    const first = await paymentFee(db, 'ns_pay_twice');

    const event = { userId: paid.userId, amountCents: 6000, paymentId: 'ns_pay_twice', sellerKey: riley.coach.handle };
    // The relay delivers the same event again.
    assert.equal((await postStorePaid(base, { ...event, eventId: 'rel_evt_twice' })).status, 200);
    assert.deepEqual(await given(db), one);
    // Another event, with an id of its own, for the same payment.
    assert.equal((await postStorePaid(base, { ...event, eventId: 'rel_evt_twice_other' })).status, 200);
    assert.deepEqual(await given(db), one);
    // And one that says something else about it.
    assert.equal((await postStorePaid(base, { ...event, amountCents: 9900, eventId: 'rel_evt_twice_more', mode: 'live' })).status, 200);
    assert.deepEqual(await given(db), one);
    // Settled by hand once more, as the tick would for a payment with no record: nothing.
    await settlePaidFee(db, facts(riley, 'ns_pay_twice', 6000), new Date());
    assert.equal(await repairPaymentFees(db, new Date()), 0);
    assert.deepEqual(await given(db), one);
    const kept = await paymentFee(db, 'ns_pay_twice');
    assert.deepEqual([kept?.amount_cents, kept?.fee_cents, kept?.live], [6000, 300, false]);
    assert.equal(String(kept?.credit_decided_at), String(first?.credit_decided_at), 'settled once, when the record was first written');
    assert.equal((await db.query('select 1 from payment_fee')).rows.length, 1);
  });
});

test('a fee too small to give a whole cent gives nothing, and a payment the event names only by its order gives nothing', async () => {
  await scene(CREDIT, async (s) => {
    const { db, base } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const riley = await invitedBy(s, dana, 'Riley Park');
    const now = new Date();
    // 60 cents: the fee is 3 cents, and a quarter of it is under a cent.
    await settlePaidFee(db, facts(riley, 'ns_pay_small', 60), now);
    assert.deepEqual([(await paymentFee(db, 'ns_pay_small'))?.fee_cents, (await paymentFee(db, 'ns_pay_small'))?.fee_source], [3, 'rate']);
    assert.notEqual((await paymentFee(db, 'ns_pay_small'))?.credit_decided_at, null, 'settled all the same: it gives nothing');
    assert.deepEqual(await given(db), []);
    // $1.00: a fee of 5 cents gives 1.
    await settlePaidFee(db, facts(riley, 'ns_pay_dollar', 100), now);
    assert.deepEqual(await given(db), [[dana.coach.id, riley.coach.id, 'ns_pay_dollar', 5, 1]]);

    // A payment known only by its order ref: a refund names a payment by a
    // payment ref of its own, so this one could never stop counting.
    const key = await startBooking(base, riley);
    const userId = buyerFromLocation(await tap(base, riley, key));
    const paid = await postStorePaid(base, { userId, amountCents: 6000, paymentId: null, orderId: 'ns_ord_onlyorder0002', eventId: 'rel_evt_only_order', sellerKey: riley.coach.handle });
    assert.equal(paid.status, 200);
    assert.equal((await bookingByKey(db, key)).status, 'booked');
    const fee = await paymentFee(db, 'ns_ord_onlyorder0002');
    assert.deepEqual([fee?.fee_cents, fee?.fee_source, fee?.from_payment_id], [300, 'rate', false]);
    assert.equal((await given(db)).length, 1, 'nothing for it');
    // The same payment settled as one that was named by a payment ref gives.
    await settlePaidFee(db, facts(riley, 'ns_pay_named', 6000, { fromPaymentId: true }), now);
    assert.deepEqual((await given(db)).at(-1), [dana.coach.id, riley.coach.id, 'ns_pay_named', 300, 75]);
  });
});

test('a fee recorded as unknown gives nothing, also once an event names the checkout and the fee is filled in', async (t) => {
  quiet(t);
  await scene(CREDIT, async (s) => {
    const { db, base, relay } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const riley = await invitedBy(s, dana, 'Riley Park');
    // The paid coach holds 60 cents of their own, so their checkout takes a
    // lower fee: $60.00 at 400 basis points, a fee of $2.40.
    await grantFeeCredit(db, riley.coach.id, 60);
    await rateReading(db);
    const key = await startBooking(base, riley);
    assert.match(await tap(base, riley, key), HOSTED_PAGE);
    const charge = relay.charges.at(-1)!;
    assert.deepEqual([charge.feeBps, charge.feeCents], [400, 240]);

    // The paid event does not say which checkout was paid.
    const bare = { userId: charge.userId, amountCents: 6000, paymentId: 'ns_pay_unsure', sellerKey: riley.coach.handle };
    assert.equal((await postStorePaid(base, { ...bare, checkoutId: null, orderId: null, eventId: 'rel_evt_unsure_1' })).status, 200);
    assert.equal((await bookingByKey(db, key)).status, 'booked');
    let fee = await paymentFee(db, 'ns_pay_unsure');
    assert.deepEqual([fee?.fee_cents, fee?.fee_source], [null, 'unknown']);
    assert.notEqual(fee?.credit_decided_at, null);
    assert.deepEqual(await given(db), [], 'nobody can say what the fee was');

    // A later event names it: the fee is filled in, and nothing is given for it.
    assert.equal((await postStorePaid(base, { ...bare, checkoutId: charge.checkoutRef, orderId: charge.orderRef, eventId: 'rel_evt_unsure_2' })).status, 200);
    fee = await paymentFee(db, 'ns_pay_unsure');
    assert.deepEqual([fee?.fee_cents, fee?.fee_source], [240, 'checkout']);
    assert.deepEqual(await given(db), [], 'it was settled when the record was first written');
    assert.equal(await repairPaymentFees(db, new Date()), 0);
    assert.deepEqual(await runTick(db, new Date()), []);
    assert.deepEqual(await given(db), []);
  });
});

test('a payment kept for the coach gives fee credit like any other, and its refund takes it back for as long as the refund stands', async (t) => {
  quiet(t);
  await scene(CREDIT, async (s) => {
    const { db, base } = s;
    const dana = await inviting(s, 'Dana Lopez', { at: nineDaysAgo() });
    const riley = await invitedBy(s, dana, 'Riley Park', { at: nineDaysAgo() });
    // $40.00 arrives for a $60.00 session: kept for the coach, not booked.
    const paid = await pay(s, riley, 'ns_pay_kept', { amountCents: 4000, occurredAt: new Date(Date.now() - 8 * DAY_MS) });
    assert.equal(paid.status, 200);
    assert.equal((await bookingByKey(db, paid.key)).status, 'pending');
    assert.equal((await db.query("select 1 from payment_attention where payment_ref = 'ns_pay_kept'")).rows.length, 1);
    const row = [[dana.coach.id, riley.coach.id, 'ns_pay_kept', 200, 50]];
    assert.deepEqual(await given(db), row);
    assert.equal(await usable(db, dana.coach.id), 50);

    // The money goes back: the row stays, and counts for nothing.
    const refund = { paymentId: 'ns_pay_kept', refundId: 'ns_rfd_kept0001', amountCents: 4000, sellerKey: riley.coach.handle };
    assert.equal((await postPaymentEvent(base, { type: 'marketplace.purchase.refunded', ...refund })).status, 200);
    assert.deepEqual((await db.query("select status from refund where payment_ref = 'ns_pay_kept'")).rows, [{ status: 'refunded' }]);
    assert.deepEqual(await given(db), row, 'nothing is written for a refund');
    assert.equal(await usable(db, dana.coach.id), 0);
    // The refund fails after all: it counts again.
    assert.equal((await postPaymentEvent(base, { type: 'marketplace.purchase.refund_failed', ...refund })).status, 200);
    assert.equal(await usable(db, dana.coach.id), 50);
    assert.equal((await postPaymentEvent(base, { type: 'marketplace.purchase.refunded', ...refund, eventId: 'rel_evt_kept_refunded_again' })).status, 200);
    assert.equal(await usable(db, dana.coach.id), 0);
    assert.deepEqual(await given(db), row);

    // A booked payment the coach refunds from their own screen: the same.
    const booked = await pay(s, riley, 'ns_pay_booked', { occurredAt: new Date(Date.now() - 8 * DAY_MS) });
    assert.equal(await usable(db, dana.coach.id), 75);
    const booking = await bookingByKey(db, booked.key);
    const sent = await postForm(base, '/app/payments/refund', await coachCookie(db, riley.coach.id), { target: `b${booking.id}` });
    assert.equal(sent.headers.get('location'), '/app/payments?notice=refund-refunded');
    assert.equal(await usable(db, dana.coach.id), 0);
    assert.equal((await given(db)).length, 2, 'both rows are still there');
  });
});

test('a pack bought once gives once, and one payment for several children gives once', async () => {
  await scene(CREDIT, async (s) => {
    const { db, base } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const riley = await invitedBy(s, dana, 'Riley Park');
    // A 5-session pack for $200.00: one payment, a fee of $10.00.
    const packageId = await seedPackage(db, riley.coach.id, 5, 20000);
    const pack = await pay(s, riley, 'ns_pay_pack', { fields: { mode: 'package', package_id: String(packageId) } });
    assert.deepEqual([pack.status, pack.amountCents], [200, 20000]);
    assert.equal((await bookingByKey(db, pack.key)).status, 'booked');
    const left = await db.query<{ remaining: number }>('select remaining from credit where coach_id = $1', [riley.coach.id]);
    assert.deepEqual(left.rows, [{ remaining: 4 }], 'four sessions of the pack are left to book');
    assert.deepEqual(await given(db), [[dana.coach.id, riley.coach.id, 'ns_pay_pack', 1000, 250]], 'once, for the payment');

    // Two children, one payment of $120.00.
    await db.query('update coach set children_per_booking = 3 where id = $1', [riley.coach.id]);
    const pair = await pay(s, riley, 'ns_pay_pair', { extra: { athlete_name_2: 'Bo' } });
    assert.deepEqual([pair.status, pair.amountCents], [200, 12000]);
    assert.equal((await db.query("select 1 from booking where charge_id = 'ns_pay_pair' and status = 'booked'")).rows.length, 2);
    assert.deepEqual((await given(db)).slice(1), [[dana.coach.id, riley.coach.id, 'ns_pay_pair', 600, 150]], 'once, not once for each child');
    // A second event for either changes nothing.
    for (const [payment, userId, amountCents] of [['ns_pay_pack', pack.userId, 20000], ['ns_pay_pair', pair.userId, 12000]] as const) {
      const again = await postStorePaid(base, { userId, amountCents, paymentId: payment, sellerKey: riley.coach.handle, eventId: `rel_evt_${payment}_again` });
      assert.equal(again.status, 200);
    }
    assert.equal((await given(db)).length, 2);
  });
});

test('a payment made at a lower fee gives a share of the lower fee', async () => {
  await scene(CREDIT, async (s) => {
    const { db, relay } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const riley = await invitedBy(s, dana, 'Riley Park', { priceCents: 3500 });
    // The paid coach has 60 cents to use: $35.00 at 329 basis points, a fee of $1.15.
    await grantFeeCredit(db, riley.coach.id, 60);
    await rateReading(db);
    const paid = await pay(s, riley, 'ns_pay_lower');
    assert.deepEqual([paid.status, paid.hosted], [200, true], "paid on the relay's page for a checkout with a lower fee");
    assert.deepEqual([relay.charges[0].feeBps, relay.charges[0].feeCents], [329, 115]);
    assert.deepEqual([(await paymentFee(db, 'ns_pay_lower'))?.fee_cents, (await paymentFee(db, 'ns_pay_lower'))?.fee_source], [115, 'checkout']);
    // A quarter of $1.15, rounded down. Not a quarter of the standard $1.75.
    assert.deepEqual(await given(db), [[dana.coach.id, riley.coach.id, 'ns_pay_lower', 115, 28]]);
    assert.equal(await usable(db, riley.coach.id), 0, 'their own 60 cents are spent');
  });
});

test('nothing counts until the invited coach was told: one who joined before fees could change gives nothing until they say OK, and nothing ever after No thanks', async () => {
  await scene(CREDIT, async (s) => {
    const { db, base } = s;
    const dana = await inviting(s, 'Dana Lopez', { at: nineDaysAgo() });
    assert.deepEqual(await getInviteLink(db, dana.coach.id), { code: dana.code, rulesAccepted: true });
    // Two coaches join while an invite changes no fee.
    let riley!: SeededSession;
    let casey!: SeededSession;
    await withEnv(ON, async () => {
      riley = await invitedBy(s, dana, 'Riley Park');
      casey = await invitedBy(s, dana, 'Casey Reed');
    });
    const notTold = { inviter_id: dana.coach.id, level: 1, notice_version: null, told: false, ended: false };
    assert.deepEqual(await toldRow(db, riley.coach.id), notTold, 'nothing was said about a fee at sign-up, so nothing is recorded');
    assert.deepEqual(await creditRows(db, 'welcome'), []);

    // Now an invite can lower a fee. Their clients pay them: nothing.
    await pay(s, riley, 'ns_pay_before_ok');
    await pay(s, casey, 'ns_pay_before_no');
    assert.deepEqual(await given(db), []);

    // Riley says OK on their Payments screen.
    const rileyCookie = await coachCookie(db, riley.coach.id);
    const ok = await postForm(base, '/app/payments/invite-notice', rileyCookie, { answer: 'ok' });
    assert.deepEqual([ok.status, ok.headers.get('location')], [303, '/app/payments']);
    assert.deepEqual(await toldRow(db, riley.coach.id), { ...notTold, notice_version: 'v2', told: true });
    await welcomeAside(db, riley.coach.id);
    await pay(s, riley, 'ns_pay_after_ok');
    assert.deepEqual(await given(db), [[dana.coach.id, riley.coach.id, 'ns_pay_after_ok', 300, 75]], 'the next payment gives');
    // The payment from before stays as it was settled: nothing, whoever asks again.
    assert.equal((await postStorePaid(base, { userId: 'booking:1:dropin', amountCents: 6000, paymentId: 'ns_pay_before_ok', sellerKey: riley.coach.handle, eventId: 'rel_evt_before_again' })).status, 200);
    await settlePaidFee(db, facts(riley, 'ns_pay_before_ok', 6000), new Date());
    assert.equal((await given(db)).length, 1);
    // A payment a parent made an hour before the OK, whose event only
    // arrives now (the relay tried again, say): it books, its fee is
    // recorded, and it gives nothing. The card said "From now on".
    const late = await pay(s, riley, 'ns_pay_made_before_ok', { occurredAt: new Date(Date.now() - HOUR_MS) });
    assert.equal((await bookingByKey(db, late.key)).status, 'booked');
    const lateFee = await paymentFee(db, 'ns_pay_made_before_ok');
    assert.deepEqual([lateFee?.fee_cents, lateFee?.fee_source, lateFee?.credit_decided_at === null], [300, 'rate', false]);
    assert.deepEqual((await given(db)).map((r) => r[2]), ['ns_pay_after_ok'], 'nothing from a payment made before they said OK');

    // Casey says No thanks: nothing ever counts.
    const caseyCookie = await coachCookie(db, casey.coach.id);
    assert.equal((await postForm(base, '/app/payments/invite-notice', caseyCookie, { answer: 'no' })).status, 303);
    assert.deepEqual(await toldRow(db, casey.coach.id), { ...notTold, ended: true });
    await pay(s, casey, 'ns_pay_after_no');
    // Saying OK afterwards changes nothing: the card is gone, and so is the question.
    assert.equal((await postForm(base, '/app/payments/invite-notice', caseyCookie, { answer: 'ok' })).status, 303);
    assert.deepEqual(await toldRow(db, casey.coach.id), { ...notTold, ended: true });
    await pay(s, casey, 'ns_pay_after_no_again');
    assert.equal((await given(db)).length, 1, 'nothing from a coach who said no');
    assert.deepEqual((await creditRows(db, 'welcome')).map((r) => r.coach_id), [riley.coach.id], 'and no welcome for them');

    // Riley's row is ended later (support can end it): from then on their
    // payments give nothing, and what was given stays.
    await db.query('update coach_inviter set ended_at = now() where coach_id = $1', [riley.coach.id]);
    assert.deepEqual(await toldRow(db, riley.coach.id), { ...notTold, notice_version: 'v2', told: true, ended: true });
    await pay(s, riley, 'ns_pay_after_end');
    assert.deepEqual((await given(db)).map((r) => r[2]), ['ns_pay_after_ok']);
  });
});

test('nothing counts for an inviting coach who has not accepted the five rules; after "Show my invite link" the next payment does', async () => {
  await scene(CREDIT, async (s) => {
    const { db, base } = s;
    const dana = await payable(s, 'Dana Lopez');
    // Dana got their link while an invite changed no fee: under the four rules.
    let code: string | null = null;
    await withEnv(ON, async () => {
      code = await makeInviteLink(db, dana.coach.id, false, nineDaysAgo());
    });
    assert.ok(code);
    assert.deepEqual(await getInviteLink(db, dana.coach.id), { code, rulesAccepted: false });
    // Riley signed up with it once an invite could lower a fee, and was told.
    const riley = await invitedBy(s, dana, 'Riley Park', { at: nineDaysAgo() });
    assert.equal((await toldRow(db, riley.coach.id))?.told, true);
    await pay(s, riley, 'ns_pay_rules_unread');
    assert.deepEqual(await given(db), [], 'nothing for a coach who has not read the rules that say what it is');

    const cookie = await coachCookie(db, dana.coach.id);
    // The button's address, sent without the form that lists the rules,
    // accepts nothing: with no field, a made-up one, or another coach's.
    const notTheForm: Array<Record<string, string>> = [{}, { rules: 'v1' }, { rules: `v1.${'0'.repeat(16)}` }, { rules: rulesField(riley.coach.id) }];
    for (const fields of notTheForm) {
      const bare = await postForm(base, '/app/payments/invite', cookie, { ...fields, action: 'rules' });
      assert.equal(bare.status, 303, JSON.stringify(fields));
      assert.deepEqual(await getInviteLink(db, dana.coach.id), { code, rulesAccepted: false }, JSON.stringify(fields));
    }
    await pay(s, riley, 'ns_pay_rules_still_unread');
    assert.deepEqual(await given(db), []);

    // "Show my invite link", pressed on the block that lists the five rules.
    const shown = await press(base, cookie, 'rules');
    assert.deepEqual([shown.status, shown.headers.get('location')], [303, '/app/payments?invite=open#invite']);
    assert.deepEqual(await getInviteLink(db, dana.coach.id), { code, rulesAccepted: true }, 'the same link, and the five rules accepted');
    await pay(s, riley, 'ns_pay_rules_read');
    assert.deepEqual(await given(db), [[dana.coach.id, riley.coach.id, 'ns_pay_rules_read', 300, 75]]);
    // A payment a parent made an hour before that, whose event only arrives
    // now, gives nothing: Dana had not read the rules when it was made.
    const late = await pay(s, riley, 'ns_pay_made_before_rules', { occurredAt: new Date(Date.now() - HOUR_MS) });
    assert.equal((await bookingByKey(db, late.key)).status, 'booked');
    assert.deepEqual((await given(db)).map((r) => r[2]), ['ns_pay_rules_read']);

    // A link that was turned off still counts: the row and the rules on it stay.
    await turnOffInviteLink(db, dana.coach.id);
    assert.deepEqual(await getInviteLink(db, dana.coach.id), { code: null, rulesAccepted: true });
    await pay(s, riley, 'ns_pay_link_off');
    assert.deepEqual((await given(db)).map((r) => r[2]), ['ns_pay_rules_read', 'ns_pay_link_off']);
  });
});

test('a payment counts only when it was made after its coach was told and after the inviting coach accepted the rules, however late its event arrives', async () => {
  await scene(CREDIT, async (s) => {
    const { db } = s;
    const twoHoursAgo = new Date(Date.now() - 2 * HOUR_MS);
    const justBefore = new Date(twoHoursAgo.getTime() - 1);
    const record = async (payment: string) => {
      const fee = await paymentFee(db, payment);
      return [fee?.fee_cents, fee?.fee_source, fee?.credit_decided_at === null];
    };

    // 1. The invited coach said OK two hours ago. The inviting coach has
    // held the five rules for nine days.
    const dana = await inviting(s, 'Dana Lopez', { at: nineDaysAgo() });
    let riley!: SeededSession;
    await withEnv(ON, async () => {
      riley = await invitedBy(s, dana, 'Riley Park');
    });
    await answerInviteNotice(db, riley.coach.id, 'ok', twoHoursAgo);
    assert.equal(await toldAt(db, riley.coach.id), twoHoursAgo.toISOString());
    await welcomeAside(db, riley.coach.id);
    // A payment made a moment before the OK, settled now: its fee is
    // recorded, it is settled that it gives nothing, and that stays.
    await settlePaidFee(db, facts(riley, 'ns_pay_moment_before_ok', 6000, { paidAt: justBefore }), new Date());
    assert.deepEqual(await record('ns_pay_moment_before_ok'), [300, 'rate', false]);
    assert.deepEqual(await given(db), [], 'made before they said OK');
    await settlePaidFee(db, facts(riley, 'ns_pay_moment_before_ok', 6000, { paidAt: new Date() }), new Date());
    assert.deepEqual(await given(db), [], 'settled once');
    // One made at the moment of the OK, or after it, gives.
    await settlePaidFee(db, facts(riley, 'ns_pay_at_ok', 6000, { paidAt: twoHoursAgo }), new Date());
    await settlePaidFee(db, facts(riley, 'ns_pay_after_ok', 6000, { paidAt: new Date(twoHoursAgo.getTime() + HOUR_MS) }), new Date());
    assert.deepEqual((await given(db)).map((r) => r[2]), ['ns_pay_at_ok', 'ns_pay_after_ok']);
    // It can be used a week after the payment, as ever.
    const rows = await creditRows(db, 'invite');
    assert.equal(new Date(rows[0].usable_at).toISOString(), new Date(twoHoursAgo.getTime() + 7 * DAY_MS).toISOString());

    // 2. The invited coach was told nine days ago, at sign-up. The inviting
    // coach, whose link was made under the four rules, accepted the five
    // two hours ago.
    const morgan = await payable(s, 'Morgan Shaw');
    await withEnv(ON, async () => {
      assert.ok(await makeInviteLink(db, morgan.coach.id, false, nineDaysAgo()));
    });
    const casey = await invitedBy(s, morgan, 'Casey Reed', { at: nineDaysAgo() });
    assert.equal((await toldRow(db, casey.coach.id))?.told, true);
    await acceptInviteRules(db, morgan.coach.id, true, twoHoursAgo);
    assert.deepEqual(await rulesOn(db, morgan.coach.id), ['v1', twoHoursAgo.toISOString()]);
    await settlePaidFee(db, facts(casey, 'ns_pay_moment_before_rules', 6000, { paidAt: justBefore }), new Date());
    assert.deepEqual(await record('ns_pay_moment_before_rules'), [300, 'rate', false]);
    assert.equal((await given(db)).length, 2, 'made before the inviting coach read the rules that say what it is');
    await settlePaidFee(db, facts(casey, 'ns_pay_at_rules', 6000, { paidAt: twoHoursAgo }), new Date());
    assert.deepEqual((await given(db)).at(-1), [morgan.coach.id, casey.coach.id, 'ns_pay_at_rules', 300, 75]);

    // 3. A new link does not move the time the rules were accepted, so a
    // payment made before the new link, whose event arrives after it, still
    // gives: the coach had accepted the rules when it was made.
    const hourAgo = new Date(Date.now() - HOUR_MS);
    assert.ok(await replaceInviteLink(db, morgan.coach.id, false, new Date()));
    assert.deepEqual(await rulesOn(db, morgan.coach.id), ['v1', twoHoursAgo.toISOString()]);
    await settlePaidFee(db, facts(casey, 'ns_pay_before_new_link', 6000, { paidAt: hourAgo }), new Date());
    assert.deepEqual((await given(db)).at(-1), [morgan.coach.id, casey.coach.id, 'ns_pay_before_new_link', 300, 75]);
  });
});

test('one level: a payment gives fee credit to the coach who invited the coach who was paid, and to nobody before them', async () => {
  await scene(CREDIT, async (s) => {
    const { db } = s;
    const avery = await inviting(s, 'Avery Stone');
    const blake = await invitedBy(s, avery, 'Blake Ortiz');
    // Blake invites in turn, under the five rules.
    assert.ok(await makeInviteLink(db, blake.coach.id, true));
    const casey = await invitedBy(s, blake, 'Casey Reed');

    await pay(s, casey, 'ns_pay_to_casey');
    assert.deepEqual(await given(db), [[blake.coach.id, casey.coach.id, 'ns_pay_to_casey', 300, 75]], 'Blake, who invited Casey, and nobody else');
    await pay(s, blake, 'ns_pay_to_blake');
    assert.deepEqual(await given(db), [
      [blake.coach.id, casey.coach.id, 'ns_pay_to_casey', 300, 75],
      [avery.coach.id, blake.coach.id, 'ns_pay_to_blake', 300, 75],
    ]);
    const rows = await creditRows(db, 'invite');
    assert.ok(rows.every((r) => r.level === 1));
    assert.ok(!rows.some((r) => r.coach_id === avery.coach.id && r.source_coach_id === casey.coach.id), 'never from a coach Avery did not invite');
    assert.equal(await usable(db, avery.coach.id, new Date(Date.now() + 8 * DAY_MS)), 75);

    // The database refuses any other level, whoever writes it.
    await assert.rejects(
      db.query("insert into fee_credit (coach_id, source, source_coach_id, payment_ref, level, amount_cents, usable_at) values ($1, 'invite', $2, 'ns_pay_to_casey', 2, 12, now())", [avery.coach.id, casey.coach.id]),
      /fee_credit_one_level/,
    );
    await assert.rejects(db.query('update coach_inviter set level = 2 where coach_id = $1', [casey.coach.id]), /coach_inviter_one_level/);
  });
});

test('in production only live money gives fee credit, and a test-mode payment gives none', async (t) => {
  quiet(t);
  await scene({ ...CREDIT_IN_PRODUCTION, ALLOW_TEST_PAYMENTS: '1' }, async (s) => {
    const { db } = s;
    s.relay.sellerMode = 'live';
    const dana = await inviting(s, 'Dana Lopez', { live: true, at: nineDaysAgo() });
    const riley = await invitedBy(s, dana, 'Riley Park', { live: true, at: nineDaysAgo() });
    const lastWeek = new Date(Date.now() - 8 * DAY_MS);
    // Production is taking test payments here, so the event is applied. It
    // books, its fee is recorded as test money, and it gives nothing.
    const test = await pay(s, riley, 'ns_pay_test_money', { mode: 'test', occurredAt: lastWeek });
    assert.equal((await bookingByKey(db, test.key)).status, 'booked');
    assert.deepEqual([(await paymentFee(db, 'ns_pay_test_money'))?.fee_cents, (await paymentFee(db, 'ns_pay_test_money'))?.live], [300, false]);
    assert.deepEqual(await given(db), []);

    const live = await pay(s, riley, 'ns_pay_live_money', { mode: 'live', occurredAt: lastWeek });
    assert.equal((await bookingByKey(db, live.key)).status, 'booked');
    const rows = await creditRows(db, 'invite');
    assert.deepEqual(rows.map((r) => [r.coach_id, r.payment_ref, r.amount_cents, r.live]), [[dana.coach.id, 'ns_pay_live_money', 75, true]]);
    assert.equal(await usable(db, dana.coach.id), 75, 'and it counts in production');

    // As production runs by default, a test-mode event is not applied at all.
    await withEnv({ ALLOW_TEST_PAYMENTS: undefined }, async () => {
      const refused = await pay(s, riley, 'ns_pay_test_refused', { mode: 'test' });
      assert.equal(refused.status, 200);
      assert.equal((await bookingByKey(db, refused.key)).status, 'pending');
      assert.equal(await paymentFee(db, 'ns_pay_test_refused'), null);
    });
    assert.equal((await given(db)).length, 1);
  });
  // Outside production a test-mode payment gives, as every test above shows.
});

test('a payment whose fee record is written while an invite changes no fee gives nothing, also once it can: not when its event comes again, and not from the tick', async (t) => {
  quiet(t);
  await scene(CREDIT, async (s) => {
    const { db, base } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const riley = await invitedBy(s, dana, 'Riley Park');
    const events: Array<{ userId: string; amountCents: number; paymentId: string; sellerKey: string }> = [];
    for (const [stage, env] of [['on', ON], ['unset', UNSET]] as const) {
      await withEnv(env, async () => {
        const paymentId = `ns_pay_while_${stage}`;
        const paid = await pay(s, riley, paymentId);
        assert.equal((await bookingByKey(db, paid.key)).status, 'booked');
        const fee = await paymentFee(db, paymentId);
        assert.deepEqual([fee?.fee_cents, fee?.fee_source], [300, 'rate'], 'the fee is recorded whatever the switch says');
        assert.notEqual(fee?.credit_decided_at, null, 'and it is settled then that it gives nothing');
        events.push({ userId: paid.userId, amountCents: 6000, paymentId, sellerKey: riley.coach.handle });
        // Asked by hand to give for a payment, it gives nothing either.
        await giveInviteCredit(db, { ...facts(riley, `ns_pay_by_hand_${stage}`, 6000), feeCents: 300, feeSource: 'rate' }, new Date());
      });
    }
    assert.deepEqual(await creditRows(db, 'invite'), []);

    // The switch says "credit" again. Nothing that happens now changes it.
    for (const event of events) {
      assert.equal((await postStorePaid(base, { ...event, eventId: `rel_evt_again_${event.paymentId}` })).status, 200);
      await settlePaidFee(db, facts(riley, event.paymentId, 6000), new Date());
    }
    assert.equal(await repairPaymentFees(db, new Date()), 0, 'both have a fee record: the tick has nothing to settle');
    assert.deepEqual(await runTick(db, new Date()), []);
    assert.deepEqual(await creditRows(db, 'invite'), []);
    // A payment that arrives now gives, so it was the stage and nothing else.
    await pay(s, riley, 'ns_pay_while_credit');
    assert.deepEqual((await given(db)).map((r) => r[2]), ['ns_pay_while_credit']);

    // The rule goes by when the fee record is first written. Nothing else
    // is kept about what the switch said when an event arrived. So a
    // payment whose record could not be written while an invite changed no
    // fee is settled when the tick writes it, by the switch as it is then.
    const refuse = refusable(db);
    const unwritten = async (paymentId: string): Promise<void> => {
      refuse(/payment_fee/);
      const paid = await pay(s, riley, paymentId).finally(() => refuse(null));
      assert.equal((await bookingByKey(db, paid.key)).status, 'booked', 'the payment books all the same');
      assert.equal(await paymentFee(db, paymentId), null);
    };
    await withEnv(ON, async () => {
      // The tick comes while the switch is as it was, as it does within a
      // minute or so: the record is written, and the payment gives nothing.
      await unwritten('ns_pay_unwritten_tick_on');
      assert.equal(await repairPaymentFees(db, new Date()), 1);
      assert.deepEqual([(await paymentFee(db, 'ns_pay_unwritten_tick_on'))?.fee_cents, (await paymentFee(db, 'ns_pay_unwritten_tick_on'))?.credit_decided_at === null], [300, false]);
      // Another, which no tick has reached before the switch changes.
      await unwritten('ns_pay_unwritten_tick_credit');
    });
    assert.deepEqual((await given(db)).map((r) => r[2]), ['ns_pay_while_credit']);
    // The switch says "credit" by the time the tick writes that record: the
    // payment is settled under it, and gives.
    assert.equal(await repairPaymentFees(db, new Date()), 1);
    assert.deepEqual((await given(db)).map((r) => r[2]), ['ns_pay_while_credit', 'ns_pay_unwritten_tick_credit']);
    // The one the tick settled while an invite changed no fee stays settled.
    assert.equal(await repairPaymentFees(db, new Date()), 0);
    await settlePaidFee(db, facts(riley, 'ns_pay_unwritten_tick_on', 6000), new Date());
    assert.equal((await given(db)).length, 2);
  });
});

test('when the fee record cannot be written the payment still books, and the tick then writes it and gives the fee credit exactly once', async (t) => {
  const logged = quiet(t);
  await scene({ ...CREDIT, ...SLACK }, async (s) => {
    const { db, base, relay, alerts } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const riley = await invitedBy(s, dana, 'Riley Park');
    const refuse = refusable(db);

    // 1. The fee record itself cannot be written.
    refuse(/payment_fee/);
    const first = await pay(s, riley, 'ns_pay_unrecorded');
    refuse(null);
    assert.equal(first.status, 200, 'the event is accepted');
    assert.deepEqual([(await bookingByKey(db, first.key)).status, (await bookingByKey(db, first.key)).charge_id], ['booked', 'ns_pay_unrecorded']);
    assert.equal(relay.sms.filter((m) => /booked/i.test(m.body)).length, 1, 'the parent is told');
    assert.equal(await paymentFee(db, 'ns_pay_unrecorded'), null);
    assert.deepEqual(await given(db), []);
    await alertsSettled();
    assert.deepEqual(alerts, ['Coachatron fee_settle_failed']);
    assert.ok(logged().some((line) => line.includes('payment-fee: the fee was not recorded: database unavailable')));

    // The tick writes the record, and settles the payment as its event would have.
    assert.deepEqual(await runTick(db, new Date()), [], 'every tick step succeeds');
    assert.deepEqual([(await paymentFee(db, 'ns_pay_unrecorded'))?.fee_cents, (await paymentFee(db, 'ns_pay_unrecorded'))?.fee_source], [300, 'rate']);
    const once = [[dana.coach.id, riley.coach.id, 'ns_pay_unrecorded', 300, 75]];
    assert.deepEqual(await given(db), once);
    // The next ticks, and the event delivered again, find nothing to do.
    assert.equal(await repairPaymentFees(db, new Date()), 0);
    assert.deepEqual(await runTick(db, new Date()), []);
    assert.equal((await postStorePaid(base, { userId: first.userId, amountCents: 6000, paymentId: 'ns_pay_unrecorded', sellerKey: riley.coach.handle, eventId: 'rel_evt_unrecorded_again' })).status, 200);
    assert.deepEqual(await given(db), once, 'exactly once');
    const usableAt = (await creditRows(db, 'invite'))[0].usable_at;
    const paidAt = (await db.query<{ paid_at: string }>("select paid_at from payment_receipt where payment_ref = 'ns_pay_unrecorded'")).rows[0].paid_at;
    assert.equal(new Date(usableAt).getTime(), new Date(paidAt).getTime() + 7 * DAY_MS, 'a week after the payment, as its event would have set it');

    // 2. The record can be written and the fee credit cannot. Neither is
    // left behind without the other: the record is written by the tick, with it.
    refuse(/insert into fee_credit/);
    const second = await pay(s, riley, 'ns_pay_half');
    refuse(null);
    assert.equal(second.status, 200);
    assert.equal((await bookingByKey(db, second.key)).status, 'booked', 'the booking is not held up by it');
    assert.equal(await paymentFee(db, 'ns_pay_half'), null, 'no fee record without what it settles');
    assert.deepEqual(await given(db), once);
    assert.equal(await repairPaymentFees(db, new Date()), 1);
    assert.deepEqual([(await paymentFee(db, 'ns_pay_half'))?.fee_cents], [300]);
    assert.deepEqual((await given(db)).slice(1), [[dana.coach.id, riley.coach.id, 'ns_pay_half', 300, 75]]);
    assert.equal(await repairPaymentFees(db, new Date()), 0);
    assert.equal((await given(db)).length, 2);

    // 3. Nothing the fee credit does can make the paid event fail.
    const broken: DbClient = { query: async () => Promise.reject(new Error('database unavailable')) };
    await assert.doesNotReject(settlePaidFee(broken, facts(riley, 'ns_any', 6000), new Date()));
    await assert.rejects(giveInviteCredit(broken, { ...facts(riley, 'ns_any', 6000), feeCents: 300, feeSource: 'rate' }, new Date()), /database unavailable/);
  });
});

test('the tick settles a payment as its event would have: one the event named only by its order, and in production one made with test money, give nothing when the record is written later', async (t) => {
  quiet(t);
  await scene(CREDIT, async (s) => {
    const { db, base } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const riley = await invitedBy(s, dana, 'Riley Park');
    const refuse = refusable(db);
    // A payment known only by its order ref, whose fee record could not be
    // written when its event arrived.
    const key = await startBooking(base, riley);
    const userId = buyerFromLocation(await tap(base, riley, key));
    refuse(/payment_fee/);
    const paid = await postStorePaid(base, { userId, amountCents: 6000, paymentId: null, orderId: 'ns_ord_repaironly0001', eventId: 'rel_evt_repair_only_order', sellerKey: riley.coach.handle });
    refuse(null);
    assert.equal(paid.status, 200);
    assert.deepEqual([(await bookingByKey(db, key)).status, (await bookingByKey(db, key)).charge_id], ['booked', 'ns_ord_repaironly0001']);
    assert.equal(await paymentFee(db, 'ns_ord_repaironly0001'), null);
    const kept = await db.query("select from_payment_id, mode from payment_receipt where payment_ref = 'ns_ord_repaironly0001'");
    assert.deepEqual(kept.rows, [{ from_payment_id: false, mode: 'test' }], 'what the event said is kept with the receipt');
    // The tick writes the record as the event would have: the payment was
    // not named by a payment ref of its own, so no refund could ever find
    // it, and it gives nothing.
    assert.equal(await repairPaymentFees(db, new Date()), 1);
    const fee = await paymentFee(db, 'ns_ord_repaironly0001');
    assert.deepEqual([fee?.fee_cents, fee?.fee_source, fee?.from_payment_id, fee?.credit_decided_at === null], [300, 'rate', false, false]);
    assert.deepEqual(await given(db), []);
    // One named by a payment ref, repaired the same way, gives: it was the
    // naming and nothing else.
    refuse(/payment_fee/);
    await pay(s, riley, 'ns_pay_repair_named');
    refuse(null);
    assert.equal(await repairPaymentFees(db, new Date()), 1);
    assert.equal((await paymentFee(db, 'ns_pay_repair_named'))?.from_payment_id, true);
    assert.deepEqual(await given(db), [[dana.coach.id, riley.coach.id, 'ns_pay_repair_named', 300, 75]]);
  });

  // In production, where test payments are being taken for a while.
  await scene({ ...CREDIT_IN_PRODUCTION, ALLOW_TEST_PAYMENTS: '1' }, async (s) => {
    const { db } = s;
    s.relay.sellerMode = 'live';
    const dana = await inviting(s, 'Dana Lopez', { live: true });
    const riley = await invitedBy(s, dana, 'Riley Park', { live: true });
    const refuse = refusable(db);
    refuse(/payment_fee/);
    const test = await pay(s, riley, 'ns_pay_repair_test_money', { mode: 'test' });
    const live = await pay(s, riley, 'ns_pay_repair_live_money', { mode: 'live' });
    refuse(null);
    assert.equal((await bookingByKey(db, test.key)).status, 'booked');
    assert.equal((await bookingByKey(db, live.key)).status, 'booked');
    assert.equal(await repairPaymentFees(db, new Date()), 2);
    assert.deepEqual([(await paymentFee(db, 'ns_pay_repair_test_money'))?.fee_cents, (await paymentFee(db, 'ns_pay_repair_test_money'))?.live], [300, false]);
    assert.deepEqual([(await paymentFee(db, 'ns_pay_repair_live_money'))?.fee_cents, (await paymentFee(db, 'ns_pay_repair_live_money'))?.live], [300, true]);
    const rows = await creditRows(db, 'invite');
    assert.deepEqual(rows.map((r) => [r.coach_id, r.payment_ref, r.amount_cents, r.live]), [[dana.coach.id, 'ns_pay_repair_live_money', 75, true]], 'only the live one');
  });
});

test('a second row for one payment, or a second welcome for one coach, is refused quietly: nothing fails, and nothing is given twice', async (t) => {
  const logged = quiet(t);
  await scene({ ...CREDIT, ...SLACK }, async (s) => {
    const { db, base, alerts } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const riley = await invitedBy(s, dana, 'Riley Park');
    const one = [[dana.coach.id, riley.coach.id, 'ns_pay_guarded', 300, 75]];

    // Asked twice in one transaction to give for the same payment: one row,
    // and the transaction goes on.
    const recorded = { ...facts(riley, 'ns_pay_guarded', 6000), feeCents: 300, feeSource: 'rate' as const };
    await inTransaction(db, async (tx) => {
      await giveInviteCredit(tx, recorded, new Date());
      await giveInviteCredit(tx, recorded, new Date());
      // Still usable: a statement that failed would have ended it.
      assert.equal((await tx.query('select 1 from fee_credit where payment_ref = $1', ['ns_pay_guarded'])).rows.length, 1);
    });
    assert.deepEqual(await given(db), one);

    // A payment that gave, whose fee record is then lost (taken out by
    // hand here): the tick writes the record again, the row it would give
    // is already there, and nothing fails or is given twice.
    const paid = await pay(s, riley, 'ns_pay_record_lost');
    assert.equal((await bookingByKey(db, paid.key)).status, 'booked');
    const two = [...one, [dana.coach.id, riley.coach.id, 'ns_pay_record_lost', 300, 75]];
    assert.deepEqual(await given(db), two);
    await db.query("delete from payment_fee where payment_ref = 'ns_pay_record_lost'");
    assert.equal(await repairPaymentFees(db, new Date()), 1);
    assert.deepEqual([(await paymentFee(db, 'ns_pay_record_lost'))?.fee_cents, (await paymentFee(db, 'ns_pay_record_lost'))?.fee_source], [300, 'rate'], 'the record is written again');
    assert.deepEqual(await given(db), two, 'and the payment has given once');
    assert.equal(await repairPaymentFees(db, new Date()), 0, 'the tick is done with it');
    await alertsSettled();
    assert.deepEqual(alerts, [], 'no alert');
    assert.deepEqual(logged().filter((line) => line.includes('payment-fee')), [], 'and nothing failed');

    // A coach who was told, whose row is set back to unanswered (by hand
    // here): the card asks again, and OK is recorded again with the welcome
    // they already hold. One welcome, and no error.
    await db.query('update coach_inviter set notice_version = null, notice_at = null where coach_id = $1', [riley.coach.id]);
    const cookie = await coachCookie(db, riley.coach.id);
    assert.ok(cardOn(await getPage(base, '/app/payments', cookie)), 'the card asks again');
    const ok = await postForm(base, '/app/payments/invite-notice', cookie, { answer: 'ok' });
    assert.deepEqual([ok.status, ok.headers.get('location')], [303, '/app/payments']);
    assert.deepEqual(await toldRow(db, riley.coach.id), { inviter_id: dana.coach.id, level: 1, notice_version: 'v2', told: true, ended: false });
    assert.equal((await creditRows(db, 'welcome')).filter((r) => r.coach_id === riley.coach.id).length, 1);
    // The same at sign-up, under the lock.
    await db.query('update coach_inviter set notice_version = null, notice_at = null where coach_id = $1', [riley.coach.id]);
    await inTransaction(db, async (tx) => {
      await tellAtSignUp(tx, riley.coach.id, dana.coach.id, 'long', new Date());
      assert.equal((await tx.query('select 1 from coach_inviter where coach_id = $1 and notice_at is not null', [riley.coach.id])).rows.length, 1);
    });
    assert.equal((await creditRows(db, 'welcome')).filter((r) => r.coach_id === riley.coach.id).length, 1);
  });
});

// ---- Telling the invited coach, and the welcome ----

/** The welcome a coach holds, as the ledger has it, or null. */
async function welcomeOf(db: DbClient, coachId: number): Promise<Record<string, unknown> | null> {
  const row = (await creditRows(db, 'welcome')).find((r) => r.coach_id === coachId);
  if (!row) return null;
  assert.ok(new Date(row.usable_at).getTime() <= Date.now(), 'it can be used at once');
  return { from: row.source_coach_id, payment: row.payment_ref, level: row.level, fee: row.fee_cents, share: row.rate_bps, cents: row.amount_cents, live: row.live };
}

/** $10 off Coachatron's own fee, from no payment and no other coach. */
const THE_WELCOME = { from: null, payment: null, level: 1, fee: null, share: null, cents: 1000, live: null };

test('the sign-up forms show the long notice while another coach can still count, and the short one once 25 do', async () => {
  await scene(CREDIT, async (s) => {
    const { db, base } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const invited = holding(dana.code);
    const withoutInvite = ' Sign up without this invite';
    assert.deepEqual(await findInvite(db, dana.code), {
      inviterId: dana.coach.id,
      inviterName: 'Dana Lopez',
      admitted: 0,
      limit: 5,
      full: false,
      counted: 0,
      canCount: true,
    });

    // The sign-in page: the notice in the page's own words, and no field,
    // since its form only asks for a code.
    const signin = await pageAt(base, '/signin', invited);
    assert.equal(
      noticeOn(signin),
      `<p class="muted invite-notice">${longNotice('Dana Lopez')} <a href="/i/none">Sign up without this invite</a></p>`,
    );
    assert.deepEqual(noticeFieldOn(signin), {});
    assert.doesNotMatch(signin, /invite_notice/);
    const typo = await form(base, '/signin/otp', { contact: 'not a contact' }, invited);
    assert.equal(typo.status, 422);
    assert.equal(visible(noticeOn(readable(await typo.text())) ?? ''), longNotice('Dana Lopez') + withoutInvite, 'and when the form comes back with something to fix');

    // Every form that can make the account: the notice, and inside the form
    // a field that says which notice it is, for this link.
    const check = async (words: string, shown: NoticeShown) => {
      const field = noticeField(shown, dana.code);
      for (const [which, open] of Object.entries(SIGN_UP_FORMS)) {
        const opened = await open(s, invited, 'Riley Park');
        assert.equal(visible(noticeOn(opened.page) ?? ''), words + withoutInvite, which);
        assert.deepEqual(noticeFieldOn(opened.page), { invite_notice: field }, which);
        const inForm = new RegExp(`<form method="post" action="[^"]*">(?:(?!</form>)[\\s\\S])*<input type="hidden" name="invite_notice" value="${field.replace('.', '\\.')}" />`);
        assert.match(opened.page, inForm, `${which}: the field is inside the form`);
        assert.ok(!opened.page.includes(dana.code), `${which}: the link's code is not in the page`);
        // The form comes back with something to fix: the same notice and field.
        const back = await opened.send({ name: '', code: '000000' });
        assert.ok(back.status === 422 || back.status === 401, `${which}: ${back.status}`);
        const again = readable(await back.text());
        assert.equal(visible(noticeOn(again) ?? ''), words + withoutInvite, `${which}, sent back`);
        assert.deepEqual(noticeFieldOn(again), { invite_notice: field }, `${which}, sent back`);
      }
      await forgetCodeCounts(db);
    };
    await check(longNotice('Dana Lopez'), 'long');

    // 25 coaches count for Dana now: the forms say nothing about Dana's fee.
    await joinTold(db, dana.coach.id, INVITE_COUNTED_MAX);
    assert.deepEqual([(await findInvite(db, dana.code))?.counted, (await findInvite(db, dana.code))?.canCount], [25, false]);
    assert.equal(
      noticeOn(await pageAt(base, '/signin', invited)),
      `<p class="muted invite-notice">${shortNotice('Dana Lopez')} <a href="/i/none">Sign up without this invite</a></p>`,
    );
    await check(shortNotice('Dana Lopez'), 'short');
    // A place frees: the long notice again.
    await db.query('update coach_inviter set ended_at = now() where coach_id = (select min(coach_id) from coach_inviter where inviter_id = $1)', [dana.coach.id]);
    assert.equal(visible(noticeOn(await pageAt(base, '/signin', invited)) ?? ''), longNotice('Dana Lopez') + withoutInvite);

    // While sign-up is invite-only there is no other way in to offer.
    await withEnv({ COACH_INVITES: 'tester@example.com' }, async () => {
      assert.equal(noticeOn(await pageAt(base, '/signin', invited)), `<p class="muted invite-notice">${longNotice('Dana Lopez')}</p>`);
    });
    // While an invite changes no fee: who invited them, and nothing to carry.
    await withEnv(ON, async () => {
      assert.deepEqual(await findInvite(db, dana.code), { inviterId: dana.coach.id, inviterName: 'Dana Lopez', admitted: 0, limit: 5, full: false });
      assert.equal(visible(noticeOn(await pageAt(base, '/signin', invited)) ?? ''), `Dana Lopez invited you to Coachatron.${withoutInvite}`);
      const opened = await openProfileForm(s, invited, 'Riley Park');
      assert.equal(visible(noticeOn(opened.page) ?? ''), `Dana Lopez invited you to Coachatron.${withoutInvite}`);
      assert.deepEqual(noticeFieldOn(opened.page), {});
    });
  });
});

test('a sign-up through each form that can make the account: told while a place is free counts, told when 25 already count does not, and shown no notice is asked later', async () => {
  await scene(CREDIT, async (s) => {
    const { db } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const invited = holding(dana.code);
    const row = { inviter_id: dana.coach.id, level: 1, ended: false };
    const signedUp = async (res: Response, name: string): Promise<number> => {
      assert.equal(res.status, 303, `${name} signed up`);
      assert.match(res.headers.get('location') ?? '', /^\/app\/schedule/);
      return coachNamed(db, name);
    };
    const forms = Object.entries(SIGN_UP_FORMS);

    // 1. The form showed the long notice, and a place is free.
    for (const [i, name] of ['Avery Stone', 'Blake Ortiz', 'Casey Reed'].entries()) {
      const [which, open] = forms[i];
      const opened = await open(s, invited, name);
      assert.deepEqual(noticeFieldOn(opened.page), { invite_notice: noticeField('long', dana.code) }, which);
      const id = await signedUp(await opened.send(), name);
      assert.deepEqual(await toldRow(db, id), { ...row, notice_version: 'v2', told: true }, `${which}: told, and counts`);
      assert.deepEqual(await welcomeOf(db, id), THE_WELCOME, which);
      assert.equal(await usable(db, id), 1000, which);
    }
    assert.equal(await countCounted(db, dana.coach.id), 3);
    await forgetCodeCounts(db);

    // 2. The form showed no notice (it was drawn while an invite changed no
    // fee, say): nothing is recorded as told, and no welcome is given. The
    // card on their Payments screen asks them later.
    for (const [i, name] of ['Devon Hale', 'Emery Vance', 'Finley Brooks'].entries()) {
      const [which, open] = forms[i];
      const opened = await open(s, invited, name);
      const id = await signedUp(await opened.send({}), name);
      assert.deepEqual(await toldRow(db, id), { ...row, notice_version: null, told: false }, `${which}: as a sign-up before fees could change`);
      assert.equal(await welcomeOf(db, id), null, which);
      assert.deepEqual(await inviterToAnswer(db, id), { inviterId: dana.coach.id, inviterName: 'Dana Lopez' }, `${which}: to be asked`);
    }
    assert.equal(await countCounted(db, dana.coach.id), 3);
    await forgetCodeCounts(db);

    // 3. The form showed the long notice while a place was free. By the
    // time it is sent, 25 coaches count.
    const waiting: Array<[string, string, SignUpForm]> = [];
    for (const [i, name] of ['Gray Nolan', 'Harper Quinn', 'Jordan Pike'].entries()) {
      const [which, open] = forms[i];
      const opened = await open(s, invited, name);
      assert.deepEqual(noticeFieldOn(opened.page), { invite_notice: noticeField('long', dana.code) }, which);
      waiting.push([which, name, opened]);
    }
    await joinTold(db, dana.coach.id, INVITE_COUNTED_MAX - 3);
    assert.equal(await countCounted(db, dana.coach.id), 25);
    for (const [which, name, opened] of waiting) {
      const id = await signedUp(await opened.send(), name);
      assert.deepEqual(await toldRow(db, id), { ...row, notice_version: 'v1-nofee', told: false }, `${which}: never counts`);
      assert.deepEqual(await welcomeOf(db, id), THE_WELCOME, `${which}: the welcome all the same`);
      assert.equal(await inviterToAnswer(db, id), null, `${which}: nothing left to ask`);
    }
    assert.equal(await countCounted(db, dana.coach.id), 25, 'never 26');
    assert.equal((await creditRows(db, 'welcome')).length, 3 + (INVITE_COUNTED_MAX - 3) + 3, 'one welcome for each coach who was told, and no other');
    assert.deepEqual(await given(db), [], 'and nothing for the inviting coach from any sign-up');
    assert.equal(await usable(db, dana.coach.id), 0);
  });
});

/** What a person who holds a link could work out from its code alone, the
 * way the field was once made: a plain digest of the version and the code. */
const fromCodeAlone = (version: string, code: string) => `${version}.${createHash('sha256').update(`${version}:${code}`).digest('hex').slice(0, 16)}`;

test('the field is tied to the link it was shown for, and only the server can make it: one made for another link, worked out by hand or missing counts as no notice shown', async () => {
  const code = 'Ab0_-'.repeat(4) + 'Zz';
  const other = 'Ba1-_'.repeat(4) + 'Yy';
  assert.match(noticeField('long', code), /^v2\.[0-9a-f]{16}$/);
  assert.match(noticeField('short', code), /^v1-nofee\.[0-9a-f]{16}$/);
  assert.ok(!noticeField('long', code).includes(code), 'the code is not in it');
  assert.notEqual(noticeField('long', code), noticeField('long', other));
  assert.notEqual(noticeField('long', code).split('.')[1], noticeField('short', code).split('.')[1], 'the digest is over the version too');
  assert.equal(noticeShown(noticeField('long', code), code), 'long');
  assert.equal(noticeShown(noticeField('short', code), code), 'short');
  assert.equal(noticeShown(noticeField('long', other), code), null, "another link's field");
  assert.equal(noticeShown(noticeField('short', other), code), null);
  const digest = noticeField('long', code).split('.')[1];
  for (const odd of [undefined, null, '', 'v1', 'long', 'v1.', `v1.${'0'.repeat(16)}`, `v1-nofee.${digest}`, `v1.${digest}`, `v3.${digest}`, noticeField('long', code).toUpperCase(), ` ${noticeField('long', code)}`, [noticeField('long', code)], 7, {}]) {
    assert.equal(noticeShown(odd, code), null, JSON.stringify(odd));
  }
  // The person signing up holds the code, and how the field is made is in
  // the open. Neither is enough to make it: it is signed with a key only
  // the server has.
  for (const version of ['v2', 'v1-nofee']) {
    assert.equal(noticeShown(fromCodeAlone(version, code), code), null, `${version}, from the code alone`);
    for (const key of ['', 'dev-only-not-a-secret', code]) {
      const guessed = `${version}.${createHmac('sha256', key).update(`notice:${version}:${code}`).digest('hex').slice(0, 16)}`;
      assert.equal(noticeShown(guessed, code), null, `${version}, signed with ${JSON.stringify(key)}`);
    }
  }

  await scene(CREDIT, async (s) => {
    const { db, base, relay } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const morgan = await inviting(s, 'Morgan Shaw');
    const row = { level: 1, notice_version: null, told: false, ended: false };

    // A person opens Dana's link and reads Dana's notice on the profile form.
    const jar = await reachProfileStep(base, relay, 'riley@example.com', holding(dana.code));
    const page = await pageAt(base, '/signin/profile', jar);
    assert.equal(visible(noticeOn(page) ?? ''), `${longNotice('Dana Lopez')} Sign up without this invite`);
    const field = noticeFieldOn(page);
    assert.deepEqual(field, { invite_notice: noticeField('long', dana.code) });
    // Then they open Morgan's link, and send the form they had open.
    const swapped = jar.replace(holding(dana.code), holding(morgan.code));
    assert.notEqual(swapped, jar);
    const sent = await form(base, '/signin/profile', { name: 'Riley Park', tz: TZ, ...field }, swapped);
    assert.equal(sent.status, 303);
    const riley = await coachNamed(db, 'Riley Park');
    // Recorded with the coach whose link they hold now, and not as told:
    // the notice they read named Dana, and said nothing about Morgan.
    assert.deepEqual(await toldRow(db, riley), { ...row, inviter_id: morgan.coach.id });
    assert.equal(await welcomeOf(db, riley), null);
    assert.deepEqual(await inviterToAnswer(db, riley), { inviterId: morgan.coach.id, inviterName: 'Morgan Shaw' }, 'the card asks them, naming Morgan');

    // A field made up by hand, and one of the wrong shape.
    for (const [name, value] of [['Casey Reed', `v1.${'0'.repeat(16)}`], ['Devon Hale', 'v1'], ['Emery Vance', 'long']]) {
      const opened = await openProfileForm(s, holding(dana.code), name);
      assert.equal((await opened.send({ invite_notice: value })).status, 303);
      const id = await coachNamed(db, name);
      assert.deepEqual(await toldRow(db, id), { ...row, inviter_id: dana.coach.id }, value);
      assert.equal(await welcomeOf(db, id), null, value);
    }
    // The field the form carried, sent back as it was, is the one that counts.
    const opened = await openProfileForm(s, holding(dana.code), 'Finley Brooks');
    assert.equal((await opened.send()).status, 303);
    assert.deepEqual(await toldRow(db, await coachNamed(db, 'Finley Brooks')), { ...row, inviter_id: dana.coach.id, notice_version: 'v2', told: true });
    assert.equal(await countCounted(db, dana.coach.id), 1);
    assert.equal(await countCounted(db, morgan.coach.id), 0);
    await forgetCodeCounts(db);

    // A person who was shown the long notice cannot send the short one in
    // its place, to hold the $10 and never count for Dana: a field worked
    // out from the code says nothing was shown.
    const gray = await openProfileForm(s, holding(dana.code), 'Gray Nolan');
    assert.deepEqual(noticeFieldOn(gray.page), { invite_notice: noticeField('long', dana.code) });
    assert.equal((await gray.send({ invite_notice: fromCodeAlone('v1-nofee', dana.code) })).status, 303);
    const grayId = await coachNamed(db, 'Gray Nolan');
    assert.deepEqual(await toldRow(db, grayId), { ...row, inviter_id: dana.coach.id }, 'nothing shown, so nothing told');
    assert.equal(await welcomeOf(db, grayId), null, 'and no welcome before the card is answered');
    assert.deepEqual(await inviterToAnswer(db, grayId), { inviterId: dana.coach.id, inviterName: 'Dana Lopez' });

    // A form drawn while an invite changed no fee showed no notice and
    // carries no field. Sent once an invite can lower a fee, with a field
    // worked out from the code, it still showed no notice.
    let drawn!: SignUpForm;
    await withEnv(ON, async () => {
      drawn = await openProfileForm(s, holding(dana.code), 'Harper Quinn');
    });
    assert.equal(visible(noticeOn(drawn.page) ?? ''), 'Dana Lopez invited you to Coachatron. Sign up without this invite');
    assert.deepEqual(noticeFieldOn(drawn.page), {});
    assert.equal((await drawn.send({ invite_notice: fromCodeAlone('v2', dana.code) })).status, 303);
    const harper = await coachNamed(db, 'Harper Quinn');
    assert.deepEqual(await toldRow(db, harper), { ...row, inviter_id: dana.coach.id }, 'not recorded as told what no form told them');
    assert.equal(await welcomeOf(db, harper), null);
    assert.deepEqual(await inviterToAnswer(db, harper), { inviterId: dana.coach.id, inviterName: 'Dana Lopez' }, 'the card asks them');
    assert.equal(await countCounted(db, dana.coach.id), 1);
  });
});

test('the fields that say what a form showed are signed with a key from SESSION_SECRET when it is long enough, and never with a short one', async () => {
  const code = 'Ab0_-'.repeat(4) + 'Zz';
  const label = 'coachatron invite shown-field v1';
  const signed = (secret: string, what: string) => createHmac('sha256', createHmac('sha256', secret).update(label).digest()).update(what).digest('hex').slice(0, 16);
  const long = 'a session secret of more than thirty-two characters';
  await withEnv({ SESSION_SECRET: long }, async () => {
    const notice = noticeField('long', code);
    const rules = rulesField(7);
    assert.equal(noticeShown(notice, code), 'long');
    assert.equal(fiveRulesShown(rules, 7), true);
    // Worked out from the secret and nothing of the process, so a form
    // drawn before a deploy is still read after it.
    assert.equal(notice, `v2.${signed(long, `notice:v2:${code}`)}`);
    assert.equal(noticeField('short', code), `v1-nofee.${signed(long, `notice:v1-nofee:${code}`)}`);
    assert.equal(rules, `v1.${signed(long, 'rules:v1:7')}`);
    for (const secret of [`${long}-changed`, undefined, 'short']) {
      await withEnv({ SESSION_SECRET: secret }, async () => {
        assert.equal(noticeShown(notice, code), null, String(secret));
        assert.equal(fiveRulesShown(rules, 7), false, String(secret));
      });
    }
  });
  // A short secret is not used: a key of the process's own signs, whatever
  // the short secret says, and no value a person could know.
  await withEnv({ SESSION_SECRET: 'short' }, async () => {
    const notice = noticeField('short', code);
    const rules = rulesField(7);
    for (const secret of ['other', undefined, 'dev-only-not-a-secret']) {
      await withEnv({ SESSION_SECRET: secret }, async () => {
        assert.equal(noticeShown(notice, code), 'short', String(secret));
        assert.equal(fiveRulesShown(rules, 7), true, String(secret));
      });
    }
    for (const secret of ['short', 'dev-only-not-a-secret', '']) {
      assert.notEqual(notice, `v1-nofee.${signed(secret, `notice:v1-nofee:${code}`)}`, JSON.stringify(secret));
      assert.notEqual(rules, `v1.${signed(secret, 'rules:v1:7')}`, JSON.stringify(secret));
    }
  });

  // The rules field is made for one coach, and only the server can make it.
  assert.match(rulesField(7), /^v1\.[0-9a-f]{16}$/);
  assert.equal(fiveRulesShown(rulesField(7), 7), true);
  assert.equal(fiveRulesShown(rulesField(7), 8), false, "another coach's field");
  assert.notEqual(rulesField(7), rulesField(8));
  for (const odd of [undefined, null, '', 'v1', 'v1.', `v1.${'0'.repeat(16)}`, fromCodeAlone('v1', '7'), `links-1.${rulesField(7).split('.')[1]}`, rulesField(7).toUpperCase(), [rulesField(7)], 7, true, {}]) {
    assert.equal(fiveRulesShown(odd, 7), false, JSON.stringify(odd));
  }
  // The two fields never stand in for each other, though both versions read "v1".
  assert.equal(noticeShown(rulesField(7), code), null);
  assert.equal(fiveRulesShown(noticeField('long', code), 7), false);
  assert.notEqual(noticeField('long', '7'), rulesField(7));
});

test('the 26th invited coach never counts, also when a place frees later, and still gets the welcome', async () => {
  await scene(CREDIT, async (s) => {
    const { db } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const told = await joinTold(db, dana.coach.id, INVITE_COUNTED_MAX);
    assert.equal(await countCounted(db, dana.coach.id), 25);
    const neverCounts = { inviter_id: dana.coach.id, level: 1, notice_version: 'v1-nofee', told: false, ended: false };

    // The 26th reads the short notice on the form and signs up.
    const opened = await openProfileForm(s, holding(dana.code), 'Riley Park');
    assert.equal(visible(noticeOn(opened.page) ?? ''), `${shortNotice('Dana Lopez')} Sign up without this invite`);
    assert.deepEqual(noticeFieldOn(opened.page), { invite_notice: noticeField('short', dana.code) });
    assert.equal((await opened.send()).status, 303);
    const riley = await coachNamed(db, 'Riley Park');
    assert.deepEqual(await toldRow(db, riley), neverCounts);
    assert.deepEqual(await welcomeOf(db, riley), THE_WELCOME);
    assert.equal(await usable(db, riley), 1000);

    // Two more, whose clients pay them: nothing for Dana from either.
    const casey = await invitedBy(s, dana, 'Casey Reed', { shown: 'short' });
    const devon = await invitedBy(s, dana, 'Devon Hale', { shown: 'long' });
    assert.deepEqual(await toldRow(db, casey.coach.id), neverCounts);
    assert.deepEqual(await toldRow(db, devon.coach.id), neverCounts, 'the long notice, read when 25 already counted');
    await pay(s, casey, 'ns_pay_26th');
    await pay(s, devon, 'ns_pay_27th');
    assert.deepEqual(await given(db), []);
    assert.equal(await countCounted(db, dana.coach.id), 25);

    // A form drawn now says nothing about Dana's fee.
    const drawn = await openProfileForm(s, holding(dana.code), 'Finley Brooks');
    assert.deepEqual(noticeFieldOn(drawn.page), { invite_notice: noticeField('short', dana.code) });

    // A place frees. They still do not count: they were never told while
    // one was free.
    await db.query('update coach_inviter set ended_at = now() where coach_id = $1', [told[0].id]);
    assert.equal(await countCounted(db, dana.coach.id), 24);
    await pay(s, casey, 'ns_pay_26th_later');
    assert.deepEqual(await given(db), []);
    assert.deepEqual(await toldRow(db, casey.coach.id), neverCounts);
    // Nor does the reader of the form drawn before, sent now that a place
    // is free: the short notice told them nothing about Dana's fee.
    assert.equal((await drawn.send()).status, 303);
    assert.deepEqual(await toldRow(db, await coachNamed(db, 'Finley Brooks')), neverCounts);
    const gray = await invitedBy(s, dana, 'Gray Nolan', { shown: 'short' });
    assert.deepEqual(await toldRow(db, gray.coach.id), neverCounts);
    assert.equal(await countCounted(db, dana.coach.id), 24, 'the place is still free');
    // The next coach to read the long notice takes the place.
    const emery = await invitedBy(s, dana, 'Emery Vance');
    assert.deepEqual(await toldRow(db, emery.coach.id), { ...neverCounts, notice_version: 'v2', told: true });
    assert.equal(await countCounted(db, dana.coach.id), 25);
    await pay(s, emery, 'ns_pay_counts');
    assert.deepEqual(await given(db), [[dana.coach.id, emery.coach.id, 'ns_pay_counts', 300, 75]]);
  });
});

test('the welcome is given once, can be used at once, and lowers a live checkout in production', async () => {
  await scene(CREDIT_IN_PRODUCTION, async (s) => {
    const { db, relay } = s;
    relay.sellerMode = 'live';
    const dana = await inviting(s, 'Dana Lopez', { live: true });
    const riley = await invitedBy(s, dana, 'Riley Park', { live: true, priceCents: 3500, keepWelcome: true });
    assert.deepEqual(await welcomeOf(db, riley.coach.id), THE_WELCOME);
    assert.equal(await usable(db, riley.coach.id), 1000, 'at once, and in production too: it came from no payment');
    assert.equal(await usable(db, dana.coach.id), 0, 'the inviting coach gets nothing for a sign-up alone');
    assert.deepEqual(await given(db), []);

    // Once: told again under the lock, asked again by the card, and at the table.
    await inTransaction(db, (tx) => tellAtSignUp(tx, riley.coach.id, dana.coach.id, 'long', new Date()));
    await answerInviteNotice(db, riley.coach.id, 'ok', new Date());
    assert.equal((await creditRows(db, 'welcome')).length, 1);
    await assert.rejects(
      db.query("insert into fee_credit (coach_id, source, amount_cents, usable_at) values ($1, 'welcome', 1000, now())", [riley.coach.id]),
      /fee_credit_one_welcome/,
    );

    // A parent pays them $35.00 while a rate reading is on file: the fee
    // goes down to the 1 cent that always stays, in live mode.
    await rateReading(db);
    const paid = await pay(s, riley, 'ns_pay_welcome', { mode: 'live' });
    assert.deepEqual([paid.status, paid.hosted], [200, true]);
    assert.equal((await bookingByKey(db, paid.key)).status, 'booked');
    const charge = relay.charges[0];
    assert.deepEqual([charge.modeHeader, charge.mode, charge.feeBps, charge.feeCents], ['live', 'live', 3, 1]);
    const row = (await feeCheckouts(db)).find((r) => r.coach_id === riley.coach.id);
    assert.deepEqual([row?.live, row?.use_cents, row?.status, row?.payment_ref], [true, 174, 'spent', 'ns_pay_welcome']);
    assert.equal(await usable(db, riley.coach.id), 826, 'what is left lowers the next payments');
    const fee = await paymentFee(db, 'ns_pay_welcome');
    assert.deepEqual([fee?.fee_cents, fee?.fee_source, fee?.live], [1, 'checkout', true]);
    assert.deepEqual(await given(db), [], 'a fee of 1 cent gives the inviting coach nothing');
  });
});

test('the card on Payments: only for a coach who joined before fees could change, only once they can, answered once, and by nobody else', async () => {
  await scene(CREDIT, async (s) => {
    const { db, base } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const morgan = await payable(s, 'Morgan Shaw');
    const joinedBefore: Record<string, SeededSession> = {};
    await withEnv(ON, async () => {
      for (const name of ['Riley Park', 'Casey Reed', 'Devon Hale', 'Avery Stone']) joinedBefore[name] = await invitedBy(s, dana, name);
    });
    const riley = joinedBefore['Riley Park'];
    const casey = joinedBefore['Casey Reed'];
    const devon = joinedBefore['Devon Hale'];
    const avery = joinedBefore['Avery Stone'];
    const cookieOf = (seed: SeededSession) => coachCookie(db, seed.coach.id);
    const rileyCookie = await cookieOf(riley);
    const answer = (cookie: string, fields: Record<string, string>) => postForm(base, '/app/payments/invite-notice', cookie, fields);
    const notAsked = { inviter_id: dana.coach.id, level: 1, notice_version: null, told: false, ended: false };

    // While an invite changes no fee: no card, and its address changes nothing.
    await withEnv(ON, async () => {
      assert.equal(cardOn(await getPage(base, '/app/payments', rileyCookie)), null);
      for (const value of ['ok', 'no']) {
        const res = await answer(rileyCookie, { answer: value });
        assert.deepEqual([res.status, res.headers.get('location')], [303, '/app/payments'], value);
      }
      assert.deepEqual(await toldRow(db, riley.coach.id), notAsked);
    });
    // With the switch unset the address is not found.
    await withEnv(UNSET, async () => {
      assert.equal((await answer(rileyCookie, { answer: 'ok' })).status, 404);
      assert.equal(cardOn(await getPage(base, '/app/payments', rileyCookie)), null);
    });
    assert.deepEqual(await toldRow(db, riley.coach.id), notAsked);
    assert.deepEqual(await creditRows(db, 'welcome'), []);

    // Now an invite can lower a fee: the card, above "This week".
    const page = await getPage(base, '/app/payments', rileyCookie);
    const card = cardOn(page);
    assert.ok(card, 'the card is on Payments');
    assert.equal(visible(card), `${cardWords('Dana Lopez')} OK No thanks`);
    assert.match(card, /<form method="post" action="\/app\/payments\/invite-notice">/);
    assert.match(card, /<button type="submit" name="answer" value="ok">OK<\/button>\s*<button type="submit" name="answer" value="no" class="ghost">No thanks<\/button>/);
    assert.ok(page.indexOf('<h1>Payments</h1>') < page.indexOf(card) && page.indexOf(card) < page.indexOf('<h2>This week'), 'above "This week"');
    assert.equal(page.match(/id="invite-ask"/g)?.length, 1, 'one card');
    // Nobody else sees one: not the inviting coach, not a coach nobody
    // invited, not a coach who was told at sign-up.
    const told = await invitedBy(s, dana, 'Emery Vance');
    for (const seed of [dana, morgan, told]) assert.equal(cardOn(await getPage(base, '/app/payments', await cookieOf(seed))), null, seed.coach.name);

    // Only the coach it asks can answer it, and only with one of its two buttons.
    for (const other of [dana, morgan, told]) {
      for (const value of ['ok', 'no']) {
        assert.equal((await answer(await cookieOf(other), { answer: value })).status, 303);
        // The form names no coach, and one named by hand is not read.
        const named = String(riley.coach.id);
        assert.equal((await answer(await cookieOf(other), { answer: value, coach: named, coach_id: named, coachId: named, id: named })).status, 303);
      }
    }
    const signedOut = await answer('', { answer: 'ok' });
    assert.deepEqual([signedOut.status, signedOut.headers.get('location')], [303, '/signin'], 'signed out: sent to sign in');
    const notAnAnswer: Array<Record<string, string>> = [{}, { answer: '' }, { answer: 'yes' }, { answer: 'OK' }, { reply: 'ok' }];
    for (const fields of notAnAnswer) {
      assert.equal((await answer(rileyCookie, fields)).status, 303, JSON.stringify(fields));
    }
    for (const seed of [riley, casey, devon, avery]) assert.deepEqual(await toldRow(db, seed.coach.id), notAsked, seed.coach.name);
    assert.equal((await creditRows(db, 'welcome')).length, 1, "only the welcome of the coach who was told at sign-up");

    // OK: told now, with the welcome. Sent again, and then the other
    // button, it changes nothing more.
    const ok = await answer(rileyCookie, { answer: 'ok' });
    assert.deepEqual([ok.status, ok.headers.get('location')], [303, '/app/payments']);
    const toldNow = { ...notAsked, notice_version: 'v2', told: true };
    assert.deepEqual(await toldRow(db, riley.coach.id), toldNow);
    assert.deepEqual(await welcomeOf(db, riley.coach.id), THE_WELCOME);
    assert.equal(cardOn(await getPage(base, '/app/payments', rileyCookie)), null, 'the card is gone');
    await answer(rileyCookie, { answer: 'ok' });
    await answer(rileyCookie, { answer: 'no' });
    assert.deepEqual(await toldRow(db, riley.coach.id), toldNow);
    assert.equal(await usable(db, riley.coach.id), 1000, 'one welcome, however often it is sent');

    // No thanks: ended, no welcome, and the card is gone for good.
    const caseyCookie = await cookieOf(casey);
    await answer(caseyCookie, { answer: 'no' });
    const saidNo = { ...notAsked, ended: true };
    assert.deepEqual(await toldRow(db, casey.coach.id), saidNo);
    assert.equal(cardOn(await getPage(base, '/app/payments', caseyCookie)), null);
    await answer(caseyCookie, { answer: 'ok' });
    assert.deepEqual(await toldRow(db, casey.coach.id), saidNo);
    assert.equal(await welcomeOf(db, casey.coach.id), null);

    // Both buttons at once: one of the two, and at most one welcome.
    const devonCookie = await cookieOf(devon);
    await Promise.all([answer(devonCookie, { answer: 'ok' }), answer(devonCookie, { answer: 'no' }), answer(devonCookie, { answer: 'ok' })]);
    const after = await toldRow(db, devon.coach.id);
    assert.ok(after);
    assert.notEqual(after.told, after.ended, 'told or ended, never both and never neither');
    assert.equal((await welcomeOf(db, devon.coach.id)) !== null, after.told, 'the welcome only with OK');
    assert.equal((await creditRows(db, 'welcome')).filter((r) => r.coach_id === devon.coach.id).length, after.told ? 1 : 0);

    // OK when 25 coaches already count for Dana: told only about their own
    // fee, never counted, and the welcome all the same.
    await joinTold(db, dana.coach.id, INVITE_COUNTED_MAX);
    assert.ok((await countCounted(db, dana.coach.id)) >= INVITE_COUNTED_MAX);
    const averyCookie = await cookieOf(avery);
    assert.equal(visible(cardOn(await getPage(base, '/app/payments', averyCookie)) ?? ''), `${cardWords('Dana Lopez')} OK No thanks`);
    const counted = await countCounted(db, dana.coach.id);
    await answer(averyCookie, { answer: 'ok' });
    assert.deepEqual(await toldRow(db, avery.coach.id), { ...notAsked, notice_version: 'v1-nofee' });
    assert.deepEqual(await welcomeOf(db, avery.coach.id), THE_WELCOME);
    assert.equal(await countCounted(db, dana.coach.id), counted, 'one more does not count');
    assert.equal(cardOn(await getPage(base, '/app/payments', averyCookie)), null);
  });
});

test('the times kept are when it happened: when a coach was told, when they said no, and when their welcome was given', async () => {
  await scene(CREDIT, async (s) => {
    const { db, base } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const at = (day: number) => new Date(Date.UTC(2026, 10, day, 12, 34, 56, 789));
    const iso = (value: string | Date | null | undefined) => (value === null || value === undefined ? null : new Date(value).toISOString());
    const times = async (coachId: number) => {
      const row = (await db.query<{ notice_at: string | Date | null; ended_at: string | Date | null }>('select notice_at, ended_at from coach_inviter where coach_id = $1', [coachId])).rows[0];
      const welcome = (await creditRows(db, 'welcome')).find((r) => r.coach_id === coachId);
      return { told: iso(row.notice_at), ended: iso(row.ended_at), welcomeFrom: iso(welcome?.usable_at), welcomeWritten: iso(welcome?.created_at) };
    };
    let n = 0;
    const signUp = (shown: NoticeShown | null, when: Date) => {
      n += 1;
      return createCoach(db, { phone: null, email: `timed${n}@example.com`, name: `Timed Coach ${n}`, tz: TZ, invite: { inviterId: dana.coach.id, shown } }, when);
    };

    // Told at sign-up, while a place is free: told then, and the welcome
    // is written and can be used from that moment.
    const riley = await signUp('long', at(3));
    assert.deepEqual(await times(riley.id), { told: at(3).toISOString(), ended: null, welcomeFrom: at(3).toISOString(), welcomeWritten: at(3).toISOString() });
    assert.equal(await usable(db, riley.id, new Date(at(3).getTime() - 1)), 0);
    assert.equal(await usable(db, riley.id, at(3)), 1000, 'usable at once');
    // Shown the short notice: no time told, since they were not told about
    // the inviting coach's fee, and the welcome from when they signed up.
    const casey = await signUp('short', at(4));
    assert.deepEqual(await times(casey.id), { told: null, ended: null, welcomeFrom: at(4).toISOString(), welcomeWritten: at(4).toISOString() });

    // Joined before, and answered the card later.
    let devon!: CoachRow;
    let emery!: CoachRow;
    let finley!: CoachRow;
    await withEnv(ON, async () => {
      devon = await signUp(null, at(5));
      emery = await signUp(null, at(5));
      finley = await signUp(null, at(5));
    });
    const unanswered = { told: null, ended: null, welcomeFrom: null, welcomeWritten: null };
    assert.deepEqual(await times(devon.id), unanswered);
    await answerInviteNotice(db, devon.id, 'ok', at(6));
    assert.deepEqual(await times(devon.id), { told: at(6).toISOString(), ended: null, welcomeFrom: at(6).toISOString(), welcomeWritten: at(6).toISOString() });
    await answerInviteNotice(db, emery.id, 'no', at(7));
    assert.deepEqual(await times(emery.id), { ...unanswered, ended: at(7).toISOString() });
    // Answered again, neither time moves.
    await answerInviteNotice(db, devon.id, 'ok', at(8));
    await answerInviteNotice(db, devon.id, 'no', at(8));
    await answerInviteNotice(db, emery.id, 'no', at(8));
    await answerInviteNotice(db, emery.id, 'ok', at(8));
    assert.equal((await times(devon.id)).told, at(6).toISOString());
    assert.deepEqual(await times(emery.id), { ...unanswered, ended: at(7).toISOString() });

    // From the screens the time is now: the card's button, and a sign-up form.
    const within = (value: string | null, from: number) => value !== null && new Date(value).getTime() >= from - 1000 && new Date(value).getTime() <= Date.now() + 1000;
    let from = Date.now();
    await postForm(base, '/app/payments/invite-notice', await coachCookie(db, finley.id), { answer: 'ok' });
    const answered = await times(finley.id);
    assert.ok(within(answered.told, from) && within(answered.welcomeFrom, from) && within(answered.welcomeWritten, from), JSON.stringify(answered));
    from = Date.now();
    const opened = await openProfileForm(s, holding(dana.code), 'Gray Nolan');
    assert.equal((await opened.send()).status, 303);
    const signedUp = await times(await coachNamed(db, 'Gray Nolan'));
    assert.ok(within(signedUp.told, from) && within(signedUp.welcomeFrom, from) && within(signedUp.welcomeWritten, from), JSON.stringify(signedUp));
    assert.equal(signedUp.ended, null);
  });
});

// ---- The block on Payments ----

test('the block once an invite can lower a fee: how it lowers it, five rules, and the names of the coaches who joined in two lists', async () => {
  await scene(CREDIT, async (s) => {
    const { db, base } = s;
    const dana = await payable(s, 'Dana Lopez');
    const cookie = await coachCookie(db, dana.coach.id);

    // Before a link: the paragraph in place of "does not change your fee",
    // and five rules above the button.
    const before = await blockOn(base, cookie);
    assert.match(before, /^<details id="invite" class="invite-coach">/, 'closed while it holds no link');
    assert.equal(visible(before), TITLE + INTRO_OPEN + LOWER_FEE + FIVE_RULES + 'Get your invite link');
    assert.equal((before.match(/<li>/g) ?? []).length, 5, 'five rules');
    assert.match(before, /<li>Invite only coaches you know\.<\/li><li>Tell them your fee goes down if they join\.<\/li><li>One account per coach\.<\/li>/, 'the new one is second');
    assert.ok(before.indexOf('Do not say what anyone will make or save.') < before.indexOf('Get your invite link'), 'the rules are above the button');
    assert.doesNotMatch(before, /does not change your fee/);
    // The form says it listed the five rules, in a field made for this coach.
    assert.deepEqual(fieldsWith(before, 'get'), { rules: rulesField(dana.coach.id) });
    assert.ok(
      before.includes(`<form method="post" action="/app/payments/invite"><input type="hidden" name="rules" value="${rulesField(dana.coach.id)}" />`),
      'inside the form with the button',
    );

    // "Get your invite link" records the five rules, and when.
    const pressed = Date.now();
    await press(base, cookie, 'get');
    const link = await db.query<{ code: string; rules_version: string; rules_at: string }>('select code, rules_version, rules_at from coach_invite where coach_id = $1', [dana.coach.id]);
    assert.equal(link.rows[0].rules_version, 'v1');
    const acceptedAt = new Date(link.rows[0].rules_at).getTime();
    assert.ok(acceptedAt >= pressed - 1000 && acceptedAt <= Date.now() + 1000, 'accepted when the button was pressed');
    const code = link.rows[0].code;
    const withLink = await blockOn(base, cookie);
    assert.match(withLink, /^<details id="invite" class="invite-coach" open>/);
    assert.equal(visible(withLink), TITLE + INTRO_OPEN + LOWER_FEE + HELD + 'Get a new link Turn off');
    assert.ok(withLink.includes(`<input id="invite-link" type="text" readonly value="https://coachatron.com/i/${code}" onfocus="this.select()" />`));
    assert.doesNotMatch(withLink, /name="rules"/, 'no rules are listed with the link, so no form says it listed them');

    // Coaches join: one before an invite could lower a fee, then one who is
    // told at sign-up, one who signs up when the form says nothing about
    // Dana's fee, and one who joined before and says No thanks.
    let riley!: SeededSession;
    let finley!: SeededSession;
    await withEnv(ON, async () => {
      riley = await invitedBy(s, dana, 'Riley Park');
      finley = await invitedBy(s, dana, 'Finley Brooks');
    });
    await invitedBy(s, dana, 'Casey Reed');
    await invitedBy(s, dana, 'Emery Vance', { shown: 'short' });
    await answerInviteNotice(db, finley.coach.id, 'no', new Date());
    const names = await blockOn(base, cookie);
    assert.match(names, /<p>Joined with your link: Finley Brooks, Casey Reed, Emery Vance\.<\/p>\s*<p>Joined before fees could change: Riley Park\.<\/p>/);
    assert.equal(
      visible(names),
      TITLE + INTRO_OPEN + LOWER_FEE + HELD + 'Joined with your link: Finley Brooks, Casey Reed, Emery Vance. Joined before fees could change: Riley Park. Get a new link Turn off',
      'who counts is not said: a coach who said no, and one who never counts, are listed with the rest',
    );
    assert.deepEqual(await listJoined(db, dana.coach.id), [
      { name: 'Riley Park', notToldYet: true },
      { name: 'Finley Brooks', notToldYet: false },
      { name: 'Casey Reed', notToldYet: false },
      { name: 'Emery Vance', notToldYet: false },
    ]);
    // Once Riley answers the card, there is one list.
    await answerInviteNotice(db, riley.coach.id, 'ok', new Date());
    assert.match(await blockOn(base, cookie), /<p>Joined with your link: Riley Park, Finley Brooks, Casey Reed, Emery Vance\.<\/p>/);
    assert.doesNotMatch(await blockOn(base, cookie), /Joined before fees could change/);

    // What the block had before, it still has: the cards that ask first,
    // the line for a coach clients cannot pay, and the words for a link
    // that can let in no more. For a coach who has accepted the five rules
    // the cards list none, and their forms carry nothing.
    const askNew = await blockOn(base, cookie, '?invite=new');
    assert.equal(
      visible(askNew),
      TITLE + 'Get a new link? The link you have now stops working at once. A coach who has it and has not signed up yet will need the new one. Get a new link Keep this link',
    );
    assert.deepEqual(fieldsWith(askNew, 'new'), {});
    const askOff = await blockOn(base, cookie, '?invite=off');
    assert.match(askOff, /<p><strong>Turn off your invite link\?<\/strong><\/p>/);
    assert.deepEqual(fieldsWith(askOff, 'off'), {});
    assert.doesNotMatch(askNew + askOff, /<li>|name="rules"/);
    const never = await seedCoachWithSession(db, { paymentsReady: false, name: 'Never Connected' });
    assert.equal(visible(await blockOn(base, await coachCookie(db, never.coach.id))), 'Invite a coach to Coachatron You can invite a coach once clients can pay you here.');
    await withEnv({ COACH_INVITES: 'tester@example.com', COACH_INVITE_LIMIT: '0' }, async () => {
      const full = visible(await blockOn(base, cookie));
      assert.ok(full.startsWith(TITLE + 'Coachatron is invite-only for now. ' + LOWER_FEE), full);
      assert.match(full, /Your link has let in as many coaches as it can for now\. Get a new link Turn off$/);
    });
    await withEnv({ COACH_INVITES: 'tester@example.com' }, async () => {
      assert.ok(visible(await blockOn(base, cookie)).startsWith(TITLE + 'Coachatron is invite-only for now. Your link lets a coach you know sign up. ' + LOWER_FEE));
    });
    // A new link: the old address stops, and the five rules Dana accepted
    // stay on the row with the time they were accepted.
    await press(base, cookie, 'new');
    const replaced = await blockOn(base, cookie, '?invite=replaced');
    assert.match(replaced, /<p>This is your new link\. The one before no longer works\.<\/p>/);
    assert.notEqual(await getInviteCode(db, dana.coach.id), code);
    assert.deepEqual(await rulesOn(db, dana.coach.id), ['v1', new Date(acceptedAt).toISOString()]);
    // Turned off: the rules and the button again.
    await press(base, cookie, 'off');
    assert.equal(
      visible(await blockOn(base, cookie, '?invite=turned-off')),
      TITLE + INTRO_OPEN + LOWER_FEE + FIVE_RULES + 'Get your invite link Joined with your link: Riley Park, Finley Brooks, Casey Reed, Emery Vance.',
    );
  });
});

test('once an invite can lower a fee, a name is cleaned wherever one coach reads another: in both notices, on the card and in both lists of names', async () => {
  await scene(CREDIT, async (s) => {
    const { db, base } = s;
    // Names that carry a phone number and a web or email address.
    const dana = await inviting(s, 'Dana 512-555-0142 Lopez www.example.com');
    const danaCookie = await coachCookie(db, dana.coach.id);
    let riley!: SeededSession;
    await withEnv(ON, async () => {
      riley = await invitedBy(s, dana, 'Riley 512 555 0143 Park riley@example.com');
    });
    await invitedBy(s, dana, 'Casey Reed https://example.com/casey +1 (512) 555-0144');
    const carried = /512|555|014\d|example|www|https|riley@/i;

    // The card says the inviting coach's name three times, cleaned each time.
    const card = cardOn(await getPage(base, '/app/payments', await coachCookie(db, riley.coach.id)));
    assert.ok(card);
    assert.equal(visible(card), `${cardWords('Dana Lopez')} OK No thanks`);
    assert.equal(card.match(/Dana Lopez/g)?.length, 3);
    assert.doesNotMatch(card, carried);

    // Both lists of names in the block.
    const block = await blockOn(base, danaCookie);
    assert.match(block, /<p>Joined with your link: Casey Reed\.<\/p>\s*<p>Joined before fees could change: Riley Park\.<\/p>/);
    // What a person reads in the block: the link's own address is in a box, not in the words.
    assert.doesNotMatch(visible(block), carried);
    // And once the coach who joined before has answered, the one list.
    await answerInviteNotice(db, riley.coach.id, 'ok', new Date());
    const one = await blockOn(base, danaCookie);
    assert.match(one, /<p>Joined with your link: Riley Park, Casey Reed\.<\/p>/);
    assert.doesNotMatch(visible(one), carried);

    // The long notice says it four times, on sign-in and on a form that
    // makes the account.
    const invited = holding(dana.code);
    for (const page of [await pageAt(base, '/signin', invited), (await openProfileForm(s, invited, 'Emery Vance')).page]) {
      const notice = noticeOn(page);
      assert.ok(notice);
      assert.equal(visible(notice), `${longNotice('Dana Lopez')} Sign up without this invite`);
      assert.equal(notice.match(/Dana Lopez/g)?.length, 4);
      assert.doesNotMatch(notice, carried);
    }
    // The short notice says it once.
    await joinTold(db, dana.coach.id, INVITE_COUNTED_MAX);
    const short = noticeOn(await pageAt(base, '/signin', invited));
    assert.ok(short);
    assert.equal(visible(short), `${shortNotice('Dana Lopez')} Sign up without this invite`);
    assert.doesNotMatch(short, carried);
  });
});

test('a coach whose link was made under the four rules reads the five before the link shows again', async () => {
  await scene(CREDIT, async (s) => {
    const { db, base, relay } = s;
    const dana = await payable(s, 'Dana Lopez');
    const cookie = await coachCookie(db, dana.coach.id);
    let code = '';
    await withEnv(ON, async () => {
      await postForm(base, '/app/payments/invite', cookie, { action: 'get' });
      code = (await getInviteCode(db, dana.coach.id)) ?? '';
      // While an invite changes no fee the link shows as it always did.
      assert.equal(visible(await blockOn(base, cookie)), TITLE + INTRO_OPEN + SAME_FEE + HELD + 'Get a new link Turn off');
      // And "Show my invite link" is not a button there: its address changes nothing.
      await postForm(base, '/app/payments/invite', cookie, { action: 'rules' });
    });
    assert.ok(code);
    const row = async () => (await db.query<{ code: string | null; rules_version: string; rules_at: string }>('select code, rules_version, rules_at from coach_invite where coach_id = $1', [dana.coach.id])).rows[0];
    const under = await row();
    assert.deepEqual([under.code, under.rules_version], [code, 'links-1']);
    await invitedBy(s, dana, 'Riley Park');

    // Now an invite can lower a fee: the paragraph, the five rules and one
    // button. No link box and nothing to copy until they have read them.
    const unread = await blockOn(base, cookie);
    assert.match(unread, /^<details id="invite" class="invite-coach" open>/, 'open: they hold a link');
    assert.equal(visible(unread), TITLE + INTRO_OPEN + LOWER_FEE + FIVE_RULES + 'Show my invite link Joined with your link: Riley Park. Get a new link Turn off');
    assert.match(
      unread,
      /<form method="post" action="\/app\/payments\/invite"><input type="hidden" name="rules" value="v1\.[0-9a-f]{16}" \/>\s*<button type="submit" name="action" value="rules" class="ghost">Show my invite link<\/button>/,
    );
    assert.deepEqual(fieldsWith(unread, 'rules'), { rules: rulesField(dana.coach.id) }, 'the form says it listed the five rules, for this coach');
    assert.doesNotMatch(unread, /invite-link|Copy invite link|Send it yourself|\/i\//);
    assert.ok(!unread.includes(code), 'the link is not in the page');
    // The link itself keeps working for the people it was sent to.
    assert.equal((await fetch(`${base}/i/${code}`, { redirect: 'manual' })).status, 303);
    // Turn off and Get a new link still ask first. A new link would be
    // theirs to send at once, so its card lists the five rules above the
    // button, and its form says so. Turning off lists none.
    const askOff = await blockOn(base, cookie, '?invite=off');
    assert.match(askOff, /<button type="submit" name="action" value="off" class="action danger">Turn off<\/button>/);
    assert.deepEqual(fieldsWith(askOff, 'off'), {});
    assert.doesNotMatch(askOff, /<li>/);
    const askNew = await blockOn(base, cookie, '?invite=new');
    assert.equal(
      visible(askNew),
      TITLE + 'Get a new link? The link you have now stops working at once. A coach who has it and has not signed up yet will need the new one. ' + FIVE_RULES + 'Get a new link Keep this link',
    );
    assert.equal((askNew.match(/<li>/g) ?? []).length, 5);
    assert.ok(askNew.indexOf('Do not say what anyone will make or save.') < askNew.indexOf('name="action" value="new"'), 'the rules are above the button');
    assert.match(askNew, /<form method="post" action="\/app\/payments\/invite"><input type="hidden" name="rules" value="v1\.[0-9a-f]{16}" \/>\s*<div class="btn-row">\s*<button type="submit" name="action" value="new" class="action danger">Get a new link<\/button>/);
    assert.deepEqual(fieldsWith(askNew, 'new'), { rules: rulesField(dana.coach.id) });
    assert.ok(!askNew.includes(code), 'the link is not on the card either');
    // Asking for the button's page, or sending "get" again, accepts nothing:
    // the link they hold is kept, with the rules it was got under.
    await postForm(base, '/app/payments/invite', cookie, { action: 'get' });
    await postForm(base, '/app/payments/invite', cookie, { action: 'get', rules: rulesField(dana.coach.id) });
    assert.deepEqual(await row(), under);

    // A coach clients cannot pay for now reads the same, without "Get a new link".
    const seller = relay.seller('coachatron', dana.coach.handle);
    assert.ok(seller);
    seller.chargesEnabled = false;
    assert.equal(visible(await blockOn(base, cookie)), TITLE + INTRO_OPEN + LOWER_FEE + FIVE_RULES + 'Show my invite link Joined with your link: Riley Park. Turn off');
    seller.chargesEnabled = true;
    await blockOn(base, cookie);

    // "Show my invite link": the five rules are accepted now, and the link is the same.
    const pressed = Date.now();
    const shown = await press(base, cookie, 'rules');
    assert.deepEqual([shown.status, shown.headers.get('location')], [303, '/app/payments?invite=open#invite']);
    const accepted = await row();
    assert.deepEqual([accepted.code, accepted.rules_version], [code, 'v1']);
    assert.ok(new Date(accepted.rules_at).getTime() >= pressed - 1000 && new Date(accepted.rules_at).getTime() > new Date(under.rules_at).getTime() - 1);
    const after = await blockOn(base, cookie, '?invite=open');
    assert.equal(visible(after), TITLE + INTRO_OPEN + LOWER_FEE + HELD + 'Joined with your link: Riley Park. Get a new link Turn off');
    assert.ok(after.includes(`value="https://coachatron.com/i/${code}"`));
    // Sent again it changes nothing: the time is when they first accepted.
    await postForm(base, '/app/payments/invite', cookie, { action: 'rules', rules: rulesField(dana.coach.id) });
    assert.deepEqual(await row(), accepted);
    // And the card for a new link lists no rules for them any more.
    assert.doesNotMatch(await blockOn(base, cookie, '?invite=new'), /<li>|name="rules"/);

    // Getting a new link in place of an old one accepts the five rules as
    // well, from the card that lists them.
    const morgan = await payable(s, 'Morgan Shaw');
    const morganCookie = await coachCookie(db, morgan.coach.id);
    const gotAt = nineDaysAgo();
    await withEnv(ON, async () => {
      assert.ok(await makeInviteLink(db, morgan.coach.id, false, gotAt));
    });
    assert.deepEqual(await rulesOn(db, morgan.coach.id), ['links-1', gotAt.toISOString()]);
    assert.match(await blockOn(base, morganCookie), /Show my invite link/);
    const replaced = await press(base, morganCookie, 'new');
    assert.equal(replaced.headers.get('location'), '/app/payments?invite=replaced#invite');
    const fiveRules = await rulesOn(db, morgan.coach.id);
    assert.equal(fiveRules[0], 'v1');
    assert.ok(new Date(fiveRules[1]!).getTime() >= pressed - 1000, 'accepted when the card was sent');
    const newLink = await blockOn(base, morganCookie, '?invite=replaced');
    assert.match(newLink, /<p>This is your new link\. The one before no longer works\.<\/p>/);
    assert.match(newLink, /Copy invite link/);
  });
});

test('a form of the block records the rules it listed: one drawn under the four rules and sent once an invite can lower a fee records the four, and nothing counts until the five are read', async () => {
  await scene(CREDIT, async (s) => {
    const { db, base } = s;
    const dana = await payable(s, 'Dana Lopez');
    const cookie = await coachCookie(db, dana.coach.id);

    // Dana opens Payments while an invite changes no fee: four rules above
    // the button, in a form that carries nothing else.
    let drawn = '';
    await withEnv(ON, async () => {
      drawn = await blockOn(base, cookie);
    });
    assert.equal(visible(drawn), TITLE + INTRO_OPEN + SAME_FEE + FOUR_RULES + 'Get your invite link');
    const carried = fieldsWith(drawn, 'get');
    assert.deepEqual(carried, {});

    // The switch is set to "credit", and Dana presses the button on the
    // page they had open.
    const pressed = Date.now();
    const sent = await postForm(base, '/app/payments/invite', cookie, { ...carried, action: 'get' });
    assert.deepEqual([sent.status, sent.headers.get('location')], [303, '/app/payments?invite=open#invite']);
    const code = await getInviteCode(db, dana.coach.id);
    assert.ok(code, 'the link is made');
    const [version, acceptedAt] = await rulesOn(db, dana.coach.id);
    assert.equal(version, 'links-1', 'the four rules the form listed, not the five it never showed');
    assert.ok(acceptedAt !== null && new Date(acceptedAt).getTime() >= pressed - 1000);
    // The page they are sent back to lists the five rules to read, and
    // does not show the link yet.
    const back = await blockOn(base, cookie, '?invite=open');
    assert.equal(visible(back), TITLE + INTRO_OPEN + LOWER_FEE + FIVE_RULES + 'Show my invite link Get a new link Turn off');
    assert.ok(!back.includes(code), 'the link is not in the page');

    // A coach Dana invites is told at sign-up, and a parent pays them:
    // nothing for Dana, who has not read the rule that says to tell them.
    const riley = await invitedBy(s, dana, 'Riley Park');
    assert.equal((await toldRow(db, riley.coach.id))?.told, true);
    await pay(s, riley, 'ns_pay_four_rules');
    assert.deepEqual(await given(db), []);
    // After "Show my invite link" the next payment gives.
    await press(base, cookie, 'rules');
    assert.equal((await rulesOn(db, dana.coach.id))[0], 'v1');
    assert.equal(await getInviteCode(db, dana.coach.id), code);
    await pay(s, riley, 'ns_pay_five_rules');
    assert.deepEqual((await given(db)).map((r) => r[2]), ['ns_pay_five_rules']);

    // The same for a "Get a new link?" card left open across the change:
    // it listed no rules, so it records none.
    const morgan = await payable(s, 'Morgan Shaw');
    const morganCookie = await coachCookie(db, morgan.coach.id);
    const gotAt = nineDaysAgo();
    let card = '';
    await withEnv(ON, async () => {
      assert.ok(await makeInviteLink(db, morgan.coach.id, false, gotAt));
      card = await blockOn(base, morganCookie, '?invite=new');
    });
    assert.deepEqual(fieldsWith(card, 'new'), {});
    assert.doesNotMatch(card, /<li>/);
    const before = await getInviteCode(db, morgan.coach.id);
    const replaced = await postForm(base, '/app/payments/invite', morganCookie, { ...fieldsWith(card, 'new'), action: 'new' });
    assert.equal(replaced.headers.get('location'), '/app/payments?invite=replaced#invite');
    const after = await getInviteCode(db, morgan.coach.id);
    assert.ok(after && after !== before, 'the link is replaced');
    assert.deepEqual(await rulesOn(db, morgan.coach.id), ['links-1', gotAt.toISOString()], 'and the rules on it are the four, with the time they were accepted');
    const next = await blockOn(base, morganCookie, '?invite=replaced');
    assert.equal(visible(next), TITLE + INTRO_OPEN + LOWER_FEE + FIVE_RULES + 'Show my invite link Get a new link Turn off');
    assert.ok(!next.includes(after));
    const casey = await invitedBy(s, morgan, 'Casey Reed');
    await pay(s, casey, 'ns_pay_card_left_open');
    assert.deepEqual((await given(db)).map((r) => r[2]), ['ns_pay_five_rules'], 'nothing for Morgan yet');

    // Only the field the block carries for this coach says the five rules
    // were listed: not another coach's, a bare version, or one made up.
    const avery = await payable(s, 'Avery Stone');
    const averyCookie = await coachCookie(db, avery.coach.id);
    for (const rules of [rulesField(dana.coach.id), 'v1', `v1.${'f'.repeat(16)}`, rulesField(avery.coach.id).toUpperCase()]) {
      await postForm(base, '/app/payments/invite', averyCookie, { action: 'get', rules });
      assert.equal((await rulesOn(db, avery.coach.id))[0], 'links-1', rules);
      assert.match(await blockOn(base, averyCookie), /Show my invite link/, rules);
      await turnOffInviteLink(db, avery.coach.id);
    }
    await postForm(base, '/app/payments/invite', averyCookie, { action: 'get', rules: rulesField(avery.coach.id) });
    assert.equal((await rulesOn(db, avery.coach.id))[0], 'v1');
    assert.match(await blockOn(base, averyCookie), /Copy invite link/);
  });
});

test('the rules on a link are recorded with the time they were first accepted, which a new link does not move, and the five a coach accepted are never replaced by the four', async () => {
  const db = await freshDb();
  const read = (coachId: number) => rulesOn(db, coachId);
  const at = (day: number) => new Date(Date.UTC(2026, 10, day, 12));
  const iso = (day: number) => at(day).toISOString();
  const coaches: Record<string, CoachRow> = {};
  await withEnv(UNSET, async () => {
    for (const name of ['Dana Lopez', 'Morgan Shaw', 'Avery Stone']) {
      const coach = await createCoach(db, { phone: null, email: `${name.split(' ')[0].toLowerCase()}@example.com`, name, tz: TZ });
      await db.query('insert into coach_payments (coach_id, charges_enabled, checked_at) values ($1, true, now())', [coach.id]);
      coaches[name] = coach;
    }
  });
  const dana = coaches['Dana Lopez'];
  const morgan = coaches['Morgan Shaw'];
  const avery = coaches['Avery Stone'];

  // Dana accepts the five rules while an invite can lower a fee: the form
  // above the button listed them.
  await withEnv(CREDIT, async () => {
    const first = await makeInviteLink(db, dana.id, true, at(1));
    assert.deepEqual(await read(dana.id), ['v1', iso(1)]);
    assert.equal(await makeInviteLink(db, dana.id, true, at(2)), first, 'asking again keeps the link');
    assert.deepEqual(await read(dana.id), ['v1', iso(1)], 'and what was accepted, and when');
  });
  // The switch goes back to links only. Whatever Dana does with the link,
  // the five rules they accepted stay on the row, with their time.
  await withEnv(ON, async () => {
    assert.ok(await replaceInviteLink(db, dana.id, false, at(3)));
    assert.deepEqual(await read(dana.id), ['v1', iso(1)]);
    await turnOffInviteLink(db, dana.id);
    assert.ok(await makeInviteLink(db, dana.id, false, at(4)));
    assert.deepEqual(await read(dana.id), ['v1', iso(1)]);
    // A form that listed the five, sent after the switch went back.
    await acceptInviteRules(db, dana.id, true, at(5));
    assert.ok(await replaceInviteLink(db, dana.id, true, at(5)));
    assert.deepEqual(await read(dana.id), ['v1', iso(1)]);
  });
  // Back where an invite can lower a fee. The time stays the day Dana first
  // accepted them: through "Show my invite link" sent again, through a new
  // link (its card lists no rules for a coach who has accepted them), and
  // through a link turned off and got again with the rules above the button.
  await withEnv(CREDIT, async () => {
    await acceptInviteRules(db, dana.id, true, at(6));
    assert.deepEqual(await read(dana.id), ['v1', iso(1)], 'nothing to accept: they already have');
    assert.ok(await replaceInviteLink(db, dana.id, false, at(7)));
    assert.deepEqual(await read(dana.id), ['v1', iso(1)], 'a new link is not a new acceptance');
    assert.ok(await replaceInviteLink(db, dana.id, true, at(7)));
    assert.deepEqual(await read(dana.id), ['v1', iso(1)]);
    await turnOffInviteLink(db, dana.id);
    assert.ok(await makeInviteLink(db, dana.id, true, at(8)));
    assert.deepEqual(await read(dana.id), ['v1', iso(1)]);
  });

  // Morgan only ever read the four rules, until a form lists the five.
  await withEnv(ON, async () => {
    assert.ok(await makeInviteLink(db, morgan.id, false, at(1)));
    assert.deepEqual(await read(morgan.id), ['links-1', iso(1)]);
    assert.ok(await replaceInviteLink(db, morgan.id, false, at(2)));
    assert.deepEqual(await read(morgan.id), ['links-1', iso(1)], 'a new link is not a new acceptance');
    await turnOffInviteLink(db, morgan.id);
    assert.deepEqual(await read(morgan.id), ['links-1', iso(1)], 'turning it off accepts nothing');
    assert.ok(await makeInviteLink(db, morgan.id, false, at(3)));
    assert.deepEqual(await read(morgan.id), ['links-1', iso(1)]);
    // No form lists the five while an invite changes no fee, and nothing
    // that says one did records them.
    await acceptInviteRules(db, morgan.id, true, at(4));
    assert.ok(await replaceInviteLink(db, morgan.id, true, at(4)));
    assert.deepEqual(await read(morgan.id), ['links-1', iso(1)], 'no five rules to accept while an invite changes no fee');
  });
  await withEnv(CREDIT, async () => {
    // Forms drawn while an invite changed no fee, sent now that it can:
    // they listed four rules, and four is what stays recorded.
    assert.ok(await replaceInviteLink(db, morgan.id, false, at(5)));
    await acceptInviteRules(db, morgan.id, false, at(5));
    assert.deepEqual(await read(morgan.id), ['links-1', iso(1)]);
    assert.equal((await getInviteLink(db, morgan.id)).rulesAccepted, false);
    // "Show my invite link", on the form that lists the five.
    const code = await getInviteCode(db, morgan.id);
    await acceptInviteRules(db, morgan.id, true, at(6));
    assert.deepEqual(await read(morgan.id), ['v1', iso(6)]);
    assert.equal(await getInviteCode(db, morgan.id), code, 'the same link');
    // With no link there is nothing to show, and nothing is accepted.
    await turnOffInviteLink(db, morgan.id);
    await db.query("update coach_invite set rules_version = 'links-1', rules_at = null where coach_id = $1", [morgan.id]);
    await acceptInviteRules(db, morgan.id, true, at(7));
    assert.deepEqual(await read(morgan.id), ['links-1', null], 'as a row from before the column: no time, and its first day stands in');
    // The four rules again, on a row that has them: still no time of its own.
    assert.ok(await makeInviteLink(db, morgan.id, false, at(8)));
    assert.deepEqual(await read(morgan.id), ['links-1', null]);
    await turnOffInviteLink(db, morgan.id);
    assert.ok(await makeInviteLink(db, morgan.id, true, at(9)));
    assert.deepEqual(await read(morgan.id), ['v1', iso(9)]);
  });

  // Avery has no link. "Get your invite link" on a form drawn under the four
  // rules, sent once an invite can lower a fee, makes the link and records
  // the four. The card for a new link then lists the five, and records them.
  await withEnv(CREDIT, async () => {
    assert.ok(await makeInviteLink(db, avery.id, false, at(10)));
    assert.deepEqual(await read(avery.id), ['links-1', iso(10)]);
    assert.equal((await getInviteLink(db, avery.id)).rulesAccepted, false);
    assert.ok(await replaceInviteLink(db, avery.id, true, at(11)));
    assert.deepEqual(await read(avery.id), ['v1', iso(11)]);
  });
  // With the switch unset there is no block to press anything in, and
  // nothing is accepted.
  await withEnv(UNSET, async () => {
    await db.query("update coach_invite set rules_version = 'links-1' where coach_id = $1", [avery.id]);
    await acceptInviteRules(db, avery.id, true, at(12));
    assert.ok(await replaceInviteLink(db, avery.id, true, at(12)));
    assert.deepEqual(await read(avery.id), ['links-1', iso(11)]);
  });
});

test('"Fee reductions are paused right now." shows while the rate reading does not match, and, while an invite changes no fee, to a coach who holds fee credit', async () => {
  await scene(CREDIT, async (s) => {
    const { db, base } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const cookie = await coachCookie(db, dana.coach.id);
    const now = () => new Date();
    const pausedLine = /<p class="muted">While you both take payments[^<]*<\/p>\s*<p class="muted">Fee reductions are paused right now\.<\/p>/;

    // No reading on file, and then one at the standard rate: not paused.
    assert.equal(await feeReductionsPaused(db, now()), false);
    assert.equal(visible(await blockOn(base, cookie)), TITLE + INTRO_OPEN + LOWER_FEE + HELD + 'Get a new link Turn off');
    await rateReading(db, { ageMs: 2 * DAY_MS });
    assert.equal(await feeReductionsPaused(db, now()), false);
    assert.doesNotMatch(await blockOn(base, cookie), /paused/);

    // The newest reading is not the standard rate: no checkout takes a
    // lower fee, and the block says so, under the paragraph.
    await rateReading(db, { feeCents: 80 });
    assert.equal(await feeReductionsPaused(db, now()), true);
    const paused = await blockOn(base, cookie);
    assert.match(paused, pausedLine);
    assert.equal(visible(paused), TITLE + INTRO_OPEN + LOWER_FEE + PAUSED + HELD + 'Get a new link Turn off');
    // The same once that reading is old enough for a new one to be taken.
    await db.query("update fee_checkout set answered_at = answered_at - interval '25 hours' where fee_cents = 80");
    assert.equal(await feeReductionsPaused(db, now()), true);
    assert.match(await blockOn(base, cookie), pausedLine);
    // Before a link too, where the rules are.
    const morgan = await payable(s, 'Morgan Shaw');
    assert.equal(visible(await blockOn(base, await coachCookie(db, morgan.coach.id))), TITLE + INTRO_OPEN + LOWER_FEE + PAUSED + FIVE_RULES + 'Get your invite link');
    // A reading that agrees again ends it.
    await rateReading(db);
    assert.equal(await feeReductionsPaused(db, now()), false);
    assert.doesNotMatch(await blockOn(base, cookie), /paused/);
    // A reading too old to say anything is no reading: not paused.
    await db.query("update fee_checkout set answered_at = now() - interval '40 days'");
    assert.equal(await feeReductionsPaused(db, now()), false);

    // The switch is set back to links only. A coach who holds fee credit
    // from the time before reads that it is paused, in place of "does not
    // change your fee". A coach who holds none reads what they always did.
    await withEnv(ON, async () => {
      assert.equal(await hasFeeCreditRow(db, dana.coach.id), false);
      assert.equal(visible(await blockOn(base, cookie)), TITLE + INTRO_OPEN + SAME_FEE + HELD + 'Get a new link Turn off');
      await grantFeeCredit(db, dana.coach.id, 60, { source: 'invite', paymentRef: 'ns_pay_from_before', live: false, usableAt: new Date(Date.now() + 5 * DAY_MS) });
      assert.equal(await hasFeeCreditRow(db, dana.coach.id), true, 'any row, usable yet or not');
      const held = await blockOn(base, cookie);
      assert.equal(visible(held), TITLE + INTRO_OPEN + PAUSED + HELD + 'Get a new link Turn off');
      assert.match(held, /<p class="muted">Know a coach who could use Coachatron\? Send them your link\.<\/p>\s*<p class="muted">Fee reductions are paused right now\.<\/p>/);
      assert.doesNotMatch(held, /does not change your fee|While you both take payments/);
      // The four rules still, for a coach with no link.
      await turnOffInviteLink(db, dana.coach.id);
      assert.equal(visible(await blockOn(base, cookie)), TITLE + INTRO_OPEN + PAUSED + FOUR_RULES + 'Get your invite link');
      assert.equal(visible(await blockOn(base, await coachCookie(db, morgan.coach.id))), TITLE + INTRO_OPEN + SAME_FEE + FOUR_RULES + 'Get your invite link');

      // A coach clients cannot pay, with no link: the one line, and the
      // fee credit they hold is not even read.
      const never = await seedCoachWithSession(db, { paymentsReady: false, name: 'Never Connected' });
      await grantFeeCredit(db, never.coach.id, 60);
      const neverCookie = await coachCookie(db, never.coach.id);
      const asked: string[] = [];
      setDb({
        query: (sql, params) => {
          asked.push(sql);
          return db.query(sql, params);
        },
        transaction: (fn) => db.transaction!(fn),
      });
      try {
        assert.equal(visible(await blockOn(base, neverCookie)), 'Invite a coach to Coachatron You can invite a coach once clients can pay you here.');
      } finally {
        setDb(db);
      }
      assert.ok(asked.some((sql) => sql.includes('coach_invite')), 'the link is looked for');
      assert.deepEqual(asked.filter((sql) => /from fee_credit where coach_id = \$1|coach_inviter/.test(sql)), [], 'and nothing more is read for the block');
    });
  });
});

test('while an invite changes no fee, what the monthly cap gave back does not make the block say reductions are paused', async () => {
  await scene(CREDIT, async (s) => {
    const { db, base } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const cookie = await coachCookie(db, dana.coach.id);
    await withEnv({ ...ON, PLATFORM_FEE_CAP_CENTS: '7900' }, async () => {
      await grantFeeCredit(db, dana.coach.id, 120, { source: 'cap' });
      await grantFeeCredit(db, dana.coach.id, 60, { note: 'settled by hand' });
      assert.equal(await hasFeeCreditRow(db, dana.coach.id), false, 'both are used while a cap is set');
      assert.equal(visible(await blockOn(base, cookie)), TITLE + INTRO_OPEN + SAME_FEE + HELD + 'Get a new link Turn off');
      // Credit from an invite still waits for the switch.
      await grantFeeCredit(db, dana.coach.id, 60, { source: 'invite', paymentRef: 'ns_pay_from_before', live: false });
      assert.equal(await hasFeeCreditRow(db, dana.coach.id), true);
      assert.equal(visible(await blockOn(base, cookie)), TITLE + INTRO_OPEN + PAUSED + HELD + 'Get a new link Turn off');
    });
    // With no cap, a person's adjustment waits as well.
    await withEnv({ ...ON, PLATFORM_FEE_CAP_CENTS: undefined }, async () => {
      await db.query("delete from fee_credit where source = 'invite'");
      assert.equal(await hasFeeCreditRow(db, dana.coach.id), true, 'the adjust row');
    });
  });
});

// ---- What the screens claim ----

/** Puts the seeded session at the start of this week in the coach's zone,
 * so "This week" counts what was paid for it. Called once the paying is done. */
async function intoThisWeek(db: DbClient, seed: SeededSession): Promise<void> {
  const start = new Date(startOfWeekUtc(new Date(), seed.coach.tz).getTime() + 60_000);
  await db.query('update session set starts_at_utc = $2 where id = $1', [seed.sessionId, start.toISOString()]);
}

/** The Payments page without its invite block. */
const outsideInviteBlock = (page: string) => page.replace(/<details id="invite"[\s\S]*?<\/details>/, '');

test('what the notice says stays true when 1 cent of fee stays, and when the first payment is the rate reading', async () => {
  await scene(CREDIT, async (s) => {
    const { db, base, relay } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const riley = await invitedBy(s, dana, 'Riley Park', { keepWelcome: true });
    assert.equal(await usable(db, riley.coach.id), 1000);

    // The first client payment, with no rate reading on file, is the
    // reading: no fee is asked for and the standard one is taken. The
    // notice said "your first client payments", and the $10 is all still there.
    const first = await pay(s, riley, 'ns_pay_first');
    assert.deepEqual([first.status, first.hosted], [200, true]);
    assert.deepEqual([relay.charges[0].feeBps, relay.charges[0].feeCents], [undefined, 300]);
    assert.equal(await usable(db, riley.coach.id), 1000, 'it starts with the next payment');
    assert.deepEqual(await given(db), [[dana.coach.id, riley.coach.id, 'ns_pay_first', 300, 75]], 'and Dana gets a quarter of the fee that was taken');

    // The second: the fee goes down to the 1 cent that always stays.
    const second = await pay(s, riley, 'ns_pay_second');
    assert.deepEqual([second.status, second.hosted], [200, true]);
    assert.deepEqual([relay.charges[1].feeBps, relay.charges[1].feeCents], [2, 1]);
    assert.deepEqual([(await paymentFee(db, 'ns_pay_second'))?.fee_cents, (await paymentFee(db, 'ns_pay_second'))?.fee_source], [1, 'checkout']);
    assert.equal(await usable(db, riley.coach.id), 701, '$2.99 of the $10 is used');
    assert.equal((await given(db)).length, 1, 'a quarter of 1 cent is nothing, so nothing is written for it');

    // No screen claims otherwise. Riley's week says what came off Riley's own fee.
    await intoThisWeek(db, riley);
    const rileyPage = await getPage(base, '/app/payments', await coachCookie(db, riley.coach.id));
    assert.match(rileyPage, /<p class="money-figure">\$116\.99<\/p>\s*<p class="muted">Includes \$2\.99 off Coachatron's fee\.<\/p>/);
    // Dana's Payments says nothing about either payment: nothing has come
    // off Dana's fee, and no line names a payment, an amount or Riley.
    const danaPage = await getPage(base, '/app/payments', await coachCookie(db, dana.coach.id));
    assert.doesNotMatch(outsideInviteBlock(danaPage), /off Coachatron's fee|Riley|\$60|\$120|\$0\.75|\$3\.00|75 cents/);
    const block = /<details id="invite"[\s\S]*?<\/details>/.exec(danaPage)?.[0] ?? '';
    assert.equal(visible(block), TITLE + INTRO_OPEN + LOWER_FEE + HELD + 'Joined with your link: Riley Park. Get a new link Turn off');
    // Past the fixed $100 example, the same for every coach:
    assert.deepEqual(visible(withoutFeePicture(block)).match(/\d+/g), ['25', '25'], 'the only numbers are the two in its paragraph');
    assert.doesNotMatch(visible(withoutFeePicture(block)), /\$/, 'and no amount');
  });
});

/** One session for a coach who has none yet, as a published week would give. */
async function sessionFor(db: DbClient, coach: CoachRow, priceCents: number): Promise<SeededSession> {
  const type = await db.query<{ id: number }>(
    "insert into session_type (coach_id, name, duration_min, capacity, price_cents, active) values ($1, 'Evening Group', 60, 8, $2, true) returning id",
    [coach.id, priceCents],
  );
  const session = await db.query<{ id: number }>("insert into session (session_type_id, starts_at_utc, tz, status) values ($1, $2, $3, 'scheduled') returning id", [
    type.rows[0].id,
    new Date(Date.now() + DAY_MS).toISOString(),
    TZ,
  ]);
  return { coach, sessionTypeId: type.rows[0].id, sessionId: session.rows[0].id, priceCents, capacity: 8 };
}

test('end to end: a coach gets a link, another signs up through it and reads the notice, their clients pay, and the first coach pays a lower fee', async () => {
  await scene(CREDIT, async (s) => {
    const { db, base, relay } = s;
    // Dana takes payments, and gets a link from the block on Payments.
    const dana = await payable(s, 'Dana Lopez');
    const danaCookie = await coachCookie(db, dana.coach.id);
    await press(base, danaCookie, 'get');
    const link = /value="(https:\/\/coachatron\.com\/i\/[A-Za-z0-9_-]{22})"/.exec(await blockOn(base, danaCookie))?.[1];
    assert.ok(link, 'the block shows the link');
    const code = link.slice(link.indexOf('/i/') + 3);

    // Riley opens it. Sign-in and the form that makes the account say what
    // follows from signing up with it.
    const opened = await fetch(`${base}/i/${code}`, { redirect: 'manual' });
    assert.deepEqual([opened.status, opened.headers.get('location')], [303, '/signin']);
    const invited = cookieJar(opened);
    const words = `${longNotice('Dana Lopez')} Sign up without this invite`;
    assert.equal(visible(noticeOn(await pageAt(base, '/signin', invited)) ?? ''), words);
    const jar = await reachProfileStep(base, relay, 'riley@example.com', invited);
    const profile = await pageAt(base, '/signin/profile', jar);
    assert.equal(visible(noticeOn(profile) ?? ''), words);
    const done = await form(base, '/signin/profile', { name: 'Riley Park', tz: TZ, ...noticeFieldOn(profile) }, jar);
    assert.deepEqual([done.status, done.headers.get('location')], [303, '/app/schedule?setup=1']);
    const rileyCoach = await findCoachByContact(db, { kind: 'email', email: 'riley@example.com' });
    assert.ok(rileyCoach);
    assert.deepEqual(await toldRow(db, rileyCoach.id), { inviter_id: dana.coach.id, level: 1, notice_version: 'v2', told: true, ended: false });
    assert.deepEqual(await welcomeOf(db, rileyCoach.id), THE_WELCOME);
    assert.match(await blockOn(base, danaCookie), /<p>Joined with your link: Riley Park\.<\/p>/);
    assert.equal(await usable(db, dana.coach.id), 0, 'nothing for the sign-up');

    // Riley connects payments (a test account, as the relay reports it) and
    // has a $60.00 session.
    relay.enableCharges('coachatron', rileyCoach.handle);
    assert.equal((await postSellerEvent(base, { sellerKey: rileyCoach.handle, chargesEnabled: true, mode: 'test' })).status, 200);
    const riley = await sessionFor(db, rileyCoach, 6000);

    // A parent pays Riley $60.00. Riley has the $10 to use and no rate
    // reading is on file, so this checkout is the reading: the standard
    // fee, $3.00. A quarter of it is Dana's, to use a week later.
    const first = await pay(s, riley, 'ns_pay_riley_1');
    assert.deepEqual([first.status, first.hosted], [200, true]);
    assert.equal((await bookingByKey(db, first.key)).status, 'booked');
    assert.deepEqual([relay.charges[0].sellerKey, relay.charges[0].feeBps, relay.charges[0].feeCents], [rileyCoach.handle, undefined, 300]);
    assert.deepEqual(await given(db), [[dana.coach.id, rileyCoach.id, 'ns_pay_riley_1', 300, 75]]);
    assert.equal(await usable(db, dana.coach.id), 0, 'not before the week is over');
    assert.equal(await usable(db, dana.coach.id, new Date(Date.now() + 7 * DAY_MS + 60_000)), 75, 'and from then on');
    assert.equal(await usable(db, rileyCoach.id), 1000);

    // A second $60.00 payment to Riley carries the welcome: a fee of 1
    // cent, $2.99 used, and nothing for Dana from it.
    const second = await pay(s, riley, 'ns_pay_riley_2');
    assert.deepEqual([second.status, second.hosted], [200, true]);
    assert.deepEqual([relay.charges[1].feeBps, relay.charges[1].feeCents], [2, 1]);
    const used = (await feeCheckouts(db)).find((r) => r.payment_ref === 'ns_pay_riley_2');
    assert.deepEqual([used?.use_cents, used?.fee_cents, used?.status], [299, 1, 'spent']);
    assert.equal(await usable(db, rileyCoach.id), 701);
    assert.equal((await given(db)).length, 1);

    // A week passes. There is no clock to move here, so the day that one
    // row can first be used is set back by hand.
    await db.query("update fee_credit set usable_at = usable_at - interval '8 days' where payment_ref = 'ns_pay_riley_1'");
    assert.equal(await usable(db, dana.coach.id), 75, 'the week is over');

    // Then a parent pays Dana $35.00: the relay is asked for 286 basis
    // points, a fee of $1.00 in place of $1.75.
    const third = await pay(s, dana, 'ns_pay_dana_1');
    assert.deepEqual([third.status, third.hosted], [200, true]);
    assert.deepEqual([relay.charges[2].sellerKey, relay.charges[2].amountCents, relay.charges[2].feeBps, relay.charges[2].feeCents], [dana.coach.handle, 3500, 286, 100]);
    assert.equal((await bookingByKey(db, third.key)).status, 'booked');
    assert.equal(await usable(db, dana.coach.id), 0, 'the 75 cents are spent on it');
    await intoThisWeek(db, dana);
    assert.match(await getPage(base, '/app/payments', danaCookie), /<p class="money-figure">\$34\.00<\/p>\s*<p class="muted">Includes \$0\.75 off Coachatron's fee\.<\/p>/);

    // Every payment went to the paid coach's own payment account, through
    // a checkout of theirs. Coachatron sent nobody anything for the invite.
    assert.deepEqual(relay.charges.map((c) => c.sellerKey), [rileyCoach.handle, rileyCoach.handle, dana.coach.handle]);
    assert.equal(relay.refunds.length, 0);
    for (const text of relay.sms) assert.doesNotMatch(text.body, /invit|Dana|fee/i, text.body);
    for (const mail of relay.emails) assert.doesNotMatch(`${mail.subject} ${mail.text}`, /invit|Dana Lopez|fee goes down/i, mail.subject);
  });
});

test('the block, both notices and the card keep to plain words, show no total and no count, and write or send nothing for the coach', async () => {
  const pieces = new Map<string, { markup: string; numbers: string[] }>();
  const keep = (label: string, markup: string | null, numbers: string[]) => {
    assert.ok(markup, label);
    pieces.set(label, { markup, numbers });
  };
  /** The numbers a piece may say, each from its constant. */
  // 25% of the fee, and 25 invited coaches: one number, said twice.
  const BLOCK = ['25'];
  const LONG = ['25', '10'];
  const SHORT = ['10'];
  await scene(CREDIT, async (s) => {
    const { db, base } = s;
    const dana = await payable(s, 'Dana Lopez');
    const cookie = await coachCookie(db, dana.coach.id);
    const never = await seedCoachWithSession(db, { paymentsReady: false, name: 'Never Connected' });

    keep('block: no link yet', await blockOn(base, cookie), BLOCK);
    await press(base, cookie, 'get');
    keep('block: with a link', await blockOn(base, cookie), BLOCK);
    keep('block: asked to replace', await blockOn(base, cookie, '?invite=new'), []);
    keep('block: asked to turn off', await blockOn(base, cookie, '?invite=off'), []);
    let riley!: SeededSession;
    await withEnv(ON, async () => {
      riley = await invitedBy(s, dana, 'Riley Park');
    });
    await invitedBy(s, dana, 'Casey Reed');
    const lists = await blockOn(base, cookie);
    assert.match(lists, /Joined with your link: Casey Reed\./);
    assert.match(lists, /Joined before fees could change: Riley Park\./);
    keep('block: both lists of names', lists, BLOCK);
    await rateReading(db, { feeCents: 80 });
    const paused = await blockOn(base, cookie);
    assert.match(paused, /Fee reductions are paused right now\./);
    keep('block: paused', paused, BLOCK);
    await press(base, cookie, 'new');
    keep('block: replaced', await blockOn(base, cookie, '?invite=replaced'), BLOCK);
    await withEnv({ COACH_INVITES: 'tester@example.com' }, async () => keep('block: invite-only', await blockOn(base, cookie), BLOCK));
    await withEnv({ COACH_INVITES: 'tester@example.com', COACH_INVITE_LIMIT: '0' }, async () => keep('block: invite-only and full', await blockOn(base, cookie), BLOCK));
    await db.query("update coach_invite set rules_version = 'links-1' where coach_id = $1", [dana.coach.id]);
    const unread = await blockOn(base, cookie);
    assert.match(unread, /Show my invite link/);
    keep('block: the rules to read first', unread, BLOCK);
    const unreadNew = await blockOn(base, cookie, '?invite=new');
    assert.match(unreadNew, /Get a new link\?[\s\S]*Tell them your fee goes down if they join\./);
    keep('block: asked to replace, with the rules to read first', unreadNew, []);
    await press(base, cookie, 'rules');
    const code = await getInviteCode(db, dana.coach.id);
    assert.ok(code);
    const invited = holding(code);

    // The long notice, on every page that shows it.
    keep('notice: sign-in, long', noticeOn(await pageAt(base, '/signin', invited)), LONG);
    for (const [which, open] of Object.entries(SIGN_UP_FORMS)) keep(`notice: ${which}, long`, noticeOn((await open(s, invited, 'Emery Vance')).page), LONG);
    await withEnv({ COACH_INVITES: 'tester@example.com' }, async () => keep('notice: invite-only, long', noticeOn(await pageAt(base, '/signin', invited)), LONG));
    // The card.
    keep('card', cardOn(await getPage(base, '/app/payments', await coachCookie(db, riley.coach.id))), LONG);

    await press(base, cookie, 'off');
    keep('block: turned off', await blockOn(base, cookie, '?invite=turned-off'), BLOCK);
    keep('block: not connected', await blockOn(base, await coachCookie(db, never.coach.id)), []);

    // The short notice, from a coach for whom 25 already count.
    const avery = await inviting(s, 'Avery Stone');
    await joinTold(db, avery.coach.id, INVITE_COUNTED_MAX);
    await forgetCodeCounts(db);
    const full = holding(avery.code);
    keep('notice: sign-in, short', noticeOn(await pageAt(base, '/signin', full)), SHORT);
    for (const [which, open] of Object.entries(SIGN_UP_FORMS)) keep(`notice: ${which}, short`, noticeOn((await open(s, full, 'Finley Brooks')).page), SHORT);
  });
  assert.equal(pieces.size, 23);
  assert.equal([...pieces.keys()].filter((label) => label.startsWith('block:')).length, 13);

  for (const [label, { markup, numbers }] of pieces) {
    // A block that says how an invite lowers a fee holds the fee picture:
    // the one fixed $100 example, the same for every coach. It is checked to
    // be exactly that and then left out, so the numbers below are still only
    // the rules' own.
    assert.equal((markup.match(/<figure class="fee-picture">/g) ?? []).length, numbers === BLOCK ? 1 : 0, `${label}: the fee picture`);
    // A link's own code and a start link's token are random letters: they
    // are left out of the reading.
    const read = withoutFeePicture(markup).replace(/\/i\/[A-Za-z0-9_-]{22}/g, '/i/').replace(/start=[0-9a-f]{32}/g, 'start=');
    assert.doesNotMatch(read, BANNED_WORD, label);
    // No running total, no count and no amount anyone was paid: the only
    // numbers are the ones the rules themselves name.
    const said = visible(read).match(/\d+/g) ?? [];
    assert.deepEqual([...new Set(said)].sort(), [...numbers].sort(), `${label}: the numbers it says`);
    assert.equal((visible(read).match(/\$/g) ?? []).length, numbers.includes('10') ? 1 : 0, `${label}: no amount but the $10`);
    assert.doesNotMatch(visible(read), /\b(?:so far|to date|this month|this year|all time|lifetime)\b/i, label);
    // Nothing that starts a text or an email, and nothing written for the
    // coach to send.
    assert.doesNotMatch(read, /sms:|mailto:|tel:/i, label);
    assert.doesNotMatch(read, /<textarea|type="(?:tel|email)"|name="(?:to|phone|email|contact|message|body)"/i, label);
    // The only box is the link itself, which cannot be typed in. The one
    // other field is hidden and says which rules its form listed.
    for (const input of read.match(/<input[^>]*>/g) ?? []) {
      assert.match(
        input,
        /^<input (?:id="invite-link" type="text" readonly value="https:\/\/coachatron\.com\/i\/" onfocus="this\.select\(\)"|type="hidden" name="rules" value="v1\.[0-9a-f]{16}") \/>$/,
        label,
      );
    }
    // Every link stays on Coachatron's own pages.
    for (const href of [...read.matchAll(/href="([^"]*)"/g)].map((m) => m[1])) {
      assert.match(href, /^\/(?:app\/payments(?:\?invite=(?:new|off))?#invite|i\/none(?:\?step=(?:profile|confirm)|\?start=)?)$/, `${label}: ${href}`);
    }
    // Every form is the block's own or the card's, with one of their buttons.
    for (const action of [...read.matchAll(/<form[^>]*action="([^"]*)"/g)].map((m) => m[1])) {
      assert.match(action, /^\/app\/payments\/invite(?:-notice)?$/, label);
    }
    for (const value of [...read.matchAll(/name="action" value="([^"]*)"/g)].map((m) => m[1])) assert.match(value, /^(?:get|new|off|rules)$/, label);
    for (const value of [...read.matchAll(/name="answer" value="([^"]*)"/g)].map((m) => m[1])) assert.match(value, /^(?:ok|no)$/, label);
  }
  // The fixture names hold none of the words, so a name is not what keeps a
  // piece clean, and the list is the one the plan sets.
  for (const name of ['Dana Lopez', 'Riley Park', 'Casey Reed', 'Avery Stone', 'Emery Vance', 'Finley Brooks', 'Never Connected']) assert.doesNotMatch(name, BANNED_WORD);
  assert.equal(BANNED.length, 17);
  for (const word of BANNED) assert.match(`a ${word.toUpperCase()} b`, BANNED_WORD, word);
  assert.doesNotMatch('learning a frank lesson about earnings', BANNED_WORD, 'whole words only');
  // The sentences themselves, as the tests above expect them.
  for (const words of [longNotice('Dana Lopez'), shortNotice('Dana Lopez'), cardWords('Dana Lopez'), LOWER_FEE, PAUSED, FIVE_RULES, 'Show my invite link', 'Joined before fees could change: Riley Park.']) {
    assert.doesNotMatch(words, BANNED_WORD, words);
  }
});

test('with a monthly cap, the block says once that what comes off still lowers a capped fee, and still names no total and no count', async () => {
  const SENTENCE = 'If you reach $79 a month, what comes off still lowers what you pay.';
  await scene({ ...CREDIT, PLATFORM_FEE_CAP_CENTS: '7900' }, async (s) => {
    const { db, base } = s;
    const dana = await payable(s, 'Dana Lopez');
    const cookie = await coachCookie(db, dana.coach.id);
    const before = await blockOn(base, cookie);
    await press(base, cookie, 'get');
    const after = await blockOn(base, cookie);
    for (const [label, markup] of [['no link yet', before], ['with a link', after]] as const) {
      const text = visible(withoutFeePicture(markup).replace(/\/i\/[A-Za-z0-9_-]{22}/g, '/i/'));
      assert.equal(text.split(SENTENCE).length, 2, `${label}: once`);
      assert.ok(text.indexOf(SENTENCE) < text.indexOf('Coachatron may change or end this'), `${label}: before the line about changes`);
      // The cap is the one number and the one amount the sentence adds.
      assert.deepEqual([...new Set(text.match(/\d+/g) ?? [])].sort(), ['25', '79'], `${label}: the numbers it says`);
      assert.equal((text.match(/\$/g) ?? []).length, 1, `${label}: no amount but the $79`);
      assert.doesNotMatch(text, /\b(?:so far|to date|this month|this year|all time|lifetime)\b/i, label);
      assert.doesNotMatch(withoutFeePicture(markup), BANNED_WORD, label);
    }
  });
  // Without a cap the block reads as it did.
  await scene(CREDIT, async (s) => {
    const dana = await payable(s, 'Dana Lopez');
    const block = await blockOn(s.base, await coachCookie(s.db, dana.coach.id));
    assert.doesNotMatch(block, /If you reach|\$79/);
    assert.ok(visible(block).startsWith(TITLE + INTRO_OPEN + LOWER_FEE), 'the paragraph as it was');
  });
});

test('the Privacy Policy says what the inviting coach sees, and can tell from it, only once an invite can lower a fee', async () => {
  await freshDb();
  const pinned =
    'We do not share, sell, or provide your mobile phone number or SMS opt-in data to third parties or affiliates for marketing or promotional purposes.';
  const links = [
    'A coach can invite another coach with a link.',
    'When someone signs up with it, Coachatron keeps a record of which coach invited them, and the coach who invited them sees their name.',
    "Coachatron does not text or email anyone because a coach invited them, and no screen takes another person's phone number or email for an invite.",
    'When sign-up is open to everyone, a coach can sign up without the invite.',
    'A person who opens an invite link sees the name of the coach who sent it.',
  ].join(' ');
  const lowerFee = [
    "When clients pay a coach who signed up with an invite link, part of Coachatron's fee on that payment can come off Coachatron's fee for the coach who invited them.",
    'Coachatron keeps a record of which notice about this the coach who signed up was shown, and when.',
    'The coach who invited them sees how much came off their own Coachatron fee each week.',
    'From that amount they can tell about how much the coaches they invited are paid in total.',
    "With one invited coach, that is about that coach's total.",
    "They see nothing else about an invited coach's clients, sessions, prices or payments.",
  ].join(' ');
  /** The section, from its heading to the end of the page's own words. */
  const section = (page: string) => page.slice(page.indexOf('<h2>Invites between coaches</h2>'), page.indexOf('<footer'));
  await withServer(async (base) => {
    await withEnv({ COACH_INVITE_LINKS: 'on' }, async () => {
      const page = await pageAt(base, '/privacy');
      assert.ok(page.includes(pinned));
      assert.ok(page.indexOf('<h2>Text messages</h2>') < page.indexOf('<h2>Invites between coaches</h2>'));
      assert.equal(visible(section(page)), `Invites between coaches ${links}`, 'links only: who invited whom, and who sees whose name');
      assert.doesNotMatch(section(page), /fee|paid/i);
    });
    await withEnv({ COACH_INVITE_LINKS: 'credit' }, async () => {
      const page = await pageAt(base, '/privacy');
      assert.ok(page.includes(pinned));
      assert.equal(visible(section(page)), `Invites between coaches ${links} ${lowerFee}`);
      assert.equal((section(page).match(/<p>/g) ?? []).length, 2);
    });
    await withEnv({ COACH_INVITE_LINKS: undefined }, async () => {
      const page = await pageAt(base, '/privacy');
      assert.doesNotMatch(page.replace(/<style>[\s\S]*?<\/style>/, ''), /invite/i);
      assert.ok(page.includes(pinned));
    });
  });
  // The page keeps to the same words as the screens.
  assert.doesNotMatch(`${links} ${lowerFee}`, BANNED_WORD);
});

// ---- With the switch unset or "on": nothing new ----

/** Every statement run from here until the returned function is called, in
 * order, with the space in each made single. A statement run inside a
 * transaction is marked with "tx: ". */
function recording(db: DbClient): () => string[] {
  const asked: string[] = [];
  const plain = (sql: string) => sql.replace(/\s+/g, ' ').trim();
  setDb({
    query: (sql, params) => {
      asked.push(plain(sql));
      return db.query(sql, params);
    },
    transaction: (fn) =>
      db.transaction!((tx) =>
        fn({
          query: (sql, params) => {
            asked.push(`tx: ${plain(sql)}`);
            return tx.query(sql, params);
          },
        }),
      ),
  });
  return () => {
    setDb(db);
    return asked;
  };
}

/** The statement that records a payment's fee, as it was before a payment
 * could give anyone fee credit, with the monthly cap in force when it was
 * recorded (migration 0050). */
const FEE_RECORD_AS_BEFORE =
  'insert into payment_fee (payment_ref, coach_id, amount_cents, fee_cents, fee_source, live, from_payment_id, fee_checkout_id, paid_at, credit_decided_at, recorded_at, month_cap_cents) ' +
  'values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $11) ' +
  'on conflict (payment_ref) do update set fee_cents = excluded.fee_cents, fee_source = excluded.fee_source, fee_checkout_id = excluded.fee_checkout_id ' +
  "where payment_fee.fee_source = 'unknown' and excluded.fee_source = 'checkout'";

test('with the switch unset or "on", a payment to an invited coach gives nobody fee credit and its fee is recorded by the statement that recorded it before', async () => {
  for (const [stage, env] of [['unset', UNSET], ['on', ON]] as const) {
    await scene(CREDIT, async (s) => {
      const { db } = s;
      // Everything that would make a payment count is in place.
      const dana = await inviting(s, 'Dana Lopez');
      const riley = await invitedBy(s, dana, 'Riley Park');
      assert.equal((await toldRow(db, riley.coach.id))?.told, true);
      await withEnv(env, async () => {
        const stop = recording(db);
        const paid = await pay(s, riley, `ns_pay_${stage}`).finally(stop);
        const asked = stop();
        assert.equal(paid.status, 200, stage);
        assert.equal((await bookingByKey(db, paid.key)).status, 'booked', stage);
        const fee = await paymentFee(db, `ns_pay_${stage}`);
        assert.deepEqual([fee?.fee_cents, fee?.fee_source, fee?.credit_decided_at === null], [300, 'rate', false], stage);
        assert.deepEqual(await creditRows(db, 'invite'), [], `${stage}: no fee credit from it`);
        // The fee record: one statement, outside any transaction, word for
        // word what it was. Nothing reads who invited whom, and nothing
        // touches the fee credit ledger.
        assert.deepEqual(asked.filter((sql) => /payment_fee/.test(sql)), [FEE_RECORD_AS_BEFORE], stage);
        assert.deepEqual(asked.filter((sql) => /fee_credit\b|coach_inviter|coach_invite\b|xmax/.test(sql)), [], stage);
      });
      // Nothing the settled payment could give later.
      assert.equal(await repairPaymentFees(db, new Date()), 0);
      assert.deepEqual(await creditRows(db, 'invite'), []);
    });
  }
  // Once an invite can lower a fee, the same record is written in a
  // transaction with what it settles, and says whether it is new.
  await scene(CREDIT, async (s) => {
    const { db } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const riley = await invitedBy(s, dana, 'Riley Park');
    const stop = recording(db);
    await pay(s, riley, 'ns_pay_credit').finally(stop);
    // What the paid event ran in its one transaction.
    const asked = stop().filter((sql) => sql.startsWith('tx: ') && /payment_fee|fee_credit\b/.test(sql));
    assert.equal(asked.length, 2);
    assert.equal(asked[0], `tx: ${FEE_RECORD_AS_BEFORE} returning (xmax = 0) as inserted`);
    assert.match(asked[1], /^tx: insert into fee_credit \(coach_id, source, source_coach_id, payment_ref, level, fee_cents, rate_bps, amount_cents, live, usable_at, created_at\) select r\.inviter_id, 'invite', r\.coach_id, \$2::text, 1, /);
    assert.deepEqual(await given(db), [[dana.coach.id, riley.coach.id, 'ns_pay_credit', 300, 75]]);
  });
});

/** What the block was while an invite changed no fee, before a payment
 * could give anyone fee credit, tag for tag (the space between tags and a
 * link's own code aside). */
const COPY_SCRIPT =
  'var b=this,i=document.getElementById(&#39;invite-link&#39;);i.focus();i.select();function done(){b.textContent=&#39;Copied&#39;}' +
  'function old(){try{if(document.execCommand(&#39;copy&#39;))done()}catch(e){}}try{navigator.clipboard.writeText(i.value).then(done,old)}catch(e){old()}';
const blockAsBefore = (open: boolean, card: string) =>
  `<details id="invite" class="invite-coach"${open ? ' open' : ''}><summary><h2>Invite a coach to Coachatron</h2></summary><div class="card">${card}</div></details>`;
const RULES_AS_BEFORE =
  '<ul class="invite-rules muted"><li>Invite only coaches you know.</li><li>One account per coach.</li><li>Do not post your link in public.</li><li>Do not say what anyone will make or save.</li></ul>' +
  '<form method="post" action="/app/payments/invite"><button type="submit" name="action" value="get" class="ghost">Get your invite link</button></form>';
const LINK_AS_BEFORE =
  '<label for="invite-link">Your invite link</label>' +
  '<input id="invite-link" type="text" readonly value="https://coachatron.com/i/CODE" onfocus="this.select()" />' +
  `<button type="button" class="ghost" onclick="${COPY_SCRIPT}">Copy invite link</button>` +
  '<p class="muted">Send it yourself. Coachatron does not text or email anyone because you invited them.</p>';
const CHANGE_AS_BEFORE =
  '<div class="btn-row"><a class="action ghost" href="/app/payments?invite=new#invite">Get a new link</a><a class="action ghost" href="/app/payments?invite=off#invite">Turn off</a></div>';
const OPEN_AS_BEFORE = '<p class="muted">Know a coach who could use Coachatron? Send them your link.</p><p class="muted">Inviting a coach does not change your fee.</p>';
const JOINED_AS_BEFORE = '<p>Joined with your link: Riley Park, Casey Reed.</p>';
const confirmAsBefore = (question: string, effect: string, action: string, confirm: string, keepWords: string) =>
  `<p><strong>${question}</strong></p><p class="muted">${effect}</p><form method="post" action="/app/payments/invite"><div class="btn-row">` +
  `<button type="submit" name="action" value="${action}" class="action danger">${confirm}</button><a class="action ghost" href="/app/payments#invite">${keepWords}</a></div></form>`;

/** A piece of a page with every run of space made one and none left
 * between tags, and a link's own code taken out. */
const tagForTag = (markup: string) =>
  markup
    .replace(/\/i\/[A-Za-z0-9_-]{22}/g, '/i/CODE')
    .replace(/\s+/g, ' ')
    .replace(/> </g, '><')
    .trim();

test('with the switch "on", the block is what it was for a coach who holds no fee credit, tag for tag', async () => {
  await scene(ON, async (s) => {
    const { db, base } = s;
    const dana = await payable(s, 'Dana Lopez');
    const morgan = await payable(s, 'Morgan Shaw');
    const never = await seedCoachWithSession(db, { paymentsReady: false, name: 'Never Connected' });
    const cookie = await coachCookie(db, dana.coach.id);
    // The block as the browser gets it, entities and all.
    const raw = async (as: string, query = '') => {
      const res = await fetch(`${base}/app/payments${query}`, { headers: { cookie: as } });
      assert.equal(res.status, 200);
      return tagForTag(/<details id="invite"[\s\S]*?<\/details>/.exec(await res.text())?.[0] ?? '');
    };

    assert.equal(await raw(await coachCookie(db, never.coach.id)), blockAsBefore(false, '<p class="muted">You can invite a coach once clients can pay you here.</p>'));
    assert.equal(await raw(await coachCookie(db, morgan.coach.id)), blockAsBefore(false, OPEN_AS_BEFORE + RULES_AS_BEFORE));
    await postForm(base, '/app/payments/invite', cookie, { action: 'get' });
    assert.equal(await raw(cookie), blockAsBefore(true, OPEN_AS_BEFORE + LINK_AS_BEFORE + CHANGE_AS_BEFORE));
    for (const name of ['Riley Park', 'Casey Reed']) {
      await createCoach(db, { phone: null, email: `${name.split(' ')[0].toLowerCase()}@example.com`, name, tz: TZ, invite: { inviterId: dana.coach.id } });
    }
    assert.equal(await raw(cookie), blockAsBefore(true, OPEN_AS_BEFORE + LINK_AS_BEFORE + JOINED_AS_BEFORE + CHANGE_AS_BEFORE));
    assert.equal(
      await raw(cookie, '?invite=new'),
      blockAsBefore(
        true,
        confirmAsBefore('Get a new link?', 'The link you have now stops working at once. A coach who has it and has not signed up yet will need the new one.', 'new', 'Get a new link', 'Keep this link'),
      ),
    );
    assert.equal(
      await raw(cookie, '?invite=off'),
      blockAsBefore(
        true,
        confirmAsBefore(
          'Turn off your invite link?',
          'The link stops working at once. Coaches who already joined with it stay as they are. You can get a new link any time.',
          'off',
          'Turn off',
          'Keep it on',
        ),
      ),
    );
    await withEnv({ COACH_INVITES: 'tester@example.com' }, async () => {
      const letsIn = '<p class="muted">Coachatron is invite-only for now. Your link lets a coach you know sign up.</p><p class="muted">Inviting a coach does not change your fee.</p>';
      assert.equal(await raw(cookie), blockAsBefore(true, letsIn + LINK_AS_BEFORE + JOINED_AS_BEFORE + CHANGE_AS_BEFORE));
    });
    await withEnv({ COACH_INVITES: 'tester@example.com', COACH_INVITE_LIMIT: '0' }, async () => {
      const fullUp = '<p class="muted">Coachatron is invite-only for now.</p><p class="muted">Inviting a coach does not change your fee.</p>';
      assert.equal(
        await raw(cookie),
        blockAsBefore(true, fullUp + LINK_AS_BEFORE + JOINED_AS_BEFORE + '<p class="muted">Your link has let in as many coaches as it can for now.</p>' + CHANGE_AS_BEFORE),
      );
    });
    await postForm(base, '/app/payments/invite', cookie, { action: 'new' });
    assert.equal(
      await raw(cookie, '?invite=replaced'),
      blockAsBefore(true, '<p>This is your new link. The one before no longer works.</p>' + OPEN_AS_BEFORE + LINK_AS_BEFORE + JOINED_AS_BEFORE + CHANGE_AS_BEFORE),
    );
    await postForm(base, '/app/payments/invite', cookie, { action: 'off' });
    assert.equal(await raw(cookie, '?invite=turned-off'), blockAsBefore(true, OPEN_AS_BEFORE + RULES_AS_BEFORE + JOINED_AS_BEFORE));
    // Nothing on the page asks anyone anything, and nobody holds fee credit.
    assert.equal(cardOn(await getPage(base, '/app/payments', cookie)), null);
    assert.equal((await db.query('select 1 from fee_credit')).rows.length, 0);
  });
});

/** The statement that finds the link a code belongs to, as it was. */
const FIND_LINK_AS_BEFORE =
  'select c.id, c.name, i.admit_limit, (select count(*) from coach_inviter r where r.inviter_id = c.id and r.opened_gate)::int as admitted ' +
  'from coach_invite i join coach c on c.id = i.coach_id where i.code = $1';

test('with the switch "on", a sign-up through a link writes what it wrote, runs the statements it ran, and the forms add the one line and nothing else', async () => {
  await scene(ON, async (s) => {
    const { db, base, relay } = s;
    const dana = await inviting(s, 'Dana Lopez');
    const invited = holding(dana.code);
    const line = (href: string) => `<p class="muted invite-notice">Dana Lopez invited you to Coachatron. <a href="${href}">Sign up without this invite</a></p>`;
    const signedUp: string[] = [];

    for (const [which, open] of Object.entries(SIGN_UP_FORMS)) {
      const name = { profile: 'Riley Park', 'confirm mobile': 'Casey Reed', 'start link': 'Devon Hale' }[which] ?? which;
      const opened = await open(s, invited, name);
      // The form's page with the link is the page without it plus the one
      // line: no field, and nothing else in or around the form.
      const notice = noticeOn(opened.page);
      assert.ok(notice, which);
      assert.match(notice, /^<p class="muted invite-notice">Dana Lopez invited you to Coachatron\. <a href="\/i\/none\?(?:step=(?:profile|confirm)|start=[0-9a-f]{32})">Sign up without this invite<\/a><\/p>$/, which);
      assert.doesNotMatch(opened.page, /invite_notice|fee goes down|off its own fee/, which);
      // A field made by hand changes nothing: no notice is recorded while an invite changes no fee.
      const stop = recording(db);
      const res = await opened.send({ invite_notice: noticeField('long', dana.code) }).finally(stop);
      const asked = stop();
      assert.equal(res.status, 303, which);
      signedUp.push(name);
      // The link is found by the statement that found it before.
      assert.equal(asked.find((sql) => sql.includes('from coach_invite i join coach c')), FIND_LINK_AS_BEFORE, which);
      // The account is made in one transaction: the lock, the coach, and
      // who invited them. Nothing else is written about the invite.
      const made = asked.filter((sql) => /^tx: (?:select pg_advisory_xact_lock\(\$1::int, \$2::int\)|insert into coach |insert into coach_inviter|update coach_inviter)|fee_credit/.test(sql));
      assert.deepEqual(
        made,
        [
          'tx: select pg_advisory_xact_lock($1::int, $2::int)',
          'tx: insert into coach (handle, name, email, phone, tz, fee_bps, connect_recipient_key, email_verified_at) values ($1, $2, $3, $4, $5, 500, $1, case when $6::boolean then now() end) returning id',
          'tx: insert into coach_inviter (coach_id, inviter_id, level, opened_gate) values ($1, $2, 1, $3)',
        ],
        which,
      );
      assert.deepEqual(asked.filter((sql) => /fee_credit|notice_version|notice_at/.test(sql)), [], `${which}: nothing about a notice or a fee`);
    }
    // The same pages without the link: only the line is gone.
    const jar = await reachProfileStep(base, relay, 'emery@example.com', invited);
    const withLink = await pageAt(base, '/signin/profile', jar);
    const without = await pageAt(base, '/signin/profile', jar.replace(invited, 'other=1'));
    assert.equal(withLink.replace(line('/i/none?step=profile'), ''), without, 'the profile form');
    assert.equal(await pageAt(base, '/signin', invited).then((page) => page.replace(line('/i/none'), '')), await pageAt(base, '/signin'), 'the sign-in page');
    const token = await createStartLink(db, '+15557019999', 'Tuesdays at 6, 60 min, 8 kids, $35');
    assert.equal(
      await pageAt(base, `/start/${token}`, invited).then((page) => page.replace(line(`/i/none?start=${token}`), '')),
      await pageAt(base, `/start/${token}`),
      'the start form',
    );

    // What was written: who invited whom, and nothing about a notice or a fee.
    const rows = await db.query<{ name: string; inviter_id: number; level: number; opened_gate: boolean; notice_version: string | null; notice_at: string | null; ended_at: string | null }>(
      'select c.name, r.inviter_id, r.level, r.opened_gate, r.notice_version, r.notice_at, r.ended_at from coach_inviter r join coach c on c.id = r.coach_id order by r.coach_id',
    );
    assert.deepEqual(
      rows.rows,
      signedUp.map((name) => ({ name, inviter_id: dana.coach.id, level: 1, opened_gate: false, notice_version: null, notice_at: null, ended_at: null })),
    );
    assert.equal((await db.query('select 1 from fee_credit')).rows.length, 0);
    assert.deepEqual(await getInviteLink(db, dana.coach.id), { code: dana.code, rulesAccepted: false }, 'the link was got under the four rules');
  });
  // With the switch unset a link is no link: nobody is recorded, whatever the form carries.
  await scene(UNSET, async (s) => {
    const { db } = s;
    let code = '';
    await withEnv(ON, async () => {
      code = (await inviting(s, 'Dana Lopez')).code;
    });
    const opened = await openProfileForm(s, holding(code), 'Riley Park');
    assert.equal(noticeOn(opened.page), null);
    assert.equal((await opened.send({ invite_notice: noticeField('long', code) })).status, 303);
    assert.equal((await db.query('select 1 from coach_inviter')).rows.length, 0);
    assert.equal((await db.query('select 1 from fee_credit')).rows.length, 0);
  });
});

// ---- The database ----

test('migration 0048 adds one column, can run again, and is written the way the runner reads it', async () => {
  const db = await freshDb();
  // The file as the runner reads it: comments out, split on semicolons.
  const sql = readFileSync(new URL('../src/db/migrations/0048_invite_rules_at.sql', import.meta.url), 'utf8')
    .split('\n')
    .map((line) => (line.includes('--') ? line.slice(0, line.indexOf('--')) : line))
    .join('\n');
  const statements = sql
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean);
  assert.deepEqual(statements, ['alter table coach_invite add column if not exists rules_at timestamptz'], 'one guarded statement, and no other change of shape');
  assert.ok(!sql.includes("'"), 'no string literal');

  const column = await db.query("select data_type, is_nullable, column_default from information_schema.columns where table_name = 'coach_invite' and column_name = 'rules_at'");
  assert.deepEqual(column.rows, [{ data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null }]);
  let dana!: CoachRow;
  await withEnv(CREDIT, async () => {
    dana = await createCoach(db, { phone: null, email: 'dana@example.com', name: 'Dana Lopez', tz: TZ });
    await db.query('insert into coach_payments (coach_id, charges_enabled, checked_at) values ($1, true, now())', [dana.id]);
    assert.ok(await makeInviteLink(db, dana.id, true, new Date('2026-11-30T12:00:00Z')));
  });
  const before = (await db.query('select code, rules_version, rules_at from coach_invite')).rows;
  for (let run = 0; run < 2; run += 1) {
    await db.query("delete from schema_migrations where name = '0048_invite_rules_at.sql'");
    await runMigrations(db);
  }
  assert.deepEqual((await db.query('select code, rules_version, rules_at from coach_invite')).rows, before, 'what was there is kept');
  // A row as it was before the column: no time on it.
  const other = await createCoach(db, { phone: null, email: 'morgan@example.com', name: 'Morgan Shaw', tz: TZ });
  await db.query("insert into coach_invite (coach_id, code, rules_version) values ($1, null, 'links-1')", [other.id]);
  assert.deepEqual((await db.query('select rules_at from coach_invite where coach_id = $1', [other.id])).rows, [{ rules_at: null }]);
  // The checks that pin one level are as they were.
  const checks = await db.query<{ conname: string }>("select conname from pg_constraint where conname in ('coach_inviter_one_level', 'fee_credit_one_level') order by conname");
  assert.deepEqual(checks.rows.map((r) => r.conname), ['coach_inviter_one_level', 'fee_credit_one_level']);
});
