import { randomBytes } from 'node:crypto';
import type { DbClient } from '../db/client.js';
import { coachInviteLimit, coachInviteStage, INVITE_LINK_RULES_VERSION } from '../config.js';
import { parseCookies } from '../lib/cookies.js';
import { contactValue, normalizeEmail, parseContact, type Contact } from './auth.js';
import { normalizePhone } from './auth.js';
import type { LimitRule } from './requestLimits.js';

/** Shown on the landing and sign-in pages while `COACH_INVITES` is set. */
export const INVITE_ONLY_PAGE = 'Invite-only while we test';

/** Sign-in and start-form message when the contact is not on the list. */
export const INVITE_ONLY_SIGNIN = 'Coachatron is invite-only while we test';

/** Body of the unknown-number reply. `composeText` adds the brand and STOP. */
export const INVITE_ONLY_SMS =
  "We're invite-only while we test. Ask for an invite at support@coachatron.com.";

/** True when production-style invite-only sign-up is on: `COACH_INVITES` is
 * a non-empty list. Unset or blank (dev, UAT, tests) leaves sign-up open. */
export function coachInvitesOn(): boolean {
  return (process.env.COACH_INVITES ?? '').trim() !== '';
}

/** Normalized `email:…` / `phone:…` keys from `COACH_INVITES`, or null when
 * the gate is off. Invalid entries are skipped. */
function inviteKeys(): Set<string> | null {
  const raw = (process.env.COACH_INVITES ?? '').trim();
  if (!raw) return null;
  const keys = new Set<string>();
  for (const part of raw.split(',')) {
    const contact = parseContact(part);
    if (contact) keys.add(`${contact.kind}:${contactValue(contact)}`);
  }
  return keys;
}

/** Whether this contact may create an account, or is already allowed because
 * the gate is off. Existing coaches skip this and sign in as they do today. */
export function isInvited(contact: Contact): boolean {
  const keys = inviteKeys();
  if (keys === null) return true;
  const normalized = parseContact(contactValue(contact));
  if (!normalized) return false;
  return keys.has(`${normalized.kind}:${contactValue(normalized)}`);
}

/** Whether `createCoach` may insert this phone and/or email. Either one on
 * the list is enough; both missing is a refusal while the gate is on. */
export function signupAllowed(phone: string | null, email: string): boolean {
  const keys = inviteKeys();
  if (keys === null) return true;
  const nphone = phone ? normalizePhone(phone) : null;
  if (nphone && keys.has(`phone:${nphone}`)) return true;
  const nemail = normalizeEmail(email);
  if (nemail && keys.has(`email:${nemail}`)) return true;
  return false;
}

export class CoachInviteRequired extends Error {
  constructor(message: string = INVITE_ONLY_SIGNIN) {
    super(message);
    this.name = 'CoachInviteRequired';
  }
}

// ---- A coach's invite link (SPEC.md §9.6) ----
//
// A coach who can take payments gets one link, coachatron.com/i/<code>, and
// sends it themselves to a coach they know. Opening it sets a cookie that
// holds the code; at sign-up the cookie records who invited the new coach
// and, while sign-up is invite-only, lets them in. Coachatron sends nothing
// for it. The environment list above (`COACH_INVITES`) works as before.

/** The cookie a visitor who opened a coach's link carries: the link's code. */
export const INVITE_COOKIE = 'cx_invite';
/** How long that cookie lasts: 30 days. */
export const INVITE_COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

/** What a sign-up gate answers once a coach's link has let in as many
 * sign-ups as it may, while sign-up is invite-only. */
export const INVITE_LINK_FULL =
  'That invite link cannot let in more coaches right now. Ask for an invite at support@coachatron.com.';

/** 16 random bytes, URL-safe: 22 characters. */
function newInviteCode(): string {
  return randomBytes(16).toString('base64url');
}

/** True for text shaped like a link's code. Anything else is never looked up. */
export function isInviteCode(value: string): boolean {
  return /^[A-Za-z0-9_-]{22}$/.test(value);
}

