import crypto from 'node:crypto';
import { inTransaction, type DbClient } from '../db/client.js';
import { postAlert } from '../lib/alerts.js';
import { toE164 } from '../lib/phone.js';
import { OTP_MAX_ATTEMPTS } from '../config.js';
import {
  CoachInviteRequired,
  countAdmitted,
  INVITE_LINK_FULL,
  inviteAdmitLimit,
  lockInviter,
  recordInviter,
  signupAllowed,
} from './invites.js';
import { tellAtSignUp, type NoticeShown } from './inviteCredit.js';

export const OTP_TTL_MINUTES = 10;
const SESSION_TTL_DAYS = 30;

export function normalizePhone(raw: string): string | null {
  return toE164(raw);
}

const EMAIL_MAX_LENGTH = 254;

/** Lowercased and trimmed, or null when it does not look like an address:
 * something, one @, then a domain with a dot inside it. The length is
 * checked first and the rest is plain string work, so a long or odd input
 * costs one pass, never a backtracking regex. */
export function normalizeEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase();
  if (email.length === 0 || email.length > EMAIL_MAX_LENGTH) return null;
  if (/\s/.test(email)) return null;
  const at = email.indexOf('@');
  if (at <= 0 || at !== email.lastIndexOf('@')) return null;
  const domain = email.slice(at + 1);
  return domain.slice(1, -1).includes('.') ? email : null;
}

/** Where a sign-in code goes. Text codes reach only +1 numbers, so email is
 * how a coach anywhere else gets in (SPEC.md §7.1). */
export type Contact = { kind: 'email'; email: string } | { kind: 'phone'; phone: string };

/** One box takes an email or a mobile number. */
export function parseContact(raw: string): Contact | null {
  const value = raw.trim();
  if (value.includes('@')) {
    const email = normalizeEmail(value);
    return email ? { kind: 'email', email } : null;
  }
  const phone = normalizePhone(value);
  return phone ? { kind: 'phone', phone } : null;
}

/** The value a Contact is stored and shown as. */
export function contactValue(contact: Contact): string {
  return contact.kind === 'email' ? contact.email : contact.phone;
}

function asContact(target: string | Contact): Contact {
  return typeof target === 'string' ? { kind: 'phone', phone: target } : target;
}

/** A fresh 6-digit code. Nothing is stored until createOtp. */
export function newOtpCode(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

function hashCode(code: string): string {
  return crypto.createHash('sha256').update(code).digest('hex');
}

function otpColumn(contact: Contact): 'email' | 'phone' {
  return contact.kind === 'email' ? 'email' : 'phone';
}

/** The key request limits count a phone or an email under. */
export function contactKey(contact: Contact): string {
  return `${contact.kind}:${contactValue(contact)}`;
}

/** What a one-time code proves: 'signin', that a coach holds the phone or
 * email they sign in with; 'credits', that a parent at checkout holds the
 * booking's phone, to use its session credits; 'sessions', that a parent
 * holds the mobile whose sessions and credits the My sessions page shows.
 * A code works only for its own purpose. */
export type OtpPurpose = 'signin' | 'credits' | 'sessions';

/** Stores a code for this phone or email and ends every earlier code for
 * it with the same purpose, so one code per purpose is live at a time and
 * asking for a checkout code never ends a sign-in code. Call it once the
 * code has gone out: a request the send limits refuse leaves no code
 * behind. smsConsent keeps the texts box ticked with a text code, to be
 * recorded when the code proves the number. */
export async function createOtp(
  db: DbClient,
  target: string | Contact,
  opts: { code?: string; smsConsent?: boolean; purpose?: OtpPurpose } = {},
): Promise<string> {
  const contact = asContact(target);
  const code = opts.code ?? newOtpCode();
  const purpose = opts.purpose ?? 'signin';
  const expiresAt = new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000);

  await db.query(
    `update otp_code set expires_at = now()
     where ${otpColumn(contact)} = $1 and purpose = $2 and consumed_at is null and expires_at > now()`,
    [contactValue(contact), purpose],
  );
  await db.query('insert into otp_code (phone, email, code_hash, expires_at, sms_consent, purpose) values ($1, $2, $3, $4, $5, $6)', [
    contact.kind === 'phone' ? contact.phone : null,
    contact.kind === 'email' ? contact.email : null,
    hashCode(code),
    expiresAt.toISOString(),
    contact.kind === 'phone' && opts.smsConsent === true,
    purpose,
  ]);

  return code;
}

