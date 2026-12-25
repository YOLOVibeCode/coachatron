import { Router, type Response } from 'express';
import { getDb, type DbClient } from '../db/client.js';
import {
  checkOtp,
  consumeOtp,
  contactKey,
  createOtp,
  findCoachByHandle,
  getConnectRecipientKey,
  hasLiveOtp,
  newOtpCode,
  normalizePhone,
  parseContact,
  contactValue,
  type CoachRow,
  type Contact,
} from '../domain/auth.js';
import { html, operatorLine, page, raw, smsConsentCheckbox, type SafeHtml } from '../lib/html.js';
import { postAlert } from '../lib/alerts.js';
import { formatCoachDollars, formatLocal } from '../lib/time.js';
import { atPlace } from '../domain/locations.js';
import { rowId } from '../lib/input.js';
import {
  getPackagesForCoach,
  getPackageById,
  getPlansForCoach,
  getPlanById,
  coachHasOpenCredits,
  createPendingBooking,
  getBookingByCheckoutToken,
  bookPendingBooking,
  renewHold,
  restoreCredit,
  takesSpotSql,
  getCreditTotal,
  passBookings,
  takeCredits,
  markPhoneVerified,
  type BookingRow,
} from '../domain/pricing.js';
import {
  checkOverflow,
  acceptOffer,
  declineOffer,
  describeOffer,
  getOfferByToken,
  rosterMemberByOptInToken,
  type RosterOptIn,
} from '../domain/cascade.js';
import { buyerEmail, cameBackFromPaying, connectBuyUrl, type CheckoutPurchase } from '../relay/buy-link.js';
import { feeCreditCheckoutUrl } from '../domain/feeCredit.js';
import { hasActiveConsent, isOptedOut, optedOutNotice, recordConsent } from '../domain/sms-consent.js';
import {
  BOOKING_HOLD_LIMITS,
  BOOKING_MOVE_LIMITS,
  BOOKING_MOVE_PER_BOOKING_LIMITS,
  bookingMoveKey,
  clientKey,
  CLIENT_MESSAGE_LIMITS,
  CODE_CHECK_CONTACT_LIMITS,
  CODE_CHECK_IP_LIMITS,
  SIGNIN_CODE_LIMITS,
  SMS_OPT_IN_LIMITS,
  takeRequest,
  WAITLIST_LIMITS,
} from '../domain/requestLimits.js';
import {
  getClientContactChannel,
  sendClientQuestion,
} from '../domain/clientContact.js';
import {
  coachHasUpcomingPaidSessions,
  coachMessageHead,
  findSoonestBookablePublicSession,
  loadPublicSessions,
  minDropInPriceCents,
  parsePublicPageQuery,
  renderCoachPublicPage,
} from '../domain/publicCoachPage.js';
import { canText, sendText, type SendOutcome } from '../domain/outbound.js';
import { paymentsOpen } from '../domain/payments.js';
import { deliverableEmail, namesList, sendBookingConfirmation } from '../domain/bookingMessages.js';
import { offerOpenSpots } from '../domain/waitlist.js';
import {
  CREDIT_HELD_SQL,
  CREDIT_WITHDRAWN_SQL,
  cancelCutoff,
  cancelTerms,
  getBookingPolicy,
  MAX_CHILDREN_PER_BOOKING,
} from '../domain/policy.js';
import { hasPaymentHeldForCoach } from '../domain/paymentAttention.js';
import { moveByParent, moveChoice, type MoveChoice, type MoveState } from '../domain/moveBooking.js';
import { cancelRefundState, cancelUnderPolicy, inTimeCancel, type CancelRefundState, type InTimeCancel } from '../domain/cancelRefund.js';
import { cancelRefundNote, checkoutCancelLine, inTimeCancelNote } from './cancelRefund.js';
import {
  BOOKING_HOLD_MINUTES,
  coachInvitePageOn,
  coachInviteStage,
  OTP_DAILY_MAX_PER_CONTACT,
  SMS_BRAND,
  SMS_OPT_IN_CONFIRMATION,
  SMS_PURPOSE,
  SUPPORT_EMAIL,
} from '../config.js';
import type { Request } from 'express';

export const publicRouter = Router();

// A session id in a public URL is a row id; anything else is a 404.
publicRouter.param('sessionId', (req, res, next, value) => {
  if (rowId(value) === null) {
    res.status(404).send(notFound());
    return;
  }
  next();
});

interface SessionForBooking {
  id: number;
  starts_at_utc: string;
  tz: string;
  session_type_id: number;
  name: string;
  capacity: number;
  price_cents: number;
  status: string;
  /** For a second group, the full session whose waitlist it draws from. */
  overflow_of: number | null;
  location_text: string | null;
  location_address: string | null;
}

/** A scheduled session of this coach. `anyStatus` also finds a cancelled
 * one, for a checkout page that has to say so. */
async function loadSessionForCoach(
  db: DbClient,
  coach: CoachRow,
  sessionId: number,
  opts: { anyStatus?: boolean } = {},
): Promise<SessionForBooking | null> {
  const result = await db.query<SessionForBooking>(
    `select s.id, s.starts_at_utc, s.tz, st.id as session_type_id, st.name, coalesce(s.capacity_override, st.capacity) as capacity,
            st.price_cents, s.status, s.overflow_of, s.location_text, s.location_address
     from session s
     join session_type st on st.id = s.session_type_id
     where s.id = $1 and st.coach_id = $2 and ($3::boolean or s.status = 'scheduled')`,
    [sessionId, coach.id, opts.anyStatus === true],
  );
  return result.rows[0] ?? null;
}

function notFound() {
  return page('Not found', html`<h1>Not found</h1><p class="muted">That page does not exist.</p>`);
}

/** A session needs payment unless it is free. */
function needsPayment(session: { price_cents: number }): boolean {
  return session.price_cents > 0;
}

/** What a parent sees instead of a Pay button the coach cannot take yet.
 * Nothing is sent to the payment page, which would answer an error. */
function bookingOpensSoon(coach: CoachRow, note?: string) {
  return page(
    'Booking opens soon',
    html`<h1>Booking opens soon</h1>
      <p class="muted">Booking is not open yet. ${coach.name} has not turned on payments.</p>
      <p class="muted">${coach.name} is still setting up payments. Check back soon to book.</p>
      <p class="muted"><a href="/c/${coach.handle}/message">Message ${coach.name}</a></p>
      ${note ? html`<p class="muted">${note}</p>` : raw('')}
      <a class="action" href="/c/${coach.handle}">See ${coach.name}'s sessions</a>`,
    coachMessageHead(coach.handle, coach.name),
  );
}

const CREDITS_ONLY_NOTE = 'Only session credits can be used until then.';

/** A manage-link token passed along as ?from= or a hidden field, when it
 * looks like one. */
function fromToken(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(value) ? value : null;
}

/** The parent's earlier booking with this coach that a ?from= link names. */
async function bookingFromLink(db: DbClient, coach: CoachRow, value: unknown): Promise<BookingWithSession | null> {
  const token = fromToken(value);
  if (!token) return null;
  const booking = await loadBookingByToken(db, token);
  return booking && booking.coach_id === coach.id ? booking : null;
}

function sessionStarted(session: { starts_at_utc: string }): boolean {
  return new Date(session.starts_at_utc) <= new Date();
}

function renderSessionCancelled(coach: CoachRow, session: SessionForBooking) {
  return page(
    'Session cancelled',
    html`<h1>That session was cancelled</h1>
      <p class="muted">${session.name} — ${formatLocal(session.starts_at_utc, session.tz)} is no longer running.</p>
      <a class="action" href="/c/${coach.handle}">See other times</a>`,
  );
}

function renderSessionStarted(coach: CoachRow, session: SessionForBooking) {
  return page(
    'Session started',
    html`<h1>That session has started</h1>
      <p class="muted">${session.name} — ${formatLocal(session.starts_at_utc, session.tz)} can no longer be booked.</p>
      <a class="action" href="/c/${coach.handle}">See other times</a>`,
  );
}

function renderSessionFull(
  coach: CoachRow,
  session: SessionForBooking,
  values: { athleteName: string; rawPhone: string; contactEmail: string | null; moreNames?: string[] },
) {
  const more = values.moreNames ?? [];
  return page(
    'Session full',
    html`<h1>${more.length > 0 ? `Not enough spots for ${more.length + 1} children` : 'That session just filled up'}</h1>
      <p class="muted">${more.length > 0 ? 'There are not enough spots left' : 'Someone booked the last spot'}, but you can wait for one to open. When one does, we hold it for you for ${BOOKING_HOLD_MINUTES} minutes and send you a link to book it.</p>
      <form method="post" action="/c/${coach.handle}/sessions/${session.id}/waitlist">
        <input type="hidden" name="athlete_name" value="${values.athleteName}" />
        ${more.map((name, i) => html`<input type="hidden" name="athlete_name_${i + 2}" value="${name}" />`)}
        <input type="hidden" name="contact_phone" value="${values.rawPhone}" />
        ${smsConsentCheckbox()}
        <label for="waitlist_email">Your email (optional), to hear by email instead</label>
        <input id="waitlist_email" name="contact_email" type="email" value="${values.contactEmail ?? ''}" />
        <button type="submit">Join the waitlist</button>
      </form>
      <a class="action" href="/c/${coach.handle}">See other times</a>`,
  );
}

function field(body: unknown, key: string): string {
  const value = (body as Record<string, unknown> | undefined)?.[key];
  return typeof value === 'string' ? value.trim() : '';
}

/** The children named on a booking or waitlist form: athlete_name, then
 * athlete_name_2, athlete_name_3, and so on, blanks skipped. */
function athleteNames(body: unknown): string[] {
  const names = [field(body, 'athlete_name')];
  for (let i = 2; i <= MAX_CHILDREN_PER_BOOKING + 1; i += 1) names.push(field(body, `athlete_name_${i}`));
  return names.filter((n) => n.length > 0);
}

function spotsWord(n: number): string {
  return `${n} ${n === 1 ? 'spot' : 'spots'}`;
}

function smsConsentChecked(body: unknown): boolean {
  const value = (body as Record<string, unknown> | undefined)?.sms_consent;
  return value === '1' || value === 'on' || value === true;
}

function consentMeta(req: Request, source: string): { ip: string | null; userAgent: string | null; source: string } {
  return {
    ip: typeof req.ip === 'string' ? req.ip : null,
    userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
    source,
  };
}

/** On the Privacy Policy only while coach invite links are on (SPEC.md
 * §9.6): what is kept when a coach signs up with another coach's link, and
 * who sees what. `lowersFee`: an invite can lower a fee (COACH_INVITE_LINKS
 * is "credit"), so the section also says what the coach who invited them
 * sees of that, and what they can tell from it. */
function invitesBetweenCoaches(lowersFee: boolean, invitePage: boolean): SafeHtml {
  return html`<h2>Invites between coaches</h2>
        <p>
          A coach can invite another coach with a link. When someone signs up with it, Coachatron keeps a record of which coach invited them, and the coach who invited them sees their name. Coachatron does not text or email anyone because a coach invited them, and no screen takes another person's phone number or email for an invite. When sign-up is open to everyone, a coach can sign up without the invite. A person who opens an invite link sees the name of the coach who sent it.
        </p>${
          invitePage
            ? html`
        <p>
          A person who opens an invite link can ask for a link to start, texted to their own mobile. Coachatron texts that number once with the link, and keeps the number with the link and which coach's invite it was asked for on. The link works once, for 24 hours.
        </p>`
            : raw('')
        }${
          lowersFee
            ? html`
        <p>
          When clients pay a coach who signed up with an invite link, part of Coachatron's fee on that payment can come off Coachatron's fee for the coach who invited them. Coachatron keeps a record of which notice about this the coach who signed up was shown, and when. The coach who invited them sees how much came off their own Coachatron fee each week. From that amount they can tell about how much the coaches they invited are paid in total. With one invited coach, that is about that coach's total. They see nothing else about an invited coach's clients, sessions, prices or payments.
        </p>`
            : raw('')
        }`;
}

