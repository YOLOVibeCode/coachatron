import type { DbClient } from '../db/client.js';
import type { CoachRow } from './auth.js';
import { html, raw, type SafeHtml } from '../lib/html.js';
import { publicPagePriceLabel } from '../lib/copy.js';
import {
  formatClockLocal,
  formatDayHeading,
  formatDurationMin,
  formatPublicPageDollars,
  formatTimeZoneShort,
} from '../lib/time.js';
import { placeLine } from './locations.js';
import type { BookingPolicy } from './policy.js';
import { formatPerSessionDollars, takesSpotSql, type PackageRow, type PlanRow } from './pricing.js';
import { addCalendarDays, zonedParts, zonedTimeToUtc } from './scheduling.js';

export async function minDropInPriceCents(db: DbClient, coachId: number): Promise<number | null> {
  const result = await db.query<{ min: number | null }>(
    'select min(price_cents)::int as min from session_type where coach_id = $1 and active = true and price_cents > 0',
    [coachId],
  );
  const min = result.rows[0]?.min;
  return min !== null && min !== undefined && min > 0 ? min : null;
}

export function perSessionCents(priceCents: number, credits: number): number {
  return Math.floor(priceCents / Math.max(1, credits));
}

/** Whole dollars saved per session when a pack beats drop-in, or null. */
export function packSavingsCents(perSession: number, dropInCents: number | null): number | null {
  if (dropInCents === null || perSession >= dropInCents) return null;
  return dropInCents - perSession;
}

export function publicCancelSentence(windowHours: number): string {
  if (windowHours === 0) return 'Cancel free any time before the session starts.';
  return `Cancel free up to ${windowHours} ${windowHours === 1 ? 'hour' : 'hours'} before.`;
}

export function publicChildrenLine(childrenPerBooking: number): string | null {
  if (childrenPerBooking <= 1) return null;
  return `Up to ${childrenPerBooking} people per booking.`;
}

function packExpiryTail(expiresDays: number | null): string {
  if (expiresDays) return `Use within ${expiresDays} days`;
  return 'Credits do not expire';
}

function packCompareLine(savingsCents: number | null, dropInCents: number | null, expiryTail: string): SafeHtml {
  if (savingsCents === null || savingsCents <= 0 || dropInCents === null) return raw('');
  return html`<p class="muted pack-compare">compared with paying ${formatPublicPageDollars(dropInCents)} each · ${expiryTail}</p>`;
}

function packBookAside(paymentsOpen: boolean, href: string): SafeHtml {
  if (paymentsOpen) {
    return html`<a class="action pack-book" href="${href}">Book</a>`;
  }
  return html`<button type="button" class="action ghost pack-book" disabled>Not open</button>`;
}

export interface RenderSessionPackSectionArgs {
  handle: string;
  bookQuery: string;
  paymentsOpen: boolean;
  packages: PackageRow[];
  plans: PlanRow[];
  dropInCents: number | null;
}

export function renderSessionPackSection(args: RenderSessionPackSectionArgs): SafeHtml {
  const { handle, bookQuery, paymentsOpen, packages, plans, dropInCents } = args;
  if (packages.length === 0 && plans.length === 0) return raw('');

  const rows = [
    ...packages.map((p) => {
      const perCents = perSessionCents(p.price_cents, p.credits);
      const savings = packSavingsCents(perCents, dropInCents);
      const sessionsWord = `${p.credits} ${p.credits === 1 ? 'session' : 'sessions'}`;
      const primary = `${sessionsWord} for ${formatPublicPageDollars(p.price_cents)} · ${formatPerSessionDollars(p.credits, p.price_cents)} each`;
      const href = `/c/${handle}/packages/${p.id}/book${bookQuery}`;
      return html`<div class="pack-card">
        <div class="session-card-row">
          <div class="session-card-main">
            <strong>${p.name}</strong>
            <p class="muted session-price">${primary}</p>
            ${savings !== null && savings > 0
              ? html`<span class="save">Save ${formatPublicPageDollars(savings)} per session</span>`
              : raw('')}
            ${packCompareLine(savings, dropInCents, packExpiryTail(p.expires_days))}
          </div>
          <div class="session-card-aside">${packBookAside(paymentsOpen, href)}</div>
        </div>
      </div>`;
    }),
    ...plans.map((pl) => {
      const perCents = perSessionCents(pl.price_cents, pl.credits_per_month);
      const savings = packSavingsCents(perCents, dropInCents);
      const sessionsWord = `${pl.credits_per_month} ${pl.credits_per_month === 1 ? 'session' : 'sessions'}`;
      const primary = `${sessionsWord} for ${formatPublicPageDollars(pl.price_cents)} · ${formatPerSessionDollars(pl.credits_per_month, pl.price_cents)} each`;
      const href = `/c/${handle}/plans/${pl.id}/book${bookQuery}`;
      return html`<div class="pack-card">
        <div class="session-card-row">
          <div class="session-card-main">
            <strong>${pl.name}</strong>
            <p class="muted session-price">${primary}</p>
            ${savings !== null && savings > 0
              ? html`<span class="save">Save ${formatPublicPageDollars(savings)} per session</span>`
              : raw('')}
            ${packCompareLine(savings, dropInCents, 'Credits do not expire')}
          </div>
          <div class="session-card-aside">${packBookAside(paymentsOpen, href)}</div>
        </div>
      </div>`;
    }),
  ];
  return html`<h2>Session packs</h2>
    <p class="muted">Pay once, book them one at a time.</p>
    ${rows}`;
}

