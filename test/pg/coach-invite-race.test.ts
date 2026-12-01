import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { pauseAfter, raceDb, settle, skipWithoutPostgres, untilWaitingOrDone, type RaceDb } from './helpers.js';
import { createCoach, type CoachRow } from '../../src/domain/auth.js';
import {
  canInvite,
  CoachInviteRequired,
  countAdmitted,
  findInvite,
  getInviteCode,
  INVITE_LINK_FULL,
  listJoinedNames,
  makeInviteLink,
  replaceInviteLink,
  turnOffInviteLink,
} from '../../src/domain/invites.js';
import type { DbClient } from '../../src/db/client.js';

/** Sign-ups through a coach's invite link at the same moment (SPEC.md
 * §9.6), on real Postgres (TEST_DATABASE_URL; skipped without it). While
 * sign-up is invite-only a link lets in five. Each sign-up counts the ones
 * before it and writes its own rows in one transaction, under a lock on
 * the inviting coach, so two at once cannot both take the last place. Each
 * test holds the first one still right after it has taken that lock,
 * starts the second, waits until the second is waiting on a lock (or has
 * finished without one), and only then lets the first go on. */

const RACE = { skip: skipWithoutPostgres, timeout: 60_000 };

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

/** Sign-up is invite-only, and nobody below is on the list. */
const INVITE_ONLY: Record<string, string | undefined> = {
  COACH_INVITE_LINKS: 'on',
  COACH_INVITES: 'tester@example.com',
  COACH_INVITE_LIMIT: undefined,
};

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
 * open, since the coach is not on the list either. */
async function inviterWithLink(name: string): Promise<CoachRow> {
  made += 1;
  const coach = await createCoach(db(), { phone: null, email: `inviter${made}@example.com`, name, tz: 'America/Chicago' });
  await db().query('insert into coach_payments (coach_id, charges_enabled, checked_at) values ($1, true, now())', [coach.id]);
  assert.ok(await makeInviteLink(db(), coach.id), 'the coach has a link');
  return coach;
}

/** One sign-up through the inviting coach's link, on the given client. */
function join(client: DbClient, inviterId: number, name: string): Promise<CoachRow> {
  made += 1;
  return createCoach(client, { phone: null, email: `joined${made}@example.com`, name, tz: 'America/Chicago', invite: { inviterId } });
}

/** The statement that takes the lock on the inviting coach. */
const takesInviteLock = (sql: string) => sql.includes('pg_advisory_xact_lock');

async function joinedNames(inviterId: number): Promise<string[]> {
  const rows = await db().query<{ name: string }>(
    'select c.name from coach_inviter r join coach c on c.id = r.coach_id where r.inviter_id = $1 and r.opened_gate order by r.coach_id',
    [inviterId],
  );
  return rows.rows.map((r) => r.name);
}

test('two sign-ups going for the last place on one link at once: one gets in, the other is told the link is full', RACE, async () => {
  const inviter = await inviterWithLink('Dana Lopez');
  await withEnv(INVITE_ONLY, async () => {
    // Four already let in: one place is left.
    for (const name of ['Earlier One', 'Earlier Two', 'Earlier Three', 'Earlier Four']) await join(db(), inviter.id, name);
    assert.equal(await countAdmitted(db(), inviter.id), 4);

    // The first has taken the lock and has not yet counted.
    const first = pauseAfter(db(), takesInviteLock);
    const a = settle(join(first.db, inviter.id, 'Avery Stone'));
    await first.reached;
    const b = settle(join(db(), inviter.id, 'Blake Ortiz'));
    const second = await untilWaitingOrDone(db(), b).finally(first.release);
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(second, 'waiting', 'the second waited for the lock the first held');
    assert.ok(ra.ok, 'the first got in');
    assert.equal(ra.value.name, 'Avery Stone');
    assert.ok(!rb.ok, 'the second did not');
    assert.ok(rb.error instanceof CoachInviteRequired, 'it was refused, not broken');
    assert.equal(rb.error.message, INVITE_LINK_FULL);

    assert.equal(await countAdmitted(db(), inviter.id), 5, 'five let in, never six');
    assert.deepEqual(await joinedNames(inviter.id), ['Earlier One', 'Earlier Two', 'Earlier Three', 'Earlier Four', 'Avery Stone']);
    const left = await db().query<{ n: number }>("select count(*)::int as n from coach where name = 'Blake Ortiz'");
    assert.equal(left.rows[0].n, 0, 'the one refused left no account behind');

    // And the link stays full for whoever comes next.
    const later = await settle(join(db(), inviter.id, 'Casey Reed'));
    assert.ok(!later.ok && later.error instanceof CoachInviteRequired);
    assert.equal(await countAdmitted(db(), inviter.id), 5);
  });
});

