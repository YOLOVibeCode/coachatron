import type { DbClient } from '../../src/db/client.js';
import { createCoach, type CoachRow, type NewCoachInput } from '../../src/domain/auth.js';
import { grantSmsConsent } from '../../src/domain/sms-consent.js';
import { weekWindowUtc } from '../../src/lib/week.js';
import crypto from 'node:crypto';

export interface SeededSession {
  coach: CoachRow;
  sessionTypeId: number;
  sessionId: number;
  priceCents: number;
  capacity: number;
}

/** Seeds a coach, one session type, and one future session directly (no
 * HTTP round trip) so payment tests can focus on checkout, not sign-in.
 * `name` is the coach's name ('Jamie Coach' by default), and `invite` the
 * coach whose invite link they signed up with, if any, as createCoach
 * takes it. `joinedAt` is when the account is made, for what createCoach
 * records with that time (now by default). */
export async function seedCoachWithSession(
  db: DbClient,
  opts: { capacity?: number; priceCents?: number; paymentsReady?: boolean; name?: string; invite?: NewCoachInput['invite']; joinedAt?: Date } = {},
): Promise<SeededSession> {
  const capacity = opts.capacity ?? 2;
  const priceCents = opts.priceCents ?? 3500;

  const phone = `+1555${Math.floor(1000000 + Math.random() * 8999999)}`;
  const coach = await createCoach(
    db,
    {
      phone,
      name: opts.name ?? 'Jamie Coach',
      // Emails are unique per coach, so each seeded coach gets its own.
      email: `jamie${phone.slice(-7)}@example.com`,
      tz: 'America/Chicago',
      ...(opts.invite ? { invite: opts.invite } : {}),
    },
    opts.joinedAt,
  );
  await grantSmsConsent(db, coach.phone);
  // A coach who can take payments, unless the test says otherwise.
  await db.query('insert into coach_payments (coach_id, charges_enabled, checked_at) values ($1, $2, now())', [
    coach.id,
    opts.paymentsReady ?? true,
  ]);

  const typeResult = await db.query<{ id: number }>(
    `insert into session_type (coach_id, name, duration_min, capacity, price_cents, active)
     values ($1, 'Goalkeeper Group', 60, $2, $3, true)
     returning id`,
    [coach.id, capacity, priceCents],
  );
  const sessionTypeId = typeResult.rows[0].id;

  const startsAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const sessionResult = await db.query<{ id: number }>(
    `insert into session (session_type_id, starts_at_utc, tz, status)
     values ($1, $2, 'America/Chicago', 'scheduled')
     returning id`,
    [sessionTypeId, startsAt],
  );

  return { coach, sessionTypeId, sessionId: sessionResult.rows[0].id, priceCents, capacity };
}

/** The Schedule URL whose week holds the session: Schedule shows one
 * Monday-to-Sunday week, so a session "tomorrow" is next week on a Sunday. */
export async function scheduleUrlFor(db: DbClient, sessionId: number): Promise<string> {
  const row = (
    await db.query<{ starts_at_utc: string | Date; tz: string }>('select starts_at_utc, tz from session where id = $1', [sessionId])
  ).rows[0];
  const { to } = weekWindowUtc(new Date(), row.tz, 0);
  return new Date(row.starts_at_utc) < to ? '/app/schedule' : '/app/schedule?week=1';
}

export async function seedPackage(db: DbClient, coachId: number, credits: number, priceCents: number): Promise<number> {
  const result = await db.query<{ id: number }>(
    `insert into package (coach_id, name, credits, price_cents, active)
     values ($1, '10-pack', $2, $3, true)
     returning id`,
    [coachId, credits, priceCents],
  );
  return result.rows[0].id;
}

export async function seedPlan(db: DbClient, coachId: number, creditsPerMonth: number, priceCents: number): Promise<number> {
  const result = await db.query<{ id: number }>(
    `insert into plan (coach_id, name, price_cents, credits_per_month, active)
     values ($1, 'Monthly', $2, $3, true)
     returning id`,
    [coachId, priceCents, creditsPerMonth],
  );
  return result.rows[0].id;
}

export interface SeededRosterMember {
  id: number;
  phone: string;
}

export async function seedRosterMember(
  db: DbClient,
  coachId: number,
  name: string,
  priority: number,
  opts: { consent?: boolean } = {},
): Promise<SeededRosterMember> {
  const phone = `+1777${Math.floor(1000000 + Math.random() * 8999999)}`;
  const result = await db.query<{ id: number }>(
    `insert into roster_member (coach_id, name, phone, priority, active)
     values ($1, $2, $3, $4, true)
     returning id`,
    [coachId, name, phone, priority],
  );
  if (opts?.consent !== false) {
    await grantSmsConsent(db, phone);
  }
  return { id: result.rows[0].id, phone };
}

/** Books a session directly (bypassing checkout) so cascade tests can set
 * up a full session without exercising the whole M3 payment flow. The
 * booking keeps the session's price, as a booking made at checkout does. */
export async function seedBookedSession(db: DbClient, sessionId: number, athleteName: string, contactPhone: string): Promise<number> {
  const manageToken = crypto.randomBytes(32).toString('hex');
  const result = await db.query<{ id: number }>(
    `insert into booking (session_id, athlete_name, contact_phone, payment_source, gross_cents, status, manage_token, price_cents)
     values ($1, $2, $3, 'DropIn', 0, 'booked', $4,
             (select st.price_cents from session s join session_type st on st.id = s.session_type_id where s.id = $1))
     returning id`,
    [sessionId, athleteName, contactPhone, manageToken],
  );
  await grantSmsConsent(db, contactPhone);
  return result.rows[0].id;
}

export async function seedWaitlistEntry(db: DbClient, sessionId: number, athleteName: string, contactPhone: string): Promise<void> {
  await db.query('insert into waitlist (session_id, contact_phone, athlete_name) values ($1, $2, $3)', [
    sessionId,
    contactPhone,
    athleteName,
  ]);
}
