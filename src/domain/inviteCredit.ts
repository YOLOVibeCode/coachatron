import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { inTransaction, type DbClient } from '../db/client.js';
import {
  appEnv,
  coachInviteStage,
  INVITE_COUNTED_MAX,
  INVITE_CREDIT_BPS,
  INVITE_CREDIT_WAIT_DAYS,
  INVITE_NOTICE_OWN_FEE_VERSION,
  INVITE_NOTICE_VERSION,
  INVITE_RULES_VERSION,
  INVITE_WELCOME_CENTS,
  platformFeeCapCents,
} from '../config.js';
import { countCounted, COUNTS_SQL, lockInviter, NOT_TOLD_YET_SQL } from './invites.js';

/** Fee credit from invited coaches, and the welcome (SPEC.md §9.6).
 *
 * While COACH_INVITE_LINKS is "credit", a payment made to a coach who was
 * invited gives the coach who invited them fee credit: a share of the fee
 * Coachatron took from that payment. An invited coach gets some fee credit
 * of their own, once. Fee credit only lowers the fee Coachatron takes from
 * payments made to the coach who holds it (feeCredit.ts). Nothing here is
 * money: none of it is paid out, moved or held for anyone.
 *
 * One level only. A payment gives fee credit to the coach who invited the
 * coach who was paid, and to nobody else. The database pins that:
 * `coach_inviter.level` and `fee_credit.level` are always 1.
 *
 * Nothing counts until the invited coach was told: at sign-up, by the
 * notice on the form that made their account, or later by the card on
 * their Payments screen. And nothing counts for an inviting coach who has
 * not read the rules that say what it is. What a form showed is said by a
 * field only the server can make, never by what the sender chose to send. */

const DAY_MS = 24 * 60 * 60 * 1000;

// ---- What a form showed ----

/** SESSION_SECRET is used only when it is at least this long. */
const MIN_SECRET_LENGTH = 32;
const SHOWN_KEY_LABEL = 'coachatron invite shown-field v1';

let processShownKey: Buffer | null = null;

/** The key the fields below are signed with: derived from SESSION_SECRET,
 * for this use only, as the keys of the sign-in cookies are
 * (signinFlow.ts). With no SESSION_SECRET, or one too short to resist
 * guessing, the key is random and lasts until the process restarts. A form
 * drawn before a restart then counts as having shown nothing, which is the
 * safe way round: the card on Payments asks that coach later, and the
 * block shows its rules again. */
function shownKey(): Buffer {
  const secret = (process.env.SESSION_SECRET ?? '').trim();
  if (secret.length >= MIN_SECRET_LENGTH) return createHmac('sha256', secret).update(SHOWN_KEY_LABEL).digest();
  processShownKey ??= randomBytes(32);
  return processShownKey;
}

/** A short signature over what a form showed (`what` and its `version`)
 * and what it showed it for. Only the server can work it out, so a field
 * that carries it says what the server drew. */
function shownSignature(what: 'notice' | 'rules', version: string, shownFor: string): string {
  return createHmac('sha256', shownKey()).update(`${what}:${version}:${shownFor}`).digest('hex').slice(0, 16);
}

