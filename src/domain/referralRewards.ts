import type { DbClient } from '../db/client.js';
import { REFERRAL_REWARD_BPS } from '../config.js';
import { formatCoachDollars } from '../lib/time.js';
import { normalizeEmail, normalizePhone, parseContact } from './auth.js';

export function referralRewardCents(grossCents: number): number {
  if (grossCents <= 0) return 0;
  return Math.round((grossCents * REFERRAL_REWARD_BPS) / 10000);
}

export async function recordReferralReward(
  db: DbClient,
  payeeCoachId: number,
  paymentRef: string,
  grossCents: number | null,
  paidAt: Date,
): Promise<void> {
  if (!grossCents || grossCents <= 0) return;
  const inv = await db.query<{ inviter_id: number }>('select inviter_id from coach_inviter where coach_id = $1', [payeeCoachId]);
  const inviterId = inv.rows[0]?.inviter_id;
  if (inviterId === undefined) return;
  const reward = referralRewardCents(grossCents);
  if (reward <= 0) return;
  await db.query(
    `insert into coach_referral_earn (inviter_id, invitee_coach_id, payment_ref, gross_cents, reward_cents, paid_at)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (payment_ref) do nothing`,
    [inviterId, payeeCoachId, paymentRef, grossCents, reward, paidAt.toISOString()],
  );
}

export async function totalReferralEarnedCents(db: DbClient, inviterId: number): Promise<number> {
  const r = await db.query<{ sum: string | null }>(
    'select coalesce(sum(reward_cents), 0)::text as sum from coach_referral_earn where inviter_id = $1',
    [inviterId],
  );
  return Number(r.rows[0]?.sum ?? 0);
}

export async function sendReferralInvite(db: DbClient, inviterId: number, raw: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const contact = parseContact(raw.trim());
  if (!contact) return { ok: false, error: 'Enter an email or mobile number.' };
  const value = contact.kind === 'email' ? normalizeEmail(contact.email) : normalizePhone(contact.phone);
  if (!value) return { ok: false, error: 'Enter an email or mobile number.' };
  await db.query(
    'insert into coach_referral_send (inviter_id, contact_kind, contact_value) values ($1, $2, $3)',
    [inviterId, contact.kind, value],
  );
  return { ok: true };
}

export type ReferralInviteeRow = {
  key: string;
  label: string;
  status: string;
};

/** Coaches the inviter sent a link or contact to, with earned totals. */
export async function listReferralInvitees(db: DbClient, inviterId: number, now: Date): Promise<ReferralInviteeRow[]> {
  const joined = await db.query<{
    coach_id: number;
    name: string;
    email: string;
    created_at: string;
    charges_enabled: boolean | null;
    paid_total: string;
    earned: string;
  }>(
    `select c.id as coach_id, c.name, c.email, r.created_at,
            p.charges_enabled,
            coalesce((select sum(e.gross_cents) from coach_referral_earn e where e.invitee_coach_id = c.id), 0)::text as paid_total,
            coalesce((select sum(e.reward_cents) from coach_referral_earn e where e.invitee_coach_id = c.id and e.inviter_id = $1), 0)::text as earned
     from coach_inviter r
     join coach c on c.id = r.coach_id
     left join coach_payments p on p.coach_id = c.id
     where r.inviter_id = $1
     order by r.created_at desc`,
    [inviterId],
  );
  const fmtDate = (iso: string) =>
    new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(new Date(iso));
  const rows: ReferralInviteeRow[] = joined.rows.map((row) => {
    const paidTotal = Number(row.paid_total);
    const earned = Number(row.earned);
    const name = row.name.trim() || row.email || 'Coach';
    if (paidTotal > 0 && earned > 0) {
      return {
        key: `c${row.coach_id}`,
        label: name,
        status: `${formatCoachDollars(paidTotal)} paid. You earned ${formatCoachDollars(earned)}`,
      };
    }
    if (row.charges_enabled === true) {
      return { key: `c${row.coach_id}`, label: name, status: `Signed up ${fmtDate(row.created_at)}. Waiting on payments` };
    }
    return { key: `c${row.coach_id}`, label: name, status: `Signed up ${fmtDate(row.created_at)}. Waiting on payments` };
  });
  const pending = await db.query<{ id: number; contact_kind: string; contact_value: string; sent_at: string }>(
    `select s.id, s.contact_kind, s.contact_value, s.sent_at
     from coach_referral_send s
     where s.inviter_id = $1
       and not exists (
         select 1 from coach c
         where (s.contact_kind = 'email' and lower(c.email) = s.contact_value)
            or (s.contact_kind = 'phone' and c.phone = s.contact_value)
       )
     order by s.sent_at desc`,
    [inviterId],
  );
  for (const p of pending.rows) {
    rows.push({
      key: `s${p.id}`,
      label: p.contact_value,
      status: `Invited ${fmtDate(p.sent_at)}`,
    });
  }
  return rows;
}