publicRouter.get('/privacy', (_req, res) => {
  res.status(200).send(
    page(
      'Privacy',
      html`<h1>Privacy Policy</h1>
        ${operatorLine()}
        <h2>Text messages</h2>
        <p>
          ${SMS_BRAND} sends SMS for ${SMS_PURPOSE}. Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help.
        </p>
        <p>
          We do not share, sell, or provide your mobile phone number or SMS opt-in data to third parties or affiliates for marketing or promotional purposes.
        </p>
        <h2>Page visits</h2>
        <p>
          We count page visits on our public pages with Umami, an open-source counter we run on our own server. It sets no cookies, is not used on signed-in pages, and does not collect names, emails or IP addresses we can tie to you.
        </p>
        ${coachInviteStage() === 'off' ? raw('') : invitesBetweenCoaches(coachInviteStage() === 'credit', coachInvitePageOn())}`,
      { canonicalPath: '/privacy' },
    ),
  );
});

publicRouter.get('/terms', (_req, res) => {
  res.status(200).send(
    page(
      'Terms',
      html`<h1>Terms of Service</h1>
        ${operatorLine()}
        <section id="sms">
          <h2>SMS program</h2>
          <p><strong>Program name:</strong> ${SMS_BRAND} session texts</p>
          <p>
            ${SMS_BRAND} sends ${SMS_PURPOSE} when you opt in by checking the SMS consent box on our booking, waitlist, or sign-in forms, or at <a href="/sms">coachatron.com/sms</a>. The box is never checked for you, and texts are not required to sign in or book.
          </p>
          <p>A sign-in code you ask for is sent once and does not sign you up for other texts. If you text us first, we reply to that text.</p>
          <p>Message frequency varies.</p>
          <p>Message and data rates may apply.</p>
          <p>Reply STOP to opt out; reply HELP for help.</p>
          <p>Help: ${SUPPORT_EMAIL}</p>
          <p>Carriers are not liable for delayed or undelivered messages.</p>
        </section>`,
      { canonicalPath: '/terms' },
    ),
  );
});

// ---- Text messages: what Coachatron texts and a standalone opt-in ----

const SMS_NO_SHARING =
  'We do not share, sell, or provide your mobile phone number or SMS opt-in data to third parties or affiliates for marketing or promotional purposes.';

function renderSmsPage(values: { phone?: string } = {}, notice?: { kind: 'error' | 'ok'; text: string }) {
  return page(
    'Text messages',
    html`<h1>Text messages from ${SMS_BRAND}</h1>
      ${operatorLine()}
      <p>
        ${SMS_BRAND} (coachatron.com) is a booking site for independent youth sports coaches. Coaches
        publish their sessions; clients and athletes book and pay. Texts are optional: you can sign in with your email and book
        a session without them.
      </p>
      <h2>What we text</h2>
      <ul>
        <li>Sign-in codes you ask for. Each request sends one code and does not sign you up for other texts.</li>
        <li>If you check the box: booking confirmations, session reminders, and session updates such as a time change or a cancellation.</li>
        <li>Coaches who check the box also get their page link and a link to set up payments when they go live, up to two reminders until payments are set up, a text when payments are ready, a text when a session fills, and offers to coach an extra session.</li>
        <li>Replies to texts you send us. A coach who texts their week to our number gets a link back to see it and go live.</li>
      </ul>
      <ul>
        <li>Every message starts with "${SMS_BRAND}:".</li>
        <li>Message frequency varies with your bookings.</li>
        <li>Message and data rates may apply.</li>
        <li>Reply STOP to opt out at any time, or HELP for help.</li>
        <li>Support: ${SUPPORT_EMAIL}</li>
        <li>No marketing texts.</li>
        <li>${SMS_NO_SHARING}</li>
      </ul>
      <p>See our <a href="/terms#sms">SMS Terms</a> and <a href="/privacy">Privacy Policy</a>.</p>
      <h2>Opt in</h2>
      <p class="muted">
        The same box appears wherever ${SMS_BRAND} asks for a mobile number: sign-in, booking, and the waitlist. It is never
        checked for you, and you can sign in or book without it.
      </p>
      <form method="post" action="/sms">
        <label for="sms-phone">Mobile number (US or Canada)</label>
        <input id="sms-phone" name="phone" type="tel" autocomplete="tel" placeholder="(555) 555-0100" value="${values.phone ?? ''}" required />
        <div hidden aria-hidden="true">
          <label for="sms-website">Leave this empty</label>
          <input id="sms-website" name="website" tabindex="-1" autocomplete="off" />
        </div>
        ${smsConsentCheckbox()}
        <button type="submit">Opt in</button>
      </form>
      ${notice ? html`<p class="${notice.kind === 'error' ? 'error' : 'muted'}">${notice.text}</p>` : raw('')}`,
    { canonicalPath: '/sms' },
  );
}

publicRouter.get('/sms', (_req, res) => {
  res.status(200).send(renderSmsPage());
});

publicRouter.post('/sms', async (req, res) => {
  const rawPhone = field(req.body, 'phone');
  // Bots fill every field; a person never sees this one.
  if (field(req.body, 'website')) {
    res.status(200).send(renderSmsPage({}, { kind: 'ok', text: "You're opted in." }));
    return;
  }
  const phone = normalizePhone(rawPhone);
  if (!phone || !canText(phone)) {
    res.status(422).send(renderSmsPage({ phone: rawPhone }, { kind: 'error', text: 'Enter a US or Canadian mobile number.' }));
    return;
  }
  if (!smsConsentChecked(req.body)) {
    res
      .status(422)
      .send(renderSmsPage({ phone: rawPhone }, { kind: 'error', text: 'Check the box to get texts. A number alone is not consent.' }));
    return;
  }
  const db = getDb();
  if (!(await takeRequest(db, SMS_OPT_IN_LIMITS, clientKey(req)))) {
    res.status(429).send(renderSmsPage({ phone: rawPhone }, { kind: 'error', text: 'Too many tries from here. Try again later.' }));
    return;
  }
  // Typing a number here does not prove it is yours, so it cannot undo
  // that number's STOP. Only a START from the phone does.
  if (await isOptedOut(db, phone)) {
    res.status(422).send(renderSmsPage({ phone: rawPhone }, { kind: 'error', text: optedOutNotice('to opt back in') }));
    return;
  }
  const meta = consentMeta(req, '/sms');
  await recordConsent(db, phone, meta.source, { ip: meta.ip, userAgent: meta.userAgent });
  let confirmed = false;
  try {
    confirmed =
      (await sendText(db, {
        to: phone,
        body: SMS_OPT_IN_CONFIRMATION,
        coachId: null,
        template: 'opt-in-confirmation',
        perRecipientDailyMax: 1,
        visitor: 'always',
      })) === 'sent';
  } catch (err) {
    console.error('sms opt-in confirmation not sent:', err instanceof Error ? err.message : err);
  }
  const text = confirmed
    ? `You're opted in. We texted ${phone} to confirm. Reply STOP any time to opt out.`
    : "You're opted in. Reply STOP to any of our texts to opt out.";
  res.status(200).send(renderSmsPage({}, { kind: 'ok', text }));
});

// ---- Screen 8: coach's public page (sessions list) ----

publicRouter.get('/c/:handle', async (req, res) => {
  const db = getDb();
  const coach = await findCoachByHandle(db, req.params.handle);
  if (!coach) {
    res.status(404).send(notFound());
    return;
  }

  const from = (await bookingFromLink(db, coach, req.query.from)) ? fromToken(req.query.from) : null;
  const bookQuery = from ? `?from=${encodeURIComponent(from)}` : '';
  const pageQuery = parsePublicPageQuery(req.query as Record<string, unknown>);
  const sessions = await loadPublicSessions(db, coach.id, {
    week: pageQuery.week,
    type: pageQuery.type,
    coachTz: coach.tz,
  });
  // Asked of every upcoming session, not only the week shown.
  const hasPaidSessions = await coachHasUpcomingPaidSessions(db, coach.id);
  const open = hasPaidSessions ? await paymentsOpen(db, coach) : true;
  // Families who already hold credits can still book with them.
  const creditsWork = !open && (await coachHasOpenCredits(db, coach.id));
  const packages = await getPackagesForCoach(db, coach.id);
  const plans = await getPlansForCoach(db, coach.id);
  const policy = await getBookingPolicy(db, coach.id);
  const dropIn = await minDropInPriceCents(db, coach.id);

  res.status(200).send(
    page(
      coach.name,
      renderCoachPublicPage({
        coach,
        sessions,
        packages,
        plans,
        policy,
        dropInCents: dropIn,
        paymentsOpen: open,
        creditsWork,
        bookQuery,
        pageQuery,
        fromToken: from,
        hasPaidSessions,
      }),
      {
        // A page opened with ?from= carries a booking's manage link, so it
        // names no canonical address.
        ...(req.query.from === undefined ? { canonicalPath: `/c/${encodeURIComponent(coach.handle)}` } : {}),
        ...coachMessageHead(coach.handle, coach.name),
      },
    ),
  );
});

const CLIENT_MESSAGE_MAX = 2000;
const CLIENT_CONTACT_MAX = 120;

function renderCoachMessageForm(
  coach: CoachRow,
  values: { contact?: string; message?: string } = {},
  notice?: { kind: 'error' | 'ok'; text: string },
) {
  return page(
    `Message ${coach.name}`,
    html`<h1>Message ${coach.name}</h1>
      <p class="muted">Ask about sessions, levels or anything else. ${coach.name} will see your note and how to reply.</p>
      <form method="post" action="/c/${coach.handle}/message">
        <label for="client-contact">Your phone or email</label>
        <input id="client-contact" name="contact" type="text" autocomplete="email" value="${values.contact ?? ''}" required />
        <label for="client-message">Your message</label>
        <textarea id="client-message" name="message" rows="5" maxlength="${CLIENT_MESSAGE_MAX}" required>${values.message ?? ''}</textarea>
        <div hidden aria-hidden="true">
          <label for="client-website">Leave this empty</label>
          <input id="client-website" name="website" tabindex="-1" autocomplete="off" />
        </div>
        <button type="submit">Send</button>
      </form>
      ${notice ? html`<p class="${notice.kind === 'error' ? 'error' : 'muted'}">${notice.text}</p>` : raw('')}
      <a class="action ghost" href="/c/${coach.handle}">Back to sessions</a>`,
  {
    ...coachMessageHead(coach.handle, coach.name),
  },
  );
}

publicRouter.get('/c/:handle/message', async (req, res) => {
  const db = getDb();
  const coach = await findCoachByHandle(db, req.params.handle);
  if (!coach) {
    res.status(404).send(notFound());
    return;
  }
  res.status(200).send(renderCoachMessageForm(coach));
});

