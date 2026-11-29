import { contactValue, normalizeEmail, parseContact, type Contact } from './auth.js';
import { normalizePhone } from './auth.js';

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
  constructor() {
    super(INVITE_ONLY_SIGNIN);
    this.name = 'CoachInviteRequired';
  }
}
