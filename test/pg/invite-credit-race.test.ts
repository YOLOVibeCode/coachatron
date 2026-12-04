import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { pauseAfter, raceDb, settle, skipWithoutPostgres, untilWaitingOrDone, within, type RaceDb } from './helpers.js';
import { withRelay } from '../helpers/relay.js';
import { withServer } from '../helpers/server.js';
import { seedCoachWithSession, type SeededSession } from '../helpers/fixtures.js';
import { bookOnline, postCheckout } from '../helpers/booking.js';
import { buyerFromLocation, postStorePaid } from '../helpers/store-event.js';
import { paymentFee } from '../helpers/fee-credit.js';
import { createCoach, type CoachRow } from '../../src/domain/auth.js';
import { createPendingBooking } from '../../src/domain/pricing.js';
import { availableFeeCredit, repairPaymentFees, settlePaidFee, type PaidFeeFacts } from '../../src/domain/feeCredit.js';
import { answerInviteNotice } from '../../src/domain/inviteCredit.js';
import { countCounted, makeInviteLink } from '../../src/domain/invites.js';
import { INVITE_COUNTED_MAX } from '../../src/config.js';
import type { DbClient } from '../../src/db/client.js';

// The fees in this file were worked out by hand at 5%, before the rate became
// 2% (2026-12-03). The logic does not depend on the rate, so the file keeps
// working at 5%: each test file runs in its own process, and the rate is read
// at call time.
process.env.PLATFORM_FEE_BPS = '500';

/** Fee credit from invited coaches at the same moment (SPEC.md §9.6), on
 * real Postgres (TEST_DATABASE_URL; skipped without it). At most 25
 * coaches count for one inviting coach: a sign-up, and an OK on the
 * Payments card, each count the ones before and write their own rows in
 * one transaction under a lock on the inviting coach, so two at once
 * cannot both take the last place. A payment's fee record and the fee
 * credit it gives are written in one transaction too, so two events for
 * one payment give one row. Each test holds the first of two still at the
 * moment that matters, starts the second, sees whether it waits, and only
 * then lets the first go on.
 *
 * No wait here is without an end. Were a lock to stop working, or to be
 * waited for without a limit, the test that shows it fails within WAIT_MS,
 * the first is let go all the same, and nothing is left waiting on the
 * database when the file is done. */

const RACE = { skip: skipWithoutPostgres, timeout: 60_000 };
const WAIT_MS = 15_000;
const TZ = 'America/Chicago';

let race: RaceDb | null = null;
const db = (): DbClient => {
  assert.ok(race, 'the race database is set up');
  return race.db;
};

before(async () => {
  if (!skipWithoutPostgres) race = await raceDb();
});
after(async () => {
  await race?.close();
});

/** An invite can lower a fee, outside production, with open sign-up and no
 * Slack channel. */