publicRouter.post('/c/:handle/message', async (req, res) => {
  const db = getDb();
  const coach = await findCoachByHandle(db, req.params.handle);
  if (!coach) {
    res.status(404).send(notFound());
    return;
  }
  if (field(req.body, 'website')) {
    res.status(200).send(renderCoachMessageForm(coach, {}, { kind: 'ok', text: 'Message sent.' }));
    return;
  }
  const typed = field(req.body, 'contact');
  const message = field(req.body, 'message');
  const values = { contact: typed, message };
  const fail = (status: number, text: string) => {
    res.status(status).send(renderCoachMessageForm(coach, values, { kind: 'error', text }));
  };
  if (!message || message.length > CLIENT_MESSAGE_MAX) {
    fail(422, 'Enter a message.');
    return;
  }
  if (typed.length > CLIENT_CONTACT_MAX) {
    fail(422, 'Enter the phone number or email you want a reply on.');
    return;
  }
  const contact = parseContact(typed);
  if (!contact) {
    fail(422, 'Enter a US or Canadian mobile number or an email address.');
    return;
  }
  if (contact.kind === 'phone' && !canText(contact.phone)) {
    fail(422, 'We can text US and Canadian mobile numbers only. Use email instead.');
    return;
  }
  if (!(await takeRequest(db, CLIENT_MESSAGE_LIMITS, clientKey(req)))) {
    fail(429, 'Too many messages from here. Try again later.');
    return;
  }
  const channel = await getClientContactChannel(db, coach.id);
  const reply = contactValue(contact);
  const outcome = await sendClientQuestion(db, coach, channel, reply, message);
  if (outcome !== 'sent') {
    fail(502, "We couldn't deliver that just now. Try again in a minute.");
    return;
  }
  res.status(200).send(renderCoachMessageForm(coach, {}, { kind: 'ok', text: 'Message sent.' }));
});

// ---- Screen 9: booking form ----

publicRouter.get('/c/:handle/sessions/:sessionId/book', async (req, res) => {
  const db = getDb();
  const coach = await findCoachByHandle(db, req.params.handle);
  if (!coach) {
    res.status(404).send(notFound());
    return;
  }
  const session = await loadSessionForCoach(db, coach, Number(req.params.sessionId));
  if (!session) {
    res.status(404).send(notFound());
    return;
  }
  if (sessionStarted(session)) {
    res.status(409).send(renderSessionStarted(coach, session));
    return;
  }
  // Arriving from one of their own manage links, the parent's contact
  // details are filled in and the link rides along to checkout.
  const earlier = await bookingFromLink(db, coach, req.query.from);
  const values = earlier
    ? { contact_phone: earlier.contact_phone, contact_email: earlier.contact_email ?? undefined, from: fromToken(req.query.from) ?? undefined }
    : {};
  const creditsOnly = needsPayment(session) && !(await paymentsOpen(db, coach));
  // Only a family holding credits can book now; the form stays for them.
  if (creditsOnly && !(await coachHasOpenCredits(db, coach.id))) {
    res.status(200).send(bookingOpensSoon(coach));
    return;
  }
  const children = await childrenAllowed(db, coach);
  // A full session's form joins the waitlist instead (screen 9 in its
  // waitlist state).
  if ((await spotsLeftToBook(db, session)) <= 0) {
    res.status(200).send(renderWaitlistForm(coach, session, values, undefined, children));
    return;
  }
  res.status(200).send(renderBookingForm(coach, session, values, undefined, { creditsOnly, children }));
});

async function childrenAllowed(db: DbClient, coach: CoachRow): Promise<number> {
  return (await getBookingPolicy(db, coach.id)).childrenPerBooking;
}

/** Spots a new booking could take: the capacity, less live bookings and
 * holds, less the people waiting for a spot, who have first claim. The
 * same count as the coach's page. */
async function spotsLeftToBook(db: DbClient, session: SessionForBooking): Promise<number> {
  const result = await db.query<{ n: string }>(
    `select (coalesce((select count(*) from booking b where b.session_id = $1 and ${takesSpotSql('b')}), 0)
             + coalesce((select count(*) from waitlist w where w.session_id = $2 and w.state = 'waiting'), 0))::text as n`,
    [session.id, session.overflow_of ?? session.id],
  );
  return session.capacity - Number(result.rows[0]?.n ?? '0');
}

/** The optional extra children on a booking or waitlist form, up to the
 * coach's limit. */
function moreChildrenFields(children: number, more: string[] = [], text: { summary: string; note?: string }) {
  const extra = Array.from({ length: Math.max(0, children - 1) }, (_, i) => i + 2);
  if (extra.length === 0) return raw('');
  return html`<details class="more-children"${more.length > 0 ? raw(' open') : raw('')}>
    <summary>${text.summary}</summary>
    ${text.note ? html`<p class="muted">${text.note}</p>` : raw('')}
    ${extra.map(
      (n) => html`<label for="athlete_name_${n}">Child ${n} (optional)</label>
        <input id="athlete_name_${n}" name="athlete_name_${n}" value="${more[n - 2] ?? ''}" />`,
    )}
  </details>`;
}

/** Screen 9 in its waitlist state: the session is full, so the form puts
 * the parent in line for a spot instead of holding one. */
function renderWaitlistForm(
  coach: CoachRow,
  session: SessionForBooking,
  values: { athlete_name?: string; contact_phone?: string; contact_email?: string; more?: string[] },
  error?: string,
  children = 1,
) {
  return page(
    'Join the waitlist',
    html`<h1>${session.name}</h1>
      <p class="muted">${formatLocal(session.starts_at_utc, session.tz)}${atPlace(session)} — Full</p>
      <p>Join the waitlist. When a spot opens, we hold it for you for ${BOOKING_HOLD_MINUTES} minutes and send you a link to book it: by text if you tick the box, otherwise by email.</p>
      <form method="post" action="/c/${coach.handle}/sessions/${session.id}/waitlist">
        <label for="athlete_name">Athlete name</label>
        <input id="athlete_name" name="athlete_name" value="${values.athlete_name ?? ''}" required />
        ${moreChildrenFields(children, values.more, { summary: `More than one child? Up to ${children} at once` })}
        <label for="contact_phone">Your phone</label>
        <input id="contact_phone" name="contact_phone" type="tel" value="${values.contact_phone ?? ''}" required />
        ${smsConsentCheckbox()}
        <label for="waitlist_email">Your email (optional), to hear by email instead</label>
        <input id="waitlist_email" name="contact_email" type="email" value="${values.contact_email ?? ''}" />
        <button type="submit">Join the waitlist</button>
      </form>
      ${error ? html`<p class="error">${error}</p>` : raw('')}
      <a class="action ghost" href="/c/${coach.handle}">See other times</a>`,
  );
}

function renderBookingForm(
  coach: CoachRow,
  session: SessionForBooking,
  values: { athlete_name?: string; contact_phone?: string; contact_email?: string; from?: string; more?: string[] },
  error?: string,
  opts: { creditsOnly?: boolean; children?: number; note?: string; postAction?: string } = {},
) {
  const children = opts.children ?? 1;
  const postAction = opts.postAction ?? `/c/${coach.handle}/sessions/${session.id}/book`;
  const priceLine =
    session.capacity > 1 && session.price_cents > 0
      ? `${formatCoachDollars(session.price_cents)} per person · up to ${children} ${children === 1 ? 'child' : 'children'} (${formatCoachDollars(session.price_cents * children)} total)`
      : session.price_cents > 0
        ? formatCoachDollars(session.price_cents)
        : 'Free';
  return page(
    'Book a session',
    html`<h1>${session.name}</h1>
      <p class="muted">${formatLocal(session.starts_at_utc, session.tz)}${atPlace(session)} — ${priceLine}</p>
      <p class="muted">No account needed. We text you a link to manage this booking if you opt in to texts.</p>
      ${opts.note ? html`<p>${opts.note}</p>` : raw('')}
      ${opts.creditsOnly
        ? html`<p class="muted">${coach.name} is still setting up payments, so for now you can book only with session credits. Enter the phone number your credits are under.</p>`
        : raw('')}
      <form method="post" action="${postAction}">
        ${values.from ? html`<input type="hidden" name="from" value="${values.from}" />` : raw('')}
        <label for="athlete_name">Athlete name</label>
        <input id="athlete_name" name="athlete_name" value="${values.athlete_name ?? ''}" required />
        ${moreChildrenFields(children, values.more, {
          summary: `Booking for more than one child? Up to ${children} at once`,
          note: 'Each child takes a spot and is paid for separately: one credit, or one drop-in each.',
        })}
        <label for="contact_phone">Your phone</label>
        <input id="contact_phone" name="contact_phone" type="tel" value="${values.contact_phone ?? ''}" required />
        ${smsConsentCheckbox()}
        <label for="contact_email">Your email (optional)</label>
        <input id="contact_email" name="contact_email" type="email" value="${values.contact_email ?? ''}" />
        <button type="submit">${opts.creditsOnly ? 'Continue with a credit' : 'Continue to payment'}</button>
      </form>
      ${error ? raw(`<p class="error">${error}</p>`) : raw('')}`,
  );
}

type PublicBookFormOpts = {
  creditsOnly: boolean;
  children: number;
  postAction: string;
  note?: string;
};

async function processPublicBookPost(
  req: Request,
  res: Response,
  coach: CoachRow,
  session: SessionForBooking,
  form: PublicBookFormOpts,
  consentPath: string,
  checkoutSuffix: string,
): Promise<void> {
  const db = getDb();
  const { creditsOnly, children, postAction, note } = form;
  const athleteName = field(req.body, 'athlete_name');
  const moreNames = athleteNames(req.body).slice(athleteName ? 1 : 0);
  const rawPhone = field(req.body, 'contact_phone');
  const contactPhone = normalizePhone(rawPhone);
  const contactEmail = field(req.body, 'contact_email') || null;
  const typed = {
    athlete_name: athleteName,
    contact_phone: rawPhone,
    contact_email: contactEmail ?? undefined,
    from: fromToken(field(req.body, 'from')) ?? undefined,
    more: moreNames,
  };
  const formOpts = { creditsOnly, children, postAction, note };

  if (!athleteName || !contactPhone) {
    res
      .status(422)
      .send(renderBookingForm(coach, session, typed, 'Enter the athlete’s name and a valid phone number.', formOpts));
    return;
  }
  if (moreNames.length + 1 > children) {
    res
      .status(422)
      .send(
        renderBookingForm(coach, session, typed, `You can book up to ${children} ${children === 1 ? 'child' : 'children'} at once.`, formOpts),
      );
    return;
  }
  if (!(await takeRequest(db, BOOKING_HOLD_LIMITS, clientKey(req)))) {
    res
      .status(429)
      .send(renderBookingForm(coach, session, typed, 'Too many bookings started from here for now. Please try again later.', formOpts));
    return;
  }

  if (smsConsentChecked(req.body)) {
    const meta = consentMeta(req, consentPath);
    await recordConsent(db, contactPhone, meta.source, { ip: meta.ip, userAgent: meta.userAgent });
  }

  const earlier = await bookingFromLink(db, coach, field(req.body, 'from'));
  const phoneVerified = Boolean(earlier && earlier.phone_verified_at && earlier.contact_phone === contactPhone);

  const pending = await createPendingBooking(db, {
    sessionId: session.id,
    capacity: session.capacity,
    athleteName,
    contactPhone,
    contactEmail,
    phoneVerified,
    moreAthleteNames: moreNames,
  });
  if (!pending) {
    res.status(409).send(renderSessionFull(coach, session, { athleteName, rawPhone, contactEmail, moreNames }));
    return;
  }
  res.redirect(303, `/c/${coach.handle}/checkout/${pending.checkoutToken}${checkoutSuffix}`);
}

function renderPackNoOpenSessions(coach: CoachRow) {
  return page(
    'Book a pack',
    html`<h1>No open sessions yet</h1>
      <p class="muted">There is no open session to book right now. Check back soon, or message ${coach.name}.</p>
      <p class="muted"><a href="/c/${coach.handle}/message">Message ${coach.name}</a></p>
      <a class="action ghost" href="/c/${coach.handle}">Back to sessions</a>`,
    coachMessageHead(coach.handle, coach.name),
  );
}