/** Whether a posted field is exactly the one the server makes. */
function isField(posted: unknown, made: string): boolean {
  if (typeof posted !== 'string') return false;
  const given = Buffer.from(posted, 'utf8');
  const expected = Buffer.from(made, 'utf8');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// ---- The rules an inviting coach read ----

/** What a form of the invite block carries in its hidden field to say that
 * the five rules (INVITE_RULES_VERSION) were above its button: that
 * version, and a short signature over it and the coach the block was drawn
 * for. A form drawn while an invite changed no fee showed four rules and
 * carries no field. */
export function rulesField(coachId: number): string {
  return `${INVITE_RULES_VERSION}.${shownSignature('rules', INVITE_RULES_VERSION, String(coachId))}`;
}

/** Whether a posted form of the block showed this coach the five rules,
 * read from that field. False when the field is missing, was made for
 * another coach, or was not made by the server. */
export function fiveRulesShown(field: unknown, coachId: number): boolean {
  return isField(field, rulesField(coachId));
}

// ---- What an invited coach was told ----

/** The notice a sign-up form showed a person who opened a coach's invite
 * link: the long one, which says their client payments lower that coach's
 * fee, or the short one, which says only what comes off their own. */
export type NoticeShown = 'long' | 'short';

function noticeVersion(shown: NoticeShown): string {
  return shown === 'long' ? INVITE_NOTICE_VERSION : INVITE_NOTICE_OWN_FEE_VERSION;
}

/** What a sign-up form carries in its hidden field to say which notice it
 * showed: the notice's version, and a short signature over that version
 * and the link's code. The signature ties the field to the link the notice
 * was shown for, so a notice shown for one coach's link never counts as
 * shown for another's, and a person who holds a link cannot make the field
 * for a notice no form showed them. The code itself is not in it. */
export function noticeField(shown: NoticeShown, code: string): string {
  const version = noticeVersion(shown);
  return `${version}.${shownSignature('notice', version, code)}`;
}

/** Which notice a posted form showed for the link whose code the visitor
 * holds now, read from that field. Null when the field is missing, was
 * made for another link, or was not made by the server: then no notice
 * counts as shown. */
export function noticeShown(field: unknown, code: string): NoticeShown | null {
  if (isField(field, noticeField('long', code))) return 'long';
  if (isField(field, noticeField('short', code))) return 'short';
  return null;
}

/** Writes what an invited coach was told on their row, once, and gives
 * them the welcome with it: fee credit of their own, usable at once.
 *
 * Call inside a transaction, under lockInviter for the inviting coach. The
 * count and the writes are then one step, so two coaches at once cannot
 * both take the last place that counts.
 *
 * A coach who read the long notice counts when fewer than
 * INVITE_COUNTED_MAX already do. One who read it when that many already
 * count, or who read the short notice, is recorded as told only about
 * their own fee, and never counts, even if a place frees later: they were
 * never told while one was free.
 *
 * Nothing is written for a row that already says what its coach was told,
 * or that was ended. */
async function recordTold(tx: DbClient, coachId: number, inviterId: number, shown: NoticeShown, now: Date): Promise<void> {
  const counts = shown === 'long' && (await countCounted(tx, inviterId)) < INVITE_COUNTED_MAX;
  const told = await tx.query<{ coach_id: number }>(
    `update coach_inviter r set notice_version = $2, notice_at = $3
     where r.coach_id = $1 and ${NOT_TOLD_YET_SQL}
     returning r.coach_id`,
    [coachId, counts ? INVITE_NOTICE_VERSION : INVITE_NOTICE_OWN_FEE_VERSION, counts ? now.toISOString() : null],
  );
  if (told.rows.length === 0) return;
  // One welcome per coach for ever: a unique index on fee_credit refuses a
  // second, and this insert then does nothing.
  await tx.query(
    `insert into fee_credit (coach_id, source, level, amount_cents, usable_at, created_at)
     values ($1, 'welcome', 1, $2, $3, $3)
     on conflict do nothing`,
    [coachId, INVITE_WELCOME_CENTS, now.toISOString()],
  );
}

/** At sign-up: records which notice the form that made the account showed,
 * and gives the welcome. Call it in the sign-up's own transaction, under
 * lockInviter, once the new coach's coach_inviter row is written. Only
 * while an invite can lower a fee: before that a sign-up writes neither. */
export async function tellAtSignUp(tx: DbClient, coachId: number, inviterId: number, shown: NoticeShown, now: Date): Promise<void> {
  if (coachInviteStage() !== 'credit') return;
  await recordTold(tx, coachId, inviterId, shown, now);
}

/** The coach who invited this one, when this coach has yet to be told what
 * an invite changes now (they joined while it changed no fee) and the card
 * on their Payments screen is to ask. Null for everyone else. */
export async function inviterToAnswer(db: DbClient, coachId: number): Promise<{ inviterId: number; inviterName: string } | null> {
  const result = await db.query<{ inviter_id: number; name: string }>(
    `select r.inviter_id, c.name from coach_inviter r join coach c on c.id = r.inviter_id
     where r.coach_id = $1 and ${NOT_TOLD_YET_SQL}`,
    [coachId],
  );
  const row = result.rows[0];
  return row ? { inviterId: row.inviter_id, inviterName: row.name } : null;
}

/** The card's two answers, for a coach's own row, while an invite can
 * lower a fee and only while the row is still unanswered. "ok": they were
 * told now, under the same count as a sign-up, and get the welcome. "no":
 * the row is ended, so nothing ever counts for it, and no welcome is given.
 * Sent twice, or both at once, it ends in one of the two and at most one
 * welcome. */
export async function answerInviteNotice(db: DbClient, coachId: number, answer: 'ok' | 'no', now: Date): Promise<void> {
  if (coachInviteStage() !== 'credit') return;
  if (answer === 'no') {
    await db.query(`update coach_inviter r set ended_at = $2 where r.coach_id = $1 and ${NOT_TOLD_YET_SQL}`, [coachId, now.toISOString()]);
    return;
  }
  const asked = await inviterToAnswer(db, coachId);
  if (!asked) return;
  await inTransaction(db, async (tx) => {
    await lockInviter(tx, asked.inviterId);
    await recordTold(tx, coachId, asked.inviterId, 'long', now);
  });
}

/** Whether a coach holds any fee credit row, usable or not, that waits for
 * invites to lower fees again. What the monthly cap gave back (source
 * `cap`) is used whatever the invite stage, and so is a person's `adjust`
 * row while a cap is set, so neither counts here. */
export async function hasFeeCreditRow(db: DbClient, coachId: number): Promise<boolean> {
  const waiting = platformFeeCapCents() === null ? ['invite', 'welcome', 'adjust'] : ['invite', 'welcome'];
  const result = await db.query('select 1 from fee_credit where coach_id = $1 and source = any($2::text[]) limit 1', [coachId, waiting]);
  return result.rows.length > 0;
}

// ---- Fee credit from a payment to an invited coach ----

/** A payment whose fee record (payment_fee) was just written. */
export interface FeeRecorded {
  /** The coach who was paid. */
  coachId: number;
  paymentRef: string;
  /** The fee Coachatron took. Null when it is not known. */
  feeCents: number | null;
  /** Where that fee comes from (payment_fee.fee_source). */
  feeSource: 'checkout' | 'rate' | 'unknown';
  /** The payment was live money. */
  live: boolean;
  /** The event named the payment by a payment ref of its own. */
  fromPaymentId: boolean;
  paidAt: Date;
}

/** The share of a fee that becomes the inviting coach's fee credit, rounded
 * down to whole cents. */
export function inviteCreditCents(feeCents: number): number {
  return Math.floor((feeCents * INVITE_CREDIT_BPS) / 10000);
}

/**
 * Settles whether a payment gives fee credit to the coach who invited the
 * coach who was paid, and writes it when it does. feeCredit.ts calls this
 * once for a payment, in the transaction that first writes the payment's
 * fee record. So it is settled once and stays: a payment whose record was
 * first written while COACH_INVITE_LINKS was not "credit" gives nothing,
 * also once it is.
 *
 * The payment gives fee credit only when all of these hold at that moment:
 *
 * - COACH_INVITE_LINKS is "credit";
 * - the fee is known: taken from the checkout it was paid through, or
 *   worked out from the standard rate;
 * - the event named the payment by a payment ref of its own. A refund
 *   names the payment that way, and the fee credit has to stop counting
 *   when the payment is refunded (availableFeeCredit);
 * - the coach who was paid was told that their client payments lower the
 *   inviting coach's fee, and it has not been ended (COUNTS_SQL);
 * - the inviting coach has accepted the five rules (INVITE_RULES_VERSION),
 *   whether their link is on or was turned off. Nothing counts for a coach
 *   who has not read the rules that say what it is;
 * - the payment was made no earlier than both of those: after the paid
 *   coach was told, and after the inviting coach accepted the rules. The
 *   card says "From now on", so a payment made before its coach said OK
 *   gives nothing, however late its event arrives. Whether a payment
 *   counts then never depends on how long its event took;
 * - in production, the payment was live money.
 *
 * It is a share of the fee actually taken, so a payment whose own fee was
 * lowered gives a share of the lower fee, and a fee too small to give a
 * whole cent gives nothing. It can first be used INVITE_CREDIT_WAIT_DAYS
 * after the payment. A refund needs nothing written here: what a coach can
 * use is read each time and leaves out a row whose payment is refunded.
 *
 * One statement looks up the coach who invited the paid coach, by the paid
 * coach's own row, and writes that coach's row. Nobody else is looked up.
 */
export async function giveInviteCredit(tx: DbClient, paid: FeeRecorded, now: Date): Promise<void> {
  if (coachInviteStage() !== 'credit') return;
  if (paid.feeCents === null || paid.feeSource === 'unknown') return;
  if (!paid.fromPaymentId) return;
  if (appEnv() === 'production' && !paid.live) return;
  const amountCents = inviteCreditCents(paid.feeCents);
  if (amountCents <= 0) return;
  // A second row for the same payment is refused by a unique index, and
  // this insert then does nothing.
  await tx.query(
    `insert into fee_credit
       (coach_id, source, source_coach_id, payment_ref, level, fee_cents, rate_bps, amount_cents, live, usable_at, created_at)
     select r.inviter_id, 'invite', r.coach_id, $2::text, 1, $3::int, $4::int, $5::int, $6::boolean, $7::timestamptz, $8::timestamptz
     from coach_inviter r
     join coach_invite i on i.coach_id = r.inviter_id
     where r.coach_id = $1::int and ${COUNTS_SQL} and i.rules_version = $9::text
       and r.notice_at <= $10::timestamptz and i.rules_at <= $10::timestamptz
     on conflict do nothing`,
    [
      paid.coachId,
      paid.paymentRef,
      paid.feeCents,
      INVITE_CREDIT_BPS,
      amountCents,
      paid.live,
      new Date(paid.paidAt.getTime() + INVITE_CREDIT_WAIT_DAYS * DAY_MS).toISOString(),
      now.toISOString(),
      INVITE_RULES_VERSION,
      paid.paidAt.toISOString(),
    ],
  );
}