const CREDIT: Record<string, string | undefined> = {
  COACH_INVITE_LINKS: 'credit',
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

/** A coach clients can pay, with an invite link got from a form that
 * listed the rules of the stage the test is in, at `at` (now by default). */
async function inviterWithLink(name: string, at?: Date): Promise<CoachRow> {
  made += 1;
  const coach = await createCoach(db(), { phone: null, email: `inviter${made}@example.com`, name, tz: TZ });
  await db().query('insert into coach_payments (coach_id, charges_enabled, checked_at) values ($1, true, now())', [coach.id]);
  assert.ok(await makeInviteLink(db(), coach.id, true, at), 'the coach has a link');
  return coach;
}

/** One sign-up through the inviting coach's link, on the given client,
 * whose form showed the long notice (or none). */
function join(client: DbClient, inviterId: number, name: string, shown: 'long' | null = 'long'): Promise<CoachRow> {
  made += 1;
  return createCoach(client, { phone: null, email: `joined${made}@example.com`, name, tz: TZ, invite: { inviterId, shown } });
}

/** The statement that takes the lock on the inviting coach. */
const takesInviteLock = (sql: string) => sql.includes('pg_advisory_xact_lock');

interface Told {
  notice_version: string | null;
  told: boolean;
  ended: boolean;
  welcomes: number;
}

/** What a coach's own row says they were told, and how many welcomes they hold. */
async function toldOf(coachId: number): Promise<Told> {
  const rows = await db().query<Told>(
    `select r.notice_version, r.notice_at is not null as told, r.ended_at is not null as ended,
            (select count(*) from fee_credit c where c.coach_id = r.coach_id and c.source = 'welcome')::int as welcomes
     from coach_inviter r where r.coach_id = $1`,
    [coachId],
  );
  return rows.rows[0];
}

const COUNTS: Told = { notice_version: 'v2', told: true, ended: false, welcomes: 1 };
const NEVER_COUNTS: Told = { notice_version: 'v1-nofee', told: false, ended: false, welcomes: 1 };

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Two pieces of work at the same moment. The first runs on a client that
 * holds it still right after the statement `stopAt` picks, the second is
 * started, and `during` runs while the first is still held. Then the first
 * goes on and both finish. Whatever goes wrong on the way, the first is let
 * go and both are waited for, so no transaction outlives the test. */
async function atOnce<A, B, T>(
  stopAt: (sql: string) => boolean,
  first: (client: DbClient) => Promise<A>,
  second: () => Promise<B>,
  during: (second: Promise<Outcome<B>>) => Promise<T>,
): Promise<{ ra: Outcome<A>; rb: Outcome<B>; seen: T }> {
  const held = pauseAfter(db(), stopAt);
  const a = settle(first(held.db));
  let b: Promise<Outcome<B>> | null = null;
  try {
    const stopped = await within(Promise.race([held.reached.then(() => true), a.then(() => false)]), WAIT_MS, 'the first reaching the statement it is held at');
    assert.ok(stopped, 'the first runs the statement it is held at');
    b = settle(second());
    const seen = await during(b);
    held.release();
    const [ra, rb] = await within(Promise.all([a, b]), WAIT_MS, 'both finishing');
    return { ra, rb, seen };
  } finally {
    held.release();
    await within(Promise.all([a, b ?? a]), WAIT_MS, 'both ending').catch(() => {});
  }
}

/** While the first is held: is the second waiting on a lock, or done? */
const waitingOrDone = <B>(second: Promise<Outcome<B>>) => untilWaitingOrDone(db(), second, WAIT_MS);

test('two sign-ups at once for the 25th place that counts: one counts, the other does not, and both get the welcome', RACE, async () => {
  await withEnv(CREDIT, async () => {
    const inviter = await inviterWithLink('Dana Lopez');
    for (let i = 1; i < INVITE_COUNTED_MAX; i += 1) await join(db(), inviter.id, `Earlier ${i}`);
    assert.equal(await countCounted(db(), inviter.id), 24);

    // The first has taken the lock and has not yet counted.
    const { ra, rb, seen } = await atOnce(
      takesInviteLock,
      (client) => join(client, inviter.id, 'Avery Stone'),
      () => join(db(), inviter.id, 'Blake Ortiz'),
      waitingOrDone,
    );
    assert.equal(seen, 'waiting', 'the second waited for the lock the first held');
    assert.ok(ra.ok && rb.ok, 'neither failed: both signed up');
    assert.deepEqual(await toldOf(ra.value.id), COUNTS, 'the first took the last place that counts');
    assert.deepEqual(await toldOf(rb.value.id), NEVER_COUNTS, 'the second was a moment late: it never counts, and gets the welcome all the same');
    assert.equal(await countCounted(db(), inviter.id), 25, '25 count, never 26');

    // And it stays that way for whoever comes next.
    const later = await join(db(), inviter.id, 'Casey Reed');
    assert.deepEqual(await toldOf(later.id), NEVER_COUNTS);
    assert.equal(await countCounted(db(), inviter.id), 25);
    const welcomes = await db().query<{ n: number }>(
      "select count(*)::int as n from fee_credit c join coach_inviter r on r.coach_id = c.coach_id where r.inviter_id = $1 and c.source = 'welcome'",
      [inviter.id],
    );
    assert.equal(welcomes.rows[0].n, 27, 'one welcome for each coach who was told, counted or not');
  });
});

test('with two places left that count, two sign-ups at once both count, one after the other', RACE, async () => {
  await withEnv(CREDIT, async () => {
    const inviter = await inviterWithLink('Morgan Shaw');
    for (let i = 2; i < INVITE_COUNTED_MAX; i += 1) await join(db(), inviter.id, `Before ${i}`);
    assert.equal(await countCounted(db(), inviter.id), 23);
    const { ra, rb, seen } = await atOnce(
      takesInviteLock,
      (client) => join(client, inviter.id, 'Devon Hale'),
      () => join(db(), inviter.id, 'Emery Vance'),
      waitingOrDone,
    );
    assert.equal(seen, 'waiting', 'the second waited its turn');
    assert.ok(ra.ok && rb.ok, 'neither failed');
    assert.deepEqual(await toldOf(ra.value.id), COUNTS);
    assert.deepEqual(await toldOf(rb.value.id), COUNTS);
    assert.equal(await countCounted(db(), inviter.id), 25);
  });
});

/** The statement that counts the coaches who count for an inviting coach. */
const countsThoseWhoCount = (sql: string) => sql.includes('r.notice_at is not null and r.ended_at is null');

test('a sign-up that has counted and not yet written still holds the lock: the next one waits, and counts it', RACE, async () => {
  await withEnv(CREDIT, async () => {
    const inviter = await inviterWithLink('Nora Whitfield');
    for (let i = 1; i < INVITE_COUNTED_MAX; i += 1) await join(db(), inviter.id, `Sooner ${i}`);
    assert.equal(await countCounted(db(), inviter.id), 24);

    // The first has counted 24, and has not yet written that it is the 25th.
    const { ra, rb, seen } = await atOnce(
      countsThoseWhoCount,
      (client) => join(client, inviter.id, 'Oscar Lindgren'),
      () => join(db(), inviter.id, 'Priya Raman'),
      waitingOrDone,
    );
    assert.equal(seen, 'waiting', 'the count and the write are under one lock, in one transaction');
    assert.ok(ra.ok && rb.ok, 'neither failed');
    assert.deepEqual(await toldOf(ra.value.id), COUNTS);
    assert.deepEqual(await toldOf(rb.value.id), NEVER_COUNTS, 'the second counted 25, the first among them');
    assert.equal(await countCounted(db(), inviter.id), 25, '25 count, never 26');

    // The same for the card: an OK that has counted and not yet written.
    const other = await inviterWithLink('Quincy Adeyemi');
    const sage = await joinedBefore(other.id, 'Sage Okonkwo');
    const tess = await joinedBefore(other.id, 'Tess Marlow');
    for (let i = 1; i < INVITE_COUNTED_MAX; i += 1) await join(db(), other.id, `Before the card ${i}`);
    const now = new Date();
    const card = await atOnce(
      countsThoseWhoCount,
      (client) => answerInviteNotice(client, sage.id, 'ok', now),
      () => answerInviteNotice(db(), tess.id, 'ok', now),
      waitingOrDone,
    );
    assert.equal(card.seen, 'waiting');
    assert.ok(card.ra.ok && card.rb.ok, 'neither failed');
    assert.deepEqual(await toldOf(sage.id), COUNTS);
    assert.deepEqual(await toldOf(tess.id), NEVER_COUNTS);
    assert.equal(await countCounted(db(), other.id), 25);
  });
});

test("a sign-up through another coach's link does not wait for this one's count", RACE, async () => {
  await withEnv(CREDIT, async () => {
    const one = await inviterWithLink('Harper Quinn');
    const other = await inviterWithLink('Jordan Pike');
    const { ra, rb, seen } = await atOnce(
      takesInviteLock,
      (client) => join(client, one.id, 'Finley Brooks'),
      () => join(db(), other.id, 'Gray Nolan'),
      waitingOrDone,
    );
    assert.equal(seen, 'done', "the lock is one coach's, not everyone's");
    assert.ok(ra.ok && rb.ok, 'neither failed');
    assert.deepEqual(await toldOf(ra.value.id), COUNTS);
    assert.deepEqual(await toldOf(rb.value.id), COUNTS);
  });
});

/** A coach who joined with the link while an invite changed no fee: the
 * card on their Payments screen is still to ask them. */
async function joinedBefore(inviterId: number, name: string): Promise<CoachRow> {
  let coach: CoachRow | null = null;
  await withEnv(ON, async () => {
    coach = await join(db(), inviterId, name);
  });
  assert.ok(coach);
  return coach;
}

const NOT_ASKED: Told = { notice_version: null, told: false, ended: false, welcomes: 0 };

test('one coach says OK twice at once: told once, with one welcome', RACE, async () => {
  await withEnv(CREDIT, async () => {
    const inviter = await inviterWithLink('Quinn Vale');
    const riley = await joinedBefore(inviter.id, 'Riley Park');
    assert.deepEqual(await toldOf(riley.id), NOT_ASKED);
    const now = new Date();
    const { ra, rb, seen } = await atOnce(
      takesInviteLock,
      (client) => answerInviteNotice(client, riley.id, 'ok', now),
      () => answerInviteNotice(db(), riley.id, 'ok', now),
      waitingOrDone,
    );
    assert.equal(seen, 'waiting', 'the second waited for the lock the first held');
    assert.ok(ra.ok && rb.ok, 'neither failed');
    assert.deepEqual(await toldOf(riley.id), COUNTS, 'told, and one welcome');
    assert.equal(await countCounted(db(), inviter.id), 1);
    assert.equal(await availableFeeCredit(db(), riley.id, new Date()), 1000);
  });
});

test('two coaches say OK at once for the last place that counts: one counts, the other is told only about their own fee, and both get the welcome', RACE, async () => {
  await withEnv(CREDIT, async () => {
    const inviter = await inviterWithLink('Rowan Tate');
    const riley = await joinedBefore(inviter.id, 'Sage Winter');
    const casey = await joinedBefore(inviter.id, 'Toby Marsh');
    for (let i = 1; i < INVITE_COUNTED_MAX; i += 1) await join(db(), inviter.id, `Already ${i}`);
    assert.equal(await countCounted(db(), inviter.id), 24);
    const now = new Date();
    const { ra, rb, seen } = await atOnce(
      takesInviteLock,
      (client) => answerInviteNotice(client, riley.id, 'ok', now),
      () => answerInviteNotice(db(), casey.id, 'ok', now),
      waitingOrDone,
    );
    assert.equal(seen, 'waiting', 'the second waited for the lock the first held');
    assert.ok(ra.ok && rb.ok, 'neither failed');
    assert.deepEqual(await toldOf(riley.id), COUNTS);
    assert.deepEqual(await toldOf(casey.id), NEVER_COUNTS);
    assert.equal(await countCounted(db(), inviter.id), 25, '25 count, never 26');
  });
});

test('a sign-up and an OK on the card at once for the last place that counts: one counts, the other does not, whichever came first', RACE, async () => {
  await withEnv(CREDIT, async () => {
    // The sign-up first. It has counted 24, and has not yet written that it
    // is the 25th, when a coach who joined before says OK.
    const inviter = await inviterWithLink('Ada Brandt');
    const waited = await joinedBefore(inviter.id, 'Bea Calloway');
    for (let i = 1; i < INVITE_COUNTED_MAX; i += 1) await join(db(), inviter.id, `Counted ${i}`);
    assert.equal(await countCounted(db(), inviter.id), 24);
    const first = await atOnce(
      countsThoseWhoCount,
      (client) => join(client, inviter.id, 'Cleo Darrow'),
      () => answerInviteNotice(db(), waited.id, 'ok', new Date()),
      waitingOrDone,
    );
    assert.equal(first.seen, 'waiting', 'the card waits for the lock a sign-up holds: it is one lock for both');
    assert.ok(first.ra.ok && first.rb.ok, 'neither failed');
    assert.deepEqual(await toldOf(first.ra.value.id), COUNTS, 'the sign-up took the last place that counts');
    assert.deepEqual(await toldOf(waited.id), NEVER_COUNTS, 'the OK counted 25, the sign-up among them');
    assert.equal(await countCounted(db(), inviter.id), 25, '25 count, never 26');

    // The other way round: the OK has counted 24 and not yet written, when
    // a new coach signs up.
    const other = await inviterWithLink('Dov Eastman');
    const asked = await joinedBefore(other.id, 'Elin Farrow');
    for (let i = 1; i < INVITE_COUNTED_MAX; i += 1) await join(db(), other.id, `Counting ${i}`);
    assert.equal(await countCounted(db(), other.id), 24);
    const second = await atOnce(
      countsThoseWhoCount,
      (client) => answerInviteNotice(client, asked.id, 'ok', new Date()),
      () => join(db(), other.id, 'Finn Garrity'),
      waitingOrDone,
    );
    assert.equal(second.seen, 'waiting', 'the sign-up waits for the lock the card holds');
    assert.ok(second.ra.ok && second.rb.ok, 'neither failed: the sign-up went through');
    assert.deepEqual(await toldOf(asked.id), COUNTS);
    assert.deepEqual(await toldOf(second.rb.value.id), NEVER_COUNTS);
    assert.equal(await countCounted(db(), other.id), 25, '25 count, never 26');
  });
});

test('OK and No thanks at once end in one of the two, whichever lands first, with at most one welcome', RACE, async () => {
  await withEnv(CREDIT, async () => {
    const inviter = await inviterWithLink('Uma Frost');
    const riley = await joinedBefore(inviter.id, 'Vera Lane');
    const now = new Date();
    // OK has taken the lock and has not yet written. No thanks is one
    // statement and waits for nothing.
    const { ra, rb, seen } = await atOnce(
      takesInviteLock,
      (client) => answerInviteNotice(client, riley.id, 'ok', now),
      () => answerInviteNotice(db(), riley.id, 'no', now),
      waitingOrDone,
    );
    assert.equal(seen, 'done', 'No thanks did not wait');
    assert.ok(ra.ok && rb.ok, 'neither failed');
    assert.deepEqual(await toldOf(riley.id), { notice_version: null, told: false, ended: true, welcomes: 0 });
    assert.equal(await countCounted(db(), inviter.id), 0);

    // The other way round: OK has written and not yet finished. No thanks
    // waits for that row, then finds it answered and changes nothing.
    const casey = await joinedBefore(inviter.id, 'Wren Hart');
    const other = await atOnce(
      (sql) => sql.includes('update coach_inviter'),
      (client) => answerInviteNotice(client, casey.id, 'ok', now),
      () => answerInviteNotice(db(), casey.id, 'no', now),
      waitingOrDone,
    );
    assert.equal(other.seen, 'waiting', 'No thanks waited for the row OK had written');
    assert.ok(other.ra.ok && other.rb.ok, 'neither failed');
    assert.deepEqual(await toldOf(casey.id), COUNTS, 'told, with the welcome, and not ended');
  });
});

/** A coach who was invited and told, at `at` (now by default), whose
 * clients can pay them, with one $60.00 session. */
async function toldCoach(inviterId: number, name: string, at?: Date): Promise<SeededSession> {
  const seed = await seedCoachWithSession(db(), { capacity: 20, priceCents: 6000, name, invite: { inviterId, shown: 'long' }, joinedAt: at });
  // Their welcome is taken out of the way here, so their client payments
  // take the standard fee.
  await db().query("delete from fee_credit where coach_id = $1 and source = 'welcome'", [seed.coach.id]);
  return seed;
}

function facts(seed: SeededSession, paymentRef: string, more: Partial<PaidFeeFacts> = {}): PaidFeeFacts {
  return {
    coachId: seed.coach.id,
    paymentRef,
    amountCents: 6000,
    bookingIds: [],
    checkoutRef: null,
    orderRef: null,
    live: false,
    fromPaymentId: true,
    paidAt: new Date(),
    ...more,
  };
}

async function givenFor(paymentRef: string): Promise<Array<{ coach_id: number; source_coach_id: number; fee_cents: number; amount_cents: number; level: number }>> {
  const rows = await db().query<{ coach_id: number; source_coach_id: number; fee_cents: number; amount_cents: number; level: number }>(
    "select coach_id, source_coach_id, fee_cents, amount_cents, level from fee_credit where source = 'invite' and payment_ref = $1 order by id",
    [paymentRef],
  );
  return rows.rows;
}

test('a paid event and a second one for the same payment at once give one fee record and one fee credit row', RACE, async () => {
  await withEnv(CREDIT, async () => {
    const inviter = await inviterWithLink('Xena Cole');
    const riley = await toldCoach(inviter.id, 'Yara Bell');
    const now = new Date();
    // The first has written the fee record in its transaction and has not
    // yet settled what the payment gives.
    const { ra, rb, seen } = await atOnce(
      (sql) => sql.includes('insert into payment_fee'),
      (client) => settlePaidFee(client, facts(riley, 'ns_pay_race_twice'), now),
      () => settlePaidFee(db(), facts(riley, 'ns_pay_race_twice'), now),
      waitingOrDone,
    );
    assert.equal(seen, 'waiting', 'the second waited for the record the first was writing');
    assert.ok(ra.ok && rb.ok, 'neither failed');
    assert.deepEqual(await givenFor('ns_pay_race_twice'), [{ coach_id: inviter.id, source_coach_id: riley.coach.id, fee_cents: 300, amount_cents: 75, level: 1 }], 'one row');
    assert.equal((await db().query("select 1 from payment_fee where payment_ref = 'ns_pay_race_twice'")).rows.length, 1);
    // A third, later on, changes nothing either.
    await settlePaidFee(db(), facts(riley, 'ns_pay_race_twice'), new Date());
    assert.equal((await givenFor('ns_pay_race_twice')).length, 1);
  });
});

test('two events for one payment delivered at the same moment book once and give one fee credit row', RACE, async () => {
  await withEnv(CREDIT, async () => {
    await withRelay(async (relay) => {
      await withServer(async (base) => {
        const inviter = await inviterWithLink('Zane Okafor');
        const riley = await toldCoach(inviter.id, 'Ines Duarte');
        relay.enableCharges('coachatron', riley.coach.handle);
        const booked = await bookOnline(base, riley.coach.handle, riley.sessionId, 'Alex', '5554441001');
        assert.ok(booked.key, `booked (${booked.status})`);
        const tapped = await postCheckout(base, riley.coach.handle, booked.key, { mode: 'dropin' });
        const userId = buyerFromLocation(tapped.headers.get('location'));
        const event = { userId, amountCents: 6000, paymentId: 'ns_pay_race_http', sellerKey: riley.coach.handle };
        const answers = await within(
          Promise.all([postStorePaid(base, { ...event, eventId: 'rel_evt_race_1' }), postStorePaid(base, { ...event, eventId: 'rel_evt_race_2' })]),
          WAIT_MS,
          'both paid events being answered',
        );
        assert.deepEqual(answers.map((res) => res.status), [200, 200]);
        assert.equal((await db().query("select 1 from booking where charge_id = 'ns_pay_race_http' and status = 'booked'")).rows.length, 1, 'booked once');
        assert.deepEqual([(await paymentFee(db(), 'ns_pay_race_http'))?.fee_cents, (await paymentFee(db(), 'ns_pay_race_http'))?.fee_source], [300, 'rate']);
        assert.deepEqual(await givenFor('ns_pay_race_http'), [{ coach_id: inviter.id, source_coach_id: riley.coach.id, fee_cents: 300, amount_cents: 75, level: 1 }]);
      });
    });
  });
});

test('a paid event does not wait long for a lock its fee credit needs: the payment books after about three seconds, and the tick gives the fee credit later, once', RACE, async () => {
  await withEnv(CREDIT, async () => {
    await withRelay(async (relay) => {
      await withServer(async (base) => {
        const inviter = await inviterWithLink('Petra Novak');
        const riley = await toldCoach(inviter.id, 'Quentin Abara');
        relay.enableCharges('coachatron', riley.coach.handle);
        const booked = await bookOnline(base, riley.coach.handle, riley.sessionId, 'Alex', '5554443001');
        assert.ok(booked.key, `booked (${booked.status})`);
        const tapped = await postCheckout(base, riley.coach.handle, booked.key, { mode: 'dropin' });
        const userId = buyerFromLocation(tapped.headers.get('location'));

        // Something holds the whole fee credit ledger, so nothing can be
        // written to it until that is let go.
        const held = pauseAfter(db(), (sql) => sql.includes('lock table fee_credit'));
        const holding = settle(held.db.transaction!((tx) => tx.query('lock table fee_credit in access exclusive mode')));
        const logged: string[] = [];
        const original = console.error;
        console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '));
        try {
          await within(held.reached, WAIT_MS, 'the ledger being locked');
          const started = Date.now();
          const paid = await within(
            postStorePaid(base, { userId, amountCents: 6000, paymentId: 'ns_pay_race_locked', sellerKey: riley.coach.handle }),
            WAIT_MS,
            'the paid event being answered while the ledger is locked',
          );
          const waited = Date.now() - started;
          assert.equal(paid.status, 200, 'the event is accepted');
          assert.ok(waited >= 2500 && waited < 8000, `it waited about three seconds for the lock, and no longer (${waited} ms)`);
          assert.equal((await db().query("select 1 from booking where charge_id = 'ns_pay_race_locked' and status = 'booked'")).rows.length, 1, 'the payment booked');
          assert.equal(await paymentFee(db(), 'ns_pay_race_locked'), null, 'no fee record without what it settles');
          assert.ok(logged.some((line) => line.includes('payment-fee: the fee was not recorded')), 'and the log says the record was not written');
        } finally {
          console.error = original;
          held.release();
          await within(holding, WAIT_MS, 'the lock being let go').catch(() => {});
        }

        // With the ledger free again the tick writes the record and gives
        // the fee credit, as the event would have, and only once.
        assert.ok((await repairPaymentFees(db(), new Date())) >= 1);
        assert.deepEqual([(await paymentFee(db(), 'ns_pay_race_locked'))?.fee_cents, (await paymentFee(db(), 'ns_pay_race_locked'))?.fee_source], [300, 'rate']);
        const once = [{ coach_id: inviter.id, source_coach_id: riley.coach.id, fee_cents: 300, amount_cents: 75, level: 1 }];
        assert.deepEqual(await givenFor('ns_pay_race_locked'), once);
        await repairPaymentFees(db(), new Date());
        assert.deepEqual(await givenFor('ns_pay_race_locked'), once);
      });
    });
  });
});

test('on Postgres as in tests: only the call that first writes the fee record gives fee credit, not the one that fills in an unknown fee', RACE, async () => {
  await withEnv(CREDIT, async () => {
    // The link was got, and the coach signed up with it, nine days ago: a
    // payment counts only when it was made after both.
    const nineDaysAgo = new Date(Date.now() - 9 * 24 * 60 * 60 * 1000);
    const inviter = await inviterWithLink('Hugo Lindqvist', nineDaysAgo);
    const riley = await toldCoach(inviter.id, 'Mina Petrov', nineDaysAgo);
    const booking = await createPendingBooking(db(), { sessionId: riley.sessionId, capacity: 20, athleteName: 'Alex', contactPhone: '+15554442001', contactEmail: null });
    assert.ok(booking, 'the spot is held');
    // A checkout at a lower fee that the relay answered for this booking: $60.00 at 400 basis points.
    await db().query(
      `insert into fee_checkout
         (coach_id, booking_id, buyer_ref, amount_cents, full_fee_cents, fee_bps, fee_cents, use_cents, status, idem_key, checkout_ref, order_ref, live,
          checked, held_until, answered_at)
       values ($1, $2, 'booking:0:dropin:amt6000', 6000, 300, 400, 240, 60, 'held', $3, 'ns_chk_pgunknown0001', 'ns_ord_pgunknown0001', false, true,
               now() + interval '30 hours', now())`,
      [riley.coach.id, booking.id, `pg-unknown-${booking.id}`],
    );
    const original = console.error;
    console.error = () => {};
    try {
      // The first event does not say which checkout was paid: the fee is unknown.
      await settlePaidFee(db(), facts(riley, 'ns_pay_pg_unknown', { bookingIds: [booking.id] }), new Date());
      assert.deepEqual([(await paymentFee(db(), 'ns_pay_pg_unknown'))?.fee_cents, (await paymentFee(db(), 'ns_pay_pg_unknown'))?.fee_source], [null, 'unknown']);
      assert.deepEqual(await givenFor('ns_pay_pg_unknown'), []);
      // A later one names it. The record is updated, not inserted, and nothing is given.
      await settlePaidFee(db(), facts(riley, 'ns_pay_pg_unknown', { bookingIds: [booking.id], checkoutRef: 'ns_chk_pgunknown0001' }), new Date());
      assert.deepEqual([(await paymentFee(db(), 'ns_pay_pg_unknown'))?.fee_cents, (await paymentFee(db(), 'ns_pay_pg_unknown'))?.fee_source], [240, 'checkout']);
      assert.deepEqual(await givenFor('ns_pay_pg_unknown'), [], 'settled when the record was first written');
    } finally {
      console.error = original;
    }

    // A payment whose first event names its checkout gives a quarter of the lower fee.
    const other = await createPendingBooking(db(), { sessionId: riley.sessionId, capacity: 20, athleteName: 'Bo', contactPhone: '+15554442002', contactEmail: null });
    assert.ok(other);
    await db().query(
      `insert into fee_checkout
         (coach_id, booking_id, buyer_ref, amount_cents, full_fee_cents, fee_bps, fee_cents, use_cents, status, idem_key, checkout_ref, order_ref, live,
          checked, held_until, answered_at)
       values ($1, $2, 'booking:0:dropin:amt6000', 6000, 300, 400, 240, 60, 'held', $3, 'ns_chk_pgnamed000001', 'ns_ord_pgnamed000001', false, true,
               now() + interval '30 hours', now())`,
      [riley.coach.id, other.id, `pg-named-${other.id}`],
    );
    const paidAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    await settlePaidFee(db(), facts(riley, 'ns_pay_pg_named', { bookingIds: [other.id], checkoutRef: 'ns_chk_pgnamed000001', paidAt }), new Date());
    assert.deepEqual(await givenFor('ns_pay_pg_named'), [{ coach_id: inviter.id, source_coach_id: riley.coach.id, fee_cents: 240, amount_cents: 60, level: 1 }]);
    assert.equal(await availableFeeCredit(db(), inviter.id, new Date()), 60, 'usable a week after the payment');
    assert.equal(await availableFeeCredit(db(), inviter.id, new Date(paidAt.getTime() + 6 * 24 * 60 * 60 * 1000)), 0);
    // A payment made a moment before both gives nothing, and one made at
    // that moment gives, here as on the test database: it is the database
    // that compares the times.
    const tooEarly = new Date(nineDaysAgo.getTime() - 1);
    await settlePaidFee(db(), facts(riley, 'ns_pay_pg_too_early', { paidAt: tooEarly }), new Date());
    assert.deepEqual([(await paymentFee(db(), 'ns_pay_pg_too_early'))?.fee_cents, (await paymentFee(db(), 'ns_pay_pg_too_early'))?.fee_source], [300, 'rate']);
    assert.deepEqual(await givenFor('ns_pay_pg_too_early'), []);
    await settlePaidFee(db(), facts(riley, 'ns_pay_pg_in_time', { paidAt: nineDaysAgo }), new Date());
    assert.deepEqual(await givenFor('ns_pay_pg_in_time'), [{ coach_id: inviter.id, source_coach_id: riley.coach.id, fee_cents: 300, amount_cents: 75, level: 1 }]);
    // The database refuses any other level here too.
    await assert.rejects(
      db().query("insert into fee_credit (coach_id, source, payment_ref, level, amount_cents, usable_at) values ($1, 'invite', 'ns_pay_pg_named', 2, 9, now())", [inviter.id]),
      /fee_credit_one_level/,
    );
  });
});