/** A coach may get or replace a link once clients can pay them: the saved
 * answer from the relay, whether the payment account is a test or a live
 * one. `$1` is the coach's id. */
const CAN_INVITE_SQL = 'exists (select 1 from coach_payments p where p.coach_id = $1 and p.charges_enabled = true)';

export async function canInvite(db: DbClient, coachId: number): Promise<boolean> {
  const result = await db.query<{ ok: boolean }>(`select ${CAN_INVITE_SQL} as ok`, [coachId]);
  return result.rows[0]?.ok === true;
}

/** The code of the coach's link, or null while they have none. */
export async function getInviteCode(db: DbClient, coachId: number): Promise<string | null> {
  const result = await db.query<{ code: string | null }>('select code from coach_invite where coach_id = $1', [coachId]);
  return result.rows[0]?.code ?? null;
}

/** "Get your invite link": makes the coach's link and records the rules
 * they read. A coach who already has one keeps it, so sending the form
 * twice changes nothing; one whose link was off gets a new code on the same
 * row. Null when the coach may not have a link yet. One statement, so two
 * requests at once end with the same link. */
export async function makeInviteLink(db: DbClient, coachId: number): Promise<string | null> {
  const result = await db.query<{ code: string | null }>(
    `insert into coach_invite (coach_id, code, rules_version)
     select $1::int, $2::text, $3::text where ${CAN_INVITE_SQL}
     on conflict (coach_id) do update set
       rules_version = case when coach_invite.code is null then excluded.rules_version else coach_invite.rules_version end,
       off_at = case when coach_invite.code is null then null else coach_invite.off_at end,
       code = coalesce(coach_invite.code, excluded.code)
     returning code`,
    [coachId, newInviteCode(), INVITE_LINK_RULES_VERSION],
  );
  return result.rows[0]?.code ?? null;
}

/** "Get a new link": the address before stops working with this statement.
 * Only a link that exists is replaced; with none (turned off, or a form
 * left open from before) nothing is made and this answers null. */
export async function replaceInviteLink(db: DbClient, coachId: number): Promise<string | null> {
  const result = await db.query<{ code: string | null }>(
    `update coach_invite set code = $2, rules_version = $3, off_at = null
     where coach_id = $1 and code is not null and ${CAN_INVITE_SQL}
     returning code`,
    [coachId, newInviteCode(), INVITE_LINK_RULES_VERSION],
  );
  return result.rows[0]?.code ?? null;
}

/** "Turn off": the address stops working. The row stays, with who joined. */
export async function turnOffInviteLink(db: DbClient, coachId: number): Promise<void> {
  await db.query('update coach_invite set code = null, off_at = now() where coach_id = $1 and code is not null', [coachId]);
}

/** How many sign-ups a coach's link may let in while sign-up is
 * invite-only: their own limit when one is set, else the default. */
export async function inviteAdmitLimit(db: DbClient, inviterId: number): Promise<number> {
  const result = await db.query<{ admit_limit: number | null }>('select admit_limit from coach_invite where coach_id = $1', [
    inviterId,
  ]);
  return result.rows[0]?.admit_limit ?? coachInviteLimit();
}

/** How many sign-ups a coach's link has let in: the coaches it is what let
 * sign up. A coach who could have signed up without it is not counted. */
export async function countAdmitted(db: DbClient, inviterId: number): Promise<number> {
  const result = await db.query<{ n: number }>(
    'select count(*)::int as n from coach_inviter where inviter_id = $1 and opened_gate',
    [inviterId],
  );
  return Number(result.rows[0]?.n ?? 0);
}

/** The transaction lock that lets one sign-up at a time through a coach's
 * link check the count and write its row under it: this number with the
 * inviting coach's id. Any fixed number works; it only has to be the same
 * everywhere. Postgres keeps two-number locks apart from one-number ones
 * (VISITOR_TEXT_LOCK in outbound.ts). */
const INVITE_LOCK_CLASS = 7_316_045;

/** Call inside a transaction: waits for any other sign-up through the same
 * coach's link, and holds until the transaction ends. */
