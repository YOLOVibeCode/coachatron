import { randomBytes } from 'node:crypto';
import type { DbClient } from '../db/client.js';
import { coachInviteLimit, coachInviteStage, INVITE_COUNTED_MAX, INVITE_LINK_RULES_VERSION, INVITE_RULES_VERSION } from '../config.js';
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

/** The coach's link as the block needs it once an invite can lower a fee:
 * its code, or null while they have none, and whether the coach has
 * accepted the five rules (INVITE_RULES_VERSION). */
export async function getInviteLink(db: DbClient, coachId: number): Promise<{ code: string | null; rulesAccepted: boolean }> {
  const result = await db.query<{ code: string | null; rules_version: string }>(
    'select code, rules_version from coach_invite where coach_id = $1',
    [coachId],
  );
  const row = result.rows[0];
  return { code: row?.code ?? null, rulesAccepted: row?.rules_version === INVITE_RULES_VERSION };
}

/** The rules to record when a coach sends a form of the block: the five
 * when that form showed them (`fiveRulesShown`) and an invite can lower a
 * fee, else the four. It is what the form showed that counts, not what the
 * switch says when the form is sent: a form drawn while an invite changed
 * no fee showed four rules, and records four. */
function rulesToRecord(fiveRulesShown: boolean): string {
  return fiveRulesShown && coachInviteStage() === 'credit' ? INVITE_RULES_VERSION : INVITE_LINK_RULES_VERSION;
}

/** Whether the rules a coach accepts now go on their row, with the time:
 * only when they are not the rules the row has already, and never in place
 * of the five rules, which say more than the four. So the time on a row is
 * when its coach first accepted the rules on it, and it stays through a
 * new link. `$3` is the version accepted now, `$4` the time, and `$5` the
 * five rules' version. */
const RECORDS_RULES_SQL = '(coach_invite.rules_version <> $3::text and coach_invite.rules_version <> $5::text)';

/** "Get your invite link": makes the coach's link and records the rules
 * the form showed above the button, and when. A coach who already has one
 * keeps it, so sending the form twice changes nothing; one whose link was
 * off gets a new code on the same row. Null when the coach may not have a
 * link yet. One statement, so two requests at once end with the same link. */
export async function makeInviteLink(db: DbClient, coachId: number, fiveRulesShown = false, now: Date = new Date()): Promise<string | null> {
  const result = await db.query<{ code: string | null }>(
    `insert into coach_invite (coach_id, code, rules_version, rules_at)
     select $1::int, $2::text, $3::text, $4::timestamptz where ${CAN_INVITE_SQL}
     on conflict (coach_id) do update set
       rules_version = case when coach_invite.code is null and ${RECORDS_RULES_SQL} then excluded.rules_version else coach_invite.rules_version end,
       rules_at = case when coach_invite.code is null and ${RECORDS_RULES_SQL} then excluded.rules_at else coach_invite.rules_at end,
       off_at = case when coach_invite.code is null then null else coach_invite.off_at end,
       code = coalesce(coach_invite.code, excluded.code)
     returning code`,
    [coachId, newInviteCode(), rulesToRecord(fiveRulesShown), now.toISOString(), INVITE_RULES_VERSION],
  );
  return result.rows[0]?.code ?? null;
}

/** "Get a new link": the address before stops working with this statement.
 * When the form listed the five rules for a coach who had not accepted
 * them, they are recorded with the time. Otherwise the rules on the row
 * and their time stay: that form lists none. Only a link that exists is
 * replaced; with none (turned off, or a form left open from before)
 * nothing is made and this answers null. */
export async function replaceInviteLink(db: DbClient, coachId: number, fiveRulesShown = false, now: Date = new Date()): Promise<string | null> {
  const result = await db.query<{ code: string | null }>(
    `update coach_invite set code = $2,
       rules_version = case when ${RECORDS_RULES_SQL} then $3::text else coach_invite.rules_version end,
       rules_at = case when ${RECORDS_RULES_SQL} then $4::timestamptz else coach_invite.rules_at end,
       off_at = null
     where coach_id = $1 and code is not null and ${CAN_INVITE_SQL}
     returning code`,
    [coachId, newInviteCode(), rulesToRecord(fiveRulesShown), now.toISOString(), INVITE_RULES_VERSION],
  );
  return result.rows[0]?.code ?? null;
}

