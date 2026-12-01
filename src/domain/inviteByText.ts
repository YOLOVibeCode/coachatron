import type { DbClient } from '../db/client.js';
import type { CoachRow } from './auth.js';
import { normalizePhone } from './auth.js';
import { APP_BASE_URL, coachInviteByTextOn, coachInviteStage } from '../config.js';
import { clipSms } from '../lib/time.js';
import { isUsOrCanada } from '../lib/phone.js';
import { takeRequest } from './requestLimits.js';
import { canInvite, findInvite, getInviteCode, INVITE_BY_TEXT_LIMITS, shownCoachName } from './invites.js';
import { appBaseUrl } from './payments.js';

/** Words the Payments block already uses (#116). The text command answers
 * with the same when the coach cannot invite yet or the link is full. */
export const INVITE_NOT_YET = 'You can invite a coach once clients can pay you here.';
export const INVITE_LINK_FULL_COACH = 'Your link has let in as many coaches as it can for now.';
export const INVITE_GET_LINK_FIRST = `Get your invite link first: ${APP_BASE_URL}/app/payments#invite`;
export const INVITE_HOW_TO = 'Text refer then a US or Canada mobile number, like refer 5551234567.';
export const INVITE_TRY_TOMORROW = 'Try again tomorrow.';

const NUMBER_PLACEHOLDER = '[number]';

export interface InviteByTextReply {
  text: string;
  /** Same words with the other person's number masked, for last-reply and
   * message_log. */
  logText: string;
  /** The inbound text with that number masked, for assistant_log. */
  logRaw: string;
}

/** True when the inbound text is the refer/invite command. */
export function isInviteByTextCommand(body: string): boolean {
  return /^(refer|invite)\b/i.test(body.trim());
}

function restAfterCommand(body: string): string {
  return body.trim().replace(/^(refer|invite)\b[ :]*/i, '').trim();
}

function firstName(name: string): string {
  const shown = shownCoachName(name);
  return shown.split(/\s+/)[0] || shown;
}

/** The pre-written message the coach's own Messages sends. The coach can
 * change it before sending. Stage `credit` names the fee drop because
 * draft rule 7.2 requires that to be said. */
export function inviteSmsMessage(name: string, inviteUrl: string, credit: boolean): string {
  const intro = `It's ${firstName(name)}. I use Coachatron to book and bill my sessions. Here's my invite: ${inviteUrl}`;
  return credit ? `${intro} Coachatron lowers my fee if you join.` : intro;
}

export function inviteLinkUrl(code: string): string {
  return `${appBaseUrl()}/i/${code}`;
}

export function inviteSendUrl(code: string, e164: string | null): string {
  const base = `${appBaseUrl()}/i/${code}/send`;
  return e164 ? `${base}#${e164.slice(1)}` : base;
}

/** Replaces the other person's number so it is not stored. */
export function maskInviteNumber(text: string, e164: string): string {
  const digits = e164.replace(/\D/g, '');
  const last10 = digits.slice(-10);
  return text.replace(/[+()[\]\s.-]*\d(?:[+()[\]\s.-]*\d){6,14}/g, (chunk) => {
    const d = chunk.replace(/\D/g, '');
    if (d === digits || d === last10 || digits.endsWith(d) || (d.length >= 10 && d.endsWith(last10))) {
      return NUMBER_PLACEHOLDER;
    }
    return chunk;
  });
}

function reply(text: string, raw: string, e164: string | null): InviteByTextReply {
  const maskedRaw = e164 ? maskInviteNumber(raw, e164) : raw;
  const logText = e164 ? maskInviteNumber(text, e164) : text;
  return { text: clipSms(text), logText: clipSms(logText), logRaw: maskedRaw };
}

/** SMS only, and only while both switches are on. Null means this text is
 * not the command (or the switch is off) and the usual assistant runs. */
export async function handleInviteByText(
  db: DbClient,
  coach: CoachRow,
  body: string,
  now: Date,
): Promise<InviteByTextReply | null> {
  if (!coachInviteByTextOn() || !isInviteByTextCommand(body)) return null;
  const rest = restAfterCommand(body);
  let e164: string | null = null;
  if (rest) {
    const parsed = normalizePhone(rest);
    if (!parsed || !isUsOrCanada(parsed)) return reply(INVITE_HOW_TO, body, null);
    e164 = parsed;
  }
  if (!(await canInvite(db, coach.id))) return reply(INVITE_NOT_YET, body, e164);
  const code = await getInviteCode(db, coach.id);
  if (!code) return reply(INVITE_GET_LINK_FIRST, body, e164);
  const invite = await findInvite(db, code);
  if (invite?.full) return reply(INVITE_LINK_FULL_COACH, body, e164);
  if (!(await takeRequest(db, INVITE_BY_TEXT_LIMITS, `invite-text:${coach.id}`, now))) {
    return reply(INVITE_TRY_TOMORROW, body, e164);
  }
  return reply(`Tap to send your invite: ${inviteSendUrl(code, e164)}`, body, e164);
}

export function inviteSmsBodyForPage(name: string, code: string): string {
  return inviteSmsMessage(name, inviteLinkUrl(code), coachInviteStage() === 'credit');
}