export async function lockInviter(tx: DbClient, inviterId: number): Promise<void> {
  await tx.query('select pg_advisory_xact_lock($1::int, $2::int)', [INVITE_LOCK_CLASS, inviterId]);
}

/** Records that a new coach signed up with another coach's link. */
export async function recordInviter(tx: DbClient, coachId: number, inviterId: number, openedGate: boolean): Promise<void> {
  await tx.query('insert into coach_inviter (coach_id, inviter_id, level, opened_gate) values ($1, $2, 1, $3)', [
    coachId,
    inviterId,
    openedGate,
  ]);
}

export interface FoundInvite {
  inviterId: number;
  /** As the coach typed it. Show it only through shownCoachName. */
  inviterName: string;
  /** Sign-ups the link has let in while sign-up was invite-only. */
  admitted: number;
  limit: number;
  /** Sign-up is invite-only and the link has let in as many as it may. */
  full: boolean;
}

/** The link a code belongs to; null while invite links are off, for text
 * not shaped like a code, and for a link that was never made, was replaced
 * or was turned off. */
export async function findInvite(db: DbClient, code: string): Promise<FoundInvite | null> {
  if (coachInviteStage() === 'off' || !isInviteCode(code)) return null;
  const result = await db.query<{ id: number; name: string; admit_limit: number | null; admitted: number }>(
    `select c.id, c.name, i.admit_limit,
            (select count(*) from coach_inviter r where r.inviter_id = c.id and r.opened_gate)::int as admitted
     from coach_invite i join coach c on c.id = i.coach_id
     where i.code = $1`,
    [code],
  );
  const row = result.rows[0];
  if (!row) return null;
  const admitted = Number(row.admitted);
  const limit = row.admit_limit ?? coachInviteLimit();
  return { inviterId: row.id, inviterName: row.name, admitted, limit, full: coachInvitesOn() && admitted >= limit };
}

/** The invite a visitor's cookies hold, if it still works. No query when
 * the cookie is absent. */
export async function inviteFromCookies(db: DbClient, cookieHeader: string | undefined): Promise<FoundInvite | null> {
  const code = parseCookies(cookieHeader)[INVITE_COOKIE];
  return code ? findInvite(db, code) : null;
}

/** What a sign-up gate answers a person who is not on the list: nothing
 * when their invite lets them in, the link-full words when it cannot let in
 * more, and the invite-only words with no invite. */
export function inviteRefusal(invite: FoundInvite | null): string | null {
  if (!invite) return INVITE_ONLY_SIGNIN;
  return invite.full ? INVITE_LINK_FULL : null;
}

/** The invite as a sign-up uses it: the one found, unless its link cannot
 * let in more coaches. Only this one is named on the sign-up forms ("NAME
 * invited you to Coachatron.") and only this one is recorded with the new
 * account, so nobody is recorded as invited by a coach no form named. */
export function usableInvite(invite: FoundInvite | null): FoundInvite | null {
  return invite && !invite.full ? invite : null;
}

/** The names of the coaches who signed up with this coach's link, in the
 * order they joined, as they typed them. */
export async function listJoinedNames(db: DbClient, inviterId: number): Promise<string[]> {
  const result = await db.query<{ name: string }>(
    `select c.name from coach_inviter r join coach c on c.id = r.coach_id
     where r.inviter_id = $1 order by r.created_at, r.coach_id`,
    [inviterId],
  );
  return result.rows.map((row) => row.name);
}

const SHOWN_NAME_MAX = 40;
/** How much of a stored name is read before it is cleaned and cut. */
const SHOWN_NAME_READ = 200;
const SHOWN_NAME_FALLBACK = 'A coach';
/** A name with this many digits in it is taken to carry a phone number. */
const PHONE_NUMBER_DIGITS = 7;

/** The start of a text, which is all of a name that is read. The cut can
 * leave half of a two-part character behind, which is dropped. */
function startOf(text: string): string {
  return text.slice(0, SHOWN_NAME_READ).replace(/\p{Cs}/gu, '');
}

