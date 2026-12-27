import type { DbClient } from '../db/client.js';
import type { CoachRow } from './auth.js';
import { startCascade } from './cascade.js';
import { summarizeMoney } from './money.js';
import { writeSessionPlace } from './locations.js';
import { addCalendarDays, SLOT_HORIZON_DAYS, zonedParts, zonedTimeToUtc } from './scheduling.js';
import { APP_BASE_URL } from '../config.js';
import { reserveModelCall } from './modelBudget.js';
import { coachHasSchedule, handleSetupMessage, setupSmsReply } from './setup.js';
import { handleInviteByText } from './inviteByText.js';
import { complete } from '../llm/complete.js';
import {
  INTENT_JSON_SCHEMA,
  INTENT_NAMES,
  WRITE_INTENTS,
  type ClassifiedIntent,
  type IntentName,
} from '../llm/schema.js';
import { clipSms, formatConfirmWhen, isValidInstant } from '../lib/time.js';
import { clientsWord } from '../lib/copy.js';
import { cancelScheduledSession, cancelSummary, previewSessionCancel } from './cancelSession.js';
import { fitsOneSegment, sendText } from './outbound.js';
import { soldSql } from './pricing.js';
import {
  consumePending,
  createPending,
  getLastReply,
  getLivePending,
  getPendingById,
  logAssistant,
  markReasked,
  setLastReply,
  type LastReply,
  type PendingRow,
} from './assistantPending.js';

export type { ClassifiedIntent } from '../llm/schema.js';

export interface AssistantReply {
  text: string;
  pendingId: number | null;
  kind: 'answer' | 'confirm' | 'unknown' | 'done' | 'dropped' | 'reask';
  /** When set, last-reply and message_log store this instead of `text`
   * (the other person's number on an invite text). */
  logText?: string;
}

export interface SessionBrief {
  id: number;
  name: string;
  startsAtUtc: string;
  tz: string;
  durationMin: number;
  locationText: string | null;
  capacity: number;
  /** Bookings still marked booked: the people a roster reply names and a
   * broadcast texts. */
  booked: number;
  /** Spots sold (booked, attended and no-show), the count Schedule and
   * Session detail show. */
  sold: number;
  sessionTypeId: number;
}

export type AssistantChannel = 'sms' | 'web';

const EIGHT_WEEKS_MS = 56 * 24 * 60 * 60 * 1000;
/** How far ahead the assistant adds or moves a session: as far as the
 * calendar keeps weekly times, and as far as it lists sessions. */
const SCHEDULE_HORIZON_MS = SLOT_HORIZON_DAYS * 24 * 60 * 60 * 1000;
const CONFIDENCE_FLOOR = 0.75;
const WEEKDAYS_LONG = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WEEKDAYS_SHORT = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function unknownIntent(source: ClassifiedIntent['source'] = 'pattern'): ClassifiedIntent {
  return {
    intent: 'unknown',
    confidence: 0,
    session_id: null,
    session_type_id: null,
    session_type: null,
    when: null,
    new_when: null,
    location: null,
    reason: null,
    source,
  };
}

export function keywordToken(body: string): 'STOP' | 'HELP' | 'Y' | 'N' | null {
  const t = body.trim();
  if (/^stop$/i.test(t)) return 'STOP';
  if (/^help$/i.test(t)) return 'HELP';
  if (/^(y|yes)$/i.test(t)) return 'Y';
  if (/^(n|no)$/i.test(t)) return 'N';
  return null;
}

function catchThat(): AssistantReply {
  return {
    text: clipSms(`I didn't catch that. ${APP_BASE_URL}/app/schedule`),
    pendingId: null,
    kind: 'unknown',
  };
}

export async function listUpcomingSessions(db: DbClient, coachId: number, now: Date): Promise<SessionBrief[]> {
  const until = new Date(now.getTime() + EIGHT_WEEKS_MS);
  const result = await db.query<{
    id: number;
    name: string;
    starts_at_utc: string;
    tz: string;
    duration_min: number;
    location_text: string | null;
    capacity: number;
    booked: string;
    sold: string;
    session_type_id: number;
  }>(
    `select s.id, st.name, s.starts_at_utc, s.tz, st.duration_min, s.location_text,
            coalesce(s.capacity_override, st.capacity) as capacity,
            st.id as session_type_id,
            coalesce((select count(*) from booking b where b.session_id = s.id and b.status = 'booked'), 0)::text as booked,
            (select count(*) from booking b where b.session_id = s.id and ${soldSql('b')})::text as sold
     from session s
     join session_type st on st.id = s.session_type_id
     where st.coach_id = $1
       and s.status = 'scheduled'
       and s.starts_at_utc > $2
       and s.starts_at_utc < $3
     order by s.starts_at_utc`,
    [coachId, now.toISOString(), until.toISOString()],
  );
  return result.rows.map((r) => ({
    id: r.id,
    name: r.name,
    startsAtUtc: iso(r.starts_at_utc),
    tz: r.tz,
    durationMin: r.duration_min,
    locationText: r.location_text,
    capacity: r.capacity,
    booked: Number(r.booked),
    sold: Number(r.sold),
    sessionTypeId: r.session_type_id,
  }));
}

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