/** "Show my invite link": a coach whose link was made under the four rules
 * has read the five, which is recorded with the time. The link keeps its
 * code. Only for a form that showed the five, once an invite can lower a
 * fee. */
export async function acceptInviteRules(db: DbClient, coachId: number, fiveRulesShown: boolean, now: Date = new Date()): Promise<void> {
  if (rulesToRecord(fiveRulesShown) !== INVITE_RULES_VERSION) return;
  await db.query('update coach_invite set rules_version = $2, rules_at = $3 where coach_id = $1 and code is not null and rules_version <> $2', [
    coachId,
    INVITE_RULES_VERSION,
    now.toISOString(),
  ]);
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

/** A coach who counts for the coach who invited them: they were told that
 * their client payments lower that coach's fee, and it has not been ended.
 * `r` is their coach_inviter row. Only a payment to a coach who counts
 * gives the inviting coach fee credit (inviteCredit.ts). */
export const COUNTS_SQL = 'r.notice_at is not null and r.ended_at is null';

/** A coach who joined with a link while an invite changed no fee, and has
 * not yet been told what it changes now: the card on their Payments screen
 * asks. `r` is their coach_inviter row. */
export const NOT_TOLD_YET_SQL = 'r.notice_version is null and r.notice_at is null and r.ended_at is null';

/** How many coaches count for an inviting coach. To let one more count,
 * read it inside a transaction under lockInviter. */
export async function countCounted(db: DbClient, inviterId: number): Promise<number> {
  const result = await db.query<{ n: number }>(`select count(*)::int as n from coach_inviter r where r.inviter_id = $1 and ${COUNTS_SQL}`, [
    inviterId,
  ]);
  return Number(result.rows[0]?.n ?? 0);
}

/** The transaction lock that lets one sign-up at a time through a coach's
 * link check the count and write its row under it: this number with the
 * inviting coach's id. The same lock is held to let one more coach count
 * for the inviting coach. Any fixed number works; it only has to be the same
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
  /** Only once an invite can lower a fee (COACH_INVITE_LINKS is "credit"):
   * how many coaches count for the inviting coach. */
  counted?: number;
  /** Only then: another coach can still count for the inviting coach
   * (fewer than INVITE_COUNTED_MAX do), so the sign-up forms tell this
   * person about that coach's fee. */
  canCount?: boolean;
}

/** The link a code belongs to; null while invite links are off, for text
 * not shaped like a code, and for a link that was never made, was replaced
 * or was turned off. */
export async function findInvite(db: DbClient, code: string): Promise<FoundInvite | null> {
  if (coachInviteStage() === 'off' || !isInviteCode(code)) return null;
  return readInvite(db, 'i.code = $1', code);
}

/** The invite of the coach a start link was asked for on (SPEC.md §9.6):
 * found by the coach, not by a code, since the code is kept nowhere but its
 * own row. A link that was replaced still names its coach, as the text went
 * out while it worked; a link that was turned off names nobody. Null while
 * invite links are off. */
export async function findInviteByInviter(db: DbClient, inviterId: number): Promise<FoundInvite | null> {
  if (coachInviteStage() === 'off') return null;
  return readInvite(db, 'i.coach_id = $1 and i.code is not null', inviterId);
}