async function anchorSessionForPackPurchase(db: DbClient, coach: CoachRow) {
  const anchor = await findSoonestBookablePublicSession(db, coach.id, coach.tz);
  if (!anchor) return null;
  return loadSessionForCoach(db, coach, anchor.id);
}

publicRouter.post('/c/:handle/sessions/:sessionId/book', async (req, res) => {
  const db = getDb();
  const coach = await findCoachByHandle(db, req.params.handle);
  if (!coach) {
    res.status(404).send(notFound());
    return;
  }
  const session = await loadSessionForCoach(db, coach, Number(req.params.sessionId));
  if (!session) {
    res.status(404).send(notFound());
    return;
  }

  if (sessionStarted(session)) {
    res.status(409).send(renderSessionStarted(coach, session));
    return;
  }
  const creditsOnly = needsPayment(session) && !(await paymentsOpen(db, coach));
  if (creditsOnly && !(await coachHasOpenCredits(db, coach.id))) {
    res.status(409).send(bookingOpensSoon(coach));
    return;
  }

  const children = await childrenAllowed(db, coach);
  const postAction = `/c/${coach.handle}/sessions/${session.id}/book`;
  await processPublicBookPost(req, res, coach, session, { creditsOnly, children, postAction }, postAction, '');
});

async function servePackBookGet(
  req: Request,
  res: Response,
  coach: CoachRow,
  packName: string,
  postAction: string,
): Promise<void> {
  const db = getDb();
  const session = await anchorSessionForPackPurchase(db, coach);
  if (!session) {
    res.status(200).send(renderPackNoOpenSessions(coach));
    return;
  }
  if (sessionStarted(session)) {
    res.status(409).send(renderSessionStarted(coach, session));
    return;
  }
  if (!(await paymentsOpen(db, coach))) {
    res.status(409).send(bookingOpensSoon(coach));
    return;
  }
  const earlier = await bookingFromLink(db, coach, req.query.from);
  const values = earlier
    ? { contact_phone: earlier.contact_phone, contact_email: earlier.contact_email ?? undefined, from: fromToken(req.query.from) ?? undefined }
    : {};
  const children = await childrenAllowed(db, coach);
  const note = `You are buying ${packName}. Your first session is ${formatLocal(session.starts_at_utc, session.tz)}. Checkout completes payment for the pack.`;
  res.status(200).send(
    renderBookingForm(coach, session, values, undefined, {
      creditsOnly: false,
      children,
      note,
      postAction,
    }),
  );
}

publicRouter.get('/c/:handle/packages/:packageId/book', async (req, res) => {
  const db = getDb();
  const coach = await findCoachByHandle(db, req.params.handle);
  if (!coach) {
    res.status(404).send(notFound());
    return;
  }
  const packageId = rowId(req.params.packageId);
  if (packageId === null) {
    res.status(404).send(notFound());
    return;
  }
  const pkg = await getPackageById(db, coach.id, packageId);
  if (!pkg) {
    res.status(404).send(notFound());
    return;
  }
  await servePackBookGet(req, res, coach, pkg.name, `/c/${coach.handle}/packages/${pkg.id}/book`);
});

publicRouter.post('/c/:handle/packages/:packageId/book', async (req, res) => {
  const db = getDb();
  const coach = await findCoachByHandle(db, req.params.handle);
  if (!coach) {
    res.status(404).send(notFound());
    return;
  }
  const packageId = rowId(req.params.packageId);
  if (packageId === null) {
    res.status(404).send(notFound());
    return;
  }
  const pkg = await getPackageById(db, coach.id, packageId);
  if (!pkg) {
    res.status(404).send(notFound());
    return;
  }
  const session = await anchorSessionForPackPurchase(db, coach);
  if (!session) {
    res.status(409).send(renderPackNoOpenSessions(coach));
    return;
  }
  if (sessionStarted(session)) {
    res.status(409).send(renderSessionStarted(coach, session));
    return;
  }
  if (!(await paymentsOpen(db, coach))) {
    res.status(409).send(bookingOpensSoon(coach));
    return;
  }
  const children = await childrenAllowed(db, coach);
  const postAction = `/c/${coach.handle}/packages/${pkg.id}/book`;
  const note = `You are buying ${pkg.name}. Your first session is ${formatLocal(session.starts_at_utc, session.tz)}. Checkout completes payment for the pack.`;
  await processPublicBookPost(req, res, coach, session, { creditsOnly: false, children, postAction, note }, postAction, `?intent=package&id=${pkg.id}`);
});

publicRouter.get('/c/:handle/plans/:planId/book', async (req, res) => {
  const db = getDb();
  const coach = await findCoachByHandle(db, req.params.handle);
  if (!coach) {
    res.status(404).send(notFound());
    return;
  }
  const planId = rowId(req.params.planId);
  if (planId === null) {
    res.status(404).send(notFound());
    return;
  }
  const plan = await getPlanById(db, coach.id, planId);
  if (!plan) {
    res.status(404).send(notFound());
    return;
  }
  await servePackBookGet(req, res, coach, plan.name, `/c/${coach.handle}/plans/${plan.id}/book`);
});

publicRouter.post('/c/:handle/plans/:planId/book', async (req, res) => {
  const db = getDb();
  const coach = await findCoachByHandle(db, req.params.handle);
  if (!coach) {
    res.status(404).send(notFound());
    return;
  }
  const planId = rowId(req.params.planId);
  if (planId === null) {
    res.status(404).send(notFound());
    return;
  }
  const plan = await getPlanById(db, coach.id, planId);
  if (!plan) {
    res.status(404).send(notFound());
    return;
  }
  const session = await anchorSessionForPackPurchase(db, coach);
  if (!session) {
    res.status(409).send(renderPackNoOpenSessions(coach));
    return;
  }
  if (sessionStarted(session)) {
    res.status(409).send(renderSessionStarted(coach, session));
    return;
  }
  if (!(await paymentsOpen(db, coach))) {
    res.status(409).send(bookingOpensSoon(coach));
    return;
  }
  const children = await childrenAllowed(db, coach);
  const postAction = `/c/${coach.handle}/plans/${plan.id}/book`;
  const note = `You are buying ${plan.name}. Your first session is ${formatLocal(session.starts_at_utc, session.tz)}. Checkout completes payment for the pack.`;
  await processPublicBookPost(req, res, coach, session, { creditsOnly: false, children, postAction, note }, postAction, `?intent=plan&id=${plan.id}`);
});

// Joining the waitlist for a full session (SPEC.md §7.3 step 1: "the
// session is full AND a second athlete has joined the waitlist" is what
// triggers the coach's overflow ask). This is the same screen 9 form in a
// different state, not a new screen.
publicRouter.post('/c/:handle/sessions/:sessionId/waitlist', async (req, res) => {
  const db = getDb();
  const coach = await findCoachByHandle(db, req.params.handle);
  if (!coach) {
    res.status(404).send(notFound());
    return;
  }
  const session = await loadSessionForCoach(db, coach, Number(req.params.sessionId));
  if (!session) {
    res.status(404).send(notFound());
    return;
  }

  // The booking form's own gates, with its pages and statuses: a session
  // that has started takes nobody, and while the coach cannot take payments
  // only a family holding credits can book, so only then is there a line.
  if (sessionStarted(session)) {
    res.status(409).send(renderSessionStarted(coach, session));
    return;
  }
  const creditsOnly = needsPayment(session) && !(await paymentsOpen(db, coach));
  if (creditsOnly && !(await coachHasOpenCredits(db, coach.id))) {
    res.status(409).send(bookingOpensSoon(coach));
    return;
  }

  const athleteName = field(req.body, 'athlete_name');
  const children = await childrenAllowed(db, coach);
  const names = athleteNames(req.body).slice(0, children);
  const rawPhone = field(req.body, 'contact_phone');
  const contactPhone = normalizePhone(rawPhone);
  const contactEmail = field(req.body, 'contact_email') || null;
  const typed = {
    athlete_name: athleteName,
    contact_phone: rawPhone,
    contact_email: contactEmail ?? undefined,
    more: athleteNames(req.body).slice(athleteName ? 1 : 0),
  };
  // The line is for spots that are not there. With a spot for each child
  // named (one at least), the parent books instead, on the booking form
  // with what they typed; too few spots for every child still joins.
  if ((await spotsLeftToBook(db, session)) >= Math.max(1, names.length)) {
    res.status(409).send(
      renderBookingForm(coach, session, typed, undefined, {
        creditsOnly,
        children,
        note: 'A spot is open, so there is no need to wait: book it here.',
      }),
    );
    return;
  }
  if (!athleteName || !contactPhone) {
    res.status(422).send(renderWaitlistForm(coach, session, typed, 'Enter the athlete’s name and a valid phone number.', children));
    return;
  }
  if (!(await takeRequest(db, WAITLIST_LIMITS, clientKey(req)))) {
    res.status(429).send(
      page(
        'Try again later',
        html`<h1>Too many waitlist requests</h1>
          <p class="muted">Too many from here for now. Try again later.</p>
          <a class="action" href="/c/${coach.handle}">Back to ${coach.name}'s sessions</a>`,
      ),
    );
    return;
  }

  if (smsConsentChecked(req.body)) {
    const meta = consentMeta(req, `/c/${coach.handle}/sessions/${session.id}/waitlist`);
    await recordConsent(db, contactPhone, meta.source, { ip: meta.ip, userAgent: meta.userAgent });
  }
  const textsOn = canText(contactPhone) && (await hasActiveConsent(db, contactPhone));
  const email = deliverableEmail(contactEmail);

  // A second group's waitlist is the full session's: one line, in order.
  const poolId = session.overflow_of ?? session.id;
  // One place in line per child, in the order they were named.
  for (const name of names) {
    await db.query('insert into waitlist (session_id, contact_phone, athlete_name, contact_email) values ($1, $2, $3, $4)', [
      poolId,
      contactPhone,
      name,
      contactEmail,
    ]);
  }

  await checkOverflow(db, poolId);
  // A spot may already be free (a hold ran out): it goes to the line now.
  await offerOpenSpots(db, session.id);

  const hold = `and hold it for you for ${BOOKING_HOLD_MINUTES} minutes`;
  res.status(200).send(
    page(
      'On the waitlist',
      html`<h1>You're on the waitlist</h1>
        <p class="muted">${session.name} — ${formatLocal(session.starts_at_utc, session.tz)}. ${textsOn
          ? `We'll text ${contactPhone} if a spot opens, ${hold}.`
          : email
            ? `We'll email ${email} if a spot opens, ${hold}.`
            : `You didn't choose texts or give an email, so check back at ${coach.name}'s page for an open spot.`}</p>
        <a class="action" href="/c/${coach.handle}">Back to ${coach.name}'s sessions</a>`,
    ),
  );
});

// ---- Screen 10: checkout ----

/** A checkout page is found by its booking's checkout token only. A serial
 * booking id, or any other wrong token, is a plain 404. */
async function loadCheckoutContext(db: DbClient, coach: CoachRow, token: string) {
  const booking = await getBookingByCheckoutToken(db, token);
  if (!booking || !booking.checkout_token) return null;
  const session = await loadSessionForCoach(db, coach, booking.session_id, { anyStatus: true });
  if (!session) return null;
  // Every child in the pass is paid for here, through its first booking.
  const pass = await passBookings(db, booking);
  return { booking, session, pass: await withOwnTimes(db, pass.length > 0 ? pass : [booking]) };
}

/** A pass's bookings, each with its own session's time once they are not all
 * in one session: children who each used their own credit move one at a
 * time from their manage links (SPEC.md §7.2). */