export function renderPublicPolicyLines(
  policy: BookingPolicy,
  showCancel: boolean,
): SafeHtml {
  const lines: SafeHtml[] = [];
  if (showCancel) {
    lines.push(html`<p class="muted good-to-know-line">${publicCancelSentence(policy.cancelWindowHours)}</p>`);
  }
  const children = publicChildrenLine(policy.childrenPerBooking);
  if (children) {
    lines.push(html`<p class="muted good-to-know-line">${children}</p>`);
  }
  if (lines.length === 0) return raw('');
  return html`<div class="good-to-know">
    <h3 class="good-to-know-title">Good to know</h3>
    ${lines}
  </div>`;
}

export function coachMessageHead(handle: string, name: string) {
  return { coachMessage: { handle, name } };
}

export type PublicSessionTypeFilter = 'all' | 'one_on_one' | 'group' | 'session_packs';

export interface PublicPageQuery {
  week: 0 | 1;
  type: PublicSessionTypeFilter;
}

export function parsePublicPageQuery(query: Record<string, unknown>): PublicPageQuery {
  const weekRaw = query.week;
  const week = weekRaw === '1' || weekRaw === 1 ? 1 : 0;
  const typeRaw = typeof query.type === 'string' ? query.type : 'all';
  const type: PublicSessionTypeFilter =
    typeRaw === 'one_on_one' || typeRaw === 'group' || typeRaw === 'session_packs' ? typeRaw : 'all';
  return { week, type };
}

/** Rolling 7-day windows from `now` in the coach's zone (week 0 = the next
 * 7 days, week 1 = the 7 days after that). Starting at `now` rather than
 * midnight keeps a weekly slot that already passed today — a Saturday 9am
 * after 10:30 — in this week as next week's occurrence, instead of hiding
 * it until the parent taps Show next week. */
export function weekBoundsUtc(coachTz: string, weekIndex: number, now: Date = new Date()): { start: Date; end: Date } {
  const local = zonedParts(now, coachTz);
  const atOffset = (weeks: number): Date => {
    const day = addCalendarDays(local.year, local.month, local.day, weeks * 7);
    const clock = zonedTimeToUtc(day.year, day.month, day.day, local.hour, local.minute, coachTz);
    return new Date(clock.getTime() + (now.getSeconds() * 1000 + now.getMilliseconds()));
  };
  return {
    start: weekIndex === 0 ? now : atOffset(weekIndex),
    end: atOffset(weekIndex + 1),
  };
}

export interface PublicSessionRow {
  id: number;
  starts_at_utc: string;
  tz: string;
  name: string;
  capacity: number;
  price_cents: number;
  duration_min: number;
  booked: string;
  location_text: string | null;
  location_address: string | null;
  listing_note: string | null;
}

export async function loadPublicSessions(
  db: DbClient,
  coachId: number,
  opts: { week: 0 | 1; type: PublicSessionTypeFilter; coachTz: string; now?: Date },
): Promise<PublicSessionRow[]> {
  if (opts.type === 'session_packs') return [];
  const now = opts.now ?? new Date();
  const { start, end } = weekBoundsUtc(opts.coachTz, opts.week, now);
  const capacityClause =
    opts.type === 'one_on_one'
      ? 'and coalesce(s.capacity_override, st.capacity) = 1'
      : opts.type === 'group'
        ? 'and coalesce(s.capacity_override, st.capacity) > 1'
        : '';
  const result = await db.query<PublicSessionRow>(
    `select s.id, s.starts_at_utc, s.tz, st.name, coalesce(s.capacity_override, st.capacity) as capacity, st.price_cents,
            st.duration_min, s.location_text, s.location_address, s.listing_note,
            (coalesce((select count(*) from booking b where b.session_id = s.id and ${takesSpotSql('b')}), 0)
             + coalesce((select count(*) from waitlist w where w.session_id = coalesce(s.overflow_of, s.id) and w.state = 'waiting'), 0))::text as booked
     from session s
     join session_type st on st.id = s.session_type_id
     where st.coach_id = $1 and s.status = 'scheduled' and s.starts_at_utc > now()
       and not s.hide_from_public
       and s.starts_at_utc >= $2 and s.starts_at_utc < $3
       ${capacityClause}
     order by s.starts_at_utc
     limit 50`,
    [coachId, start.toISOString(), end.toISOString()],
  );
  return result.rows;
}