export type OtpCheck =
  | { ok: true; id: number; smsConsent: boolean }
  /** wrong: try again. used-up: too many wrong tries, ask for a new code.
   * expired: the latest code ran out its time. used: this code already
   * signed someone in. replaced: an older code a newer one ended.
   * none: no live code and none of the above. */
  | { ok: false; reason: 'wrong' | 'used-up' | 'none' | 'expired' | 'used' | 'replaced' };

/** Checks a code against the one live code for this phone or email and
 * purpose. Does not consume it: callers call consumeOtp once the whole
 * submission (including any first-time profile fields) is known to be
 * valid, so a profile validation failure does not burn a code. Each wrong
 * code counts against the live code, which stops working after
 * OTP_MAX_ATTEMPTS. The try is counted before the comparison, so tries sent
 * at once cannot get past the limit. */
export async function checkOtp(db: DbClient, target: string | Contact, code: string, purpose: OtpPurpose = 'signin'): Promise<OtpCheck> {
  const contact = asContact(target);
  const column = otpColumn(contact);
  const taken = await db.query<{ id: number; code_hash: string; sms_consent: boolean; attempts: number }>(
    `update otp_code set attempts = attempts + 1
     where id = (
       select id from otp_code
       where ${column} = $1 and purpose = $3 and consumed_at is null and expires_at > now()
       order by id desc limit 1
     ) and attempts < $2
     returning id, code_hash, sms_consent, attempts`,
    [contactValue(contact), OTP_MAX_ATTEMPTS, purpose],
  );
  const row = taken.rows[0];
  if (!row) {
    if (await hasLiveOtp(db, contact, purpose)) return { ok: false, reason: 'used-up' };
    return { ok: false, reason: await whyNoLiveCode(db, contact, purpose, code) };
  }
  if (sameHash(hashCode(code), row.code_hash)) {
    // The right code is not a wrong try.
    await db.query('update otp_code set attempts = attempts - 1 where id = $1', [row.id]);
    return { ok: true, id: row.id, smsConsent: row.sms_consent };
  }
  if (await matchesReplacedCode(db, contact, purpose, code, row.id)) {
    // An older code from this person is not a guess at the live one.
    await db.query('update otp_code set attempts = attempts - 1 where id = $1', [row.id]);
    return { ok: false, reason: 'replaced' };
  }
  return { ok: false, reason: row.attempts >= OTP_MAX_ATTEMPTS ? 'used-up' : 'wrong' };
}

function sameHash(a: string, b: string): boolean {
  const given = Buffer.from(a, 'hex');
  const stored = Buffer.from(b, 'hex');
  return given.length === stored.length && crypto.timingSafeEqual(given, stored);
}

/** With no live code, the newest code for this person says why: it was
 * used (and this is it), or it ran out its time. A code a newer one ended
 * is never the newest, so it never reads as expired. */
async function whyNoLiveCode(db: DbClient, contact: Contact, purpose: OtpPurpose, code: string): Promise<'used' | 'expired' | 'none'> {
  const latest = await db.query<{ code_hash: string; consumed: boolean }>(
    `select code_hash, consumed_at is not null as consumed from otp_code
     where ${otpColumn(contact)} = $1 and purpose = $2
     order by id desc limit 1`,
    [contactValue(contact), purpose],
  );
  const row = latest.rows[0];
  if (!row) return 'none';
  if (row.consumed) return sameHash(hashCode(code), row.code_hash) ? 'used' : 'none';
  return 'expired';
}

/** True when the code is one a newer code for this person ended in the
 * last OTP_TTL_MINUTES. */
async function matchesReplacedCode(db: DbClient, contact: Contact, purpose: OtpPurpose, code: string, liveId: number): Promise<boolean> {
  const replaced = await db.query<{ id: number }>(
    `select id from otp_code
     where ${otpColumn(contact)} = $1 and purpose = $2 and id < $3 and consumed_at is null and code_hash = $4
       and expires_at > now() - make_interval(mins => $5)
     limit 1`,
    [contactValue(contact), purpose, liveId, hashCode(code), OTP_TTL_MINUTES],
  );
  return replaced.rows.length > 0;
}