async function withOwnTimes(db: DbClient, pass: BookingRow[]): Promise<Array<BookingRow & { when?: string }>> {
  const ids = [...new Set(pass.map((b) => b.session_id))];
  if (ids.length <= 1) return pass;
  const sessions = await db.query<{ id: number; starts_at_utc: string | Date; tz: string }>(
    'select id, starts_at_utc, tz from session where id = any($1::int[])',
    [ids],
  );
  const when = new Map(sessions.rows.map((s) => [s.id, formatLocal(new Date(s.starts_at_utc).toISOString(), s.tz)]));
  return pass.map((b) => ({ ...b, when: when.get(b.session_id) }));
}

/** What the checkout screen says about session credits. Credits belong to a
 * proven phone: until the parent proves it, the screen offers a texted code
 * and says nothing about whether this number has any. */
type CreditState =
  | { kind: 'available'; remaining: number; needed: number }
  | { kind: 'too-few'; remaining: number; needed: number }
  | { kind: 'none-on-number' }
  | { kind: 'offer-code'; masked: string }
  | { kind: 'code-sent'; masked: string }
  | { kind: 'hidden' };

type CheckoutOptions = {
  packages: Array<{ id: number; name: string; credits: number; price_cents: number; expires_days: number | null }>;
  plans: Array<{ id: number; name: string; price_cents: number; credits_per_month: number }>;
  credit: CreditState;
  /** False while the coach cannot take payments: only credits and free sessions are offered. */
  canPay: boolean;
  /** What cancelling in time gives back, by the choice the booking was made under (SPEC.md §9.5). */
  cancelLine: string | null;
};

function maskPhone(phone: string): string {
  return `••••${phone.slice(-4)}`;
}

async function loadCheckoutOptions(
  db: DbClient,
  coach: CoachRow,
  booking: BookingRow,
  opts: { codeSent?: boolean; children?: number } = {},
): Promise<CheckoutOptions> {
  // Each child uses one session, so only a package or pack that covers
  // them all is offered.
  const needed = opts.children ?? 1;
  const packages = (await getPackagesForCoach(db, coach.id)).filter((p) => p.credits >= needed);
  const plans = (await getPlansForCoach(db, coach.id)).filter((p) => p.credits_per_month >= needed);
  const phone = booking.contact_phone;
  let credit: CreditState = { kind: 'hidden' };
  if (booking.phone_verified_at) {
    const remaining = await getCreditTotal(db, coach.id, phone);
    credit =
      remaining === 0
        ? { kind: 'none-on-number' }
        : remaining >= needed
          ? { kind: 'available', remaining, needed }
          : { kind: 'too-few', remaining, needed };
  } else if (canText(phone) && (await coachHasOpenCredits(db, coach.id))) {
    // Whether any parent holds credits with this coach is the coach's fact,
    // not this number's, so offering a code gives nothing away.
    credit = opts.codeSent ? { kind: 'code-sent', masked: maskPhone(phone) } : { kind: 'offer-code', masked: maskPhone(phone) };
  }
  const canPay = await paymentsOpen(db, coach);
  return { packages, plans, credit, canPay, cancelLine: await checkoutCancelLine(db, booking.id, { children: needed, canPay }) };
}

publicRouter.get('/c/:handle/checkout/:token', async (req, res) => {
  const db = getDb();
  const coach = await findCoachByHandle(db, req.params.handle);
  if (!coach) {
    res.status(404).send(notFound());
    return;
  }
  const ctx = await loadCheckoutContext(db, coach, req.params.token);
  if (!ctx) {
    res.status(404).send(notFound());
    return;
  }
  if (ctx.booking.status !== 'pending') {
    res.status(200).send(renderAlreadyBooked(coach, ctx.session, ctx.booking, ctx.pass));
    return;
  }
  if (await hasPaymentHeldForCoach(db, ctx.booking.id)) {
    res.status(200).send(renderPaymentHeld(coach, ctx.session, ctx.booking));
    return;
  }
  if (ctx.session.status !== 'scheduled') {
    res.status(200).send(renderSessionCancelled(coach, ctx.session));
    return;
  }
  // Back from the hosted payment page before its confirmation has arrived.
  // A parent who leaves that page without paying comes back to the same
  // link, so this page reads right for both.
  if (cameBackFromPaying(req.originalUrl)) {
    res.status(200).send(renderPaymentConfirming(coach, ctx.session, ctx.booking, req.params.token));
    return;
  }

  const options = await loadCheckoutOptions(db, coach, ctx.booking, { children: ctx.pass.length });
  // While the coach cannot take payments, the page is for session credits
  // only; with no credit to offer it says booking opens soon.
  if (!options.canPay && needsPayment(ctx.session) && (options.credit.kind === 'hidden' || options.credit.kind === 'none-on-number')) {
    res.status(200).send(bookingOpensSoon(coach, options.credit.kind === 'none-on-number' ? CREDITS_ONLY_NOTE : undefined));
    return;
  }

  const focus = validatedCheckoutFocus(req.query as Record<string, unknown>, options);
  res.status(200).send(renderCheckout(coach, ctx.session, req.params.token, options, undefined, ctx.pass, focus));
});

/** The manage link on the page a parent lands on, so a parent who gets no
 * texts or email still has it. */
function manageLinkBlock(booking: Pick<BookingRow, 'manage_token'>, style: 'action' | 'action ghost' = 'action') {
  return html`<p>Keep this link to see or cancel the booking:</p>
    <a class="${style}" href="/booking/${booking.manage_token}">Manage this booking</a>`;
}

function renderAlreadyBooked(
  coach: CoachRow,
  session: SessionForBooking,
  booking: Pick<BookingRow, 'manage_token' | 'status'>,
  pass: Array<Pick<BookingRow, 'manage_token' | 'athlete_name'> & { when?: string }> = [],
) {
  // Once the children are in different sessions, each link says its own
  // time and the heading names none.
  const apart = pass.some((b) => b.when !== undefined);
  const links =
    pass.length > 1
      ? html`<p>Keep these links to see or cancel each child's booking:</p>
          ${pass.map(
            (b) => html`${b.when ? html`<p class="muted">${b.athlete_name}: ${b.when}</p>` : raw('')}
              <a class="action" href="/booking/${b.manage_token}">Manage ${b.athlete_name}'s booking</a>`,
          )}`
      : manageLinkBlock(booking);
  const what = apart ? session.name : `${session.name} — ${formatLocal(session.starts_at_utc, session.tz)}`;
  if (booking.status === 'refunded') {
    return page(
      'Refunded',
      html`<h1>This booking was refunded</h1>
        <p class="muted">${what}. The payment went back to your card.</p>
        ${links}
        <a class="action ghost" href="/c/${coach.handle}">Back to ${coach.name}'s sessions</a>`,
    );
  }
  if (booking.status === 'cancelled') {
    return page(
      'Cancelled',
      html`<h1>This booking was cancelled</h1>
        <p class="muted">${what}</p>
        ${links}
        <a class="action ghost" href="/c/${coach.handle}">Back to ${coach.name}'s sessions</a>`,
    );
  }
  return page(
    'Booked',
    html`<h1>You're booked</h1>
      <p class="muted">${what}</p>
      <p class="muted">If you opted in to texts, a confirmation is on its way. You can always use your manage link.</p>
      ${links}
      <p class="muted"><a href="/my">See all your sessions</a></p>
      <a class="action ghost" href="/c/${coach.handle}">Back to ${coach.name}'s sessions</a>`,
  );
}

function renderPaymentConfirming(coach: CoachRow, session: SessionForBooking, booking: Pick<BookingRow, 'manage_token'>, checkoutToken: string) {
  return page(
    'Checking for your payment',
    html`<h1>Checking for your payment</h1>
      <p class="muted">${session.name} — ${formatLocal(session.starts_at_utc, session.tz)}. If you paid, this takes a moment. Please don't pay again.</p>
      <a class="action" href="/c/${coach.handle}/checkout/${checkoutToken}?paid=1">Check again</a>
      ${manageLinkBlock(booking, 'action ghost')}
      <p class="muted">Didn't finish paying? <a href="/c/${coach.handle}/checkout/${checkoutToken}">Choose how to pay</a>.</p>`,
  );
}

/** A payment arrived for this booking but could not book it (the session
 * filled or started first, or the amount did not match). The coach has it
 * on the Money screen; the parent is told, and not offered to pay again. */
function renderPaymentHeld(coach: CoachRow, session: SessionForBooking, booking: Pick<BookingRow, 'manage_token'>) {
  return page(
    'Payment received',
    html`<h1>We got your payment</h1>
      <p class="muted">${session.name} — ${formatLocal(session.starts_at_utc, session.tz)}. We could not book this spot with it. ${coach.name} has it and will be in touch. Please don't pay again.</p>
      ${manageLinkBlock(booking, 'action ghost')}
      <a class="action ghost" href="/c/${coach.handle}">Back to ${coach.name}'s sessions</a>`,
  );
}

function renderCreditState(coach: CoachRow, action: string, credit: CreditState) {
  switch (credit.kind) {
    case 'available':
      return html`<form method="post" action="${action}">
        <input type="hidden" name="mode" value="credit" />
        <button type="submit">Use ${credit.needed} of ${credit.remaining} session credits</button>
      </form>`;
    case 'too-few':
      return html`<p class="muted">You have ${credit.remaining} session ${credit.remaining === 1 ? 'credit' : 'credits'} with ${coach.name}; this booking needs ${credit.needed}, one for each child.</p>`;
    case 'none-on-number':
      return html`<p class="muted">No session credits with ${coach.name} on this number.</p>`;
    case 'offer-code':
      return html`<form method="post" action="${action}">
        <input type="hidden" name="mode" value="send_code" />
        <p class="muted">Have session credits with ${coach.name}? We'll text a code to ${credit.masked} to use them.</p>
        <button type="submit" class="ghost">Text me a code</button>
      </form>`;
    case 'code-sent':
      return html`<form method="post" action="${action}">
        <input type="hidden" name="mode" value="verify_code" />
        <label for="code">We texted a 6-digit code to ${credit.masked}</label>
        <input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" required />
        <button type="submit">Use my credits</button>
      </form>`;
    default:
      return raw('');
  }
}

type CheckoutFocus = { mode: 'package' | 'plan'; id: number };

function parseCheckoutFocus(query: Record<string, unknown>): CheckoutFocus | null {
  const id = rowId(query.id);
  if (id === null) return null;
  if (query.intent === 'package') return { mode: 'package', id };
  if (query.intent === 'plan') return { mode: 'plan', id };
  return null;
}

function validatedCheckoutFocus(query: Record<string, unknown>, options: CheckoutOptions): CheckoutFocus | null {
  const focus = parseCheckoutFocus(query);
  if (!focus) return null;
  if (focus.mode === 'package' && options.packages.some((p) => p.id === focus.id)) return focus;
  if (focus.mode === 'plan' && options.plans.some((p) => p.id === focus.id)) return focus;
  return null;
}

function checkoutFocusFirst<T extends { id: number }>(items: T[], focus: CheckoutFocus | null, mode: CheckoutFocus['mode']): T[] {
  if (!focus || focus.mode !== mode) return items;
  const hit = items.find((p) => p.id === focus.id);
  if (!hit) return items;
  return [hit, ...items.filter((p) => p.id !== focus.id)];
}