/** Soonest upcoming public session with an open spot, for anchoring a pack purchase. */
export async function findSoonestBookablePublicSession(
  db: DbClient,
  coachId: number,
  coachTz: string,
): Promise<PublicSessionRow | null> {
  const sessions = await loadPublicSessions(db, coachId, { week: 0, type: 'all', coachTz });
  for (const s of sessions) {
    if (s.capacity - Number(s.booked) > 0) return s;
  }
  const nextWeek = await loadPublicSessions(db, coachId, { week: 1, type: 'all', coachTz });
  for (const s of nextWeek) {
    if (s.capacity - Number(s.booked) > 0) return s;
  }
  return null;
}

export async function coachHasUpcomingPaidSessions(db: DbClient, coachId: number): Promise<boolean> {
  const result = await db.query<{ exists: boolean }>(
    `select exists(
       select 1 from session s
       join session_type st on st.id = s.session_type_id
       where st.coach_id = $1 and s.status = 'scheduled' and s.starts_at_utc > now()
         and not s.hide_from_public and st.price_cents > 0
     ) as exists`,
    [coachId],
  );
  return result.rows[0]?.exists === true;
}

export function spotLabel(capacity: number, spotsLeft: number): string {
  if (spotsLeft <= 0) return 'Full';
  if (capacity === 1) return 'Available';
  return `${spotsLeft} spot${spotsLeft === 1 ? '' : 's'} left`;
}

export function dayKey(startsAtUtc: string, tz: string): string {
  const p = zonedParts(new Date(startsAtUtc), tz);
  return `${p.year}-${p.month}-${p.day}`;
}

export function publicPageQueryString(week: number, type: PublicSessionTypeFilter, from: string | null): string {
  const parts = new URLSearchParams();
  if (week === 1) parts.set('week', '1');
  if (type !== 'all') parts.set('type', type);
  if (from) parts.set('from', from);
  const q = parts.toString();
  return q ? `?${q}` : '';
}

export interface RenderCoachPublicPageArgs {
  coach: CoachRow;
  sessions: PublicSessionRow[];
  packages: PackageRow[];
  plans: PlanRow[];
  policy: BookingPolicy;
  dropInCents: number | null;
  paymentsOpen: boolean;
  creditsWork: boolean;
  bookQuery: string;
  pageQuery: PublicPageQuery;
  fromToken: string | null;
  /** Whether any upcoming session is paid, in any week. */
  hasPaidSessions: boolean;
}

function sessionBookAside(
  handle: string,
  bookQuery: string,
  sessionId: number,
  spotsLeft: number,
  paid: boolean,
  paymentsOpen: boolean,
  creditsWork: boolean,
): SafeHtml {
  if (spotsLeft <= 0) {
    if (paymentsOpen || !paid || creditsWork) {
      return html`<a class="action ghost pack-book" href="/c/${handle}/sessions/${sessionId}/book${bookQuery}">Join the waitlist</a>`;
    }
    return raw('');
  }
  if (paymentsOpen || !paid) {
    return html`<a class="action pack-book" href="/c/${handle}/sessions/${sessionId}/book${bookQuery}">Book</a>`;
  }
  return html`<button type="button" class="action ghost pack-book" disabled>Not open</button>`;
}

