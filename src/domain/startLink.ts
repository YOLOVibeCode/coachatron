import { createHash, randomBytes } from 'node:crypto';
import type { DbClient } from '../db/client.js';
import { clipStartText } from '../lib/startCookie.js';

const START_LINK_TTL_MS = 24 * 60 * 60 * 1000;

export interface StartLinkRow {
  phone: string;
  text: string;
  /** The coach whose invite page the link was asked for on (SPEC.md §9.6),
   * or null. */
  inviterId: number | null;
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** True for text shaped like a start link's token, as createStartLink makes
 * it: 16 random bytes in hex. Anything else names no start link. */
export function isStartToken(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
}

/** A new start link's token. Nothing is written until saveStartLink, so a
 * link can be texted first and kept only once the text has gone out. */
export function newStartToken(): string {
  return randomBytes(16).toString('hex');
}

export async function saveStartLink(
  db: DbClient,
  token: string,
  phone: string,
  text: string,
  now: Date = new Date(),
  inviterId: number | null = null,
): Promise<void> {
  const expiresAt = new Date(now.getTime() + START_LINK_TTL_MS);
  await db.query('insert into start_link (token_hash, phone, text, expires_at, inviter_id) values ($1, $2, $3, $4, $5)', [
    tokenHash(token),
    phone,
    clipStartText(text),
    expiresAt.toISOString(),
    inviterId,
  ]);
}

export async function createStartLink(
  db: DbClient,
  phone: string,
  text: string,
  now: Date = new Date(),
  inviterId: number | null = null,
): Promise<string> {
  const token = newStartToken();
  await saveStartLink(db, token, phone, text, now, inviterId);
  return token;
}

export async function getOpenStartLink(
  db: DbClient,
  token: string,
  now: Date = new Date(),
): Promise<StartLinkRow | null> {
  const result = await db.query<{ phone: string; text: string; inviter_id: number | null; used_at: string | null; expires_at: string }>(
    'select phone, text, inviter_id, used_at, expires_at from start_link where token_hash = $1',
    [tokenHash(token)],
  );
  const row = result.rows[0];
  if (!row || row.used_at || new Date(row.expires_at) <= now) return null;
  return { phone: row.phone, text: row.text, inviterId: row.inviter_id === null ? null : Number(row.inviter_id) };
}

export async function consumeStartLink(
  db: DbClient,
  token: string,
  now: Date = new Date(),
): Promise<StartLinkRow | null> {
  const result = await db.query<{ phone: string; text: string; inviter_id: number | null }>(
    `update start_link set used_at = $2
     where token_hash = $1 and used_at is null and expires_at > $2
     returning phone, text, inviter_id`,
    [tokenHash(token), now.toISOString()],
  );
  const row = result.rows[0];
  return row ? { phone: row.phone, text: row.text, inviterId: row.inviter_id === null ? null : Number(row.inviter_id) } : null;
}

/** "Sign up without this invite" on the start form: the open link stops
 * naming the coach whose invite page it was asked for on. */
export async function dropStartLinkInvite(db: DbClient, token: string): Promise<void> {
  await db.query('update start_link set inviter_id = null where token_hash = $1 and used_at is null', [tokenHash(token)]);
}

/** Puts a just-used link back, when the step that used it could not finish
 * for a reason the coach can fix on the same form. */
export async function reopenStartLink(db: DbClient, token: string): Promise<void> {
  await db.query('update start_link set used_at = null where token_hash = $1', [tokenHash(token)]);
}

export async function phoneHasBooking(db: DbClient, phone: string): Promise<boolean> {
  const result = await db.query('select 1 from booking where contact_phone = $1 limit 1', [phone]);
  return result.rows.length > 0;
}