/** Uses up a code checkOtp accepted. False when another request already
 * used it, so the same code sent twice at once signs in only once. */
export async function consumeOtp(db: DbClient, otpId: number): Promise<boolean> {
  const result = await db.query<{ id: number }>(
    'update otp_code set consumed_at = now() where id = $1 and consumed_at is null returning id',
    [otpId],
  );
  return result.rows.length > 0;
}

/** True while this phone or email has a code for this purpose that has not
 * been used or expired, whether or not it still takes tries. */
export async function hasLiveOtp(db: DbClient, target: string | Contact, purpose: OtpPurpose = 'signin'): Promise<boolean> {
  const contact = asContact(target);
  const live = await db.query<{ id: number }>(
    `select id from otp_code where ${otpColumn(contact)} = $1 and purpose = $2 and consumed_at is null and expires_at > now() limit 1`,
    [contactValue(contact), purpose],
  );
  return live.rows.length > 0;
}

export async function createCoachSession(db: DbClient, coachId: number): Promise<string> {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);

  await db.query('insert into coach_session (token, coach_id, expires_at) values ($1, $2, $3)', [
    token,
    coachId,
    expiresAt.toISOString(),
  ]);

  return token;
}

/** Ends one signed-in session (one browser); others stay signed in. */
export async function deleteCoachSession(db: DbClient, token: string): Promise<void> {
  await db.query('delete from coach_session where token = $1', [token]);
}

export async function getCoachBySessionToken(db: DbClient, token: string): Promise<number | null> {
  const result = await db.query<{ coach_id: number }>(
    'select coach_id from coach_session where token = $1 and expires_at > now()',
    [token],
  );
  return result.rows.length > 0 ? result.rows[0].coach_id : null;
}

export interface CoachRow {
  id: number;
  handle: string;
  name: string;
  email: string;
  /** True once a code sent to the email was entered. Only a proved email
   * signs in by email; one typed during a phone sign-up starts unproved. */
  email_verified: boolean;
  /** Null for a coach who joined by email and has not added a mobile. */
  phone: string | null;
  tz: string;
  connect_recipient_key: string | null;
  texts_consent_prompt_dismissed_at: string | null;
  public_bio: string | null;
  sessions_place: string | null;
}

const COACH_COLUMNS =
  'id, handle, name, email, email_verified_at is not null as email_verified, phone, tz, connect_recipient_key, texts_consent_prompt_dismissed_at, public_bio, sessions_place';

export const PUBLIC_PAGE_LIMITS = {
  bioChars: 500,
  placeChars: 120,
} as const;

export async function updateCoachPublicPage(
  db: DbClient,
  coachId: number,
  input: { publicBio: string | null; sessionsPlace: string | null },
): Promise<void> {
  await db.query('update coach set public_bio = $2, sessions_place = $3 where id = $1', [
    coachId,
    input.publicBio,
    input.sessionsPlace,
  ]);
}

export function getConnectRecipientKey(coach: Pick<CoachRow, 'handle' | 'connect_recipient_key'>): string {
  return coach.connect_recipient_key ?? coach.handle;
}

export async function findCoachByPhone(db: DbClient, phone: string): Promise<CoachRow | null> {
  const result = await db.query<CoachRow>(`select ${COACH_COLUMNS} from coach where phone = $1`, [phone]);
  return result.rows[0] ?? null;
}

/** The coach a relay seller event names: their Connect recipient key, which
 * defaults to the handle. */
export async function findCoachBySellerKey(db: DbClient, sellerKey: string): Promise<CoachRow | null> {
  const result = await db.query<CoachRow>(
    `select ${COACH_COLUMNS} from coach
     where connect_recipient_key = $1 or (connect_recipient_key is null and handle = $1)
     order by id limit 1`,
    [sellerKey],
  );
  return result.rows[0] ?? null;
}

/** The coach who signs in with this email: only a proved address counts. */
export async function findCoachByEmail(db: DbClient, email: string): Promise<CoachRow | null> {
  const result = await db.query<CoachRow>(
    `select ${COACH_COLUMNS} from coach
     where email <> '' and lower(email) = lower($1) and email_verified_at is not null`,
    [email],
  );
  return result.rows[0] ?? null;
}

/** Any coach with this email on their account, proved or not. An email
 * belongs to one coach at a time. */