function renderCheckout(
  coach: CoachRow,
  session: SessionForBooking,
  checkoutToken: string,
  options: CheckoutOptions,
  error?: string,
  pass: Array<Pick<BookingRow, 'athlete_name'>> = [],
  focus: CheckoutFocus | null = null,
) {
  const baseAction = `/c/${coach.handle}/checkout/${checkoutToken}`;
  const action = focus ? `${baseAction}?intent=${focus.mode}&id=${focus.id}` : baseAction;
  const canPay = options.canPay;
  const packages = canPay ? checkoutFocusFirst(options.packages, focus, 'package') : [];
  const plans = canPay ? checkoutFocusFirst(options.plans, focus, 'plan') : [];
  const children = Math.max(1, pass.length);
  const packChosen = focus?.mode === 'package' && packages.some((p) => p.id === focus.id);
  const planChosen = focus?.mode === 'plan' && plans.some((p) => p.id === focus.id);

  return page(
    'Checkout',
    html`<h1>${session.name}</h1>
      <p class="muted">${formatLocal(session.starts_at_utc, session.tz)}${atPlace(session)}</p>
      ${children > 1 ? html`<p class="muted">For ${namesList(pass.map((b) => b.athlete_name))}: ${spotsWord(children)}.</p>` : raw('')}
      ${options.cancelLine ? html`<p class="muted cancel-terms">${options.cancelLine}</p>` : raw('')}
      ${canPay
        ? html`<p class="muted">Pay on the Noctusoft hosted page. Apple Pay and cards are there — this app never sees a card.</p>`
        : html`<p class="muted">${coach.name} is still setting up payments, so paying here opens soon.</p>`}
      ${packChosen || planChosen ? html`<p class="muted"><strong>Complete your session pack purchase below.</strong></p>` : raw('')}

      ${renderCreditState(coach, action, options.credit)}

      ${packChosen || planChosen
        ? html`${packages.map((p) => {
            const primary = packChosen && p.id === focus!.id;
            return html`<form method="post" action="${action}">
              <input type="hidden" name="mode" value="package" />
              <input type="hidden" name="package_id" value="${p.id}" />
              <button type="submit"${primary ? raw(' class="action"') : raw('')}>Buy ${p.name} — ${p.credits} sessions for $${(p.price_cents / 100).toFixed(2)}${p.expires_days
                ? `, use within ${p.expires_days} days`
                : ''}</button>
            </form>`;
          })}
          ${plans.map((p) => {
            const primary = planChosen && p.id === focus!.id;
            return html`<form method="post" action="${action}">
              <input type="hidden" name="mode" value="plan" />
              <input type="hidden" name="plan_id" value="${p.id}" />
              <button type="submit"${primary ? raw(' class="action"') : raw('')}>Buy ${p.name} — ${p.credits_per_month} ${p.credits_per_month === 1 ? 'session' : 'sessions'} for $${(p.price_cents / 100).toFixed(2)}, one-time</button>
            </form>`;
          })}
          ${canPay || !needsPayment(session)
            ? html`<form method="post" action="${action}">
                <input type="hidden" name="mode" value="dropin" />
                <button type="submit" class="ghost">${
                  !needsPayment(session)
                    ? `Book ${children > 1 ? spotsWord(children) : 'it'} — free`
                    : children > 1
                      ? `Pay $${((session.price_cents * children) / 100).toFixed(2)} — this session, ${spotsWord(children)}`
                      : `Pay $${(session.price_cents / 100).toFixed(2)} — this session only`
                }</button>
              </form>`
            : raw('')}`
        : html`${canPay || !needsPayment(session)
            ? html`<form method="post" action="${action}">
                <input type="hidden" name="mode" value="dropin" />
                <button type="submit">${!needsPayment(session)
                  ? `Book ${children > 1 ? spotsWord(children) : 'it'} — free`
                  : children > 1
                    ? `Pay $${((session.price_cents * children) / 100).toFixed(2)} — this session, ${spotsWord(children)}`
                    : `Pay $${(session.price_cents / 100).toFixed(2)} — this session only`}</button>
              </form>`
            : raw('')}
          ${packages.map(
            (p) => html`<form method="post" action="${action}">
              <input type="hidden" name="mode" value="package" />
              <input type="hidden" name="package_id" value="${p.id}" />
              <button type="submit">Buy ${p.name} — ${p.credits} sessions for $${(p.price_cents / 100).toFixed(2)}${p.expires_days
                ? `, use within ${p.expires_days} days`
                : ''}</button>
            </form>`,
          )}
          ${plans.map(
            (p) => html`<form method="post" action="${action}">
              <input type="hidden" name="mode" value="plan" />
              <input type="hidden" name="plan_id" value="${p.id}" />
              <button type="submit">Buy ${p.name} — ${p.credits_per_month} ${p.credits_per_month === 1 ? 'session' : 'sessions'} for $${(p.price_cents / 100).toFixed(2)}, one-time</button>
            </form>`,
          )}`}

      ${error ? html`<p class="error">${error}</p>` : raw('')}`,
  );
}

const CODE_NOT_SENT: Record<Exclude<SendOutcome, 'sent'> | 'failed', [number, string]> = {
  capped: [429, 'Too many codes for this number today. Try again tomorrow.'],
  busy: [429, "We can't send codes right now. Try again later."],
  failed: [502, "We couldn't send a code just now. Try again in a minute."],
  refused: [422, "We can't text that number."],
};

const CODE_GONE = {
  'used-up': 'That code had too many wrong tries. Ask for a new one.',
  none: 'That code has expired or was already used. Ask for a new one.',
  expired: 'That code has expired. Send a new code.',
  used: 'That code was already used. Ask for a new one.',
  replaced: 'That code was replaced by a newer one. Use the latest code we sent.',
} as const;

/** Texts a code that proves the booking's phone, and stores it only once
 * the text has gone out, so a send the limits refuse leaves no code. */
async function sendCreditCode(db: DbClient, phone: string): Promise<SendOutcome | 'failed'> {
  const code = newOtpCode();
  let outcome: SendOutcome;
  try {
    outcome = await sendText(db, {
      to: phone,
      body: `Coachatron: your code to use your session credits is ${code}. It expires in 10 minutes.`,
      coachId: null,
      template: 'otp',
      perRecipientDailyMax: OTP_DAILY_MAX_PER_CONTACT,
      visitor: 'always',
    });
  } catch (err) {
    console.error('checkout code not sent:', err instanceof Error ? err.message : err);
    return 'failed';
  }
  if (outcome === 'sent') await createOtp(db, { kind: 'phone', phone }, { code, purpose: 'credits' });
  return outcome;
}

/** Where a parent goes to pay for a purchase. When the coach holds fee
 * credit that lowers the fee on it (SPEC.md §9.6), the relay's page for a
 * checkout the app asked for; in every other case, and in any doubt, the
 * signed buy link at the standard fee, exactly as before. Only the signed
 * buy link can throw here. */
async function payUrl(db: DbClient, req: Request, coach: CoachRow, purchase: CheckoutPurchase): Promise<string> {
  const lowerFee = await feeCreditCheckoutUrl(db, { ...purchase, coachId: coach.id, clientKey: clientKey(req) }, new Date());
  return lowerFee ?? connectBuyUrl(purchase);
}

publicRouter.post('/c/:handle/checkout/:token', async (req, res) => {
  const db = getDb();
  const coach = await findCoachByHandle(db, req.params.handle);
  if (!coach) {
    res.status(404).send(notFound());
    return;
  }
  const checkoutToken = req.params.token;
  const ctx = await loadCheckoutContext(db, coach, checkoutToken);
  if (!ctx) {
    res.status(404).send(notFound());
    return;
  }

  // One checkout per booking: a booked booking is never sent to pay again.
  if (ctx.booking.status !== 'pending') {
    res.status(409).send(renderAlreadyBooked(coach, ctx.session, ctx.booking, ctx.pass));
    return;
  }
  if (await hasPaymentHeldForCoach(db, ctx.booking.id)) {
    res.status(409).send(renderPaymentHeld(coach, ctx.session, ctx.booking));
    return;
  }
  if (ctx.session.status !== 'scheduled') {
    res.status(409).send(renderSessionCancelled(coach, ctx.session));
    return;
  }
  if (sessionStarted(ctx.session)) {
    res.status(409).send(renderSessionStarted(coach, ctx.session));
    return;
  }

  const mode = field(req.body, 'mode');
  const phone = ctx.booking.contact_phone;
  const recipientKey = getConnectRecipientKey(coach);
  const bookingId = ctx.booking.id;
  const email = buyerEmail(ctx.booking.contact_email, checkoutToken);

  // Every mode but a credit (or a free drop-in) goes to the payment page.
  const paying = mode === 'package' || mode === 'plan' || (mode === 'dropin' && needsPayment(ctx.session));
  if (paying && !(await paymentsOpen(db, coach))) {
    res.status(409).send(bookingOpensSoon(coach));
    return;
  }

  const children = ctx.pass.length;
  const showCheckout = async (status: number, error: string, opts: { codeSent?: boolean } = {}) => {
    const options = await loadCheckoutOptions(db, coach, ctx.booking, { ...opts, children });
    const focus = validatedCheckoutFocus(req.query as Record<string, unknown>, options);
    res.status(status).send(renderCheckout(coach, ctx.session, checkoutToken, options, error, ctx.pass, focus));
  };

  try {
    // Proving the phone, so its credits can be used: one-time codes with the
    // same limits and wrong-try count as signing in, kept apart from sign-in
    // codes, so one never works as the other.
    if (mode === 'send_code') {
      if (ctx.booking.phone_verified_at) {
        res.redirect(303, `/c/${coach.handle}/checkout/${checkoutToken}`);
        return;
      }
      if (!canText(phone)) {
        await showCheckout(422, "We can't text that number.");
        return;
      }
      if (!(await takeRequest(db, SIGNIN_CODE_LIMITS, clientKey(req)))) {
        await showCheckout(429, 'Too many codes asked for from here. Try again later.');
        return;
      }
      const outcome = await sendCreditCode(db, phone);
      if (outcome === 'sent') {
        {
          const options = await loadCheckoutOptions(db, coach, ctx.booking, { codeSent: true, children });
          const focus = validatedCheckoutFocus(req.query as Record<string, unknown>, options);
          res.status(200).send(renderCheckout(coach, ctx.session, checkoutToken, options, undefined, ctx.pass, focus));
        }
        return;
      }
      if (outcome === 'refused' && (await isOptedOut(db, phone))) {
        await showCheckout(422, optedOutNotice('to get a code'));
        return;
      }
      const [status, error] = CODE_NOT_SENT[outcome];
      await showCheckout(status, error);
      return;
    }

    if (mode === 'verify_code') {
      const contact: Contact = { kind: 'phone', phone };
      // Counted per address, and per number while it has a live code. Each
      // code also stops working after a few wrong tries.
      const byAddress = await takeRequest(db, CODE_CHECK_IP_LIMITS, clientKey(req));
      const byNumber = (await hasLiveOtp(db, contact, 'credits'))
        ? await takeRequest(db, CODE_CHECK_CONTACT_LIMITS, contactKey(contact))
        : true;
      if (!byAddress || !byNumber) {
        await showCheckout(429, 'Too many tries. Try again in an hour.', { codeSent: true });
        return;
      }
      const check = await checkOtp(db, contact, field(req.body, 'code'), 'credits');
      if (!check.ok) {
        // A wrong code can be tried again; a code that is used up or gone
        // needs a new one, so the page offers to text one.
        if (check.reason === 'wrong') await showCheckout(401, "That code didn't work. Check it and try again.", { codeSent: true });
        else await showCheckout(401, CODE_GONE[check.reason]);
        return;
      }
      // Another request may have used the same code a moment ago.
      if (!(await consumeOtp(db, check.id))) {
        await showCheckout(401, CODE_GONE.none);
        return;
      }
      await markPhoneVerified(db, bookingId);
      res.redirect(303, `/c/${coach.handle}/checkout/${checkoutToken}`);
      return;
    }

    if (mode === 'credit' && !ctx.booking.phone_verified_at) {
      await showCheckout(403, 'Confirm your phone with a texted code to use session credits.');
      return;
    }

    // The spot was not this booking's after all: say why, with what the
    // parent can do next.
    const notBooked = async (why: 'full' | 'closed' | 'not_pending') => {
      if (why === 'closed') {
        res.status(409).send(renderSessionCancelled(coach, ctx.session));
        return;
      }
      if (why === 'not_pending') {
        const now = await getBookingByCheckoutToken(db, checkoutToken);
        res.status(409).send(renderAlreadyBooked(coach, ctx.session, now ?? ctx.booking, ctx.pass));
        return;
      }
      res.status(409).send(
        renderSessionFull(coach, ctx.session, {
          athleteName: ctx.booking.athlete_name,
          rawPhone: phone,
          contactEmail: ctx.booking.contact_email,
        }),
      );
    };

    // Whatever the parent picks, their spot must still be theirs: a lapsed
    // hold is renewed only while the session has room.
    const hold = await renewHold(db, ctx.booking, ctx.session.capacity);
    if (hold !== 'held') {
      await notBooked(hold);
      return;
    }

    if (mode === 'credit') {
      // One credit for each child, all or none.
      const creditIds = await takeCredits(db, coach.id, phone, children);
      if (!creditIds) {
        await showCheckout(409, children > 1 ? `This booking needs ${children} session credits, one for each child.` : 'That credit is no longer available.');
        return;
      }
      const booked = await bookPendingBooking(
        db,
        ctx.booking,
        ctx.session.capacity,
        { paymentSource: 'PackageCredit', creditId: creditIds[0], chargeId: null, grossCents: null },
        creditIds.map((creditId) => ({ creditId, grossCents: null })),
      );
      if (booked !== 'booked') {
        for (const id of creditIds) await restoreCredit(db, id);
        await notBooked(booked);
        return;
      }
      for (const child of ctx.pass) await sendBookingConfirmation(db, child.id);
      void checkOverflow(db, ctx.session.id);
      res.redirect(303, `/c/${coach.handle}/checkout/${checkoutToken}`);
      return;
    }

    if (mode === 'dropin' && !needsPayment(ctx.session)) {
      // A free session books here: there is nothing to pay, so nothing goes
      // to the payment page.
      const booked = await bookPendingBooking(
        db,
        ctx.booking,
        ctx.session.capacity,
        { paymentSource: 'DropIn', creditId: null, chargeId: null, grossCents: 0 },
        ctx.pass.map(() => ({ creditId: null, grossCents: 0 })),
      );
      if (booked !== 'booked') {
        await notBooked(booked);
        return;
      }
      for (const child of ctx.pass) await sendBookingConfirmation(db, child.id);
      void checkOverflow(db, ctx.session.id);
      res.redirect(303, `/c/${coach.handle}/checkout/${checkoutToken}`);
      return;
    }

    if (mode === 'dropin') {
      // The relay's buy link names one amount, with no quantity: several
      // children are one charge of the price for each (SPEC.md §9.5).
      const url = await payUrl(db, req, coach, {
        seller: recipientKey,
        amountCents: ctx.session.price_cents * children,
        bookingId,
        checkoutToken,
        mode: 'dropin',
        email,
        handle: coach.handle,
        description: `${ctx.session.name} — ${formatLocal(ctx.session.starts_at_utc, ctx.session.tz)}${children > 1 ? ` (${spotsWord(children)})` : ''}`,
      });
      res.redirect(303, url);
      return;
    }

    if (mode === 'package') {
      const packageId = rowId(field(req.body, 'package_id')) ?? 0;
      const pkg = await getPackageById(db, coach.id, packageId);
      if (!pkg || pkg.credits < children) {
        res.status(404).send(notFound());
        return;
      }
      const url = await payUrl(db, req, coach, {
        seller: recipientKey,
        amountCents: pkg.price_cents,
        bookingId,
        checkoutToken,
        mode: 'package',
        itemId: pkg.id,
        email,
        handle: coach.handle,
        description: `${pkg.name} — ${coach.name}`,
      });
      res.redirect(303, url);
      return;
    }

    if (mode === 'plan') {
      const planId = rowId(field(req.body, 'plan_id')) ?? 0;
      const plan = await getPlanById(db, coach.id, planId);
      if (!plan || plan.credits_per_month < children) {
        res.status(404).send(notFound());
        return;
      }
      const url = await payUrl(db, req, coach, {
        seller: recipientKey,
        amountCents: plan.price_cents,
        bookingId,
        checkoutToken,
        mode: 'plan',
        itemId: plan.id,
        email,
        handle: coach.handle,
        description: `${plan.name} — ${coach.name}`,
      });
      res.redirect(303, url);
      return;
    }

    res.status(422).send(notFound());
  } catch {
    postAlert('checkout_502');
    await showCheckout(502, 'Checkout is not available right now. Please try again.');
  }
});

