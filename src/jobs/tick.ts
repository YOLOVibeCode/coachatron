import type { DbClient } from '../db/client.js';
import { advanceCascade } from '../domain/cascade.js';
import { inQuietHours, topUpAllSlots } from '../domain/scheduling.js';
import { clipSms, formatConfirmWhen } from '../lib/time.js';
import { sendText, type SendOutcome } from '../domain/outbound.js';
import { purgeRequestLimits } from '../domain/requestLimits.js';
import { pollPaymentAccounts, sendDueReadyTexts, sendPaymentReminders } from '../domain/payments.js';
import { moveWaitlists } from '../domain/waitlist.js';
import { retryCancelRefunds } from '../domain/cancelRefund.js';
import { repairPaymentFees, settleMonthlyCaps } from '../domain/feeCredit.js';

export { inQuietHours };

const REMINDER_WINDOW_MS = 24 * 60 * 60 * 1000;
const REMINDER_FLOOR_MS = 2 * 60 * 60 * 1000;
/** Failed sends to one number before its reminders stop being retried for
 * the day. Each later tick tries again until then. */
export const REMINDER_MAX_FAILURES = 5;

/** Texts each booked athlete once, inside 24h of the session and outside
 * quiet hours. A session too early in the morning for the 24h mark is
 * reminded at 8am the day before instead. A reminder is claimed before it
 * is sent, so two ticks never send it together; a send the relay fails,
 * cannot be reached for, or turns away as busy gives the claim back for the
 * next tick, and the next athlete is still reminded this tick.
 *
 * At least once, not exactly once: the relay's /sms/send takes no
 * idempotency key, and it can answer 502 after Twilio has taken the text,
 * so in that rare case a parent gets the reminder twice. A missed reminder
 * costs more than a repeated one. Each failure is logged, and after
 * REMINDER_MAX_FAILURES in a day a number is not tried again. */
export async function sendDueReminders(db: DbClient, now: Date): Promise<number> {
  const due = await db.query<{
    booking_id: number;
    session_id: number;
    athlete_name: string;
    contact_phone: string;
    starts_at_utc: string;
    tz: string;
    location_text: string | null;
    name: string;
    coach_id: number;
    coach_tz: string;
  }>(
    `select b.id as booking_id, b.session_id, b.athlete_name, b.contact_phone, s.starts_at_utc, s.tz, s.location_text,
            st.name, c.id as coach_id, c.tz as coach_tz
     from booking b
     join session s on s.id = b.session_id
     join session_type st on st.id = s.session_type_id
     join coach c on c.id = st.coach_id
     where b.status = 'booked' and s.status = 'scheduled'
       and s.starts_at_utc > $1 and s.starts_at_utc <= $2
       and not exists (select 1 from reminder_sent r where r.booking_id = b.id)
       and (
         select count(*) from message_log m
         where m.to_phone = b.contact_phone and m.template = 'reminder'
           and m.status in ('failed', 'capped-relay') and m.sent_at > $3
       ) < $4
     order by s.starts_at_utc`,
    [
      new Date(now.getTime() + REMINDER_FLOOR_MS).toISOString(),
      new Date(now.getTime() + REMINDER_WINDOW_MS).toISOString(),
      new Date(now.getTime() - REMINDER_WINDOW_MS).toISOString(),
      REMINDER_MAX_FAILURES,
    ],
  );

  let sent = 0;
  for (const row of due.rows) {
    if (inQuietHours(now, row.coach_tz)) continue;
    // Claimed only while the booking is still booked in the session read
    // above, so the text names the right time. A parent who moved it since
    // (moveBooking.ts) leaves nothing to claim here, and the new time's
    // reminder stays due. The share lock waits for a move still in
    // progress and then sees where the booking went.
    const claimed = await db.query<{ booking_id: number }>(
      `insert into reminder_sent (booking_id)
       select b.id from booking b where b.id = $1 and b.session_id = $2 and b.status = 'booked'
       for share of b
       on conflict (booking_id) do nothing
       returning booking_id`,
      [row.booking_id, row.session_id],
    );
    if (claimed.rows.length === 0) continue;
    const when = formatConfirmWhen(new Date(row.starts_at_utc).toISOString(), row.tz);
    const place = row.location_text ? ` at ${row.location_text}` : '';
    let outcome: SendOutcome | 'failed';
    try {
      outcome = await sendText(
        db,
        {
          to: row.contact_phone,
          body: clipSms(`Coachatron: ${row.athlete_name}'s ${row.name} is ${when}${place}.`),
          coachId: row.coach_id,
          template: 'reminder',
        },
        now,
      );
    } catch (err) {
      console.error(`tick: reminder for booking ${row.booking_id} not sent, tried again next tick: ${err instanceof Error ? err.message : String(err)}`);
      outcome = 'failed';
    }
    if (outcome === 'failed' || outcome === 'busy') {
      await db.query('delete from reminder_sent where booking_id = $1', [row.booking_id]);
    } else if (outcome === 'sent') {
      sent += 1;
    }
  }
  return sent;
}

type TickStep = (db: DbClient, now: Date) => Promise<unknown>;

const STEPS: Array<[string, TickStep]> = [
  ['top up weekly slots', topUpAllSlots],
  ['advance overflow cascades', advanceCascade],
  ['offer open spots to the waitlist', moveWaitlists],
  ['send reminders', sendDueReminders],
  ['check payment accounts', pollPaymentAccounts],
  ['text coaches whose payments are ready', sendDueReadyTexts],
  ['remind coaches to set up payments', sendPaymentReminders],
  ["send again the refunds parents' cancels are waiting for", (db) => retryCancelRefunds(db)],
  ['record the fee of payments that have no fee record', repairPaymentFees],
  ['give back what a month took above the monthly fee cap', settleMonthlyCaps],
  ['purge old request limits', purgeRequestLimits],
];

/** The scheduled job (SPEC.md §11: "a scheduled job over a table"). Each
 * step catches its own failure so one broken step never starves the rest. */
export async function runTick(db: DbClient, now: Date, steps: Array<[string, TickStep]> = STEPS): Promise<string[]> {
  const failed: string[] = [];
  for (const [name, step] of steps) {
    try {
      await step(db, now);
    } catch (err) {
      failed.push(name);
      console.error(`tick: ${name} failed:`, err);
    }
  }
  return failed;
}