export async function findCoachHoldingEmail(db: DbClient, email: string): Promise<CoachRow | null> {
  const result = await db.query<CoachRow>(`select ${COACH_COLUMNS} from coach where email <> '' and lower(email) = lower($1)`, [
    email,
  ]);
  return result.rows[0] ?? null;
}

/** What a sign-up form says when its optional email is on another account. */
export function emailTakenNotice(holder: Pick<CoachRow, 'email_verified'>): string {
  return holder.email_verified
    ? 'That email already has an account. Sign in with it instead.'
    : 'That email is already on another account. Leave it out, or use a different one.';
}

export async function findCoachByContact(db: DbClient, contact: Contact): Promise<CoachRow | null> {
  return contact.kind === 'email' ? findCoachByEmail(db, contact.email) : findCoachByPhone(db, contact.phone);
}

/** Someone just proved this email with a code. If it sits unproved on
 * another account, it comes off that account (which keeps signing in by
 * text), so the address can go to the person who proved it. */
export async function releaseUnprovedEmail(db: DbClient, email: string): Promise<void> {
  await db.query(`update coach set email = '' where email <> '' and lower(email) = lower($1) and email_verified_at is null`, [email]);
}

/** Marks a coach's email proved, if it is still the one the code went to. */
export async function markEmailVerified(db: DbClient, coachId: number, email: string): Promise<boolean> {
  const result = await db.query<{ id: number }>(
    'update coach set email_verified_at = now() where id = $1 and lower(email) = lower($2) returning id',
    [coachId, email],
  );
  return result.rows.length > 0;
}

/** Adds a verified mobile to a coach. 'taken' when another coach has it. */
export async function setCoachPhone(db: DbClient, coachId: number, phone: string): Promise<'ok' | 'taken'> {
  const other = await findCoachByPhone(db, phone);
  if (other && other.id !== coachId) return 'taken';
  await db.query('update coach set phone = $1 where id = $2', [phone, coachId]);
  return 'ok';
}

/** Sets a coach's email and marks it proved. 'taken' when another coach holds it. */
export async function setCoachEmailVerified(db: DbClient, coachId: number, email: string): Promise<'ok' | 'taken'> {
  const norm = normalizeEmail(email);
  if (!norm) return 'taken';
  const holder = await findCoachHoldingEmail(db, norm);
  if (holder && holder.id !== coachId) return 'taken';
  await db.query(
    `update coach set email = $1, email_verified_at = now() where id = $2 and (email = '' or lower(email) = lower($1))`,
    [norm, coachId],
  );
  return 'ok';
}

/** Replaces a coach's email after a code proved the new address. */
export async function replaceCoachEmailVerified(db: DbClient, coachId: number, email: string): Promise<'ok' | 'taken'> {
  const norm = normalizeEmail(email);
  if (!norm) return 'taken';
  const holder = await findCoachHoldingEmail(db, norm);
  if (holder && holder.id !== coachId) return 'taken';
  await releaseUnprovedEmail(db, norm);
  await db.query(`update coach set email = $1, email_verified_at = now() where id = $2`, [norm, coachId]);
  return 'ok';
}

export async function updateCoachProfile(db: DbClient, coachId: number, input: { name: string; tz: string }): Promise<void> {
  await db.query('update coach set name = $2, tz = $3 where id = $1', [coachId, input.name, input.tz]);
}

export async function findCoachByHandle(db: DbClient, handle: string): Promise<CoachRow | null> {
  const result = await db.query<CoachRow>(`select ${COACH_COLUMNS} from coach where handle = $1`, [handle]);
  return result.rows[0] ?? null;
}

export function slugify(input: string): string {
  const base = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30);
  return base.length > 0 ? base : 'coach';
}