export function renderCoachPublicPage(args: RenderCoachPublicPageArgs): SafeHtml {
  const {
    coach,
    sessions,
    packages,
    plans,
    policy,
    dropInCents,
    paymentsOpen,
    creditsWork,
    bookQuery,
    pageQuery,
    fromToken,
    hasPaidSessions,
  } = args;
  const handle = coach.handle;
  const hasPacks = packages.length > 0 || plans.length > 0;
  const packsOnly = pageQuery.type === 'session_packs';
  const showSessions = !packsOnly;
  const showPacks = packsOnly || pageQuery.type === 'all';

  const filterLinks = (active: PublicSessionTypeFilter, label: string) => {
    const qs = publicPageQueryString(pageQuery.week, active, fromToken);
    const on = pageQuery.type === active;
    return html`<a class="action ghost${on ? raw(' on') : raw('')}" href="/c/${handle}${qs}"${on ? raw(' aria-current="true"') : raw('')}>${label}</a>`;
  };

  const grouped = new Map<string, PublicSessionRow[]>();
  for (const s of sessions) {
    const key = dayKey(s.starts_at_utc, s.tz);
    const list = grouped.get(key) ?? [];
    list.push(s);
    grouped.set(key, list);
  }

  const sessionBlocks =
    !showSessions
      ? raw('')
      : sessions.length === 0
        ? html`<p class="muted">No open sessions in this week.</p>`
        : [...grouped.entries()].map(([_, daySessions]) => {
            const heading = formatDayHeading(daySessions[0]!.starts_at_utc, daySessions[0]!.tz);
            return html`<section class="day-group">
              <h2 class="day-heading">${heading}</h2>
              ${daySessions.map((s) => {
                const spotsLeft = s.capacity - Number(s.booked);
                const paid = s.price_cents > 0;
                const place = s.location_text ? placeLine(s.location_text, s.location_address) : null;
                const meta = [
                  formatClockLocal(s.starts_at_utc, s.tz),
                  formatDurationMin(s.duration_min),
                  publicPagePriceLabel(s.price_cents, s.capacity),
                  spotLabel(s.capacity, spotsLeft),
                  place,
                ]
                  .filter(Boolean)
                  .join(' · ');
                return html`<div class="card session-card">
                  <div class="session-card-row">
                    <div class="session-card-main">
                      <strong>${s.name}</strong>
                      <p class="muted session-price">${meta}</p>
                      ${s.listing_note ? html`<p class="muted">${s.listing_note}</p>` : raw('')}
                      ${spotsLeft > 0 && !paymentsOpen && paid && creditsWork
                        ? html`<p class="muted"><a href="/c/${handle}/sessions/${s.id}/book${bookQuery}">Have session credits? Book with them</a></p>`
                        : raw('')}
                    </div>
                    <div class="session-card-aside">
                      ${sessionBookAside(handle, bookQuery, s.id, spotsLeft, paid, paymentsOpen, creditsWork)}
                    </div>
                  </div>
                </div>`;
              })}
            </section>`;
          });

  const weekNav = !showSessions
    ? raw('')
    : pageQuery.week === 0
      ? html`<p><a class="action ghost" href="/c/${handle}${publicPageQueryString(1, pageQuery.type, fromToken)}">Show next week</a></p>`
      : html`<p><a class="action ghost" href="/c/${handle}${publicPageQueryString(0, pageQuery.type, fromToken)}">Show this week</a></p>`;

  const tzLabel = formatTimeZoneShort(coach.tz);
  const headerExtras = [
    coach.sessions_place ? html`<p class="muted">Sessions: ${coach.sessions_place}</p>` : raw(''),
    html`<p class="muted">Times are in ${tzLabel} (${coach.tz.replace(/_/g, ' ')}).</p>`,
  ];

  const openSessionsIntro = showSessions
    ? html`<h2 class="eyebrow">Open sessions</h2>
        <p class="muted">No account needed. Book a time, then pay on the secure checkout page.</p>`
    : raw('');

  return html`<div class="public-top">
      <div class="public-top-main">
        <h1>${coach.name}</h1>
        ${coach.public_bio ? html`<p class="public-bio">${coach.public_bio}</p>` : raw('')}
      </div>
      <div class="public-top-actions">
        <a class="action ghost" href="/c/${handle}/message">Message ${coach.name}</a>
        <a class="my-bookings" href="/my">My bookings</a>
      </div>
    </div>
    ${headerExtras}
    ${!paymentsOpen && hasPaidSessions
      ? html`<div class="booking-closed-banner">
          <p><strong>Booking is not open yet.</strong> This coach has not turned on payments.</p>
          <p class="muted"><a href="/c/${handle}/message">Message ${coach.name}</a></p>
        </div>`
      : raw('')}
    <nav class="btn-row public-filters${hasPacks ? raw(' public-filters--four') : raw('')}" aria-label="Session type">
      ${filterLinks('all', 'All')}
      ${filterLinks('one_on_one', 'One-on-one')}
      ${filterLinks('group', 'Group')}
      ${hasPacks ? filterLinks('session_packs', 'Session packs') : raw('')}
    </nav>
    ${openSessionsIntro}
    ${sessionBlocks}
    ${weekNav}
    ${showPacks ? renderSessionPackSection({ handle, bookQuery, paymentsOpen, packages, plans, dropInCents }) : raw('')}
    ${renderPublicPolicyLines(policy, hasPaidSessions)}
    <p class="muted">Booked before? <a class="public-inline-link" href="/my">See all your sessions</a></p>`;
}