test('with two places left, two sign-ups at once both get in, one after the other', RACE, async () => {
  const inviter = await inviterWithLink('Morgan Shaw');
  await withEnv(INVITE_ONLY, async () => {
    for (const name of ['Before One', 'Before Two', 'Before Three']) await join(db(), inviter.id, name);

    const first = pauseAfter(db(), takesInviteLock);
    const a = settle(join(first.db, inviter.id, 'Devon Hale'));
    await first.reached;
    const b = settle(join(db(), inviter.id, 'Emery Vance'));
    const second = await untilWaitingOrDone(db(), b).finally(first.release);
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(second, 'waiting', 'the second waited its turn');
    assert.ok(ra.ok && rb.ok, 'neither failed');
    assert.equal(await countAdmitted(db(), inviter.id), 5);
    assert.deepEqual(await joinedNames(inviter.id), ['Before One', 'Before Two', 'Before Three', 'Devon Hale', 'Emery Vance']);
  });
});

test("a sign-up through another coach's link does not wait for this one", RACE, async () => {
  const one = await inviterWithLink('Harper Quinn');
  const other = await inviterWithLink('Jordan Pike');
  await withEnv(INVITE_ONLY, async () => {
    // A sign-up through the first coach's link holds that coach's lock.
    const first = pauseAfter(db(), takesInviteLock);
    const a = settle(join(first.db, one.id, 'Finley Brooks'));
    await first.reached;
    const b = settle(join(db(), other.id, 'Gray Nolan'));
    const second = await untilWaitingOrDone(db(), b).finally(first.release);
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(second, 'done', "the lock is one coach's, not everyone's");
    assert.ok(ra.ok && rb.ok, 'neither failed');
    assert.deepEqual(await joinedNames(one.id), ['Finley Brooks']);
    assert.deepEqual(await joinedNames(other.id), ['Gray Nolan']);
  });
});

test('a link is made, found, replaced and turned off on Postgres as it is in tests', RACE, async () => {
  const coach = await inviterWithLink('Quinn Vale');
  await withEnv({ COACH_INVITE_LINKS: 'on', COACH_INVITES: undefined, COACH_INVITE_LIMIT: undefined }, async () => {
    const code = await getInviteCode(db(), coach.id);
    assert.ok(code);
    assert.match(code, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(await canInvite(db(), coach.id), true);
    assert.equal(await makeInviteLink(db(), coach.id), code, 'asking again keeps the link');
    assert.deepEqual(await findInvite(db(), code), { inviterId: coach.id, inviterName: 'Quinn Vale', admitted: 0, limit: 5, full: false });

    const joined = await join(db(), coach.id, 'Riley Park');
    assert.deepEqual(await listJoinedNames(db(), coach.id), ['Riley Park']);
    const row = await db().query<{ inviter_id: number; level: number; opened_gate: boolean }>(
      'select inviter_id, level, opened_gate from coach_inviter where coach_id = $1',
      [joined.id],
    );
    assert.deepEqual(row.rows, [{ inviter_id: coach.id, level: 1, opened_gate: false }], 'sign-up is open here: recorded, and not as let in by the link');

    const next = await replaceInviteLink(db(), coach.id);
    assert.ok(next && next !== code);
    assert.equal(await findInvite(db(), code), null, 'the link before stops at once');
    assert.equal((await findInvite(db(), next))?.inviterId, coach.id);
    await turnOffInviteLink(db(), coach.id);
    assert.equal(await findInvite(db(), next), null);
    assert.equal(await getInviteCode(db(), coach.id), null);
    assert.equal(await replaceInviteLink(db(), coach.id), null, 'nothing to replace while it is off');
    const again = await makeInviteLink(db(), coach.id);
    assert.ok(again && again !== next && again !== code, 'a new code on the same row');
    const kept = await db().query<{ n: number }>('select count(*)::int as n from coach_invite where coach_id = $1', [coach.id]);
    assert.equal(kept.rows[0].n, 1);

    // Clients can no longer pay this coach: no link is made or replaced.
    await db().query('update coach_payments set charges_enabled = false where coach_id = $1', [coach.id]);
    assert.equal(await canInvite(db(), coach.id), false);
    assert.equal(await makeInviteLink(db(), coach.id), null);
    assert.equal(await replaceInviteLink(db(), coach.id), null);
    assert.equal(await getInviteCode(db(), coach.id), again);
  });
});