/** Finds a free handle by appending -2, -3, ... to the slugified base. */
export async function reserveHandle(db: DbClient, name: string): Promise<string> {
  const base = slugify(name);
  let candidate = base;
  let suffix = 2;
  // Bounded loop: a coach roster will never have hundreds of name collisions.
  while (await findCoachByHandle(db, candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

export interface NewCoachInput {
  /** At least one of phone and email identifies the coach. */
  phone: string | null;
  name: string;
  email: string;
  tz: string;
  /** Whether the email was proved with a code. Defaults to true only for a
   * coach with no phone, who can only have joined with an emailed code. */
  emailVerified?: boolean;
  /** The coach whose invite link this person opened before signing up
   * (SPEC.md §9.6), if any. Who invited whom is recorded with the account,
   * and while sign-up is invite-only the link lets in a person who is not
   * on the list, up to the link's limit. `shown` is the notice the form
   * that made the account showed for that link, if it showed one: only a
   * person who was shown one is recorded as told (inviteCredit.ts). */
  invite?: { inviterId: number; shown?: NoticeShown | null } | null;
}

/** Makes a coach's account. While sign-up is invite-only, a person whose
 * phone and email are not on the list is refused (CoachInviteRequired)
 * unless they came through a coach's invite link that can still let
 * someone in. Only a phone or an email the person has proved puts them on
 * the list: every caller passes a phone that a code or a text has proved,
 * and the email counts only when it was proved too (`emailVerified`). */
export async function createCoach(db: DbClient, input: NewCoachInput, now: Date = new Date()): Promise<CoachRow> {
  const email = normalizeEmail(input.email) ?? '';
  if (!input.phone && !email) throw new Error('a coach needs a phone or an email');
  // Saved with the account as email_verified, and what decides below
  // whether the email may put this person on the list.
  const emailProved = email !== '' && (input.emailVerified ?? !input.phone);
  // The list does not let this person in, so only an invite link can. An
  // email they only typed is not looked up: anyone can type an address that
  // is on the list.
  const openedGate = !signupAllowed(input.phone, emailProved ? email : '');
  const invite = input.invite;
  if (!invite) {
    if (openedGate) throw new CoachInviteRequired();
    return insertCoach(db, input, email, emailProved);
  }
  // One sign-up at a time through one coach's link: each counts the ones
  // before it, so two at once cannot both take the last place. The lock is
  // on the inviting coach's id and held to the end of the transaction; the
  // coach's own row is not locked, so their screens are never held up.
  let admitted = 0;
  const coach = await inTransaction(db, async (tx) => {
    await lockInviter(tx, invite.inviterId);
    if (openedGate) {
      admitted = await countAdmitted(tx, invite.inviterId);
      if (admitted >= (await inviteAdmitLimit(tx, invite.inviterId))) throw new CoachInviteRequired(INVITE_LINK_FULL);
    }
    const made = await insertCoach(tx, input, email, emailProved);
    await recordInviter(tx, made.id, invite.inviterId, openedGate);
    // What the sign-up form told them, and the welcome, in this same
    // transaction and under the same lock: two sign-ups at once cannot both
    // take the last place that counts for the inviting coach. Nothing is
    // written here while an invite changes no fee, or for a form that
    // showed no notice: that coach is asked later, on Payments.
    if (invite.shown) await tellAtSignUp(tx, made.id, invite.inviterId, invite.shown, now);
    return made;
  });
  // The inviting coach's id and a count: never a name, phone, email or link.
  if (openedGate) postAlert('invite_admitted', { inviter: invite.inviterId, admitted: admitted + 1 });
  return coach;
}

async function insertCoach(db: DbClient, input: NewCoachInput, email: string, emailVerified: boolean): Promise<CoachRow> {
  const handle = await reserveHandle(db, input.name);
  const result = await db.query<{ id: number }>(
    `insert into coach (handle, name, email, phone, tz, fee_bps, connect_recipient_key, email_verified_at)
     values ($1, $2, $3, $4, $5, 500, $1, case when $6::boolean then now() end)
     returning id`,
    [handle, input.name, email, input.phone, input.tz, emailVerified],
  );
  return {
    id: result.rows[0].id,
    handle,
    name: input.name,
    email,
    email_verified: emailVerified,
    phone: input.phone,
    tz: input.tz,
    connect_recipient_key: handle,
    texts_consent_prompt_dismissed_at: null,
    public_bio: null,
    sessions_place: null,
  };
}

export async function findCoachById(db: DbClient, id: number): Promise<CoachRow | null> {
  const result = await db.query<CoachRow>(`select ${COACH_COLUMNS} from coach where id = $1`, [id]);
  return result.rows[0] ?? null;
}

export async function dismissTextsConsentPrompt(db: DbClient, coachId: number): Promise<void> {
  await db.query('update coach set texts_consent_prompt_dismissed_at = now() where id = $1', [coachId]);
}