async function readInvite(db: DbClient, where: string, key: string | number): Promise<FoundInvite | null> {
  const stage = coachInviteStage();
  // How many coaches count for the inviting coach is read only once an
  // invite can lower a fee, and then in this same statement.
  const counted =
    stage === 'credit' ? `,\n            (select count(*) from coach_inviter r where r.inviter_id = c.id and ${COUNTS_SQL})::int as counted` : '';
  const result = await db.query<{ id: number; name: string; admit_limit: number | null; admitted: number; counted?: number }>(
    `select c.id, c.name, i.admit_limit,
            (select count(*) from coach_inviter r where r.inviter_id = c.id and r.opened_gate)::int as admitted${counted}
     from coach_invite i join coach c on c.id = i.coach_id
     where ${where}`,
    [key],
  );
  const row = result.rows[0];
  if (!row) return null;
  const admitted = Number(row.admitted);
  const limit = row.admit_limit ?? coachInviteLimit();
  const found: FoundInvite = { inviterId: row.id, inviterName: row.name, admitted, limit, full: coachInvitesOn() && admitted >= limit };
  if (stage !== 'credit') return found;
  const nowCounted = Number(row.counted ?? 0);
  return { ...found, counted: nowCounted, canCount: nowCounted < INVITE_COUNTED_MAX };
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

/** The same coaches once an invite can lower a fee, each with whether they
 * have yet to be told what it changes (NOT_TOLD_YET_SQL): the block lists
 * those apart. Nothing here says who counts. */
export async function listJoined(db: DbClient, inviterId: number): Promise<Array<{ name: string; notToldYet: boolean }>> {
  const result = await db.query<{ name: string; not_told_yet: boolean }>(
    `select c.name, (${NOT_TOLD_YET_SQL}) as not_told_yet
     from coach_inviter r join coach c on c.id = r.coach_id
     where r.inviter_id = $1 order by r.created_at, r.coach_id`,
    [inviterId],
  );
  return result.rows.map((row) => ({ name: row.name, notToldYet: row.not_told_yet === true }));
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

/** Signs a name is written with whose plain form is other letters: the
 * ordinal signs of Spanish and Portuguese ("Mª José", "1º") and the trade
 * mark sign. They stay as typed. */
const KEEPS_ITS_FORM = new Set(['\u00AA', '\u00BA', '\u2122']);

/** A character written another way, put in its plain form (its NFKC form)
 * where the rules below look for the plain form. That is when the plain
 * form is plain ASCII (a fullwidth, circled or mathematical letter or
 * digit, a fullwidth @ or full stop), when it holds a digit or the full
 * stop of Chinese and Japanese (a fraction, a stop set for vertical
 * writing), and when the character is a sign that stands for letters (a
 * circled or squared word). Anything else is part of how the name is
 * spelled and stays as typed: a letter whose other form is still letters
 * (Thai and Lao sara am, the Armenian ew, an old form of a kanji) and an
 * accent that stands alone (the acute accent some type for an apostrophe).
 * Each character is taken alone, so a letter typed as a letter and an
 * accent stays that way too. */
function inPlainForm(text: string): string {
  return text.replace(/[\u0080-\u{10FFFF}]/gu, (char) => {
    if (KEEPS_ITS_FORM.has(char)) return char;
    const plain = char.normalize('NFKC');
    const lookedFor = /^[ -~]+$|[0-9\u3002]/.test(plain) || (!/[\p{L}\p{M}]/u.test(char) && /\p{L}/u.test(plain));
    return lookedFor ? plain : char;
  });
}

/** The scripts whose words are spelled with a joiner (U+200C or U+200D):
 * Arabic, in which Persian and Kurdish names are written, Syriac,
 * Mongolian, and the scripts of India and Sri Lanka. */
const JOINER_SCRIPTS = ['Arab', 'Syrc', 'Mong', 'Deva', 'Beng', 'Guru', 'Gujr', 'Orya', 'Taml', 'Telu', 'Knda', 'Mlym', 'Sinh'];
/** A letter or a mark of one of those scripts. */
const JOINED = `[[\\p{L}\\p{M}]&&[${JOINER_SCRIPTS.map((script) => `\\p{scx=${script}}`).join('')}]]`;
/** A whole emoji, however many code points draw it: a flag, a family, a
 * heart with its colour. A keycap is not one here: its digit is a digit. */
const EMOJI = String.raw`(?=[\p{Extended_Pictographic}\p{Regional_Indicator}])\p{RGI_Emoji}`;
/** Characters that draw nothing or set the direction of the line, and code
 * points that stand for no character: a zero-width space between two
 * digits, an override that turns the sentence around, a filler that counts
 * as a letter and shows as a blank. Two uses of them are part of how a
 * name is written and are kept: a whole emoji, and a joiner between two
 * letters of a script that is spelled with one. Those are matched first,
 * in the group that is put back. A joiner anywhere else, between digits or
 * Latin letters or beside a dot, spells nothing. */
const DRAWS_NOTHING = new RegExp(String.raw`(${EMOJI}|(?<=${JOINED})[\u200C\u200D](?=${JOINED}))|[\p{Cf}\p{DI}\p{Co}\p{Cn}]`, 'gv');
/** One character of a name as it is counted and cut: a whole emoji, or one
 * code point. */
const CHARACTER = new RegExp(`${EMOJI}|[^]`, 'gv');

/** A digit of any script, or a circled one that has no plain form (the
 * dingbat, negative and double circled digits). */
const DIGIT = String.raw`[\p{Nd}\u2776-\u2793\u24EB-\u24FF\u{1F10B}\u{1F10C}]`;
const EACH_DIGIT = new RegExp(DIGIT, 'gu');
/** A run of digits, with the spaces and marks a phone number is written
 * with between them. */
const DIGIT_RUN = new RegExp(String.raw`[+(]*${DIGIT}(?:[\s().+\-/_]*${DIGIT})*\)?`, 'gu');

/** Whether a word reads as a web or email address. It is read in its plain
 * form with the marks and joiners taken out, so an underline or a
 * strike-through under every character hides nothing, and neither does a
 * sign that keeps its form. A letter typed as a letter and an accent is
 * read as that letter. What is shown of any other word is still what was
 * typed. */
function readsAsAddress(word: string): boolean {
  const read = word.normalize('NFKC').replace(/[\p{M}\u200C\u200D]+/gu, '');
  return (
    // A scheme, www. or an @.
    /:\/\/|www\.|@/i.test(read) ||
    // A bare address: example.com, or example.com/page.
    /[\p{L}\p{N}]\.(?:[a-z]{2,24}(?=[^\p{L}\p{N}]|$)|\p{L}{2,}\/)/u.test(read) ||
    // One of the usual endings in any letter case: EXAMPLE.COM. Only the
    // usual ones, so a name written with a dot and a capital is not taken
    // for an address: "J.Smith", "DR.SMITH".
    /[\p{L}\p{N}]\.(?:com|net|org|info|biz|edu|gov|io|co|us|ca)(?=[^\p{L}\p{N}]|$)/iu.test(read)
  );
}

/** What one coach is shown of another coach's name, on the sign-in page and
 * in the Payments block. A name is whatever its coach typed, and it is put
 * into Coachatron's own sentence, so it is cleaned first. The cleaning is
 * best effort. It removes the common ways a name can carry a phone number,
 * or a web or email address, and the characters that draw nothing or turn
 * the line around; words alone can still say anything. What is left keeps
 * its own spelling. Spaces are collapsed and the name is cut to 40
 * characters. When no letter is left, a plain word stands in. */
export function shownCoachName(name: string): string {
  // Only the start can be shown, so only the start is read. A character put
  // in its plain form can become several, so the start is taken again: the
  // rules below cost more the longer the text is.
  const read = startOf(inPlainForm(startOf(name)))
    // Control characters, a tab or a line break among them, are spaces.
    .replace(/\p{Cc}/gu, ' ')
    .replace(DRAWS_NOTHING, '$1')
    // The full stop of Chinese and Japanese, full or half width, which can
    // stand in for a dot.
    .replace(/[\u3002\uFF61]/g, '.')
    .replace(/\S+/g, (word) => (readsAsAddress(word) ? ' ' : word))
    // Any other dot between letters gets a space after it, so what is left
    // cannot be read as an address: "J.Smith" becomes "J. Smith". Marks on
    // the letter or on the dot stay where they are.
    .replace(/(?<=[\p{L}\p{N}]\p{M}*)(\.\p{M}*)(?=\p{L})/gu, '$1 ');
  // Seven or more digits anywhere in the name, of any script or style,
  // however they are grouped or split: every run of digits is taken out,
  // with the spaces and marks a phone number is written with. Fewer are
  // left alone, so "Coach 23" stays. The count is over the whole name, so
  // one that holds seven digits for another reason, four age groups say,
  // loses them too.
  const digits = read.match(EACH_DIGIT)?.length ?? 0;
  const cleaned = (digits >= PHONE_NUMBER_DIGITS ? read.replace(DIGIT_RUN, ' ') : read).replace(/\s+/g, ' ').trim();
  const clipped = (cleaned.match(CHARACTER) ?? [])
    .slice(0, SHOWN_NAME_MAX)
    .join('')
    // The cut can fall just after a joiner, which then spells nothing.
    .replace(/[\u200C\u200D]$/, '')
    .trim();
  return /\p{L}/u.test(clipped) ? clipped : SHOWN_NAME_FALLBACK;
}

// ---- Limits ----

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Invite links opened from one address, working or not. A link's code is
 * never part of a counter's key. */
export const INVITE_LOOKUP_LIMITS: LimitRule[] = [{ bucket: 'invite-ip-hour', windowMs: HOUR_MS, max: 60 }];

/** Tap-to-send replies to one coach in a UTC day. The other person's
 * number is never a counter key. */
export const INVITE_BY_TEXT_LIMITS: LimitRule[] = [{ bucket: 'invite-by-text-day', windowMs: DAY_MS, max: 10 }];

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