interface TimeHint {
  ymd?: { year: number; month: number; day: number };
  weekday?: number;
  hour?: number;
  minute?: number;
}

function parseClock(text: string): { hour: number; minute: number } | null {
  const m = text.match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?\b/i);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  if (!Number.isInteger(hour) || hour > 23 || minute > 59) return null;
  const ap = (m[3] ?? '').toLowerCase().replace(/\./g, '');
  if (ap.startsWith('p') && hour < 12) hour += 12;
  if (ap.startsWith('a') && hour === 12) hour = 0;
  if (!ap && hour >= 1 && hour <= 11) hour += 12;
  return { hour, minute };
}

export function parseTimeHint(text: string, tz: string, now: Date): TimeHint {
  const lower = text.toLowerCase().replace(/['’]/g, '');
  const parts = zonedParts(now, tz);
  const hint: TimeHint = {};
  if (/\btomorrow\b/.test(lower)) {
    hint.ymd = addCalendarDays(parts.year, parts.month, parts.day, 1);
  } else if (/\btoday\b/.test(lower)) {
    hint.ymd = { year: parts.year, month: parts.month, day: parts.day };
  } else {
    for (let i = 0; i < 7; i += 1) {
      const re = new RegExp(`\\b(?:${WEEKDAYS_LONG[i]}|${WEEKDAYS_SHORT[i]})\\b`);
      if (re.test(lower)) {
        hint.weekday = i;
        break;
      }
    }
  }
  const clock = parseClock(lower);
  if (clock) {
    hint.hour = clock.hour;
    hint.minute = clock.minute;
  }
  return hint;
}

function hintHasAnchor(hint: TimeHint): boolean {
  return Boolean(hint.ymd || hint.weekday !== undefined || hint.hour !== undefined);
}

export function matchSessions(sessions: SessionBrief[], hint: TimeHint): SessionBrief[] {
  if (!hintHasAnchor(hint)) return [];
  return sessions.filter((s) => {
    const p = zonedParts(new Date(s.startsAtUtc), s.tz);
    if (hint.ymd && (p.year !== hint.ymd.year || p.month !== hint.ymd.month || p.day !== hint.ymd.day)) return false;
    if (hint.weekday !== undefined && p.weekday !== hint.weekday) return false;
    if (hint.hour !== undefined && p.hour !== hint.hour) return false;
    if (hint.minute !== undefined && p.minute !== hint.minute) return false;
    return true;
  });
}

function withSession(base: ClassifiedIntent, session: SessionBrief): ClassifiedIntent {
  return {
    ...base,
    session_id: session.id,
    session_type_id: session.sessionTypeId,
    session_type: session.name,
    when: session.startsAtUtc,
  };
}

type PatternResult = ClassifiedIntent | 'ambiguous' | null;

const WIDE_CANCEL = /\b(?:everything|all sessions|whole week|next week)\b/g;

/** "cancel" followed later by everything, all sessions, the whole week or
 * next week. Searched from the first "cancel" on, so a long message costs
 * one pass rather than a scan per "cancel" in it. */
export function cancelsTooMuch(normalized: string): boolean {
  const at = normalized.indexOf('cancel');
  if (at === -1) return false;
  WIDE_CANCEL.lastIndex = at + 'cancel'.length + 1;
  return WIDE_CANCEL.test(normalized);
}

function patternClassify(text: string, sessions: SessionBrief[], tz: string, now: Date): PatternResult {
  const normalized = text.trim().toLowerCase().replace(/['’]/g, '').replace(/\s+/g, ' ');

  if (cancelsTooMuch(normalized) || /^cancel everything\b/.test(normalized)) {
    return 'ambiguous';
  }

  const who = /^(?:who(?:s)?|who is)(?:\s+at)?\s+(.+)$/.exec(normalized);
  if (who) {
    const matches = matchSessions(sessions, parseTimeHint(who[1], tz, now));
    if (matches.length === 1) {
      return withSession({ ...unknownIntent('pattern'), intent: 'session.roster', confidence: 1 }, matches[0]);
    }
    return 'ambiguous';
  }

  const cancel = /^cancel\s+(.+)$/.exec(normalized);
  if (cancel) {
    const matches = matchSessions(sessions, parseTimeHint(cancel[1], tz, now));
    if (matches.length === 1) return withSession({ ...unknownIntent('pattern'), intent: 'session.cancel', confidence: 1 }, matches[0]);
    return 'ambiguous';
  }

  if (/^(?:what did i collect|how much (?:did i |have i )?(?:collect|make)|money(?: summary)?)\??$/.test(normalized)) {
    return { ...unknownIntent('pattern'), intent: 'money.summary', confidence: 1 };
  }

  const sched = /^(?:what(?:s| is)(?:\s+on)?\s+(today|tomorrow)|what(?:s| is) (?:my |the )?(?:week|schedule))\??$/.exec(normalized);
  if (sched) {
    const hit: ClassifiedIntent = { ...unknownIntent('pattern'), intent: 'schedule.query', confidence: 1 };
    if (sched[1] === 'today' || sched[1] === 'tomorrow') {
      const hint = parseTimeHint(sched[1], tz, now);
      const matches = matchSessions(sessions, hint);
      if (matches.length === 1) return withSession(hit, matches[0]);
      if (hint.ymd) hit.when = zonedTimeToUtc(hint.ymd.year, hint.ymd.month, hint.ymd.day, 0, 0, tz).toISOString();
    }
    return hit;
  }

  return null;
}

function asIntentName(value: unknown): IntentName {
  if (typeof value === 'string' && (INTENT_NAMES as readonly string[]).includes(value)) {
    return value as IntentName;
  }
  return 'unknown';
}

function asInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return null;
}

function asStr(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function classifiedFromModel(raw: unknown): ClassifiedIntent {
  if (!raw || typeof raw !== 'object') return unknownIntent('model');
  const o = raw as Record<string, unknown>;
  const args = o.args && typeof o.args === 'object' ? (o.args as Record<string, unknown>) : o;
  return {
    intent: asIntentName(o.intent),
    confidence: typeof o.confidence === 'number' ? o.confidence : 0,
    session_id: asInt(args.session_id),
    session_type_id: asInt(args.session_type_id),
    session_type: asStr(args.session_type),
    when: asStr(args.when),
    new_when: asStr(args.new_when),
    location: asStr(args.location),
    reason: asStr(args.reason),
    source: 'model',
  };
}

function sessionCatalog(sessions: SessionBrief[]): string {
  return sessions
    .map((s) => {
      const local = formatConfirmWhen(s.startsAtUtc, s.tz);
      return `- id=${s.id} name="${s.name}" start=${s.startsAtUtc} local="${local}" spots=${s.sold}/${s.capacity}`;
    })
    .join('\n');
}

async function llmClassify(
  db: DbClient,
  coach: CoachRow,
  text: string,
  sessions: SessionBrief[],
  types: Array<{ id: number; name: string }>,
  now: Date,
  channel: AssistantChannel,
): Promise<ClassifiedIntent> {
  if (!(await reserveModelCall(db, coach, now))) {
    await logAssistant(db, {
      coachId: coach.id,
      phone: coach.phone,
      channel,
      rawMessage: text,
      layer: 'model',
      intent: 'unknown',
      outcome: 'cap',
    });
    return unknownIntent('model');
  }

  const typeLines = types.map((t) => `- id=${t.id} name="${t.name}"`).join('\n');
  const system = [
    'Classify one message from a coach into a single intent object. JSON only.',
    `Closed intents: ${INTENT_NAMES.join(', ')}.`,
    `Coach timezone: ${coach.tz}.`,
    `Now: ${formatConfirmWhen(now.toISOString(), coach.tz)} (${now.toISOString()}). Resolve "tomorrow", weekdays and times against this.`,
    'One intent, one session, or one broadcast. Multi-session commands are unknown.',
    'Never invent a session id. confidence is 0..1. Below 0.75 is unknown.',
    'Do not include phone numbers, emails, or card data.',
    `Session types:\n${typeLines || '(none)'}`,
    `Upcoming sessions:\n${sessionCatalog(sessions) || '(none)'}`,
  ].join('\n');

  try {
    const raw = await complete({
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: text },
      ],
      schema: INTENT_JSON_SCHEMA as unknown as Record<string, unknown>,
    });
    return classifiedFromModel(raw);
  } catch {
    return unknownIntent('model');
  }
}

async function loadSessionTypes(db: DbClient, coachId: number): Promise<Array<{ id: number; name: string; duration_min: number }>> {
  const result = await db.query<{ id: number; name: string; duration_min: number }>(
    'select id, name, duration_min from session_type where coach_id = $1 and active = true order by id',
    [coachId],
  );
  return result.rows;
}

function resolveAgainstSessions(
  classified: ClassifiedIntent,
  sessions: SessionBrief[],
  types: Array<{ id: number; name: string }>,
): ClassifiedIntent {
  if (classified.intent === 'unknown') return classified;
  if (classified.confidence < CONFIDENCE_FLOOR) return unknownIntent(classified.source);

  let session: SessionBrief | undefined;
  if (classified.session_id != null) {
    session = sessions.find((s) => s.id === classified.session_id);
    if (!session) return unknownIntent(classified.source);
  } else if (classified.when) {
    const whenDate = new Date(classified.when);
    if (!Number.isNaN(whenDate.getTime())) {
      const matches = sessions.filter((s) => {
        const a = zonedParts(new Date(s.startsAtUtc), s.tz);
        const b = zonedParts(whenDate, s.tz);
        return a.year === b.year && a.month === b.month && a.day === b.day && a.hour === b.hour && a.minute === b.minute;
      });
      if (matches.length > 1) return unknownIntent(classified.source);
      session = matches[0];
    }
  }

  if (classified.session_type && classified.session_type_id == null) {
    const needle = classified.session_type.toLowerCase();
    const hits = types.filter((t) => t.name.toLowerCase() === needle);
    if (hits.length === 1) classified = { ...classified, session_type_id: hits[0].id };
  }

  if (session) classified = withSession(classified, session);

  const needsSession =
    classified.intent === 'session.cancel' ||
    classified.intent === 'session.roster' ||
    classified.intent === 'session.move' ||
    classified.intent === 'broadcast.send' ||
    classified.intent === 'roster.offer';
  if (needsSession && classified.session_id == null) return unknownIntent(classified.source);
  if (classified.intent === 'session.add' && classified.session_type_id == null) return unknownIntent(classified.source);
  if (classified.intent === 'session.add' && !isValidInstant(classified.when)) return unknownIntent(classified.source);
  if (classified.intent === 'session.move' && !isValidInstant(classified.new_when)) return unknownIntent(classified.source);
  return classified;
}

function sessionById(sessions: SessionBrief[], id: number | null): SessionBrief | undefined {
  return id == null ? undefined : sessions.find((s) => s.id === id);
}

async function renderRead(
  db: DbClient,
  coach: CoachRow,
  classified: ClassifiedIntent,
  sessions: SessionBrief[],
  now: Date,
): Promise<string> {
  if (classified.intent === 'money.summary') {
    const summary = await summarizeMoney(db, coach.id, now);
    const collected = (summary.collectedThisWeekCents / 100).toFixed(0);
    return clipSms(
      `This week: ${summary.bookedThisWeekCount} booked, $${collected} collected. ${summary.outstandingCreditCount} credits out. Next week: ${summary.nextWeekCount} sessions.`,
    );
  }

  if (classified.intent === 'session.roster') {
    const session = sessionById(sessions, classified.session_id);
    if (!session) return catchThat().text;
    const names = await db.query<{ athlete_name: string }>(
      "select athlete_name from booking where session_id = $1 and status = 'booked' order by id",
      [session.id],
    );
    const list = names.rows.map((r) => r.athlete_name).join(', ');
    const when = formatConfirmWhen(session.startsAtUtc, session.tz);
    return clipSms(`${session.booked} at ${when}: ${list || 'nobody yet'}`);
  }

  const hintWhen = classified.when ? new Date(classified.when) : null;
  const daySessions = hintWhen && !Number.isNaN(hintWhen.getTime())
    ? sessions.filter((s) => {
        const a = zonedParts(new Date(s.startsAtUtc), s.tz);
        const b = zonedParts(hintWhen, s.tz);
        return a.year === b.year && a.month === b.month && a.day === b.day;
      })
    : sessions.slice(0, 6);
  if (daySessions.length === 0) return clipSms('No sessions in that window.');
  const bits = daySessions.map((s) => {
    const when = formatConfirmWhen(s.startsAtUtc, s.tz);
    return `${when} ${s.name} (${s.sold}/${s.capacity})`;
  });
  return clipSms(bits.join('; '));
}

function athleteBroadcastBody(session: SessionBrief, classified: ClassifiedIntent): string {
  const when = formatConfirmWhen(session.startsAtUtc, session.tz);
  if (classified.reason) return clipSms(`Coachatron: ${session.name} ${when}. ${classified.reason}`);
  return clipSms(`Coachatron: ${session.name} on ${when} has an update from your coach.`);
}

/** The proposal the schedule shows. The text that carries it is fitted
 * around the review link, not around "Reply Y." */
function confirmQuestion(question: string, note: string | null = null): string {
  return note ? `${question}${note}` : question;
}

/** Shorten the front of a question and keep the part from "?" on, so the
 * consequence ("2 clients…") survives a long link. */
function clipKeepingAsk(question: string, max: number): string {
  if (question.length <= max) return question;
  const q = question.indexOf('?');
  if (q <= 0) return clipSms(question, max);
  const tail = question.slice(q);
  if (tail.length + 4 >= max) return clipSms(question, max);
  return `${clipSms(question.slice(0, q), max - tail.length)}${tail}`;
}

/** One segment, brand in front, the review link whole at the end. The
 * overlap note shortens first, then the front of the question. A text that
 * cannot hold both keeps the link. */
function fitReviewSms(proposal: string, url: string): string {
  const overlapAt = proposal.lastIndexOf(' Overlaps ');
  const question = overlapAt === -1 ? proposal : proposal.slice(0, overlapAt);
  const note = overlapAt === -1 ? null : proposal.slice(overlapAt);
  const tail = ` ${url}`;
  const fits = (text: string) => fitsOneSegment(text, 'assistant');
  if (note && fits(`${question}${note}${tail}`)) return `${question}${note}${tail}`;
  const shortNote = note ? ' Overlaps another session.' : '';
  let text = `${question}${shortNote}${tail}`;
  for (let max = question.length - 1; max > 1 && !fits(text); max -= 1) {
    text = `${clipKeepingAsk(question, max)}${shortNote}${tail}`;
  }
  if (fits(text)) return text;
  return url;
}

function withReviewLink(channel: AssistantChannel, proposal: string, token: string | null): string {
  if (channel !== 'sms' || !token) return proposal;
  return fitReviewSms(proposal, `${APP_BASE_URL}/go/${token}`);
}

async function renderConfirm(
  db: DbClient,
  classified: ClassifiedIntent,
  sessions: SessionBrief[],
  types: Array<{ id: number; name: string; duration_min: number }>,
  tz: string,
  overlapNote: string | null = null,
): Promise<string | null> {
  if (classified.intent === 'session.cancel') {
    const session = sessionById(sessions, classified.session_id);
    if (!session) return null;
    const when = formatConfirmWhen(session.startsAtUtc, session.tz);
    // The same count the web confirm page gives: who is booked, and how
    // many of them can get a text.
    const preview = await previewSessionCancel(db, session.id);
    const clients = `${preview.total} ${preview.total === 1 ? 'client' : 'clients'}`;
    const who =
      preview.total === 0
        ? 'Nobody is booked.'
        : preview.textable === preview.total
          ? `${clients}, all will be texted.`
          : `${clients}, ${preview.textable} can be texted${preview.emailable > 0 ? `, ${preview.emailable} emailed` : ''}.`;
    return confirmQuestion(`Cancel ${when}, ${session.durationMin}-min ${session.name}? ${who}`);
  }
  if (classified.intent === 'session.add') {
    const type = types.find((t) => t.id === classified.session_type_id);
    if (!type || !classified.when) return null;
    const when = formatConfirmWhen(classified.when, tz);
    const place = classified.location ? ` at ${classified.location}` : '';
    return confirmQuestion(`Add ${type.duration_min}-min ${type.name} ${when}${place}?`, overlapNote);
  }
  if (classified.intent === 'session.move') {
    const session = sessionById(sessions, classified.session_id);
    if (!session || !classified.new_when) return null;
    const from = formatConfirmWhen(session.startsAtUtc, session.tz);
    const to = formatConfirmWhen(classified.new_when, session.tz);
    return confirmQuestion(`Move ${session.name} from ${from} to ${to}?`, overlapNote);
  }
  if (classified.intent === 'broadcast.send') {
    const session = sessionById(sessions, classified.session_id);
    if (!session) return null;
    const body = athleteBroadcastBody(session, classified);
    return confirmQuestion(`Text ${clientsWord(session.booked)}: "${body}"`);
  }
  if (classified.intent === 'roster.offer') {
    const session = sessionById(sessions, classified.session_id);
    if (!session) return null;
    const when = formatConfirmWhen(session.startsAtUtc, session.tz);
    return confirmQuestion(`Ask your roster for a backup coach for ${when} ${session.name}?`);
  }
  return null;
}

async function executeWrite(
  db: DbClient,
  coach: CoachRow,
  classified: ClassifiedIntent,
  now: Date,
): Promise<string> {
  if (classified.intent === 'session.cancel' && classified.session_id != null) {
    return executeCancel(db, coach, classified.session_id);
  }
  if (classified.intent === 'session.add') {
    return executeAdd(db, coach, classified, now);
  }
  if (classified.intent === 'session.move' && classified.session_id != null && classified.new_when) {
    return executeMove(db, coach, classified.session_id, classified.new_when, classified.location, now);
  }
  if (classified.intent === 'broadcast.send' && classified.session_id != null) {
    return executeBroadcast(db, coach, classified, now);
  }
  if (classified.intent === 'roster.offer' && classified.session_id != null) {
    const result = await startCascade(db, classified.session_id, 'backup');
    if (result === 'asked') return 'Asked the next person on your roster.';
    if (result === 'nobody') return 'Nobody on your roster could be asked.';
    return 'That session is gone.';
  }
  return catchThat().text;
}

async function executeCancel(db: DbClient, coach: CoachRow, sessionId: number): Promise<string> {
  const result = await cancelScheduledSession(db, coach.id, sessionId);
  if (result.kind === 'not_found') return 'That session is gone.';
  if (result.kind === 'already_started') return 'Session already started.';
  if (result.kind === 'already_cancelled') return 'That session is already cancelled.';
  const session = await db.query<{ name: string; starts_at_utc: string; tz: string }>(
    'select st.name, s.starts_at_utc, s.tz from session s join session_type st on st.id = s.session_type_id where s.id = $1',
    [sessionId],
  );
  const s = session.rows[0];
  const which = s ? `${s.name}, ${formatConfirmWhen(new Date(s.starts_at_utc).toISOString(), s.tz)}: ` : '';
  const notReached = result.unreached.length > 0 ? ` Not reached: ${result.unreached.map((u) => u.athleteName).join(', ')}.` : '';
  return clipSms(`${which}${cancelSummary(result)}${notReached}`);
}

/** Why a new start time cannot be used, or null. A start in the past or
 * past the horizon is refused, and so is one where the coach already has a
 * session of the same type starting at that moment (a second group at the
 * same time comes from the overflow question instead). */
async function startProblem(
  db: DbClient,
  coachId: number,
  typeId: number,
  starts: Date,
  now: Date,
  movingId: number | null,
): Promise<string | null> {
  if (starts.getTime() <= now.getTime()) return 'That time has already passed.';
  if (starts.getTime() > now.getTime() + SCHEDULE_HORIZON_MS) return `I can schedule up to ${SLOT_HORIZON_DAYS / 7} weeks ahead.`;
  const same = await db.query<{ name: string; starts_at_utc: string; tz: string }>(
    `select st.name, s.starts_at_utc, s.tz
     from session s join session_type st on st.id = s.session_type_id
     where st.coach_id = $1 and st.id = $2 and s.status = 'scheduled' and s.starts_at_utc = $3
       and s.id <> coalesce($4::int, -1)
     limit 1`,
    [coachId, typeId, starts.toISOString(), movingId],
  );
  const dup = same.rows[0];
  return dup ? clipSms(`You already have ${dup.name} ${formatConfirmWhen(iso(dup.starts_at_utc), dup.tz)}.`) : null;
}

/** " Overlaps Group Session at 6:00pm." when another scheduled session of the
 * coach's runs during the new one, so the coach's Y covers it. */
async function overlapNote(
  db: DbClient,
  coachId: number,
  starts: Date,
  durationMin: number,
  movingId: number | null,
): Promise<string | null> {
  const end = new Date(starts.getTime() + durationMin * 60_000);
  const other = await db.query<{ name: string; starts_at_utc: string; tz: string }>(
    `select st.name, s.starts_at_utc, s.tz
     from session s join session_type st on st.id = s.session_type_id
     where st.coach_id = $1 and s.status = 'scheduled' and s.id <> coalesce($4::int, -1)
       and s.starts_at_utc < $2 and s.starts_at_utc + make_interval(mins => st.duration_min) > $3
     order by s.starts_at_utc
     limit 1`,
    [coachId, end.toISOString(), starts.toISOString(), movingId],
  );
  const row = other.rows[0];
  if (!row) return null;
  const clock = formatConfirmWhen(iso(row.starts_at_utc), row.tz).split(', ').pop();
  return ` Overlaps ${row.name} at ${clock}.`;
}

/** For an add or a move: a reply that refuses the new time, or the note
 * the question carries about an overlap. */
async function checkNewStart(
  db: DbClient,
  coach: CoachRow,
  classified: ClassifiedIntent,
  sessions: SessionBrief[],
  types: Array<{ id: number; name: string; duration_min: number }>,
  now: Date,
): Promise<{ refuse: string | null; note: string | null }> {
  if (classified.intent === 'session.add' && classified.when) {
    const type = types.find((t) => t.id === classified.session_type_id);
    if (!type) return { refuse: null, note: null };
    const starts = new Date(classified.when);
    const refuse = await startProblem(db, coach.id, type.id, starts, now, null);
    return { refuse, note: refuse ? null : await overlapNote(db, coach.id, starts, type.duration_min, null) };
  }
  if (classified.intent === 'session.move' && classified.new_when) {
    const session = sessionById(sessions, classified.session_id);
    if (!session) return { refuse: null, note: null };
    const starts = new Date(classified.new_when);
    const refuse = await startProblem(db, coach.id, session.sessionTypeId, starts, now, session.id);
    return { refuse, note: refuse ? null : await overlapNote(db, coach.id, starts, session.durationMin, session.id) };
  }
  return { refuse: null, note: null };
}

async function executeAdd(db: DbClient, coach: CoachRow, classified: ClassifiedIntent, now: Date): Promise<string> {
  if (classified.session_type_id == null || !classified.when) return catchThat().text;
  const type = await db.query<{ id: number; name: string }>(
    'select id, name from session_type where id = $1 and coach_id = $2 and active = true',
    [classified.session_type_id, coach.id],
  );
  if (!type.rows[0]) return catchThat().text;
  const starts = new Date(classified.when);
  if (Number.isNaN(starts.getTime())) return catchThat().text;
  // Checked again: the calendar may have changed while the question waited.
  const problem = await startProblem(db, coach.id, type.rows[0].id, starts, now, null);
  if (problem) return problem;
  // A place that is one of the type's saved locations is that location;
  // anything else is this session's own words.
  await writeSessionPlace(db, type.rows[0].id, classified.location, (tx, place) =>
    tx.query(
      `insert into session (session_type_id, starts_at_utc, tz, location_text, location_id, location_address, status)
       values ($1, $2, $3, $4, $5, $6, 'scheduled')`,
      [type.rows[0].id, starts.toISOString(), coach.tz, place.text, place.locationId, place.address],
    ),
  );
  return clipSms(`Added ${type.rows[0].name} ${formatConfirmWhen(starts.toISOString(), coach.tz)}.`);
}

async function executeMove(
  db: DbClient,
  coach: CoachRow,
  sessionId: number,
  newWhen: string,
  location: string | null,
  now: Date,
): Promise<string> {
  const starts = new Date(newWhen);
  if (Number.isNaN(starts.getTime())) return catchThat().text;
  const owned = await db.query<{ id: number; name: string; tz: string; session_type_id: number }>(
    `select s.id, st.name, s.tz, st.id as session_type_id
     from session s
     join session_type st on st.id = s.session_type_id
     where s.id = $1 and st.coach_id = $2 and s.status = 'scheduled'`,
    [sessionId, coach.id],
  );
  const row = owned.rows[0];
  if (!row) return 'That session is gone.';
  const problem = await startProblem(db, coach.id, row.session_type_id, starts, now, row.id);
  if (problem) return problem;
  // With no place said, the session keeps the one it has. A place said
  // replaces it whole: its words, its saved location and that address line.
  await writeSessionPlace(db, row.session_type_id, location, (tx, place) =>
    tx.query(
      `update session set starts_at_utc = $1,
              location_text = coalesce($2, location_text),
              location_id = case when $2::text is null then location_id else $3::int end,
              location_address = case when $2::text is null then location_address else $4 end
       where id = $5`,
      [starts.toISOString(), place.text, place.locationId, place.address, sessionId],
    ),
  );
  return clipSms(`Moved ${row.name} to ${formatConfirmWhen(starts.toISOString(), row.tz)}.`);
}

async function executeBroadcast(
  db: DbClient,
  coach: CoachRow,
  classified: ClassifiedIntent,
  now: Date,
): Promise<string> {
  const sessionId = classified.session_id;
  if (sessionId == null) return catchThat().text;
  const session = await db.query<{ starts_at_utc: string; tz: string; name: string; status: string }>(
    `select s.starts_at_utc, s.tz, st.name, s.status
     from session s
     join session_type st on st.id = s.session_type_id
     where s.id = $1 and st.coach_id = $2`,
    [sessionId, coach.id],
  );
  const row = session.rows[0];
  if (!row || row.status !== 'scheduled' || new Date(row.starts_at_utc) <= now) {
    return 'That session is gone.';
  }
  const brief: SessionBrief = {
    id: sessionId,
    name: row.name,
    startsAtUtc: row.starts_at_utc,
    tz: row.tz,
    durationMin: 0,
    locationText: null,
    capacity: 0,
    booked: 0,
    sold: 0,
    sessionTypeId: 0,
  };
  const body = athleteBroadcastBody(brief, classified);
  const athletes = await db.query<{ contact_phone: string }>(
    "select distinct contact_phone from booking where session_id = $1 and status = 'booked'",
    [sessionId],
  );
  let sent = 0;
  for (const athlete of athletes.rows) {
    try {
      if ((await sendText(db, { to: athlete.contact_phone, body, coachId: coach.id, template: 'broadcast' }, now)) === 'sent') {
        sent += 1;
      }
    } catch (err) {
      console.error(`assistant: broadcast to an athlete failed:`, err instanceof Error ? err.message : err);
    }
  }
  return clipSms(`Sent to ${sent} of ${clientsWord(athletes.rows.length)}.`);
}

async function classifyUtterance(
  db: DbClient,
  coach: CoachRow,
  text: string,
  sessions: SessionBrief[],
  types: Array<{ id: number; name: string; duration_min: number }>,
  now: Date,
  channel: AssistantChannel,
): Promise<ClassifiedIntent> {
  const patterned = patternClassify(text, sessions, coach.tz, now);
  if (patterned === 'ambiguous') {
    await logAssistant(db, {
      coachId: coach.id,
      phone: coach.phone,
      channel,
      rawMessage: text,
      layer: 'pattern',
      intent: 'unknown',
      outcome: 'ambiguous',
    });
    return unknownIntent('pattern');
  }
  if (patterned) {
    await logAssistant(db, {
      coachId: coach.id,
      phone: coach.phone,
      channel,
      rawMessage: text,
      layer: 'pattern',
      intent: patterned.intent,
      payload: patterned,
      outcome: 'classified',
    });
    return patterned;
  }

  const modeled = await llmClassify(db, coach, text, sessions, types, now, channel);
  await logAssistant(db, {
    coachId: coach.id,
    phone: coach.phone,
    channel,
    rawMessage: text,
    layer: 'model',
    intent: modeled.intent,
    payload: modeled,
    outcome: 'classified',
  });
  return resolveAgainstSessions(modeled, sessions, types);
}

async function applyClassified(
  db: DbClient,
  coach: CoachRow,
  classified: ClassifiedIntent,
  sessions: SessionBrief[],
  types: Array<{ id: number; name: string; duration_min: number }>,
  now: Date,
): Promise<AssistantReply> {
  if (classified.intent === 'unknown' || classified.confidence < CONFIDENCE_FLOOR) {
    return catchThat();
  }
  if (!WRITE_INTENTS.has(classified.intent)) {
    const text = await renderRead(db, coach, classified, sessions, now);
    return { text, pendingId: null, kind: 'answer' };
  }
  const start = await checkNewStart(db, coach, classified, sessions, types, now);
  if (start.refuse) return { text: start.refuse, pendingId: null, kind: 'answer' };
  const confirmText = await renderConfirm(db, classified, sessions, types, coach.tz, start.note);
  if (!confirmText) return catchThat();
  const pending = await createPending(db, coach.id, classified, confirmText, now);
  return { text: confirmText, pendingId: pending.id, kind: 'confirm' };
}

async function resolvePendingRow(
  db: DbClient,
  coach: CoachRow,
  pending: PendingRow,
  yes: boolean,
  now: Date,
  channel: AssistantChannel,
): Promise<AssistantReply> {
  const consumed = await consumePending(db, pending.id, now);
  if (!consumed) return catchThat();
  if (!yes) {
    await logAssistant(db, {
      coachId: coach.id,
      phone: coach.phone,
      channel,
      rawMessage: 'N',
      layer: 'confirm',
      intent: pending.intent,
      outcome: 'dropped',
    });
    return { text: 'Dropped.', pendingId: null, kind: 'dropped' };
  }
  let text: string;
  try {
    text = await executeWrite(db, coach, pending.payload, now);
  } catch (err) {
    console.error(
      `assistant: ${pending.intent} for coach ${coach.id} failed:`,
      err instanceof Error ? err.message : err,
    );
    await logAssistant(db, {
      coachId: coach.id,
      phone: coach.phone,
      channel,
      rawMessage: 'Y',
      layer: 'execute',
      intent: pending.intent,
      outcome: 'failed',
    });
    return {
      text: clipSms(`That didn't go through. Check ${APP_BASE_URL}/app/schedule`),
      pendingId: null,
      kind: 'done',
    };
  }
  await logAssistant(db, {
    coachId: coach.id,
    phone: coach.phone,
    channel,
    rawMessage: 'Y',
    layer: 'execute',
    intent: pending.intent,
    payload: pending.payload,
    outcome: text,
  });
  return { text, pendingId: null, kind: 'done' };
}

/** Shared pipe for SMS and the schedule-screen field. */
export async function handleCoachMessage(
  db: DbClient,
  coach: CoachRow,
  text: string,
  channel: AssistantChannel,
  now: Date = new Date(),
): Promise<AssistantReply> {
  const trimmed = text.trim();
  if (!trimmed) return catchThat();

  const kw = keywordToken(trimmed);
  const pending = await getLivePending(db, coach.id, now);

  if ((kw === 'Y' || kw === 'N') && pending) {
    const reply = await resolvePendingRow(db, coach, pending, kw === 'Y', now, channel);
    await setLastReply(db, coach.id, reply.text, reply.pendingId, now);
    return reply;
  }

  if (kw === 'Y' || kw === 'N') {
    const text = clipSms('Nothing is waiting for a yes or no.');
    await logAssistant(db, {
      coachId: coach.id,
      phone: coach.phone,
      channel,
      rawMessage: trimmed,
      layer: 'keyword',
      intent: kw,
      outcome: 'nothing-pending',
    });
    await setLastReply(db, coach.id, text, null, now);
    return { text, pendingId: null, kind: 'answer' };
  }

  if (pending && kw === null) {
    if (!pending.reaskedAt) {
      await markReasked(db, pending.id, now);
      await logAssistant(db, {
        coachId: coach.id,
        phone: coach.phone,
        channel,
        rawMessage: trimmed,
        layer: 'confirm',
        intent: pending.intent,
        outcome: 'reask',
      });
      const text = withReviewLink(channel, pending.confirmText, pending.reviewToken);
      await setLastReply(db, coach.id, text, pending.id, now);
      return { text, pendingId: pending.id, kind: 'reask' };
    }
    await consumePending(db, pending.id, now);
  }

  // refer/invite by text, before voice setup and before any model call.
  if (channel === 'sms') {
    const invite = await handleInviteByText(db, coach, trimmed, now);
    if (invite) {
      await logAssistant(db, {
        coachId: coach.id,
        phone: coach.phone,
        channel,
        rawMessage: invite.logRaw,
        layer: 'keyword',
        intent: 'invite.by-text',
        outcome: invite.logText,
      });
      await setLastReply(db, coach.id, invite.logText, null, now);
      return { text: invite.text, pendingId: null, kind: 'answer', logText: invite.logText };
    }
  }

  // A coach with nothing on the calendar is setting up, not asking about a
  // week: their text goes to voice setup, which only saves a draft.
  if (channel === 'sms' && kw === null && !(await coachHasSchedule(db, coach.id, now))) {
    const text = clipSms(setupSmsReply(await handleSetupMessage(db, coach, trimmed, 'sms', now)));
    await setLastReply(db, coach.id, text, null, now);
    return { text, pendingId: null, kind: 'answer' };
  }

  const sessions = await listUpcomingSessions(db, coach.id, now);
  const types = await loadSessionTypes(db, coach.id);
  const classified = await classifyUtterance(db, coach, trimmed, sessions, types, now, channel);
  const reply = await applyClassified(db, coach, classified, sessions, types, now);
  if (reply.kind === 'confirm' && reply.pendingId !== null) {
    const live = await getLivePending(db, coach.id, now);
    reply.text = withReviewLink(channel, reply.text, live?.reviewToken ?? null);
  }
  await setLastReply(db, coach.id, reply.text, reply.pendingId, now);
  return reply;
}

export async function resolvePendingForCoach(
  db: DbClient,
  coach: CoachRow,
  pendingId: number,
  yes: boolean,
  now: Date = new Date(),
  channel: AssistantChannel = 'web',
): Promise<AssistantReply> {
  const pending = await getPendingById(db, coach.id, pendingId, now);
  if (!pending) {
    const reply = { text: 'That question expired.', pendingId: null, kind: 'dropped' as const };
    await setLastReply(db, coach.id, reply.text, null, now);
    return reply;
  }
  const reply = await resolvePendingRow(db, coach, pending, yes, now, channel);
  await setLastReply(db, coach.id, reply.text, reply.pendingId, now);
  return reply;
}

export async function loadScheduleAssistant(
  db: DbClient,
  coachId: number,
  now: Date = new Date(),
): Promise<{ reply: LastReply | null; livePendingId: number | null }> {
  const reply = await getLastReply(db, coachId);
  if (!reply) return { reply: null, livePendingId: null };
  const live = await getLivePending(db, coachId, now);
  const livePendingId = live && reply.pendingId === live.id ? live.id : null;
  return { reply, livePendingId };
}