/** What one coach is shown of another coach's name, on the sign-in page and
 * in the Payments block. A name is whatever its coach typed, and it is put
 * into Coachatron's own sentence, so it is cleaned first. The cleaning is
 * best effort. It removes the common ways a name can carry a phone number,
 * or a web or email address, and the characters that draw nothing or turn
 * the line around; words alone can still say anything. Spaces are
 * collapsed and the name is cut to 40 characters. When no letter is left,
 * a plain word stands in. */
export function shownCoachName(name: string): string {
  // Only the start can be shown, so only the start is read. Other ways to
  // write a character are then made into the usual one (a fullwidth or
  // circled digit into a digit, a fullwidth @ or full stop into the plain
  // one). That can make one character into several, so the start is taken
  // again: the rules below cost more the longer the text is.
  const read = startOf(startOf(name).normalize('NFKC'))
    // Control characters, a tab or a line break among them, are spaces.
    .replace(/\p{Cc}/gu, ' ')
    // Characters that draw nothing or set the direction of the line, and
    // code points that stand for no character: a zero-width space between
    // two digits, an override that turns the sentence around, a filler
    // that counts as a letter and shows as a blank.
    .replace(/[\p{Cf}\p{DI}\p{Co}\p{Cn}]/gu, '')
    // The full stop of Chinese and Japanese, full or half width, which can
    // stand in for a dot.
    .replace(/[\u3002\uFF61]/g, '.')
    // A word with a scheme, www. or an @ in it.
    .replace(/\S*(?::\/\/|www\.|@)\S*/gi, ' ')
    // A bare address: example.com, or example.com/page.
    .replace(/\S*[\p{L}\p{N}]\.(?:[a-z]{2,24}(?=[^\p{L}\p{N}]|$)|\p{L}{2,}\/)\S*/gu, ' ')
    // Any other dot between letters gets a space after it, so what is left
    // cannot be read as an address: "J.Smith" becomes "J. Smith".
    .replace(/(?<=[\p{L}\p{N}])\.(?=\p{L})/gu, '. ');
  // Seven or more digits anywhere in the name, of any script, however they
  // are grouped or split: every run of digits is taken out, with the
  // spaces and marks a phone number is written with. Fewer are left alone,
  // so "Coach 23" stays.
  const digits = read.match(/\p{Nd}/gu)?.length ?? 0;
  const cleaned = (digits >= PHONE_NUMBER_DIGITS ? read.replace(/[+(]*\p{Nd}(?:[\s().+\-/_]*\p{Nd})*\)?/gu, ' ') : read)
    .replace(/\s+/g, ' ')
    .trim();
  const clipped = Array.from(cleaned).slice(0, SHOWN_NAME_MAX).join('').trim();
  return /\p{L}/u.test(clipped) ? clipped : SHOWN_NAME_FALLBACK;
}

// ---- Limits ----

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Invite links opened from one address, working or not. A link's code is
 * never part of a counter's key. */
export const INVITE_LOOKUP_LIMITS: LimitRule[] = [{ bucket: 'invite-ip-hour', windowMs: HOUR_MS, max: 60 }];

/** Sign-in codes asked for by people one coach's link lets in, from every
 * address together. A link that reached the wrong hands can then set off
 * only so many texts and emails: fewer than the app-wide ceiling on texts
 * to people who are not signed in (visitorTextLimits in config.ts, 30 an
 * hour and 100 a day unless changed), so it cannot use that up for
 * everyone else. A link lets in a handful of coaches, each asking for a
 * code or two. */
export const INVITE_CODE_LIMITS: LimitRule[] = [
  { bucket: 'invite-code-hour', windowMs: HOUR_MS, max: 10 },
  { bucket: 'invite-code-day', windowMs: DAY_MS, max: 20 },
];

/** The counter key for one coach's link: the coach's id, never the code,
 * so the code is written nowhere but its own row. A new link counts with
 * the one it replaced. */
export function inviteCodeKey(inviterId: number): string {
  return `inviter:${inviterId}`;
}