// ---- Screen 12: offer response page (web fallback for a roster member's
// SMS reply; SPEC.md §8.1 item 12) ----

publicRouter.get('/offer/:token', async (req, res) => {
  const db = getDb();
  const offer = await getOfferByToken(db, req.params.token);
  if (!offer) {
    const member = await rosterMemberByOptInToken(db, req.params.token);
    if (member) {
      res.status(200).send(await renderRosterOptIn(db, member));
      return;
    }
    res.status(404).send(notFound());
    return;
  }
  res.status(200).send(renderOfferPage(offer.state, await describeOffer(db, offer)));
});

// Screen 12 in its opt-in state: the link a coach shares with someone on
// their roster who cannot get texts yet. Opting in follows the same rules
// as everywhere else: the box is never checked for them, a STOP is lifted
// only by START from the phone, and a confirmation text goes out.

async function renderRosterOptIn(db: DbClient, member: RosterOptIn, notice?: { kind: 'error' | 'ok'; text: string }) {
  const masked = maskPhone(member.phone);
  const optedIn = await hasActiveConsent(db, member.phone);
  const stopped = !optedIn && (await isOptedOut(db, member.phone));
  return page(
    'Get offers',
    html`<h1>Get offers from ${member.coachName}</h1>
      <p>${member.coachName} added you to their roster, to coach when one of their sessions fills up. Opt in and we'll text ${masked} when they need someone. Reply Y to an offer to take it.</p>
      ${optedIn
        ? html`<p class="good">You're opted in. Offers go to ${masked}. Reply STOP to any text to opt out.</p>`
        : stopped
          ? html`<p class="error">${optedOutNotice('to get offers')}</p>`
          : html`<form method="post">
              <input type="hidden" name="action" value="optin" />
              ${smsConsentCheckbox()}
              <button type="submit">Opt in</button>
            </form>`}
      ${notice ? html`<p class="${notice.kind === 'error' ? 'error' : 'muted'}">${notice.text}</p>` : raw('')}`,
  );
}

async function rosterOptIn(req: Request, res: Response, db: DbClient, member: RosterOptIn): Promise<void> {
  if (field(req.body, 'action') !== 'optin') {
    res.status(422).send(await renderRosterOptIn(db, member));
    return;
  }
  if (!smsConsentChecked(req.body)) {
    res.status(422).send(await renderRosterOptIn(db, member, { kind: 'error', text: 'Check the box to get texts.' }));
    return;
  }
  if (!(await takeRequest(db, SMS_OPT_IN_LIMITS, clientKey(req)))) {
    res.status(429).send(await renderRosterOptIn(db, member, { kind: 'error', text: 'Too many tries from here. Try again later.' }));
    return;
  }
  if (await isOptedOut(db, member.phone)) {
    res.status(422).send(await renderRosterOptIn(db, member));
    return;
  }
  const meta = consentMeta(req, '/offer (roster opt-in)');
  await recordConsent(db, member.phone, meta.source, { ip: meta.ip, userAgent: meta.userAgent });
  try {
    await sendText(db, {
      to: member.phone,
      body: SMS_OPT_IN_CONFIRMATION,
      coachId: null,
      template: 'opt-in-confirmation',
      perRecipientDailyMax: 1,
      visitor: 'always',
    });
  } catch (err) {
    console.error('roster opt-in confirmation not sent:', err instanceof Error ? err.message : err);
  }
  res.status(200).send(await renderRosterOptIn(db, member));
}

type OfferDescription = Awaited<ReturnType<typeof describeOffer>>;

function renderOfferPage(state: string, about: OfferDescription, message?: string) {
  const resolved = state !== 'sent';
  return page(
    'Overflow offer',
    html`<h1>${about?.heading ?? 'Overflow offer'}</h1>
      ${about ? html`<p>${about.summary}</p>` : raw('')}
      ${resolved
        ? html`<p class="muted">This offer is no longer open (${OFFER_STATE_WORDS[state] ?? state}).</p>`
        : html`<form method="post">
            <button type="submit" name="action" value="accept">Accept</button>
          </form>
          <form method="post">
            <button type="submit" name="action" value="decline" class="ghost">Decline</button>
          </form>`}
      ${message ? html`<p class="muted">${message}</p>` : raw('')}`,
  );
}

const OFFER_STATE_WORDS: Record<string, string> = {
  accepted: 'accepted',
  declined: 'declined',
  expired: 'expired',
  withdrawn: 'closed',
  unsent: 'closed',
};

publicRouter.post('/offer/:token', async (req, res) => {
  const db = getDb();
  const offer = await getOfferByToken(db, req.params.token);
  if (!offer) {
    const member = await rosterMemberByOptInToken(db, req.params.token);
    if (member) {
      await rosterOptIn(req, res, db, member);
      return;
    }
    res.status(404).send(notFound());
    return;
  }

  const action = field(req.body, 'action');
  const about = await describeOffer(db, offer);
  if (offer.state !== 'sent') {
    res.status(200).send(renderOfferPage(offer.state, about));
    return;
  }

  if (action === 'accept') {
    const accepted = await acceptOffer(db, offer.id);
    if (accepted) {
      res.status(200).send(renderOfferPage('accepted', about));
      return;
    }
    const now = await getOfferByToken(db, req.params.token);
    res.status(200).send(renderOfferPage(now?.state ?? offer.state, about, 'Too late: this offer has closed.'));
    return;
  }
  if (action === 'decline') {
    await declineOffer(db, offer.id);
    res.status(200).send(renderOfferPage('declined', about));
    return;
  }
  res.status(422).send(renderOfferPage(offer.state, about, 'Choose accept or decline.'));
});

// ---- Screen 11: manage booking (M5 self-service) ----

interface BookingWithSession {
  id: number;
  session_id: number;
  athlete_name: string;
  contact_phone: string;
  contact_email: string | null;
  phone_verified_at: string | null;
  status: string;
  credit_id: number | null;
  payment_source: string | null;
  gross_cents: number | null;
  late_cancel: boolean;
  waived_at: string | null;
  credit_withdrawn: boolean;
  credit_held: boolean;
  starts_at_utc: string;
  tz: string;
  location_text: string | null;
  location_address: string | null;
  session_type_name: string;
  coach_id: number;
  coach_handle: string;
  coach_name: string;
  cancel_window_hours: number;
}

async function loadBookingByToken(db: DbClient, token: string): Promise<BookingWithSession | null> {
  const result = await db.query<BookingWithSession>(
    `select b.id, b.session_id, b.athlete_name, b.contact_phone, b.contact_email, b.phone_verified_at, b.status, b.credit_id,
            b.payment_source, b.gross_cents, b.late_cancel, b.waived_at, ${CREDIT_WITHDRAWN_SQL}, ${CREDIT_HELD_SQL},
            s.starts_at_utc, s.tz, s.location_text, s.location_address, st.name as session_type_name, c.id as coach_id, c.handle as coach_handle,
            c.name as coach_name, c.cancel_window_hours
     from booking b
     join session s on s.id = b.session_id
     join session_type st on st.id = s.session_type_id
     join coach c on c.id = st.coach_id
     where b.manage_token = $1`,
    [token],
  );
  return result.rows[0] ?? null;
}

// starts_at_utc is already an absolute instant (timestamptz); compare it
// directly against "now" - no SET timezone needed for this check.
function cancellationAllowed(booking: BookingWithSession): boolean {
  return new Date(booking.starts_at_utc) > new Date();
}

function hoursWord(hours: number): string {
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
}

/** What cancelling now does, said before the parent confirms (SPEC.md §9.5). */
function cancelTermsNote(booking: BookingWithSession, inTime: InTimeCancel | null = null) {
  const terms = cancelTerms(booking, booking.cancel_window_hours);
  const cutoff = formatLocal(cancelCutoff(booking.starts_at_utc, booking.cancel_window_hours).toISOString(), booking.tz);
  const until = booking.cancel_window_hours === 0 ? 'before it starts' : `by ${cutoff}`;
  switch (terms) {
    case 'returns-credit':
      return html`<p class="muted cancel-terms">Cancel ${until} and your session credit comes back.</p>`;
    case 'becomes-credit':
      return (
        inTimeCancelNote(booking, inTime) ??
        html`<p class="muted cancel-terms">Cancel ${until} and your payment becomes a session credit with ${booking.coach_name}, for another session.</p>`
      );
    case 'uses-credit':
      return html`<p class="error cancel-terms">It's less than ${hoursWord(booking.cancel_window_hours)} before the session, so cancelling now uses this booking's ${
        booking.credit_id !== null ? 'session credit' : 'payment'
      }, the same as not showing up. ${booking.coach_name} can choose to give it back.</p>`;
    default:
      return raw('');
  }
}

/** After a cancel: whether the credit came back. A credit held while a
 * refund of its payment is on its way is not offered; the refund's own
 * notice follows. */
function cancelledNote(booking: BookingWithSession, refund: CancelRefundState | null = null) {
  if (booking.late_cancel && !booking.waived_at) {
    return html`<p class="muted">Cancelled inside ${booking.coach_name}'s ${hoursWord(booking.cancel_window_hours)} window, so the credit was used.</p>`;
  }
  if (refund) return cancelRefundNote(booking.coach_name, refund);
  if (booking.credit_id !== null && !booking.credit_withdrawn && !booking.credit_held) {
    return html`<p class="muted">Your session credit with ${booking.coach_name} is back.</p>`;
  }
  return raw('');
}

