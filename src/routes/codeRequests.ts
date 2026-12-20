import type { Request } from 'express';
import type { DbClient } from '../db/client.js';
import { INVITE_CODE_LIMITS, inviteCodeKey, inviteRefusal, type FoundInvite } from '../domain/invites.js';
import { clientKey, SIGNIN_CODE_LIMITS, takeRequest } from '../domain/requestLimits.js';

/** Code requests from one address: the longest window is a day. */
export const TOO_MANY_CODE_REQUESTS = 'Too many codes asked for from here. Try again later.';
/** Code requests by people one coach's invite link lets in, from every
 * address together (INVITE_CODE_LIMITS): the longest window is a day. */
export const TOO_MANY_INVITE_CODES = 'Too many codes asked for with this invite link. Try again later.';

/** Asked before every sign-in code sent for someone who is not signed in,
 * and before every start link texted from an invite page: what to answer
 * instead of sending it, or null when it may go.
 *
 * `byInvite`: this person has no account and the list does not let them
 * in, so only a coach's invite link lets them ask (SPEC.md §9.6). Callers
 * settle that from the list, never from whether the request carries the
 * link's cookie, which a request made by hand can leave out. With no link
 * that can still let someone in, the answer is the sign-up gate's own
 * words and nothing is counted.
 *
 * Every other request counts against the address it comes from. One a
 * link lets through also counts for the coach whose link it is, from
 * every address together, so a link that reached the wrong hands cannot
 * use up the texts the app keeps for everyone who is not signed in. */
export async function codeRequestRefusal(
  db: DbClient,
  req: Request,
  invite: FoundInvite | null,
  byInvite: boolean,
): Promise<{ status: number; error: string } | null> {
  if (byInvite) {
    const refusal = inviteRefusal(invite);
    if (refusal) return { status: 422, error: refusal };
  }
  if (!(await takeRequest(db, SIGNIN_CODE_LIMITS, clientKey(req)))) return { status: 429, error: TOO_MANY_CODE_REQUESTS };
  if (byInvite && invite && !(await takeRequest(db, INVITE_CODE_LIMITS, inviteCodeKey(invite.inviterId)))) {
    return { status: 429, error: TOO_MANY_INVITE_CODES };
  }
  return null;
}