/** Why a booking cannot move, in the parent's words. */
function cannotMoveNote(booking: BookingWithSession, state: Exclude<MoveState, 'open'>, together: string[]): string {
  switch (state) {
    case 'too-late':
      return !cancellationAllowed(booking) || booking.cancel_window_hours === 0
        ? "This session has already started, so this booking can't move."
        : `Bookings can move until ${hoursWord(booking.cancel_window_hours)} before the session, so this one can't move now.`;
    case 'refund-pending':
      return "A refund of this booking's payment is on its way, so it can't move.";
    case 'paid-together': {
      const others = together.filter((name) => name !== booking.athlete_name);
      return `This booking was paid for together with ${namesList(others.length > 0 ? others : together)}'s, and not all of them are still booked for this session, so it can't move.`;
    }
    default:
      return booking.status === 'refunded'
        ? "This booking was refunded, so it can't move."
        : booking.status === 'cancelled'
          ? "This booking was cancelled, so it can't move."
          : "Only a confirmed booking for a session still to come can move.";
  }
}

/** Screen 11's move state (SPEC.md §7.2): the other sessions of the same
 * kind with room, each a button, or why this booking cannot move now. */
function moveSection(token: string, booking: BookingWithSession, move: MoveChoice | null) {
  if (!move || move.state === 'not-booked') return raw('');
  if (move.state !== 'open') return html`<p class="muted move-terms">${cannotMoveNote(booking, move.state, move.together)}</p>`;
  const cutoff = formatLocal(cancelCutoff(booking.starts_at_utc, booking.cancel_window_hours).toISOString(), booking.tz);
  const until = booking.cancel_window_hours === 0 ? 'until it starts' : `until ${cutoff}`;
  const keeps =
    booking.credit_id !== null
      ? ' The session credit it used moves with it.'
      : (booking.gross_cents ?? 0) > 0
        ? ' Your payment moves with it: nothing more is charged or refunded.'
        : '';
  return html`<p class="muted move-terms">You can move this booking to another ${booking.session_type_name} session ${until}.${keeps}</p>
    ${move.together.length > 1
      ? html`<p class="muted">${namesList(move.together)} were paid for together, so they move together.</p>`
      : raw('')}
    ${move.sessions.length === 0
      ? html`<p class="muted">No other ${booking.session_type_name} session has room right now.</p>`
      : move.sessions.map(
          (s) => html`<form method="post" action="/booking/${token}/move">
            <input type="hidden" name="session_id" value="${s.id}" />
            <button type="submit" class="ghost">Move to ${formatLocal(s.starts_at_utc, s.tz)}${s.location_text ? ` · ${s.location_text}` : ''}</button>
          </form>`,
        )}`;
}

publicRouter.get('/booking/:token', async (req, res) => {
  const db = getDb();
  const booking = await loadBookingByToken(db, req.params.token);
  if (!booking) {
    res.status(404).send(notFound());
    return;
  }
  const held = booking.status === 'pending' && (await hasPaymentHeldForCoach(db, booking.id));
  const move = booking.status === 'booked' && cancellationAllowed(booking) ? await moveChoice(db, req.params.token) : null;
  const moved = req.query.moved === '1' && booking.status === 'booked';
  // The coach-set refund policy (SPEC.md §9.5): what a cancel in time gives
  // back, said before the parent confirms, and a cancel's refund after.
  const inTime = booking.status === 'booked' && cancellationAllowed(booking) ? await inTimeCancel(db, req.params.token) : null;
  const refund = booking.status === 'cancelled' ? await cancelRefundState(db, booking.id) : null;

  res.status(200).send(
    page(
      'Manage booking',
      html`<h1>${booking.session_type_name}</h1>
        <p class="muted">${formatLocal(booking.starts_at_utc, booking.tz)}${atPlace(booking)}</p>
        ${moved ? html`<p class="good">Moved. This is ${booking.athlete_name}'s session now.</p>` : raw('')}

        <p class="card">
          <strong>Athlete:</strong> ${booking.athlete_name}<br />
          <strong>Status:</strong>
          ${booking.status === 'booked'
            ? html`<span class="good">Confirmed</span>`
            : booking.status === 'cancelled'
              ? html`<span class="muted">Cancelled</span>${cancelledNote(booking, refund)}`
              : booking.status === 'refunded'
                ? html`<span class="muted">Refunded. The payment went back to your card.</span>`
                : held
                  ? html`<span>Payment received, not booked. ${booking.coach_name} will be in touch.</span>`
                  : booking.status === 'pending'
                    ? html`<span>Payment not confirmed yet</span>`
                    : html`<span>${booking.status}</span>`}
        </p>

        <h2>Action</h2>
        ${moveSection(req.params.token, booking, move)}
        ${booking.status === 'booked' && cancellationAllowed(booking)
          ? html`${cancelTermsNote(booking, inTime)}
            <form method="post" action="/booking/${req.params.token}/cancel">
              <button type="submit" class="action">Cancel this booking</button>
            </form>`
          : booking.status === 'cancelled' || booking.status === 'pending' || booking.status === 'refunded'
            ? raw('')
            : html`<p class="muted">Cancellations are not accepted after the session starts.</p>`}

        <a class="action" href="/c/${booking.coach_handle}?from=${req.params.token}">Book another session</a>
        <a class="action ghost" href="/c/${booking.coach_handle}">Back to ${booking.coach_handle}'s page</a>
        <p class="muted"><a href="/my">See all your sessions</a></p>`,
    ),
  );
});

publicRouter.post('/booking/:token/cancel', async (req, res) => {
  const db = getDb();
  const booking = await loadBookingByToken(db, req.params.token);
  if (!booking) {
    res.status(404).send(notFound());
    return;
  }

  // Idempotent: cancelling an already-cancelled booking succeeds without
  // giving a credit back a second time. Whether the credit comes back is
  // decided now, by the coach's window (SPEC.md §9.5), and a cancel in time
  // of a booking promised a refund asks for it (src/domain/cancelRefund.ts).
  const { result } = await cancelUnderPolicy(db, req.params.token);
  if (result.kind === 'started') {
    res.status(409).send(
      page('Cannot cancel', html`<h1>Session already started</h1>
        <p class="error">This session has already passed and cannot be cancelled.</p>
        <a class="action" href="/booking/${req.params.token}">Back to booking detail</a>`),
    );
    return;
  }
  // The freed spot goes to the waitlist, in order.
  if (result.kind === 'cancelled') await offerOpenSpots(db, result.sessionId);

  res.redirect(303, `/booking/${req.params.token}`);
});

/** A move the booking could not make, on screen 11 in its move state. */
function renderCannotMove(token: string, heading: string, text: string) {
  return page(
    'Cannot move',
    html`<h1>${heading}</h1>
      <p class="error">${text}</p>
      <a class="action" href="/booking/${token}">Back to booking detail</a>`,
  );
}

publicRouter.post('/booking/:token/move', async (req, res) => {
  const db = getDb();
  const token = req.params.token;
  const booking = await loadBookingByToken(db, token);
  if (!booking) {
    res.status(404).send(notFound());
    return;
  }
  const sessionId = rowId(field(req.body, 'session_id'));
  if (sessionId === null) {
    res.status(422).send(renderCannotMove(token, 'Choose a session', 'Choose the session to move this booking to.'));
    return;
  }

  // Each move texts the parent and frees a spot the waitlist is offered, so
  // one address, and one booking from any address, can move only so many.
  // Both counters take every request.
  const byAddress = await takeRequest(db, BOOKING_MOVE_LIMITS, clientKey(req));
  const byBooking = await takeRequest(db, BOOKING_MOVE_PER_BOOKING_LIMITS, bookingMoveKey(booking.id));
  if (!byAddress || !byBooking) {
    res
      .status(429)
      .send(renderCannotMove(token, 'Too many moves for now', 'This booking stays where it is. Please try again later.'));
    return;
  }

  // The move is decided under both sessions' locks, by the coach's window
  // (SPEC.md §9.5) and the room left after the waitlist's first claim.
  const result = await moveByParent(db, token, sessionId);
  switch (result.kind) {
    case 'moved':
      // Each child moved gets the usual confirmation, with the new time.
      for (const id of result.bookingIds) await sendBookingConfirmation(db, id, { movedFrom: booking.starts_at_utc });
      // The freed spot goes to the waitlist, in order, as after a cancel.
      await offerOpenSpots(db, result.fromSessionId);
      void checkOverflow(db, result.toSessionId);
      res.redirect(303, `/booking/${token}?moved=1`);
      return;
    case 'already':
      res.redirect(303, `/booking/${token}`);
      return;
    case 'not-found':
      res.status(404).send(notFound());
      return;
    case 'full':
      res
        .status(409)
        .send(renderCannotMove(token, 'That session is full', 'Someone took the last spot first. Pick another time from your booking.'));
      return;
    case 'no-session':
      res.status(409).send(renderCannotMove(token, 'That session is not open', 'Pick another time from your booking.'));
      return;
    case 'cannot':
      res.status(409).send(renderCannotMove(token, 'Cannot move', cannotMoveNote(booking, result.state, result.together)));
      return;
  }
});
