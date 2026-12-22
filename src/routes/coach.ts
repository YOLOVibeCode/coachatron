import { Router, type Request, type Response, type NextFunction } from 'express';
import { getDb, type DbClient } from '../db/client.js';
import { canText, sendEmailMessage, sendText, signInCodeEmail, type SendOutcome } from '../domain/outbound.js';
import {
  normalizePhone,
  normalizeEmail,
  parseContact,
  contactValue,
  findCoachByContact,
  findCoachByPhone,
  findCoachHoldingEmail,
  emailTakenNotice,
  markEmailVerified,
  releaseUnprovedEmail,
  replaceCoachEmailVerified,
  setCoachEmailVerified,
  setCoachPhone,
  updateCoachProfile,
  type Contact,
  createOtp,
  checkOtp,
  consumeOtp,
  contactKey,
  hasLiveOtp,
  newOtpCode,
  type OtpCheck,
  OTP_TTL_MINUTES,
  createCoachSession,
  deleteCoachSession,
  getCoachBySessionToken,
  findCoachById,
  dismissTextsConsentPrompt,
  createCoach,
  getConnectRecipientKey,
  PUBLIC_PAGE_LIMITS,
  updateCoachPublicPage,
  type CoachRow,
} from '../domain/auth.js';
import {
  CoachInviteRequired,
  coachInvitesOn,
  INVITE_ONLY_PAGE,
  inviteRefusal,
  isInvited,
  signupAllowed,
  type FoundInvite,
} from '../domain/invites.js';
import {
  platformFeeBps,
  platformFeePercent,
  OTP_DAILY_MAX_PER_CONTACT,
  SELLER_AGREEMENT_VERSION,
  SELLER_PRODUCT_DESCRIPTION,
  testPaymentsAllowed,
} from '../config.js';
import { codeRequestRefusal, TOO_MANY_CODE_REQUESTS } from './codeRequests.js';
import { acceptSellerAgreement, getSellerStatus, startSellerOnboarding } from '../relay/seller.js';
import {
  appBaseUrl,
  coachPageUrl,
  consumePaymentsLink,
  markPaymentsStarted,
  notePublished,
  openPaymentsLink,
  paymentsOpen,
  paymentsStep,
  recordSellerStatus,
  type PaymentsStep,
} from '../domain/payments.js';
import { clearTypeSchedule, createWeeklySlots, deactivateSlot, listWeeklySlots, type WeeklySlot } from '../domain/scheduling.js';
import { mountLocationRoutes, ownPlacesNote, placeFromForm, sessionPlaceSection, typeLocationsSection, weeklyPlaceFields } from './locations.js';
import {
  SMS_CONSENT_GATED_SUBMIT_SCRIPT,
  coachHeader,
  type CoachAccountInfo,
  CONTACT_HINT_SCRIPT,
  VERIFY_CODE_SCRIPT,
  platformFeeCapWords,
  platformFeeDisclosure,
  platformFeeDisclosureLowered,
  SESSION_CREDITS_EXPLANATION,
  html,
  oneTimeCodeNote,
  page,
  raw,
  signInPage,
  smsConsentCheckbox,
  type SafeHtml,
} from '../lib/html.js';
import { voiceInputScript } from '../lib/voiceInputScript.js';
import { displayPhone } from '../lib/phone.js';
import { cancelReach, cancelScheduledSession, dropInCreditNote, previewSessionCancel, type CancelReach } from '../domain/cancelSession.js';
import { schedulePriceLabel, spotsBookedLabel } from '../lib/copy.js';
import {
  DEFAULT_TZ,
  formatClockLocal,
  formatCalendarDay,
  formatCoachDollars,
  formatCoachDollarsGrouped,
  formatDayHeading,
  formatLocal,
  formatTimeRange,
  formatWeekRangeLabel,
  isValidTimeZone,
} from '../lib/time.js';
import { formatCoachWeekHeading, weekWindowUtc } from '../lib/week.js';
import { liveHoldSql, soldSql, SOLD_BOOKING_STATUSES, takesSpotSql } from '../domain/pricing.js';
import { clockTime, dollarsToCents, LIMITS, rowId, wholeNumber } from '../lib/input.js';
import { canWaive, CREDIT_WITHDRAWN_SQL, waiveBooking } from '../domain/policy.js';
import { registerPricingRoutes } from './pricingPage.js';
import { summarizeMoney } from '../domain/money.js';
import { monthCapStanding, paymentFeeWasReduced } from '../domain/feeCredit.js';
import { moneyDownloadRouter, renderDownloadBlock } from './moneyExport.js';
import { namesList } from '../domain/bookingMessages.js';
import { describeAttention, listPaymentAttention, type AttentionItem } from '../domain/paymentAttention.js';
import {
  canTryAgain,
  checkRefund,
  describeDispute,
  describeRefund,
  describeRefundBlock,
  listDisputes,
  listRecentPayments,
  listRefunds,
  needsAttention,
  purchaseLabel,
  refundLabel,
  refundsByPayment,
  requestRefund,
  type DisputeItem,
  type PaymentItem,
  type Refundability,
  type RefundBlock,
  type RefundItem,
  type RefundRequestOutcome,
  type RefundRow,
  type RefundTarget,
} from '../domain/refunds.js';
import { handleCoachMessage, loadScheduleAssistant, resolvePendingForCoach } from '../domain/assistant.js';
import { getPendingByReviewToken } from '../domain/assistantPending.js';
import { clearCookie, parseCookies, serializeCookie } from '../lib/cookies.js';
import { calendarBlock, calendarRoutes } from './calendar.js';
import {
  clearInviteCookie,
  coachInviteRoutes,
  inviteBlock,
  inviteNotice,
  inviteNoticeCard,
  inviteOnForm,
  signUpInvite,
  visitorInvite,
  type InviteOnForm,
} from './coachInvite.js';
import {
  answerAsk,
  pendingAskForCoach,
  rosterOptInLink,
  runningCascadesForCoach,
  type OverflowAnswer,
  type PendingAsk,
  type RunningCascade,
} from '../domain/cascade.js';
import { assistantPayRouter, renderAssistantPay, renderOwedToAssistants } from './assistantPay.js';
import { readStartText, serializeStartCookieAfterSetup } from '../lib/startCookie.js';
import {
  readReturnPath,
  readSigninPending,
  SIGNIN_FLOW_COOKIE,
  SIGNIN_RETURN_COOKIE,
  SIGNIN_RETURN_TTL_SECONDS,
  signReturnPath,
  signSigninPending,
  type SigninPending,
} from '../domain/signinFlow.js';
import {
  coachHasSchedule,
  discardDraft,
  formatClock,
  getOpenDraft,
  handleSetupMessage,
  publishSetupPlan,
  renderSetupPreview,
  type SetupDraft,
} from '../domain/setup.js';
import { missingSetupDetails } from '../domain/setupFallback.js';
import { hasActiveConsent, isOptedOut, optedOutNotice, recordConsent } from '../domain/sms-consent.js';
import {
  clientKey,
  CODE_CHECK_CONTACT_LIMITS,
  CODE_CHECK_IP_LIMITS,
  SIGNIN_CODE_LIMITS,
  SIGNIN_RESEND_LIMITS,
  isOverLimit,
  takeRequest,
} from '../domain/requestLimits.js';

// ---- Roster functions (M4 overflow cascade) ----

export async function addRosterMember(db: DbClient, coachId: number, name: string, phone: string): Promise<void> {
  // Get the highest priority currently in use
  const maxResult = await db.query<{ max_priority: number }>(
    `select coalesce(max(priority), -1) as max_priority from roster_member where coach_id = $1 and active = true`,
    [coachId]
  );
  
  const nextPriority = maxResult.rows[0].max_priority + 1;
  
  await db.query(
    `insert into roster_member (coach_id, name, phone, priority, active) values ($1, $2, $3, $4, true)`,
    [coachId, name, phone, nextPriority]
  );
}

export async function updateRosterPriority(db: DbClient, coachId: number, id: number, newPriority: number): Promise<boolean> {
  const result = await db.query<{ affected: number }>(
    `update roster_member set priority = $1 where id = $2 and coach_id = $3 and active = true returning id`,
    [newPriority, id, coachId]
  );
  
  return result.rows.length > 0;
}

export async function listRosterMembers(db: DbClient, coachId: number): Promise<Array<{ id: number; name: string; phone: string; priority: number }>> {
  const result = await db.query<{ id: number; name: string; phone: string; priority: number }>(
    `select id, name, phone, priority from roster_member where coach_id = $1 and active = true order by priority asc`,
    [coachId]
  );
  
  return result.rows;
}

export const SESSION_COOKIE = 'cx_session';
const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export const coachRouter = Router();

// Every id in a coach URL is a row id: anything else (abc, 1.5, a number
// past what the column holds) is a 404 before the route runs.
for (const name of ['id', 'bookingId', 'slotId', 'sessionId']) {
  coachRouter.param(name, (req, res, next, value) => {
    if (rowId(value) === null) {
      res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
      return;
    }
    next();
  });
}

/** A text's proposal. The link signs the coach in and opens the schedule,
 * where the change is waiting to be kept or dropped. */
coachRouter.get('/go/:token', async (req, res) => {
  const token = req.params.token;
  if (!/^[a-f0-9]{32}$/.test(token)) {
    res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
    return;
  }
  const pending = await getPendingByReviewToken(getDb(), token, new Date());
  if (!pending) {
    res.status(404).send(
      page(
        'Link expired',
        html`<h1>That link has expired</h1>
          <p class="muted">Text the change again, or sign in to your schedule.</p>
          <a class="action" href="/signin">Sign in</a>`,
      ),
    );
    return;
  }
  const session = await createCoachSession(getDb(), pending.coachId);
  res.setHeader('Set-Cookie', serializeCookie(SESSION_COOKIE, session, 30 * 24 * 60 * 60));
  res.redirect(303, '/app/schedule');
});

function field(body: unknown, key: string): string {
  const value = (body as Record<string, unknown> | undefined)?.[key];
  return typeof value === 'string' ? value.trim() : '';
}

async function signedInCoachId(req: Request): Promise<number | null> {
  const token = parseCookies(req.headers.cookie).cx_session;
  return token ? getCoachBySessionToken(getDb(), token) : null;
}

async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const db = getDb();
  const token = parseCookies(req.headers.cookie).cx_session;
  const coachId = token ? await getCoachBySessionToken(db, token) : null;
  if (!coachId) {
    const cookies = parseCookies(req.headers.cookie);
    // Only a page can be returned to: a form post's path may have no page.
    const signed = req.method === 'GET' ? signReturnPath(req.originalUrl) : null;
    if (signed) {
      res.setHeader('Set-Cookie', serializeCookie(SIGNIN_RETURN_COOKIE, signed, SIGNIN_RETURN_TTL_SECONDS));
    } else if (req.method === 'GET' && cookies[SIGNIN_RETURN_COOKIE]) {
      res.setHeader('Set-Cookie', clearCookie(SIGNIN_RETURN_COOKIE));
    }
    res.redirect(303, '/signin');
    return;
  }
  const coach = await findCoachById(db, coachId);
  if (!coach) {
    res.redirect(303, '/signin');
    return;
  }
  res.locals.coachId = coachId;
  res.locals.coach = coach;
  next();
}

function coachAppHeader(coach: CoachAccountInfo, active: Parameters<typeof coachHeader>[0]): SafeHtml {
  return coachHeader(active, coach);
}

// ---- Screen 1: sign in ----

function setSigninFlowCookie(pending: SigninPending): string {
  return serializeCookie(SIGNIN_FLOW_COOKIE, signSigninPending(pending), 15 * 60);
}

function clearSigninFlowCookie(): string {
  return clearCookie(SIGNIN_FLOW_COOKIE);
}

function readPending(req: Request): SigninPending | null {
  return readSigninPending(parseCookies(req.headers.cookie)[SIGNIN_FLOW_COOKIE]);
}

async function finishSignIn(
  req: Request,
  res: Response,
  coach: CoachRow,
  opts: { linked?: boolean; isNew?: boolean } = {},
): Promise<void> {
  const db = getDb();
  const token = await createCoachSession(db, coach.id);
  const cookies = [serializeCookie(SESSION_COOKIE, token, 30 * 24 * 60 * 60), clearSigninFlowCookie()];
  const returnPath = readReturnPath(parseCookies(req.headers.cookie)[SIGNIN_RETURN_COOKIE]);
  if (returnPath) cookies.push(clearCookie(SIGNIN_RETURN_COOKIE));
  const startText = readStartText(req.headers.cookie);
  if (startText) {
    const result = await handleSetupMessage(db, coach, startText, 'web');
    cookies.push(serializeStartCookieAfterSetup(startText, result.kind));
    // Signed in: an invite link they opened has been used, or was not needed.
    cookies.push(...clearInviteCookie(req));
    res.setHeader('Set-Cookie', cookies);
    const error = result.kind === 'cap' ? '&e=cap' : result.kind === 'error' ? '&e=read' : '';
    res.redirect(303, `/app/schedule?setup=1${error}`);
    return;
  }
  cookies.push(...clearInviteCookie(req));
  res.setHeader('Set-Cookie', cookies);
  if (returnPath) {
    res.redirect(303, returnPath);
    return;
  }
  // A new coach starts by saying their week; a returning one sees bookings.
  res.redirect(303, opts.isNew ? '/app/schedule?setup=1' : opts.linked ? '/app/schedule?linked=1' : '/app/schedule');
}

// One box: an email gets a code by email (works anywhere); a US or Canadian
// mobile gets a text code. Text codes reach only +1 numbers (SPEC.md §10).
// `notice` is the line for a person who opened a coach's invite link that
// can let them in (inviteNotice); it stands in for the invite-only line.
function renderContactForm(value = '', error?: string, saved = false, notice: SafeHtml | null = null) {
  return signInPage(
    'Sign in or sign up',
    html`<h1>Sign in or sign up</h1>
      <p class="muted">${saved ? "Saved. We'll send a code, then show your week." : 'No password — we email or text you a one-time code.'}</p>
      ${notice ?? (coachInvitesOn() ? html`<p class="muted">${INVITE_ONLY_PAGE}.</p>` : raw(''))}
      <form method="post" action="/signin/otp">
        <label for="contact">Email or phone</label>
        <input id="contact" name="contact" type="text" inputmode="email" autocomplete="username" autocapitalize="off" spellcheck="false" placeholder="you@example.com or +1 555 555 0100" value="${value}" required />
        <p id="contact-hint" class="muted sms-once" aria-live="polite"></p>
        <div id="contact-sms-consent"${value.includes('@') ? raw(' hidden') : raw('')}>${smsConsentCheckbox()}</div>
        <button type="submit">Send code</button>
      </form>
      ${error ? html`<p class="error">${error}</p>` : raw('')}
      ${CONTACT_HINT_SCRIPT}`,
  );
}

const NOT_TEXTABLE = 'We text only US and Canadian mobile numbers. Use your email instead.';
const ENTRY_UNCLEAR = 'Enter an email address, or a phone number with its country code, like +1 555 555 0100.';
const NEEDS_COUNTRY_CODE = 'Add your country code to the phone number, like +1 555 555 0100.';
/** A second mobile typed where a mobile sign-up asks for an email. */
const SECOND_MOBILE_NOT_TAKEN = 'You signed in with a mobile already. Enter an email here, or skip for now.';
/** Code checks: the longest of their windows is an hour. */
const TOO_MANY_TRIES = 'Too many tries. Try again in an hour.';
const RELAY_BUSY = "We can't send codes right now. Try again in a few minutes.";
/** Text codes held back (the relay's limits, or the app-wide ceiling on
 * texts to people not signed in): email still works. */
const TEXTS_BUSY = "We can't text codes right now. Try again later, or use your email instead.";
const SEND_FAILED = "We couldn't send a code just now. Try again in a minute.";
const CODE_INCOMPLETE = 'Enter all 6 digits.';
const CODE_WRONG = "That code didn't work. Check it, or send a new code.";
const CODE_EXPIRED = 'That code has expired. Send a new code.';
const CODE_USED_UP = 'Too many wrong tries. Send a new code.';

const CODE_USED = 'That code was already used. Send a new code.';
const CODE_REPLACED = 'That code was replaced by a newer one. Use the latest code we sent.';
const NEW_CODE_SENT = 'We sent a new code. Use the latest one: older codes stop working.';

const CODE_ERRORS: Record<Exclude<OtpCheck, { ok: true }>['reason'], string> = {
  wrong: CODE_WRONG,
  none: CODE_WRONG,
  expired: CODE_EXPIRED,
  'used-up': CODE_USED_UP,
  used: CODE_USED,
  replaced: CODE_REPLACED,
};

function signInContactLabel(contact: Contact): string {
  return contact.kind === 'email' ? contact.email : displayPhone(contact.phone);
}

function optedOutAtSignIn(): string {
  return optedOutNotice('first, or use your email');
}

type CodeOutcome = SendOutcome | 'failed';

function signInCodeText(code: string): string {
  return `Coachatron: your sign-in code is ${code}. Expires in 10 minutes.`;
}

/** Sends a sign-in code and stores it only once it has gone out, so a
 * request the send limits refuse leaves no code behind. `visitor`: asked
 * for by someone not signed in, so a text code counts against the
 * app-wide visitor ceiling; a signed-in coach's codes do not. */
async function sendCode(
  db: DbClient,
  contact: Contact,
  opts: { coachId: number | null; smsConsent: boolean; text?: (code: string) => string; visitor?: boolean },
): Promise<CodeOutcome> {
  const code = newOtpCode();
  let outcome: SendOutcome;
  try {
    outcome =
      contact.kind === 'email'
        ? await sendEmailMessage(db, {
            to: contact.email,
            ...signInCodeEmail(code),
            coachId: opts.coachId,
            template: 'otp',
            perRecipientDailyMax: OTP_DAILY_MAX_PER_CONTACT,
          })
        : await sendText(db, {
            to: contact.phone,
            body: (opts.text ?? signInCodeText)(code),
            coachId: opts.coachId,
            template: 'otp',
            perRecipientDailyMax: OTP_DAILY_MAX_PER_CONTACT,
            ...(opts.visitor ? { visitor: 'always' as const } : {}),
          });
  } catch (err) {
    console.error('sign-in code not sent:', err instanceof Error ? err.message : err);
    return 'failed';
  }
  if (outcome === 'sent') await createOtp(db, contact, { code, smsConsent: opts.smsConsent });
  return outcome;
}

/** Counts one code check for this address, and for this phone or email
 * while it has a live code. With no code out there is nothing to guess,
 * so checks alone never hold back the next code asked for. */
async function takeCodeCheck(db: DbClient, req: Request, contact: Contact): Promise<boolean> {
  const byAddress = await takeRequest(db, CODE_CHECK_IP_LIMITS, clientKey(req));
  const byContact = (await hasLiveOtp(db, contact)) ? await takeRequest(db, CODE_CHECK_CONTACT_LIMITS, contactKey(contact)) : true;
  return byAddress && byContact;
}

/** The texts box ticked when the code was asked for. A STOP sent since
 * then stands: the number opts back in by texting START. */
async function recordCodeConsent(db: DbClient, req: Request, phone: string, source: string): Promise<void> {
  if (await isOptedOut(db, phone)) return;
  await recordConsent(db, phone, source, { ...consentMeta(req), numberVerified: true });
}

function smsConsentChecked(body: unknown): boolean {
  const value = (body as Record<string, unknown> | undefined)?.sms_consent;
  return value === '1' || value === 'on' || value === true;
}

function consentMeta(req: Request): { ip: string | null; userAgent: string | null } {
  const ip = typeof req.ip === 'string' ? req.ip : null;
  const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null;
  return { ip, userAgent };
}

/** The submitted contact: the new one-box field, or the older phone field. */
function contactField(body: unknown): string {
  return field(body, 'contact') || field(body, 'to') || field(body, 'phone');
}

// The database is read here only for a visitor who carries an invite link's
// cookie (visitorInvite); for everyone else the page needs none.
coachRouter.get('/signin', async (req, res) => {
  const notice = inviteNotice(await visitorInvite(req));
  res.status(200).send(renderContactForm('', undefined, Boolean(readStartText(req.headers.cookie)), notice));
});

coachRouter.post('/signin/otp', async (req, res) => {
  const saved = Boolean(readStartText(req.headers.cookie));
  const rawContact = contactField(req.body);
  const contact = parseContact(rawContact);
  // A coach's invite link this person opened, if it still works.
  const invite = await visitorInvite(req);
  const again = (status: number, error: string) => {
    res.status(status).send(renderContactForm(rawContact, error, saved, inviteNotice(invite)));
  };
  if (!contact) {
    again(422, ENTRY_UNCLEAR);
    return;
  }
  if (contact.kind === 'phone' && !rawContact.trim().startsWith('+')) {
    again(422, NEEDS_COUNTRY_CODE);
    return;
  }
  if (contact.kind === 'phone' && !canText(contact.phone)) {
    again(422, NOT_TEXTABLE);
    return;
  }
  const db = getDb();
  const existing = await findCoachByContact(db, contact);
  // Not a coach yet and not on the list: only an invite link lets this
  // person ask for a code, and only while it can still let someone in. That
  // is settled here, before a code is sent.
  const refused = await codeRequestRefusal(db, req, invite, !existing && !isInvited(contact));
  if (refused) {
    again(refused.status, refused.error);
    return;
  }
  if (contact.kind === 'phone' && (await isOptedOut(db, contact.phone))) {
    again(422, optedOutAtSignIn());
    return;
  }
  // The code is one text the person asked for; the box only covers the
  // texts after it, so leaving it unchecked never blocks signing in. It is
  // recorded once the code proves the number belongs to whoever ticked it.
  const resend = field(req.body, 'resend') === '1';
  if (resend && !(await takeRequest(db, SIGNIN_RESEND_LIMITS, contactKey(contact)))) {
    const consentQ =
      contact.kind === 'phone' && smsConsentChecked(req.body) ? '&sms_consent=1' : '';
    res.status(429).send(
      renderVerifyForm(contact, {}, 'Wait about a minute before sending another code.', smsConsentChecked(req.body), { resendBlocked: true }),
    );
    return;
  }
  const outcome = await sendCode(db, contact, {
    coachId: null,
    smsConsent: contact.kind === 'phone' && smsConsentChecked(req.body),
    visitor: true,
  });
  if (outcome === 'sent') {
    const consentQ =
      contact.kind === 'phone' && smsConsentChecked(req.body) ? '&sms_consent=1' : '';
  const sentQ = resend ? '&sent=1' : '';
    res.redirect(303, `/signin/verify?to=${encodeURIComponent(contactValue(contact))}${consentQ}${sentQ}`);
    return;
  }
  if (outcome === 'capped') {
    again(429, `Too many codes for ${contact.kind === 'email' ? 'this email' : 'this number'} today. Try again tomorrow.`);
  } else if (outcome === 'busy') {
    again(429, contact.kind === 'phone' ? TEXTS_BUSY : RELAY_BUSY);
  } else if (outcome === 'failed') {
    again(502, SEND_FAILED);
  } else {
    again(422, contact.kind === 'phone' ? optedOutAtSignIn() : SEND_FAILED);
  }
});

coachRouter.get('/signin/verify', async (req, res) => {
  const to = typeof req.query.to === 'string' ? req.query.to : typeof req.query.phone === 'string' ? req.query.phone : '';
  const contact = parseContact(to);
  if (!contact) {
    res.redirect(303, '/signin');
    return;
  }
  const smsConsent = req.query.sms_consent === '1';
  const sent = req.query.sent === '1';
  const db = getDb();
  const resendBlocked = await isOverLimit(db, SIGNIN_RESEND_LIMITS, contactKey(contact));
  res.status(200).send(renderVerifyForm(contact, {}, undefined, smsConsent, { sent, resendBlocked }));
});

// The browser knows the coach's timezone; a typed IANA name was a
// five-minute-setup tax. The server still validates it and falls back.
const TZ_SCRIPT = raw(
  `<script>try{var t=document.getElementById('tz');if(t&&!t.value)t.value=Intl.DateTimeFormat().resolvedOptions().timeZone||''}catch(e){}</script>`,
);

type VerifyChrome = { sent?: boolean; resendBlocked?: boolean };

function renderVerifyForm(
  contact: Contact,
  values: { code?: string },
  error?: string,
  smsConsent = false,
  chrome: VerifyChrome = {},
) {
  const to = contactValue(contact);
  const label = signInContactLabel(contact);
  const consentField = contact.kind === 'phone' && smsConsent ? html`<input type="hidden" name="sms_consent" value="1" />` : raw('');
  const resendDisabled = chrome.resendBlocked ? ' disabled' : '';
  return signInPage(
    'Enter your code',
    html`<h1>Enter your code</h1>
      <p class="muted">Enter the 6-digit code we ${contact.kind === 'email' ? 'emailed' : 'texted'} to ${label}. It works for ${OTP_TTL_MINUTES} minutes.${contact.kind === 'email' ? ' Check spam if it is not there in a minute.' : ''}</p>
      <form method="post" action="/signin/verify">
        <input type="hidden" name="to" value="${to}" />
        ${consentField}
        <label for="code">6-digit code</label>
        <input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" value="${values.code ?? ''}" required />
        ${error ? html`<p class="error" role="alert">${error}</p>` : raw('')}
        <button type="submit">Continue</button>
      </form>
      ${chrome.sent ? html`<p class="signin-sent" role="status">${NEW_CODE_SENT}</p>` : raw('')}
      <div class="signin-actions">
        <form method="post" action="/signin/otp">
          <input type="hidden" name="contact" value="${to}" />
          <input type="hidden" name="resend" value="1" />
          ${consentField}
          <button type="submit" class="text-link"${resendDisabled}>Send a new code</button>
        </form>
        ${chrome.resendBlocked ? html`<p class="muted sms-once">Wait about a minute before sending another code.</p>` : raw('')}
        <a class="text-link" href="/signin">Use a different email or phone</a>
      </div>
      ${VERIFY_CODE_SCRIPT}`,
  );
}

/** `notice`: the invite notice as on the sign-in page, with the field that
 * says which notice this form showed (inviteOnForm). */
function renderProfileForm(
  pending: SigninPending,
  values: { name?: string; extra?: string; tz?: string },
  error?: string,
  notice: InviteOnForm | null = null,
) {
  const wantsEmail = pending.primary.kind === 'phone';
  const hint = wantsEmail ? 'Adding your email lets you sign in with either one.' : 'Adding your mobile lets you sign in with either one.';
  const extraLabel = wantsEmail ? 'Email (optional)' : 'Mobile (optional, US or Canada)';
  const extraType = wantsEmail ? 'email' : 'tel';
  const extraName = 'extra';
  return signInPage(
    'Finish signing up',
    html`<h1>Almost done</h1>
      ${notice?.line ?? raw('')}
      <p class="muted">${hint}</p>
      <form method="post" action="/signin/profile">
        <label for="name">Your name</label>
        <input id="name" name="name" autocomplete="name" value="${values.name ?? pending.name ?? ''}" required />
        <label for="${extraName}">${extraLabel}</label>
        <input id="${extraName}" name="${extraName}" type="${extraType}" autocomplete="${wantsEmail ? 'email' : 'tel'}" value="${values.extra ?? ''}" />
        ${wantsEmail ? raw('') : smsConsentCheckbox()}
        <input id="tz" name="tz" type="hidden" value="${values.tz ?? ''}" />${notice?.field ?? raw('')}
        <button type="submit">Continue</button>
        ${wantsEmail ? html`<button type="submit" class="ghost" name="skip" value="1">Skip for now</button>` : raw('')}
      </form>
      ${error ? html`<p class="error">${error}</p>` : raw('')}
      ${TZ_SCRIPT}`,
    { backHref: `/signin/verify?to=${encodeURIComponent(contactValue(pending.primary))}${pending.smsConsent ? '&sms_consent=1' : ''}` },
  );
}

function renderLinkForm(pending: SigninPending, values: { code?: string }, error?: string, sent = false) {
  const target = pending.linkTarget!;
  const label = contactValue(target);
  const explain =
    target.kind === 'email'
      ? 'That email already has an account.'
      : 'That mobile number already has an account.';
  return signInPage(
    'Link to your account',
    html`<h1>Link your sign-in</h1>
      <p class="muted">${explain} Enter the code we ${sent || target.kind === 'email' ? 'emailed' : 'texted'} to ${label} to show it is yours. Then we will add ${contactValue(pending.primary)} to that account.</p>
      ${sent
        ? html`<form method="post" action="/signin/link/verify">
            <label for="code">Code</label>
            <input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" value="${values.code ?? ''}" required />
            <button type="submit">Link and continue</button>
          </form>`
        : html`<form method="post" action="/signin/link">
            <button type="submit">Send me a code</button>
          </form>`}
      ${error ? html`<p class="error">${error}</p>` : raw('')}
      <div class="signin-actions">
        <a class="action ghost" href="/signin/profile">Use a different email or phone</a>
      </div>`,
    { backHref: '/signin/profile' },
  );
}

/** A code this browser already used (sent twice, or the page reloaded):
 * when that first use signed it in or started its sign-up, carry on there
 * instead of saying the code failed. */
async function continueAfterUsedCode(req: Request, res: Response, contact: Contact): Promise<boolean> {
  const coachId = await signedInCoachId(req);
  if (coachId !== null) {
    const coach = await findCoachByContact(getDb(), contact);
    if (coach?.id === coachId) {
      res.redirect(303, '/app/schedule');
      return true;
    }
  }
  const pending = readPending(req);
  if (pending && contactKey(pending.primary) === contactKey(contact)) {
    res.redirect(303, '/signin/profile');
    return true;
  }
  return false;
}

coachRouter.post('/signin/verify', async (req, res) => {
  const contact = parseContact(contactField(req.body));
  const code = field(req.body, 'code');
  if (!contact) {
    res.redirect(303, '/signin');
    return;
  }
  const smsConsent = field(req.body, 'sms_consent') === '1';
  if (!/^\d{6}$/.test(code)) {
    res.status(422).send(renderVerifyForm(contact, { code }, CODE_INCOMPLETE, smsConsent));
    return;
  }

  const db = getDb();
  if (!(await takeCodeCheck(db, req, contact))) {
    res.status(429).send(renderVerifyForm(contact, { code }, TOO_MANY_TRIES, smsConsent));
    return;
  }
  const check = await checkOtp(db, contact, code);
  if (!check.ok) {
    if (check.reason === 'used' && (await continueAfterUsedCode(req, res, contact))) return;
    res.status(401).send(renderVerifyForm(contact, { code }, CODE_ERRORS[check.reason], smsConsent));
    return;
  }
  const otpId = check.id;

  const coach: CoachRow | null = await findCoachByContact(db, contact);
  if (coach) {
    if (!(await consumeOtp(db, otpId))) {
      res.status(401).send(renderVerifyForm(contact, { code }, CODE_ERRORS.none, smsConsent));
      return;
    }
    if (contact.kind === 'phone' && check.smsConsent) await recordCodeConsent(db, req, contact.phone, '/signin/otp');
    await finishSignIn(req, res, coach);
    return;
  }

  if (!(await consumeOtp(db, otpId))) {
    res.status(401).send(renderVerifyForm(contact, { code }, CODE_ERRORS.none, smsConsent));
    return;
  }

  const pending: SigninPending = {
    primary: contact,
    smsConsent: check.smsConsent,
    mode: 'profile',
  };
  res.setHeader('Set-Cookie', setSigninFlowCookie(pending));
  res.redirect(303, '/signin/profile');
});

/** `notice`: the invite notice as on the sign-in page, with the field that
 * says which notice this form showed (inviteOnForm). */
function renderConfirmPhoneForm(pending: SigninPending, values: { code?: string }, error?: string, notice: InviteOnForm | null = null) {
  const phone = pending.confirmPhone!;
  return signInPage(
    'Confirm your mobile',
    html`<h1>Confirm your mobile</h1>
      ${notice?.line ?? raw('')}
      <p class="muted">Enter the 6-digit code we texted to ${phone}.</p>
      <form method="post" action="/signin/confirm-phone">${notice?.field ?? raw('')}
        <label for="code">Code</label>
        <input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" value="${values.code ?? ''}" required />
        <button type="submit">Continue</button>
      </form>
      ${error ? html`<p class="error">${error}</p>` : raw('')}
      <div class="signin-actions">
        <a class="action ghost" href="/signin/profile">Back</a>
      </div>`,
    { backHref: '/signin/profile' },
  );
}

coachRouter.get('/signin/confirm-phone', async (req, res) => {
  const pending = readPending(req);
  if (!pending?.confirmPhone || !pending.name) {
    res.redirect(303, '/signin/profile');
    return;
  }
  res.status(200).send(renderConfirmPhoneForm(pending, {}, undefined, inviteOnForm(req, await visitorInvite(req), 'confirm')));
});

coachRouter.post('/signin/confirm-phone', async (req, res) => {
  const pending = readPending(req);
  if (!pending?.confirmPhone || !pending.name) {
    res.redirect(303, '/signin/profile');
    return;
  }
  const code = field(req.body, 'code');
  const db = getDb();
  const invite = await visitorInvite(req);
  const notice = inviteOnForm(req, invite, 'confirm');
  const phoneContact: Contact = { kind: 'phone', phone: pending.confirmPhone };
  if (!(await takeCodeCheck(db, req, phoneContact))) {
    res.status(429).send(renderConfirmPhoneForm(pending, { code }, TOO_MANY_TRIES, notice));
    return;
  }
  const check = await checkOtp(db, phoneContact, code);
  if (!check.ok) {
    res.status(401).send(renderConfirmPhoneForm(pending, { code }, CODE_ERRORS[check.reason], notice));
    return;
  }
  if (!(await consumeOtp(db, check.id))) {
    res.status(401).send(renderConfirmPhoneForm(pending, { code }, CODE_ERRORS.none, notice));
    return;
  }
  if (
    !signupAllowed(
      pending.confirmPhone,
      pending.primary.kind === 'email' ? pending.primary.email : '',
    )
  ) {
    // Not on the list: an invite link that can still let someone in does.
    const refusal = inviteRefusal(invite);
    if (refusal) {
      res.status(422).send(renderConfirmPhoneForm(pending, {}, refusal, notice));
      return;
    }
  }
  // The email this person proved may sit unproved on another account, typed
  // there and never confirmed. It comes off that account first, as it does
  // when the sign-up ends on the profile form, so the account can be made.
  if (pending.primary.kind === 'email') await releaseUnprovedEmail(db, pending.primary.email);
  let coach: CoachRow;
  try {
    coach = await createCoach(db, {
      phone: pending.confirmPhone,
      email: pending.primary.kind === 'email' ? pending.primary.email : '',
      emailVerified: pending.primary.kind === 'email',
      name: pending.name,
      tz: isValidTimeZone(pending.tz ?? '') ? pending.tz! : DEFAULT_TZ,
      // Recorded only when the form named the coach who invited them, with
      // the notice that form showed.
      invite: signUpInvite(req, invite),
    });
  } catch (err) {
    // The link let in its last coach between the check above and here.
    if (!(err instanceof CoachInviteRequired)) throw err;
    res.status(422).send(renderConfirmPhoneForm(pending, {}, err.message));
    return;
  }
  if (check.smsConsent) await recordCodeConsent(db, req, pending.confirmPhone, '/signin/profile');
  await finishSignIn(req, res, coach, { isNew: true });
});

coachRouter.get('/signin/profile', async (req, res) => {
  const pending = readPending(req);
  if (!pending || pending.mode !== 'profile') {
    res.redirect(303, '/signin');
    return;
  }
  res.status(200).send(renderProfileForm(pending, {}, undefined, inviteOnForm(req, await visitorInvite(req), 'profile')));
});

async function attachPrimaryToExisting(
  db: DbClient,
  coachId: number,
  pending: SigninPending,
): Promise<'ok' | 'taken'> {
  if (pending.primary.kind === 'phone') return setCoachPhone(db, coachId, pending.primary.phone);
  return setCoachEmailVerified(db, coachId, pending.primary.email);
}

coachRouter.post('/signin/profile', async (req, res) => {
  const pending = readPending(req);
  if (!pending || pending.mode !== 'profile') {
    res.redirect(303, '/signin');
    return;
  }
  const name = field(req.body, 'name');
  const tz = field(req.body, 'tz');
  const skip = field(req.body, 'skip') === '1';
  const rawExtra = skip ? '' : field(req.body, 'extra');
  const values = { name, extra: rawExtra, tz };
  // A coach's invite link this person opened, if it still works.
  const invite = await visitorInvite(req);
  const again = (status: number, error: string) => {
    res.status(status).send(renderProfileForm(pending, values, error, inviteOnForm(req, invite, 'profile')));
  };

  if (!name) {
    again(422, 'Enter your name.');
    return;
  }

  const db = getDb();
  let extraEmail: string | null = null;
  let extraPhone: string | null = null;
  if (rawExtra) {
    const extra = parseContact(rawExtra);
    if (!extra) {
      again(422, 'Enter a valid email or US/Canadian mobile number.');
      return;
    }
    if (extra.kind === 'phone') {
      if (!canText(extra.phone)) {
        again(422, NOT_TEXTABLE);
        return;
      }
      extraPhone = extra.phone;
    } else {
      extraEmail = extra.email;
    }
  }

  if (extraEmail) {
    const holder = await findCoachHoldingEmail(db, extraEmail);
    if (holder) {
      if (!holder.email_verified) {
        again(422, emailTakenNotice(holder));
        return;
      }
      const linkPending: SigninPending = {
        ...pending,
        mode: 'link',
        name,
        extra: rawExtra,
        coachId: holder.id,
        linkTarget: { kind: 'email', email: extraEmail },
      };
      res.setHeader('Set-Cookie', setSigninFlowCookie(linkPending));
      res.redirect(303, '/signin/link');
      return;
    }
  }

  if (extraPhone) {
    const holder = await findCoachByPhone(db, extraPhone);
    if (holder) {
      const linkPending: SigninPending = {
        ...pending,
        mode: 'link',
        name,
        tz,
        extra: rawExtra,
        coachId: holder.id,
        linkTarget: { kind: 'phone', phone: extraPhone },
      };
      res.setHeader('Set-Cookie', setSigninFlowCookie(linkPending));
      res.redirect(303, '/signin/link');
      return;
    }
    if (pending.primary.kind === 'email') {
      if (!smsConsentChecked(req.body)) {
        again(422, 'Check the box to receive texts, or skip adding a mobile for now.');
        return;
      }
      // The text below is one more sign-in code. When the list does not let
      // this person sign up, only an invite link does, so the text is
      // settled the way their first code was at /signin/otp: by the list,
      // whether or not this request still carries the link's cookie.
      const refused = await codeRequestRefusal(db, req, invite, !signupAllowed(extraPhone, pending.primary.email));
      if (refused) {
        again(refused.status, refused.error);
        return;
      }
      if (await isOptedOut(db, extraPhone)) {
        again(422, optedOutAtSignIn());
        return;
      }
      const sent = await sendCode(db, { kind: 'phone', phone: extraPhone }, { coachId: null, smsConsent: true, visitor: true });
      if (sent !== 'sent') {
        const err =
          sent === 'capped'
            ? 'Too many codes for this number today. Try again tomorrow.'
            : sent === 'busy'
              ? TEXTS_BUSY
              : SEND_FAILED;
        again(sent === 'failed' ? 502 : 429, err);
        return;
      }
      const next: SigninPending = { ...pending, name, tz, confirmPhone: extraPhone, smsConsent: true };
      res.setHeader('Set-Cookie', setSigninFlowCookie(next));
      res.redirect(303, '/signin/confirm-phone');
      return;
    }
    // They signed in with a mobile, and this second one has no account to
    // link to. The form asks for an email here: a second number is not
    // kept, and nothing has shown it is theirs, so it is not taken and no
    // consent to texts is recorded for it.
    res.status(422).send(renderProfileForm(pending, values, SECOND_MOBILE_NOT_TAKEN));
    return;
  }

  const unproved =
    pending.primary.kind === 'email' &&
    (await findCoachHoldingEmail(db, pending.primary.email)) !== null;
  if (unproved && pending.primary.kind === 'email') {
    await releaseUnprovedEmail(db, pending.primary.email);
  }

  // The list is asked about the phone or email their code proved, and
  // nothing else. An email typed on this form stays unproved, so it does
  // not put them on the list.
  if (!isInvited(pending.primary)) {
    // Not on the list: an invite link that can still let someone in does.
    const refusal = inviteRefusal(invite);
    if (refusal) {
      again(422, refusal);
      return;
    }
  }
  let coach: CoachRow;
  try {
    coach = await createCoach(db, {
      phone: pending.primary.kind === 'phone' ? pending.primary.phone : extraPhone,
      email: pending.primary.kind === 'email' ? pending.primary.email : (extraEmail ?? ''),
      emailVerified: pending.primary.kind === 'email',
      name,
      tz: isValidTimeZone(tz) ? tz : DEFAULT_TZ,
      // Recorded only when the form named the coach who invited them, with
      // the notice that form showed.
      invite: signUpInvite(req, invite),
    });
  } catch (err) {
    // The link let in its last coach between the check above and here.
    if (!(err instanceof CoachInviteRequired)) throw err;
    res.status(422).send(renderProfileForm(pending, values, err.message));
    return;
  }

  // Consent to texts is recorded only for the number a code proved.
  // A mobile typed here and not yet confirmed by text does not get consent.
  if (pending.primary.kind === 'phone' && pending.smsConsent) {
    await recordCodeConsent(db, req, pending.primary.phone, '/signin/otp');
  }

  await finishSignIn(req, res, coach, { isNew: true });
});

coachRouter.get('/signin/link', async (req, res) => {
  const pending = readPending(req);
  if (!pending || pending.mode !== 'link' || !pending.linkTarget || !pending.coachId) {
    res.redirect(303, '/signin');
    return;
  }
  const sent = await hasLiveOtp(getDb(), pending.linkTarget);
  res.status(200).send(renderLinkForm(pending, {}, undefined, sent));
});

coachRouter.post('/signin/link', async (req, res) => {
  const pending = readPending(req);
  if (!pending || pending.mode !== 'link' || !pending.linkTarget || !pending.coachId) {
    res.redirect(303, '/signin');
    return;
  }
  const db = getDb();
  const target = pending.linkTarget;
  // This code goes to a phone or email on a coach's account, asked for by
  // a person who has proved only the one they came in with. When the list
  // does not let that one in, an invite link is what got them this far, so
  // the code is settled the way their first one was at /signin/otp.
  const refused = await codeRequestRefusal(db, req, await visitorInvite(req), !isInvited(pending.primary));
  if (refused) {
    res.status(refused.status).send(renderLinkForm(pending, {}, refused.error));
    return;
  }
  if (target.kind === 'phone' && (await isOptedOut(db, target.phone))) {
    res.status(422).send(renderLinkForm(pending, {}, optedOutAtSignIn()));
    return;
  }
  const outcome = await sendCode(db, target, {
    coachId: pending.coachId,
    smsConsent: target.kind === 'phone',
    visitor: true,
    text:
      target.kind === 'phone'
        ? (code) => `Coachatron: your code to link this mobile is ${code}. Expires in 10 minutes.`
        : undefined,
  });
  if (outcome === 'sent') {
    res.redirect(303, '/signin/link');
    return;
  }
  const err =
    outcome === 'capped'
      ? `Too many codes for ${target.kind === 'email' ? 'this email' : 'this number'} today. Try again tomorrow.`
      : outcome === 'busy'
        ? target.kind === 'phone'
          ? TEXTS_BUSY
          : RELAY_BUSY
        : SEND_FAILED;
  const status = outcome === 'failed' ? 502 : 429;
  res.status(status).send(renderLinkForm(pending, {}, err, false));
});

coachRouter.post('/signin/link/verify', async (req, res) => {
  const pending = readPending(req);
  if (!pending || pending.mode !== 'link' || !pending.linkTarget || !pending.coachId) {
    res.redirect(303, '/signin');
    return;
  }
  const code = field(req.body, 'code');
  const db = getDb();
  const target = pending.linkTarget;
  if (!(await takeCodeCheck(db, req, target))) {
    res.status(429).send(renderLinkForm(pending, { code }, TOO_MANY_TRIES, true));
    return;
  }
  const check = await checkOtp(db, target, code);
  if (!check.ok) {
    res.status(401).send(renderLinkForm(pending, { code }, CODE_ERRORS[check.reason], true));
    return;
  }
  if (!(await consumeOtp(db, check.id))) {
    res.status(401).send(renderLinkForm(pending, { code }, CODE_ERRORS.none, true));
    return;
  }

  const coach = await findCoachById(db, pending.coachId);
  if (!coach) {
    res.setHeader('Set-Cookie', clearSigninFlowCookie());
    res.redirect(303, '/signin');
    return;
  }

  const attach = await attachPrimaryToExisting(db, coach.id, pending);
  if (attach === 'taken') {
    res.status(422).send(renderLinkForm(pending, { code }, 'That account already uses this sign-in. Try a different contact.'));
    return;
  }

  if (pending.primary.kind === 'phone' && pending.smsConsent) {
    await recordCodeConsent(db, req, pending.primary.phone, '/signin/otp');
  }

  const refreshed = await findCoachById(db, coach.id);
  if (!refreshed) {
    res.redirect(303, '/signin');
    return;
  }
  await finishSignIn(req, res, refreshed, { linked: true });
});

// Sign out: ends this browser's session on the server and clears the cookie.
coachRouter.post('/signout', async (req, res) => {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) await deleteCoachSession(getDb(), token);
  res.setHeader('Set-Cookie', clearCookie(SESSION_COOKIE));
  res.redirect(303, '/signin');
});

// ---- Screen 1, from a text: the payments link ----

// A coach who only texts gets this link after publishing. It signs them in
// once and opens Money, where the terms box and the payments button are.
// Opening it only shows a button: a link preview must not use it up.

function renderPaymentsLinkPage(token: string, coachName: string) {
  return page(
    'Set up payments',
    html`<h1>Set up payments</h1>
      <p class="muted">Signs you in as ${coachName} and opens payments, so clients can pay you when they book.</p>
      <form method="post" action="/p/${token}">
        <button type="submit">Continue</button>
      </form>`,
  );
}

function paymentsLinkDonePage() {
  return page(
    'Link expired',
    html`<h1>That link is done.</h1>
      <p class="muted">Sign in to set up payments.</p>
      <a class="action" href="/signin">Sign in</a>`,
  );
}

async function answerUsedPaymentsLink(req: Request, res: Response): Promise<void> {
  if (await signedInCoachId(req)) {
    res.redirect(303, '/app/payments');
    return;
  }
  res.status(410).send(paymentsLinkDonePage());
}

coachRouter.get('/p/:token', async (req, res) => {
  const db = getDb();
  const coachId = await openPaymentsLink(db, req.params.token);
  const coach = coachId ? await findCoachById(db, coachId) : null;
  if (!coach) {
    await answerUsedPaymentsLink(req, res);
    return;
  }
  res.status(200).send(renderPaymentsLinkPage(req.params.token, coach.name));
});

coachRouter.post('/p/:token', async (req, res) => {
  const db = getDb();
  const coachId = await consumePaymentsLink(db, req.params.token);
  if (!coachId) {
    await answerUsedPaymentsLink(req, res);
    return;
  }
  const token = await createCoachSession(db, coachId);
  res.setHeader('Set-Cookie', serializeCookie(SESSION_COOKIE, token, 30 * 24 * 60 * 60));
  res.redirect(303, '/app/payments');
});

// ---- Screen 4: session types ----

type SessionTypeFields = {
  name: string;
  durationMin: number;
  capacity: number;
  priceCents: number;
  backupPayCents: number | null;
};

type SessionTypeFormValues = {
  name?: string;
  durationMin?: number | string;
  capacity?: number | string;
  priceDollars?: number | string;
  backupPayDollars?: number | string;
};

type SessionTypeFieldErrors = Partial<
  Record<'name' | 'duration_min' | 'capacity' | 'price_dollars' | 'backup_pay_dollars' | '_form', string>
>;

const SESSION_TYPE_NAME_UNIQUE = 'session_type_name_unique';

function uniqueViolation(err: unknown): string | null {
  if (typeof err !== 'object' || err === null || (err as { code?: unknown }).code !== '23505') return null;
  const constraint = (err as { constraint?: unknown }).constraint;
  return typeof constraint === 'string' ? constraint : '';
}

function formatTypeSpots(capacity: number): string {
  return capacity === 1 ? 'one-on-one' : `up to ${capacity} spots`;
}

function formatTypeLengthLine(duration: number, capacity: number): string {
  return `${duration} min · ${formatTypeSpots(capacity)}`;
}

function formatTypePriceLine(priceCents: number, capacity: number): string {
  const price = formatCoachDollars(priceCents);
  return capacity === 1 ? `${price} per session` : `${price} per person`;
}

function formatTypeMeta(duration: number, capacity: number, priceCents: number): string {
  return `${formatTypeLengthLine(duration, capacity)} · ${formatTypePriceLine(priceCents, capacity)}`;
}

function typeWeeklySlotGroups(slots: Array<{ weekday: number; time_local: string }>): Array<{ line: string }> {
  const groups = new Map<string, number[]>();
  for (const slot of slots) {
    const days = groups.get(slot.time_local) ?? [];
    days.push(slot.weekday);
    groups.set(slot.time_local, days);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([time, days]) => {
      const dayStr = [...new Set(days)].sort((x, y) => x - y).map((d) => WEEKDAY_LABELS[d]).join(', ');
      return { line: `${dayStr} · ${formatClock(time)}` };
    });
}

function renderTypeWeeklyChips(slots: Array<{ weekday: number; time_local: string }>): SafeHtml {
  if (slots.length === 0) {
    return html`<p class="muted">No weekly times yet</p>`;
  }
  const chips = typeWeeklySlotGroups(slots).map(
    ({ line }) => html`<li class="weekly-chip weekly-chip-readonly"><span>${line}</span></li>`,
  );
  return html`<ul class="weekly-chips" aria-label="Weekly times">${chips}</ul>`;
}

function renderTypeWeeklyPanel(typeId: number, slots: Array<{ weekday: number; time_local: string }>): SafeHtml {
  const lines = typeWeeklySlotGroups(slots);
  const body =
    lines.length === 0
      ? html`<p class="muted type-weekly-panel-empty">No weekly times yet</p>`
      : html`<p class="type-weekly-panel-lines">${lines.map(({ line }) => html`<strong>${line}</strong>`)}</p>`;
  return html`<div class="type-weekly-panel">
    <div class="type-weekly-panel-main">
      <p class="muted type-weekly-panel-label">Weekly times</p>
      ${body}
    </div>
    <a class="action ghost type-weekly-panel-link" href="/app/session-types/${typeId}/generate-week">Set weekly times</a>
  </div>`;
}

function readSessionTypeBody(
  body: Record<string, unknown>,
  opts?: { defaultDurationMin?: number },
): { fields: SessionTypeFields | null; errors: SessionTypeFieldErrors; values: SessionTypeFormValues } {
  const errors: SessionTypeFieldErrors = {};
  const name = field(body, 'name');
  if (!name) errors.name = 'Give the session a name.';

  const durationRaw = field(body, 'duration_min');
  let durationMin: number | null = null;
  if (!durationRaw && opts?.defaultDurationMin != null) {
    durationMin = opts.defaultDurationMin;
  } else if (!durationRaw) {
    errors.duration_min = `Use ${LIMITS.durationMin.min}–${LIMITS.durationMin.max} minutes.`;
  } else {
    durationMin = wholeNumber(durationRaw, LIMITS.durationMin);
    if (durationMin === null) errors.duration_min = `Use ${LIMITS.durationMin.min}–${LIMITS.durationMin.max} minutes.`;
  }

  const capacityRaw = field(body, 'capacity');
  const capacity = wholeNumber(capacityRaw, LIMITS.capacity);
  if (capacity === null) {
    errors.capacity = `Use ${LIMITS.capacity.min}–${LIMITS.capacity.max} spots. 1 means one-on-one.`;
  }

  const priceRaw = field(body, 'price_dollars');
  const priceCents = dollarsToCents(priceRaw, LIMITS.priceCents);
  if (priceCents === null) {
    errors.price_dollars = `Enter a price from ${formatCoachDollars(LIMITS.priceCents.min)} to ${formatCoachDollars(LIMITS.priceCents.max)} per person.`;
  }

  const backupPayRaw = field(body, 'backup_pay_dollars');
  const backupPayCents = backupPayRaw ? dollarsToCents(backupPayRaw, LIMITS.backupPayCents) : null;
  if (backupPayRaw && backupPayCents === null) {
    errors.backup_pay_dollars = `Enter an amount up to ${formatCoachDollars(LIMITS.backupPayCents.max)}.`;
  }

  const values: SessionTypeFormValues = {
    name,
    durationMin: durationMin ?? durationRaw,
    capacity: capacity ?? capacityRaw,
    priceDollars: priceRaw,
    backupPayDollars: backupPayRaw,
  };

  const fields =
    name && durationMin !== null && capacity !== null && priceCents !== null && Object.keys(errors).length === 0
      ? { name, durationMin, capacity, priceCents, backupPayCents }
      : null;

  return { fields, errors, values };
}

type SessionTypeRow = {
  id: number;
  name: string;
  duration_min: number;
  capacity: number;
  price_cents: number;
  backup_pay_cents: number | null;
};

type SessionTypesViewState = {
  createdId?: number;
  openCreate?: boolean;
  create?: { values: SessionTypeFormValues; errors: SessionTypeFieldErrors };
  openEditId?: number;
  edit?: { typeId: number; values: SessionTypeFormValues; errors: SessionTypeFieldErrors };
  deleteBlockedId?: number;
};

async function loadActiveSessionTypes(db: DbClient, coachId: number): Promise<SessionTypeRow[]> {
  const types = await db.query<SessionTypeRow>(
    'select id, name, duration_min, capacity, price_cents, backup_pay_cents from session_type where coach_id = $1 and active = true order by id',
    [coachId],
  );
  return types.rows;
}

async function loadWeeklySlotsByType(
  db: DbClient,
  typeIds: number[],
): Promise<Map<number, Array<{ weekday: number; time_local: string }>>> {
  const map = new Map<number, Array<{ weekday: number; time_local: string }>>();
  if (typeIds.length === 0) return map;
  const result = await db.query<{ session_type_id: number; weekday: number; time_local: string }>(
    `select session_type_id, weekday, time_local from weekly_slot
     where active = true and session_type_id = any($1::int[])
     order by session_type_id, weekday, time_local`,
    [typeIds],
  );
  for (const row of result.rows) {
    const list = map.get(row.session_type_id) ?? [];
    list.push({ weekday: row.weekday, time_local: row.time_local });
    map.set(row.session_type_id, list);
  }
  return map;
}

async function sessionTypeNameTaken(db: DbClient, coachId: number, name: string, exceptId?: number): Promise<boolean> {
  const result = await db.query<{ id: number }>(
    `select id from session_type
     where coach_id = $1 and active = true and lower(btrim(name)) = lower(btrim($2))
       and ($3::int is null or id <> $3)
     limit 1`,
    [coachId, name, exceptId ?? null],
  );
  return result.rows.length > 0;
}

async function sessionTypeHasFutureBookings(db: DbClient, coachId: number, typeId: number): Promise<boolean> {
  const result = await db.query<{ exists: boolean }>(
    `select exists(
       select 1 from session s
       join session_type st on st.id = s.session_type_id
       join booking b on b.session_id = s.id and ${takesSpotSql('b')}
       where st.id = $1 and st.coach_id = $2
         and s.status = 'scheduled' and s.starts_at_utc > now()
     ) as exists`,
    [typeId, coachId],
  );
  return result.rows[0]?.exists ?? false;
}

function fieldError(errors: SessionTypeFieldErrors | undefined, key: keyof SessionTypeFieldErrors): SafeHtml {
  const message = errors?.[key];
  return message ? html`<p class="error setup-field-error">${message}</p>` : raw('');
}

/** The future session of this type with the most spots taken, when that is
 * more than the new capacity. Sessions given their own capacity (a backup
 * coach joined) keep it and are not counted. */
async function sessionAboveCapacity(
  db: DbClient,
  coachId: number,
  typeId: number,
  capacity: number,
): Promise<{ starts_at_utc: string; tz: string; taken: number } | null> {
  const result = await db.query<{ starts_at_utc: string; tz: string; taken: number }>(
    `select s.starts_at_utc, s.tz, count(b.id)::int as taken
     from session s
     join session_type st on st.id = s.session_type_id
     join booking b on b.session_id = s.id and ${takesSpotSql('b')}
     where st.id = $1 and st.coach_id = $2 and s.status = 'scheduled' and s.starts_at_utc > now()
       and s.capacity_override is null
     group by s.id
     having count(b.id) > $3
     order by count(b.id) desc, s.starts_at_utc
     limit 1`,
    [typeId, coachId, capacity],
  );
  return result.rows[0] ?? null;
}

function renderSessionTypeForm(
  action: string,
  submitLabel: string,
  opts: {
    idPrefix: string;
    mode: 'create' | 'edit';
    typeId?: number;
    weeklySlots?: Array<{ weekday: number; time_local: string }>;
    values?: SessionTypeFormValues & { priceCents?: number; backupPayCents?: number | null };
    errors?: SessionTypeFieldErrors;
    cancelHref: string;
  },
) {
  const { idPrefix, mode, typeId, weeklySlots, values, errors, cancelHref } = opts;
  const priceDollars =
    values?.priceDollars ??
    (values?.priceCents != null ? values.priceCents / 100 : undefined);
  const backupPayDollars =
    values?.backupPayDollars ??
    (values?.backupPayCents != null && values.backupPayCents != null ? values.backupPayCents / 100 : undefined);
  const durationDefault = mode === 'create' && values?.durationMin === undefined ? 60 : values?.durationMin;
  const formExtras =
    mode === 'create'
      ? raw(' onsubmit="const b=this.querySelector(\'button[type=submit]\');if(b){b.disabled=true;b.textContent=\'Saving…\';}"')
      : raw('');

  const nameFields = html`
    <label for="${idPrefix}name">Session name</label>
    <input id="${idPrefix}name" name="name" required placeholder="e.g. Group training" value="${values?.name ?? ''}" />
    ${fieldError(errors, 'name')}`;

  const durationField = html`
    <div class="type-form-field">
      <label for="${idPrefix}duration_min">Duration (minutes)</label>
      <input id="${idPrefix}duration_min" name="duration_min" type="number" inputmode="numeric" min="${LIMITS.durationMin.min}" max="${LIMITS.durationMin.max}" value="${durationDefault ?? ''}" />
      ${fieldError(errors, 'duration_min')}
    </div>`;

  const capacityField = html`
    <div class="type-form-field">
      <label for="${idPrefix}capacity">Spots</label>
      <input id="${idPrefix}capacity" name="capacity" type="number" inputmode="numeric" min="${LIMITS.capacity.min}" max="${LIMITS.capacity.max}" required placeholder="e.g. 5" value="${values?.capacity ?? ''}" />
      <p class="muted type-spots-hint">1 means one-on-one.</p>
      ${fieldError(errors, 'capacity')}
    </div>`;

  const priceField = html`
    <div class="type-form-field">
      <label for="${idPrefix}price_dollars">Price per person (dollars)</label>
      <input id="${idPrefix}price_dollars" name="price_dollars" type="number" inputmode="decimal" min="${(LIMITS.priceCents.min / 100).toFixed(2)}" max="${LIMITS.priceCents.max / 100}" step="0.01" required value="${priceDollars ?? ''}" />
      ${fieldError(errors, 'price_dollars')}
    </div>`;

  const coreFields =
    mode === 'edit'
      ? html`${nameFields}
          <div class="type-form-row">
            ${durationField}
            ${capacityField}
            ${priceField}
          </div>`
      : html`${nameFields}
          <label for="${idPrefix}duration_min">Duration (minutes)</label>
          <input id="${idPrefix}duration_min" name="duration_min" type="number" inputmode="numeric" min="${LIMITS.durationMin.min}" max="${LIMITS.durationMin.max}" value="${durationDefault ?? ''}" />
          ${fieldError(errors, 'duration_min')}
          <label for="${idPrefix}capacity">Spots</label>
          <input id="${idPrefix}capacity" name="capacity" type="number" inputmode="numeric" min="${LIMITS.capacity.min}" max="${LIMITS.capacity.max}" required placeholder="e.g. 5" value="${values?.capacity ?? ''}" />
          <p class="muted">1 means one-on-one.</p>
          ${fieldError(errors, 'capacity')}
          <label for="${idPrefix}price_dollars">Price per person (dollars)</label>
          <input id="${idPrefix}price_dollars" name="price_dollars" type="number" inputmode="decimal" min="${(LIMITS.priceCents.min / 100).toFixed(2)}" max="${LIMITS.priceCents.max / 100}" step="0.01" required value="${priceDollars ?? ''}" />
          ${fieldError(errors, 'price_dollars')}`;

  const weeklyPanel =
    mode === 'edit' && typeId != null ? renderTypeWeeklyPanel(typeId, weeklySlots ?? []) : raw('');

  const formActions =
    mode === 'edit' && typeId != null
      ? html`<div class="btn-row type-form-footer">
          <button type="submit">${submitLabel}</button>
          <a class="action ghost" href="${cancelHref}">Cancel</a>
          <a class="text-link text-link--hover" href="/app/session-types/${typeId}/edit#locations">Saved locations</a>
        </div>`
      : html`<div class="btn-row">
          <button type="submit">${submitLabel}</button>
          <a class="action ghost" href="${cancelHref}">Cancel</a>
        </div>`;

  return html`<form method="post" action="${action}"${formExtras}>
    ${coreFields}
    ${weeklyPanel}
    <details class="type-optional">
      <summary>Backup coach pay (optional)</summary>
      <p class="muted">If a session fills and you open a second group, this is what you pay a roster backup coach to run it.</p>
      <label for="${idPrefix}backup_pay_dollars">Amount (dollars)</label>
      <input id="${idPrefix}backup_pay_dollars" name="backup_pay_dollars" type="number" inputmode="decimal" min="0" max="${LIMITS.backupPayCents.max / 100}" step="0.01" value="${backupPayDollars ?? ''}" />
      ${fieldError(errors, 'backup_pay_dollars')}
    </details>
    ${errors?._form ? html`<p class="error">${errors._form}</p>` : raw('')}
    ${formActions}
  </form>`;
}

async function renderSessionTypesPage(
  db: DbClient,
  coachId: number,
  coach: CoachRow,
  state: SessionTypesViewState = {},
): Promise<string> {
  const types = await loadActiveSessionTypes(db, coachId);
  const slotsByType = await loadWeeklySlotsByType(
    db,
    types.map((t) => t.id),
  );
  const created = state.createdId ? types.find((t) => t.id === state.createdId) : undefined;
  const createdBanner =
    created
      ? html`<div class="card">
          <p><strong>${created.name} added.</strong> Add weekly times so it shows on your schedule.</p>
          <a class="action" href="/app/session-types/${created.id}/generate-week">Add weekly times</a>
        </div>`
      : raw('');

  const typeCards = types.map((t) => {
    const slots = slotsByType.get(t.id) ?? [];
    const editing = state.openEditId === t.id && state.edit?.typeId === t.id;
    const editValues =
      editing && state.edit
        ? {
            ...state.edit.values,
            priceCents: undefined,
          }
        : {
            name: t.name,
            durationMin: t.duration_min,
            capacity: t.capacity,
            priceCents: t.price_cents,
            backupPayCents: t.backup_pay_cents,
          };
    const editErrors = editing && state.edit ? state.edit.errors : undefined;
    const displayName = editing && state.edit?.values.name ? String(state.edit.values.name) : t.name;
    return html`<div class="card">
      <div class="type-summary">
        <strong>${t.name}</strong>
        <div class="meta"><span>${formatTypeLengthLine(t.duration_min, t.capacity)}</span></div>
        <div class="meta"><span>${formatTypePriceLine(t.price_cents, t.capacity)}</span></div>
        ${renderTypeWeeklyChips(slots)}
        ${t.backup_pay_cents ? html`<div class="meta"><span>Backup coach pays ${formatCoachDollars(t.backup_pay_cents)}</span></div>` : raw('')}
      </div>
      ${state.deleteBlockedId === t.id
        ? html`<p class="error">This type still has upcoming sessions with bookings. Cancel those sessions first, then remove the type.</p>`
        : raw('')}
      <div class="btn-row type-card-actions">
        <details class="type-edit"${editing ? raw(' open') : raw('')}>
          <summary class="action ghost">Edit details</summary>
          <h2 class="type-edit-heading">Edit ${displayName}</h2>
          ${renderSessionTypeForm(`/app/session-types/${t.id}/edit`, 'Save changes', {
            idPrefix: `edit-${t.id}-`,
            mode: 'edit',
            typeId: t.id,
            weeklySlots: slots,
            values: editValues,
            errors: editErrors,
            cancelHref: '/app/session-types',
          })}
        </details>
        <a class="action ghost type-weekly-standalone" href="/app/session-types/${t.id}/generate-week">Set weekly times</a>
      </div>
      <div class="type-card-footer">
        <details class="type-delete">
          <summary class="type-delete-trigger">Delete</summary>
          <div class="type-delete-confirm">
            <p class="muted">Delete ${t.name}? Its weekly times and upcoming sessions without bookings will be removed. Sessions that already have bookings are not deleted.</p>
            <div class="btn-row">
              <form method="post" action="/app/session-types/${t.id}/delete">
                <button type="submit" class="danger">Delete</button>
              </form>
              <a class="action ghost" href="/app/session-types">Keep it</a>
            </div>
          </div>
        </details>
      </div>
    </div>`;
  });

  const createOpen = state.openCreate ?? false;
  const createValues = state.create?.values ?? { durationMin: 60 };
  const createErrors = state.create?.errors;

  return page(
    'Session types',
    html`${coachAppHeader(coach, 'types')}
      <h1>Session types</h1>
      ${createdBanner}
      ${typeCards}
      <details class="type-create"${createOpen ? raw(' open') : raw('')}>
        <summary>+ New session type</summary>
        ${renderSessionTypeForm('/app/session-types', 'Create session type', {
          idPrefix: 'create-',
          mode: 'create',
          values: createValues,
          errors: createErrors,
          cancelHref: '/app/session-types',
        })}
      </details>`,
  );
}

async function sendSessionTypesPage(
  res: Response,
  coachId: number,
  status: number,
  state: SessionTypesViewState = {},
): Promise<void> {
  const db = getDb();
  const coach = res.locals.coach as CoachRow;
  res.status(status).send(await renderSessionTypesPage(db, coachId, coach, state));
}

coachRouter.get('/app/session-types', requireAuth, async (_req, res) => {
  const coachId = res.locals.coachId as number;
  const createdRaw = typeof _req.query.created === 'string' ? rowId(_req.query.created) : null;
  await sendSessionTypesPage(res, coachId, 200, createdRaw ? { createdId: createdRaw } : {});
});

coachRouter.post('/app/session-types', requireAuth, async (req, res) => {
  const coachId = res.locals.coachId as number;
  const body = req.body as Record<string, unknown>;
  const read = readSessionTypeBody(body, { defaultDurationMin: 60 });
  if (!read.fields) {
    await sendSessionTypesPage(res, coachId, 422, {
      openCreate: true,
      create: { values: read.values, errors: read.errors },
    });
    return;
  }
  const db = getDb();
  if (await sessionTypeNameTaken(db, coachId, read.fields.name)) {
    await sendSessionTypesPage(res, coachId, 422, {
      openCreate: true,
      create: {
        values: read.values,
        errors: { name: 'You already have a session type with this name.' },
      },
    });
    return;
  }
  let inserted: { id: number };
  try {
    const row = await db.query<{ id: number }>(
      `insert into session_type (coach_id, name, duration_min, capacity, price_cents, backup_pay_cents, active)
       values ($1, $2, $3, $4, $5, $6, true)
       returning id`,
      [
        coachId,
        read.fields.name,
        read.fields.durationMin,
        read.fields.capacity,
        read.fields.priceCents,
        read.fields.backupPayCents || null,
      ],
    );
    inserted = row.rows[0];
  } catch (err) {
    if (uniqueViolation(err) === SESSION_TYPE_NAME_UNIQUE) {
      await sendSessionTypesPage(res, coachId, 422, {
        openCreate: true,
        create: {
          values: read.values,
          errors: { name: 'You already have a session type with this name.' },
        },
      });
      return;
    }
    throw err;
  }
  res.redirect(303, `/app/session-types?created=${inserted.id}`);
});

coachRouter.get('/app/session-types/:id/edit', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const typeId = Number(req.params.id);
  const typeRows = await db.query<SessionTypeRow>(
    'select id, name, duration_min, capacity, price_cents, backup_pay_cents from session_type where id = $1 and coach_id = $2 and active = true',
    [typeId, coachId],
  );
  if (typeRows.rows.length === 0) {
    res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
    return;
  }
  const t = typeRows.rows[0];
  res.status(200).send(
    page(
      'Locations',
      html`${coachAppHeader(res.locals.coach as CoachRow, 'types')}
        <a class="screen-back" href="/app/session-types">‹ Session types</a>
        <h1>${t.name}</h1>
        <p class="muted">${formatTypeMeta(t.duration_min, t.capacity, t.price_cents)}</p>
        ${await typeLocationsSection(db, typeId, req.query)}`,
    ),
  );
});

coachRouter.post('/app/session-types/:id/edit', requireAuth, async (req, res) => {
  const coachId = res.locals.coachId as number;
  const typeId = Number(req.params.id);
  const body = req.body as Record<string, unknown>;
  const read = readSessionTypeBody(body);
  if (!read.fields) {
    await sendSessionTypesPage(res, coachId, 422, {
      openEditId: typeId,
      edit: { typeId, values: read.values, errors: read.errors },
    });
    return;
  }
  const db = getDb();
  if (await sessionTypeNameTaken(db, coachId, read.fields.name, typeId)) {
    await sendSessionTypesPage(res, coachId, 422, {
      openEditId: typeId,
      edit: {
        typeId,
        values: read.values,
        errors: { name: 'You already have a session type with this name.' },
      },
    });
    return;
  }
  const crowded = await sessionAboveCapacity(db, coachId, typeId, read.fields.capacity);
  if (crowded) {
    await sendSessionTypesPage(res, coachId, 422, {
      openEditId: typeId,
      edit: {
        typeId,
        values: read.values,
        errors: {
          capacity: `${formatLocal(crowded.starts_at_utc, crowded.tz)} already has ${crowded.taken} booked. Set spots to at least ${crowded.taken}, or cancel that session first.`,
        },
      },
    });
    return;
  }
  try {
    const updated = await db.query<{ id: number }>(
      `update session_type
       set name = $1, duration_min = $2, capacity = $3, price_cents = $4, backup_pay_cents = $5
       where id = $6 and coach_id = $7 and active = true
       returning id`,
      [
        read.fields.name,
        read.fields.durationMin,
        read.fields.capacity,
        read.fields.priceCents,
        read.fields.backupPayCents || null,
        typeId,
        coachId,
      ],
    );
    if (updated.rows.length === 0) {
      res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
      return;
    }
  } catch (err) {
    if (uniqueViolation(err) === SESSION_TYPE_NAME_UNIQUE) {
      await sendSessionTypesPage(res, coachId, 422, {
        openEditId: typeId,
        edit: {
          typeId,
          values: read.values,
          errors: { name: 'You already have a session type with this name.' },
        },
      });
      return;
    }
    throw err;
  }
  res.redirect(303, '/app/session-types');
});

coachRouter.post('/app/session-types/:id/delete', requireAuth, async (req, res) => {
  const coachId = res.locals.coachId as number;
  const typeId = Number(req.params.id);
  const db = getDb();
  const owned = await db.query<{ id: number }>(
    'select id from session_type where id = $1 and coach_id = $2 and active = true',
    [typeId, coachId],
  );
  if (owned.rows.length === 0) {
    res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
    return;
  }
  if (await sessionTypeHasFutureBookings(db, coachId, typeId)) {
    await sendSessionTypesPage(res, coachId, 422, { deleteBlockedId: typeId });
    return;
  }
  await clearTypeSchedule(db, typeId, new Date());
  await db.query('update session_type set active = false where id = $1 and coach_id = $2', [typeId, coachId]);
  res.redirect(303, '/app/session-types');
});

coachRouter.get('/app/session-types/:id/generate-week', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const typeId = Number(req.params.id);
  const typeRows = await db.query<{
    id: number;
    name: string;
    duration_min: number;
    capacity: number;
    price_cents: number;
  }>(
    'select id, name, duration_min, capacity, price_cents from session_type where id = $1 and coach_id = $2',
    [typeId, coachId],
  );
  if (typeRows.rows.length === 0) {
    res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
    return;
  }
  const kept = typeof req.query.kept === 'string' ? Number(req.query.kept) : 0;
  const addedLabels =
    typeof req.query.labels === 'string'
      ? req.query.labels
          .split(';')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  const removedId = typeof req.query.removed === 'string' ? Number(req.query.removed) : NaN;
  const removed = Number.isInteger(removedId)
    ? await db.query<{ weekday: number; time_local: string }>(
        'select weekday, time_local from weekly_slot where id = $1 and session_type_id = $2 and active = false',
        [removedId, typeId],
      )
    : null;
  const coach = res.locals.coach as CoachRow;
  res.status(200).send(
    renderWeeklyTimes(
      coach,
      typeRows.rows[0],
      await listWeeklySlots(db, typeId),
      kept,
      addedLabels,
      undefined,
      await weeklyPlaceFields(db, typeId),
      removed?.rows[0] ? slotLabel(removed.rows[0]) : undefined,
    ),
  );
});

/** How many weekly times the form would add, and what the button says. Plain
 * browser JavaScript, kept apart from the DOM so a test can run it. A day is
 * { ticked, saved: ['1800'], times: ['18:00', '19:30'] }: a saved day has no
 * box to tick, and a time it already has is not new (the server refuses it).
 * Saved times come without the colon so the page shows no 24-hour clock. */
export const WEEKLY_TIMES_COUNT_JS = `function newTimesOn(d){
if(!d||!(d.ticked||d.saved.length))return 0;
var have={},n=0;
for(var s=0;s<d.saved.length;s+=1)have[d.saved[s].replace(':','')]=1;
for(var j=0;j<d.times.length;j+=1){
var t=(d.times[j]||'').replace(':','');
if(!t||have[t])continue;
have[t]=1;n+=1;
}
return n;
}
function countNewTimes(days){
var n=0;
for(var i=0;i<days.length;i+=1)n+=newTimesOn(days[i]);
return n;
}
function addButtonLabel(n){
return n<1?'Choose a day and time':n===1?'Add 1 time':'Add '+n+' times';
}`;

const WEEKLY_TIMES_FORM_SCRIPT = raw(`<script>(function(){
${WEEKLY_TIMES_COUNT_JS}
function formatClock(v){
if(!v)return '';
var p=v.split(':'),h=+p[0],m=+p[1]||0;
return (h%12||12)+':'+String(m).padStart(2,'0')+(h>=12?'pm':'am');
}
var form=document.getElementById('weekly-times-form');
if(!form)return;
var btn=form.querySelector('button[type=submit]');
var emptyNote=form.querySelector('#weekly-no-days');
function dayFlag(i){
var id='weekday-day-flag-'+i;
var el=form.querySelector('#'+id);
if(!el){
el=document.createElement('input');
el.type='hidden';
el.className='weekday-day-flag';
el.id=id;
el.value='1';
form.appendChild(el);
}
return el;
}
function dayCheck(i){return form.querySelector('input.weekday-day-check[data-day="'+i+'"]');}
function pickBtn(i){return form.querySelector('button.weekday-pick[data-day="'+i+'"]');}
function panel(i){return form.querySelector('.weekday-day-panel[data-day="'+i+'"]');}
function timesBox(i){return form.querySelector('.weekday-times[data-day="'+i+'"]');}
function readDay(i){
var box=timesBox(i);
if(!box)return null;
var day=form.querySelector('input[type=checkbox][name="day_'+i+'"]');
var saved=(box.getAttribute('data-saved-times')||'').split(' ').filter(Boolean);
var times=[];
box.querySelectorAll('input[type="time"]').forEach(function(t){times.push(t.value);});
return {ticked:!!(day&&day.checked),saved:saved,times:times};
}
function draftWrap(input){
var w=input.closest('.weekday-draft-wrap');
if(w)return w;
w=document.createElement('div');
w.className='weekday-draft-wrap weekly-chip weekday-draft-chip';
var span=document.createElement('span');
span.className='weekday-draft-label';
var rm=document.createElement('button');
rm.type='button';
rm.className='weekday-draft-remove';
rm.setAttribute('aria-label','Remove time');
rm.textContent='×';
rm.addEventListener('click',function(){
var day=+w.closest('.weekday-times').getAttribute('data-day');
w.remove();
maybeUnpick(day);
sync();
});
w.appendChild(span);
w.appendChild(input);
w.appendChild(rm);
return w;
}
function paintDraft(input){
var w=draftWrap(input);
var label=w.querySelector('.weekday-draft-label');
if(input.value){
label.textContent=formatClock(input.value);
w.classList.add('weekday-draft-chip--set');
}else{
label.textContent='';
w.classList.remove('weekday-draft-chip--set');
}
}
function maybeUnpick(i){
var box=timesBox(i);
if(!box)return;
var saved=(box.getAttribute('data-saved-times')||'').split(' ').filter(Boolean).length;
var drafts=box.querySelectorAll('input[type="time"]').length;
if(saved||drafts)return;
setPicked(i,false);
}
function setPicked(i,on){
var b=pickBtn(i),p=panel(i),cb=dayCheck(i);
if(!b||!p)return;
b.setAttribute('aria-pressed',on?'true':'false');
b.classList.toggle('weekday-pick--on',on);
p.hidden=!on;
if(cb){
if(on){cb.checked=true;cb.setAttribute('name','day_'+i);}
else{cb.checked=false;cb.removeAttribute('name');}
}
if(on&&!timesBox(i).querySelector('input[type="time"]'))addDraft(i);
updateEmpty();
}
function updateEmpty(){
if(!emptyNote)return;
var any=false;
for(var i=0;i<7;i+=1){
if(pickBtn(i)&&pickBtn(i).getAttribute('aria-pressed')==='true'){any=true;break;}
}
emptyNote.hidden=any;
}
function timeFieldName(i){
var box=timesBox(i);
if(!box||!box.querySelector('input[name="time_'+i+'"]'))return 'time_'+i;
var max=0;
box.querySelectorAll('input[type="time"]').forEach(function(t){
var m=new RegExp('^time_'+i+'_(\\\\d+)$').exec(t.name);
if(m)max=Math.max(max,+m[1]);
});
return 'time_'+i+'_'+(max+1);
}
function addDraft(i,extra){
var box=timesBox(i);
if(!box)return null;
var label=box.getAttribute('data-label')||'';
var input=document.createElement('input');
input.type='time';
input.className='weekday-time-input';
input.setAttribute('list','weekly-start-times');
input.name=extra?timeFieldName(i):'time_'+i;
input.setAttribute('aria-label',extra?label+' another start time':label+' start time');
var wrap=draftWrap(input);
var chips=box.querySelector('.weekday-times-chips');
chips.appendChild(wrap);
input.addEventListener('input',function(){paintDraft(input);sync();});
input.addEventListener('change',function(){paintDraft(input);sync();});
paintDraft(input);
return input;
}
function sync(){
var n=0;
for(var i=0;i<7;i+=1){
var d=readDay(i);
var own=newTimesOn(d);
n+=own;
if(d&&d.saved.length){
if(own>0)dayFlag(i).name='day_'+i;
else dayFlag(i).removeAttribute('name');
}
}
if(btn){
btn.disabled=n<1;
btn.textContent=addButtonLabel(n);
}
}
form.querySelectorAll('button.weekday-pick').forEach(function(b){
b.addEventListener('click',function(){
var i=+b.getAttribute('data-day');
var on=b.getAttribute('aria-pressed')!=='true';
if(on)setPicked(i,true);
else{
var box=timesBox(i);
var saved=(box.getAttribute('data-saved-times')||'').split(' ').filter(Boolean).length;
if(saved)return;
box.querySelectorAll('.weekday-draft-wrap').forEach(function(w){w.remove();});
setPicked(i,false);
}
sync();
});
});
form.querySelectorAll('.weekday-times').forEach(function(box){
var day=box.getAttribute('data-day'),n=0;
box.querySelectorAll('input[type="time"]').forEach(function(t){paintDraft(t);});
var add=box.querySelector('.weekday-add-time');
if(!add)return;
add.addEventListener('click',function(){
n+=1;
var input=addDraft(+day,true);
if(input)input.focus();
sync();
});
});
form.addEventListener('change',sync);
form.addEventListener('input',sync);
form.addEventListener('click',sync);
updateEmpty();
sync();
})();</script>`);

function weeklyAddedNote(labels: string[]): SafeHtml {
  if (labels.length === 0) return raw('');
  const count = labels.length === 1 ? '1 weekly time' : `${labels.length} weekly times`;
  return html`<div class="card weekly-added-note">
    <p><strong>Added ${count}.</strong> ${labels.join(', ')}.</p>
    <p><a href="/app/schedule">See your schedule</a> · <a href="#weekly-times-form">Add more times</a></p>
  </div>`;
}

function renderWeeklyTimes(
  coach: CoachRow,
  type: { id: number; name: string; duration_min: number; capacity: number; price_cents: number },
  slots: Array<{ id: number; weekday: number; time_local: string; location_text: string | null }>,
  kept: number,
  addedLabels: string[] = [],
  error?: string,
  where: SafeHtml = raw(''),
  removedLabel?: string,
) {
  const slotsByWeekday = new Map<number, typeof slots>();
  for (const slot of slots) {
    const onDay = slotsByWeekday.get(slot.weekday) ?? [];
    onDay.push(slot);
    slotsByWeekday.set(slot.weekday, onDay);
  }
  return page(
    'Weekly times',
    html`${coachAppHeader(coach, 'types')}
      <a class="screen-back" href="/app/session-types">‹ Session types</a>
      <h1>Weekly times</h1>
      <p class="weekly-type-name"><strong>${type.name}</strong></p>
      <p class="muted">${formatTypeMeta(type.duration_min, type.capacity, type.price_cents)}</p>
      <p class="muted weekly-policy-note">Sessions are created 8 weeks ahead and kept up to date. Existing bookings are never changed.</p>
      ${weeklyAddedNote(addedLabels)}
      ${removedLabel
        ? html`<div class="card weekly-added-note" role="status"><p><strong>${removedLabel} has been removed.</strong></p></div>`
        : raw('')}
      ${kept > 0
        ? html`<p class="muted">${kept} upcoming ${kept === 1 ? 'session has' : 'sessions have'} bookings and stayed. Cancel ${kept === 1 ? 'it' : 'them'} from the schedule if you need to.</p>`
        : raw('')}
      <form id="weekly-times-form" method="post" action="/app/session-types/${type.id}/generate-week">
        <p class="muted">Tap each day you run it, then pick its start time.</p>
        <div class="weekday-picker" role="group" aria-label="Days of the week">
          ${WEEKDAY_LABELS.map((label, i) => {
            const hasSaved = (slotsByWeekday.get(i) ?? []).length > 0;
            return html`<button
                type="button"
                class="weekday-pick${hasSaved ? ' weekday-pick--on' : ''}"
                data-day="${i}"
                aria-pressed="${hasSaved ? 'true' : 'false'}"
              >
                ${label}
              </button>`;
          })}
        </div>
        <p id="weekly-no-days" class="muted weekly-no-days"${slots.length > 0 ? raw(' hidden') : raw('')}>No days picked yet.</p>
        ${WEEKDAY_LABELS.map((label, i) => {
          const existing = slotsByWeekday.get(i) ?? [];
          const hasSaved = existing.length > 0;
          return html`<div class="weekday-day-panel" data-day="${i}"${hasSaved ? raw('') : raw(' hidden')}>
              <span class="weekday-day-label">${label}</span>
              <div
                class="weekday-times"
                data-day="${i}"
                data-label="${label}"
                ${hasSaved
                  ? html`data-has-saved="1" data-saved-times="${existing.map((s) => s.time_local.slice(0, 5).replace(':', '')).join(' ')}"`
                  : raw('')}
              >
                <div class="weekday-times-chips">
                  ${existing.map(
                    (slot) => html`<span class="weekly-chip weekday-saved-chip">
                      <span>${formatClock(slot.time_local)}${slot.location_text ? ` · ${slot.location_text}` : ''}</span>
                      <a class="weekday-saved-remove" href="/app/session-types/${type.id}/slots/${slot.id}/remove" aria-label="Remove ${slotLabel(slot)}">×</a>
                    </span>`,
                  )}
                </div>
                <button type="button" class="action weekday-add-time">+ Add time</button>
              </div>
              <input type="checkbox" class="weekday-day-check" data-day="${i}" value="1" hidden />
            </div>`;
        })}
        ${START_TIME_SUGGESTIONS}
        ${where}
        <button type="submit" disabled>Choose a day and time</button>
      </form>
      ${error ? html`<p class="error">${error}</p>` : raw('')}
      ${WEEKLY_TIMES_FORM_SCRIPT}`,
  );
}

function slotLabel(slot: { weekday: number; time_local: string }): string {
  return `${WEEKDAY_LABELS[slot.weekday]} ${formatClock(slot.time_local)}`;
}

// Quarter-hour suggestions for the time inputs; the input still takes any minute.
const START_TIME_SUGGESTIONS = html`<datalist id="weekly-start-times">
  ${Array.from({ length: (23 - 5) * 4 }, (_, n) => {
    const value = `${String(5 + Math.floor(n / 4)).padStart(2, '0')}:${String((n % 4) * 15).padStart(2, '0')}`;
    return html`<option value="${value}">${formatClock(value)}</option>`;
  })}
</datalist>`;

/** A ticked day's times: time_N, then any extra time_N_M the page added. */
function dayTimes(body: Record<string, unknown>, weekday: number): string[] {
  const extra = Object.keys(body)
    .map((key) => new RegExp(`^time_${weekday}_(\\d{1,3})$`).exec(key))
    .filter((m): m is RegExpExecArray => m !== null)
    .sort((a, b) => Number(a[1]) - Number(b[1]))
    .map((m) => field(body, m[0]));
  return [field(body, `time_${weekday}`), ...extra].filter((t) => t !== '');
}

coachRouter.post('/app/session-types/:id/generate-week', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const typeId = Number(req.params.id);

  const typeRows = await db.query<{
    id: number;
    name: string;
    duration_min: number;
    capacity: number;
    price_cents: number;
  }>(
    'select id, name, duration_min, capacity, price_cents from session_type where id = $1 and coach_id = $2',
    [typeId, coachId],
  );
  if (typeRows.rows.length === 0) {
    res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
    return;
  }
  const coachRows = await db.query<{ tz: string }>('select tz from coach where id = $1', [coachId]);
  const tz = coachRows.rows[0]?.tz ?? DEFAULT_TZ;

  const body = req.body as Record<string, unknown>;
  const place = await placeFromForm(db, typeId, body);
  const locationText = place.ok ? place.text : null;
  const current = await listWeeklySlots(db, typeId);
  const where = await weeklyPlaceFields(db, typeId);
  const coach = res.locals.coach as CoachRow;
  const refuse = (message: string) =>
    res.status(422).send(renderWeeklyTimes(coach, typeRows.rows[0], current, 0, [], message, where));
  if (!place.ok) {
    refuse(place.error);
    return;
  }
  const slots: WeeklySlot[] = [];
  for (let i = 0; i < 7; i += 1) {
    if (field(body, `day_${i}`) !== '1') continue;
    for (const raw of dayTimes(body, i)) {
      const timeLocal = clockTime(raw);
      if (!timeLocal) {
        refuse(`${WEEKDAY_LABELS[i]}: use a time from 00:00 to 23:59.`);
        return;
      }
      if (!slots.some((s) => s.weekday === i && s.timeLocal === timeLocal)) {
        slots.push({ weekday: i, timeLocal, locationText, locationId: place.locationId });
      }
    }
  }

  if (slots.length === 0) {
    refuse('Pick at least one day and time.');
    return;
  }

  // A weekday and time the type already has stays as it is, so a new place
  // for it would not be saved: say so instead of adding the rest.
  const elsewhere = slots.flatMap((slot) => {
    const have = current.find((c) => c.weekday === slot.weekday && c.time_local === slot.timeLocal);
    return have && locationText && (have.location_text ?? '') !== locationText ? [have] : [];
  });
  if (elsewhere.length > 0) {
    const which = elsewhere
      .map((c) => `${WEEKDAY_LABELS[c.weekday]} ${formatClock(c.time_local)}${c.location_text ? ` (at ${c.location_text})` : ''}`)
      .join(', ');
    const are = elsewhere.length === 1 ? 'is already a weekly time and keeps its place' : 'are already weekly times and keep their places';
    refuse(`${which} ${are}, so nothing was added.`);
    return;
  }
  const repeats = current.filter((c) => slots.some((s) => s.weekday === c.weekday && s.timeLocal === c.time_local));
  if (repeats.length > 0) {
    const which = repeats.map(slotLabel).join(', ');
    refuse(`${which} ${repeats.length === 1 ? 'is already a weekly time' : 'are already weekly times'}, so nothing was added.`);
    return;
  }

  await createWeeklySlots(db, typeId, tz, slots, new Date());
  if (coach) await notePublished(db, coach);
  const labels = slots.map((s) => slotLabel({ weekday: s.weekday, time_local: s.timeLocal }));
  const qs = new URLSearchParams({ added: String(slots.length), labels: labels.join('; ') });
  res.redirect(303, `/app/session-types/${typeId}/generate-week?${qs.toString()}`);
});

coachRouter.get('/app/session-types/:id/slots/:slotId/remove', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const typeId = Number(req.params.id);
  const slotId = Number(req.params.slotId);
  const found = await db.query<{ weekday: number; time_local: string; location_text: string | null; name: string }>(
    `select ws.weekday, ws.time_local, ws.location_text, st.name
     from weekly_slot ws
     join session_type st on st.id = ws.session_type_id
     where ws.id = $1 and ws.session_type_id = $2 and st.coach_id = $3 and ws.active = true`,
    [slotId, typeId, coachId],
  );
  if (found.rows.length === 0) {
    res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
    return;
  }
  const slot = found.rows[0];
  res.status(200).send(
    page(
      'Remove weekly time',
      html`${coachAppHeader(res.locals.coach as CoachRow, 'types')}
        <h1>Remove weekly time?</h1>
        <p>Stop running ${slot.name} on <strong>${slotLabel(slot)}${slot.location_text ? ` at ${slot.location_text}` : ''}</strong>?</p>
        <p class="muted">Upcoming sessions at this time with nobody booked are cancelled. Sessions that already have bookings stay on your schedule, and nobody is texted. Cancel those one at a time from the schedule if you need to.</p>
        <form method="post" action="/app/session-types/${typeId}/slots/${slotId}/remove">
          <div class="btn-row">
            <button type="submit">Remove weekly time</button>
            <a class="action ghost" href="/app/session-types/${typeId}/generate-week">Keep it</a>
          </div>
        </form>`,
    ),
  );
});

coachRouter.post('/app/session-types/:id/slots/:slotId/remove', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const typeId = Number(req.params.id);
  const slotId = Number(req.params.slotId);
  const kept = await deactivateSlot(db, coachId, slotId, new Date());
  if (kept === null) {
    res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
    return;
  }
  const qs = new URLSearchParams({ removed: String(slotId) });
  if (kept > 0) qs.set('kept', String(kept));
  res.redirect(303, `/app/session-types/${typeId}/generate-week?${qs.toString()}`);
});

// Saved locations: the list on the edit form above, the weekly times'
// "where", and one session's move on Session detail (routes/locations.ts).
mountLocationRoutes(coachRouter, requireAuth);

// ---- Screen 2: schedule ----

// Voice setup lives on the schedule screen (screen 2), not a thirteenth
// screen: a coach with nothing on the calendar sees "Tell me your week".

const SETUP_NOTICES: Record<string, string> = {
  read: "I couldn't read that. Fix or add detail in the box above and tap Set it up again, or set up with a form instead.",
  cap: "That's all the reading I can do today. Set up with a form instead for now.",
  stale: 'That setup already went live or was cleared.',
};

/** Says what the kept text is missing, so the coach adds that instead of
 * starting over. */
function setupReadNotice(text: string): string {
  const missing = text ? missingSetupDetails(text) : [];
  if (missing.length === 0) {
    return "I couldn't read that just now. Your words are kept in the box above: tap Set it up again, or set up with a form instead.";
  }
  const list = missing.length === 1 ? missing[0] : `${missing.slice(0, -1).join(', ')} and ${missing.at(-1)}`;
  return `I couldn't read that. I didn't find ${list}. Add ${missing.length === 1 ? 'it' : 'them'} in the box above and tap Set it up again, or set up with a form instead.`;
}

// Every time says am or pm: a bare hour is read as pm (src/domain/setup.ts).
const SETUP_EXAMPLE =
  'Math tutoring Mondays and Wednesdays at 4pm, 45 minutes, up to 4 clients, $25 each. Private lessons Saturday at 10am, $40.';

const SETUP_VOICE_SCRIPT = voiceInputScript({
  buttonId: 'setup-voice',
  textareaId: 'setup-text',
  statusId: 'setup-voice-status',
  listeningText: "Listening… tap the mic again when you're done",
});

const SETUP_DISCARD_CONFIRM =
  "return confirm('Start over clears this draft. Your published schedule stays. Continue?')";

function renderSetupScreen(
  coach: CoachRow,
  draft: SetupDraft | null,
  notice: string | null,
  hasSchedule: boolean,
  startText = '',
) {
  const questions = draft?.questions ?? [];
  const ready = draft !== null && questions.length === 0;
  const label = !draft ? 'Describe your week' : questions.length > 0 ? questions[0] : 'Change anything? Just say it.';
  const submit = !draft ? 'Set it up' : questions.length > 0 ? 'Answer' : 'Update';
  return page(
    'Edit schedule',
    html`${coachAppHeader(coach, 'schedule')}
      <h1>Edit schedule</h1>
      ${hasSchedule
        ? html`<p class="muted">Set it up adds to your current schedule. Tap Publish when the preview looks right.</p>`
        : raw('')}
      ${draft ? renderSetupPreview(draft.plan, coach, new Date(), draft.warnings) : raw('')}
      ${questions.length > 0
        ? html`<ul class="setup-questions">${questions.map((q) => html`<li>${q}</li>`)}</ul>`
        : raw('')}
      ${ready
        ? html`<form method="post" action="/app/setup/publish">
            <input type="hidden" name="id" value="${draft.id}" />
            <button type="submit">Publish</button>
          </form>`
        : raw('')}
      <form id="setup-form" method="post" action="/app/setup">
        <label for="setup-text">${label}</label>
        <div class="setup-week-field">
          <textarea id="setup-text" name="text" rows="6" required placeholder="${SETUP_EXAMPLE}">${startText}</textarea>
          <button type="button" id="setup-voice" class="setup-voice" aria-label="Talk instead of typing"><span class="setup-voice-glyph" aria-hidden="true">🎙</span></button>
        </div>
        <p id="setup-voice-status" class="voice-status" aria-live="polite"></p>
        ${notice ? html`<p class="error setup-field-error">${notice}</p>` : raw('')}
        <button type="submit"${ready ? raw(' class="ghost"') : raw('')}>${submit}</button>
      </form>
      ${draft
        ? html`<form method="post" action="/app/setup/discard"${hasSchedule ? raw(` onsubmit="${SETUP_DISCARD_CONFIRM}"`) : raw('')}>
            <input type="hidden" name="id" value="${draft.id}" />
            <button type="submit" class="ghost">Start over</button>
          </form>`
        : raw('')}
      <p class="muted">
        ${hasSchedule
          ? html`<a href="/app/schedule">Back to the schedule</a> · <a class="text-link" href="/app/session-types">Set up with a form instead</a>`
          : html`Rather use forms? <a class="text-link" href="/app/session-types">Set up with a form instead</a>.`}
      </p>
      ${SETUP_VOICE_SCRIPT}`,
  );
}

// Copies the page link and says "Copied" only once it is copied. Where the
// clipboard API is missing or refused, the older copy command is tried on
// the selected box; if that fails too, the link is left selected to copy.
const COPY_LINK_SCRIPT =
  "var b=this,i=document.getElementById('page-link');i.focus();i.select();" +
  "function done(){b.textContent='Copied'}" +
  "function old(){try{if(document.execCommand('copy'))done()}catch(e){}}" +
  "try{navigator.clipboard.writeText(i.value).then(done,old)}catch(e){old()}";

/** The words for each payments step, the same on Schedule and Money. */
const CONNECT_PAYMENTS = 'Connect payments';
const FINISH_CONNECTING_PAYMENTS = 'Finish connecting payments';
const TEST_ONLY_PAYMENTS = 'This payment account takes test payments only, so clients cannot book paid sessions yet.';
const PAYMENTS_SCREEN = '/app/payments';

/** Top-of-schedule notice when parents cannot pay yet. */
function renderPaymentsBanner(step: PaymentsStep) {
  if (step === 'test-only') {
    return html`<div class="payments-banner" role="status">
      <p><strong>Clients can't book yet</strong></p>
      <p class="muted">${TEST_ONLY_PAYMENTS}</p>
      <a class="action" href="${PAYMENTS_SCREEN}">See payments</a>
    </div>`;
  }
  return html`<div class="payments-banner" role="status">
    <p><strong>Clients can't book yet</strong></p>
    <p class="muted">Finish connecting payments to open your booking page.</p>
    <a class="action" href="${PAYMENTS_SCREEN}">${step === 'finish' ? FINISH_CONNECTING_PAYMENTS : CONNECT_PAYMENTS}</a>
  </div>`;
}

type PageLinkOpts = {
  main: 'share' | PaymentsStep | 'none';
  justPublished?: boolean;
  layout?: 'card' | 'compact';
  sharingOpen?: boolean;
  paymentsInCard?: boolean;
};

/** The coach's page link, always in view on Schedule and Money: one box to
 * select or copy, and a way to text it. On Schedule the main action is
 * sharing it, or, until payments work, the next payments step. Money has
 * its own. */
function renderPublicPageEditCard(coach: CoachRow, error?: string): SafeHtml {
  return html`<details class="public-page-edit" id="public-page"${error ? raw(' open') : raw('')}>
    <summary>Edit page description</summary>
    <p class="muted">Clients see this on ${coachPageUrl(coach.handle).replace(/^https?:\/\//, '')}.</p>
    <form method="post" action="/app/schedule/public-page">
      <label for="public_bio">What you teach and who it is for</label>
      <textarea id="public_bio" name="public_bio" maxlength="${PUBLIC_PAGE_LIMITS.bioChars}" rows="3">${coach.public_bio ?? ''}</textarea>
      <label for="sessions_place">Where sessions happen (online or a place)</label>
      <input id="sessions_place" name="sessions_place" maxlength="${PUBLIC_PAGE_LIMITS.placeChars}" value="${coach.sessions_place ?? ''}" />
      <button type="submit">Save</button>
    </form>
    ${error ? html`<p class="error">${error}</p>` : raw('')}
  </details>`;
}

function renderPageLinkCard(coach: CoachRow, opts: PageLinkOpts) {
  const sharingOpen = opts.sharingOpen ?? true;
  const link = coachPageUrl(coach.handle);
  const linkLabel = link.replace(/^https?:\/\//, '');
  const share = `sms:?&body=${encodeURIComponent(`Book with me: ${link}`)}`;
  const copyBtn = sharingOpen
    ? html`<button type="button" class="ghost" onclick="${COPY_LINK_SCRIPT}">Copy link</button>`
    : html`<button type="button" class="ghost" disabled>Copy link</button>`;
  const shareCtrl = sharingOpen
    ? html`<a class="action ghost" href="${share}">Share</a>`
    : html`<span class="action ghost" aria-disabled="true">Share</span>`;
  const shareNote = !sharingOpen
    ? html`<p class="muted page-link-share-note">${
        opts.main === 'test-only' ? TEST_ONLY_PAYMENTS : 'Available once payments are connected.'
      }</p>`
    : raw('');
  return html`<div class="card page-link">
    ${opts.justPublished ? html`<p><strong>You're live.</strong> Clients book at ${linkLabel}</p>` : raw('')}
    <h2 class="schedule-card-title">Your booking page</h2>
    <p class="page-link-url">${linkLabel}</p>
    <input id="page-link" class="page-link-copy-src" type="text" readonly value="${link}" tabindex="-1" aria-hidden="true" />
    <div class="btn-row">
      ${copyBtn}
      ${shareCtrl}
    </div>
    ${shareNote}
  </div>`;
}

type ScheduleSessionRow = {
  id: number;
  starts_at_utc: string;
  tz: string;
  name: string;
  capacity: number;
  price_cents: number;
  duration_min: number;
  booked: string;
  holding: string;
};

function renderScheduleSession(s: ScheduleSessionRow): SafeHtml {
  const booked = Number(s.booked);
  const holding = Number(s.holding);
  return html`<a class="card session-card" href="/app/sessions/${s.id}">
    <div class="session-card-row">
      <div class="session-card-main">
        <span class="session-when">${formatTimeRange(s.starts_at_utc, s.duration_min, s.tz)}</span>
        <strong>${s.name}</strong>
        <p class="session-price">${schedulePriceLabel(s.price_cents, s.capacity)}</p>
      </div>
      <div class="session-card-aside">
        <span class="spots-pill">${spotsBookedLabel(booked, s.capacity, holding)}</span>
        <span class="session-chevron" aria-hidden="true">›</span>
      </div>
    </div>
  </a>`;
}

function renderScheduleSessions(rows: ScheduleSessionRow[]): SafeHtml {
  if (rows.length === 0) {
    return html`<p class="muted">No sessions this week.</p>`;
  }
  const groups = new Map<string, ScheduleSessionRow[]>();
  for (const s of rows) {
    const key = formatDayHeading(s.starts_at_utc, s.tz);
    const list = groups.get(key) ?? [];
    list.push(s);
    groups.set(key, list);
  }
  return html`${[...groups.entries()].map(
    ([day, items]) => html`<h2 class="schedule-day-heading">${day}</h2>${items.map((s) => renderScheduleSession(s))}`,
  )}`;
}

function renderScheduleEditPanel(): SafeHtml {
  return html`<div class="schedule-edit-wrap">
    <details class="schedule-edit">
      <summary class="action ghost">Edit schedule</summary>
      <div class="schedule-edit-panel">
        <form method="post" action="/app/schedule/ask" onsubmit="this.querySelector('button[type=submit]').disabled=true;this.querySelector('button[type=submit]').textContent='Working…';">
          <label for="ask">Quick change</label>
          <input id="ask" name="text" type="text" placeholder="Cancel tomorrow, or add Saturday 9am" />
          <button type="submit">Send</button>
        </form>
        <p class="muted"><a href="/app/schedule?setup=1">Describe a whole new week</a></p>
      </div>
    </details>
  </div>`;
}

coachRouter.post('/app/schedule/public-page', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const coach = await findCoachById(db, coachId);
  if (!coach) {
    res.redirect(303, '/signin');
    return;
  }
  const bioRaw = typeof req.body.public_bio === 'string' ? req.body.public_bio.trim() : '';
  const placeRaw = typeof req.body.sessions_place === 'string' ? req.body.sessions_place.trim() : '';
  if (bioRaw.length > PUBLIC_PAGE_LIMITS.bioChars || placeRaw.length > PUBLIC_PAGE_LIMITS.placeChars) {
    res.status(422).send(
      page(
        'Schedule',
        html`${coachAppHeader(coach, 'schedule')}
          <h1>Coming up</h1>
          ${renderPublicPageEditCard(coach, 'Keep the description shorter.')}`,
      ),
    );
    return;
  }
  await updateCoachPublicPage(db, coachId, {
    publicBio: bioRaw === '' ? null : bioRaw,
    sessionsPlace: placeRaw === '' ? null : placeRaw,
  });
  res.redirect(303, '/app/schedule');
});

coachRouter.get('/app/schedule', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const coach = await findCoachById(db, coachId);
  if (!coach) {
    res.redirect(303, '/signin');
    return;
  }
  const hasSchedule = await coachHasSchedule(db, coachId);
  if (!hasSchedule || req.query.setup === '1') {
    const code = typeof req.query.e === 'string' ? req.query.e : '';
    let notice = Object.hasOwn(SETUP_NOTICES, code) ? SETUP_NOTICES[code] : null;
    const draft = await getOpenDraft(db, coachId, new Date());
    const startText = draft && !notice ? '' : readStartText(req.headers.cookie);
    if (code === 'read') notice = setupReadNotice(startText);
    res.status(200).send(renderSetupScreen(coach, draft, notice, hasSchedule, startText));
    return;
  }
  const sharingOpen = await paymentsOpen(db, coach);
  const paymentsStepNow = sharingOpen ? null : await paymentsStep(db, coach.id);
  const paymentsBanner = paymentsStepNow ? renderPaymentsBanner(paymentsStepNow) : raw('');
  const live = renderPageLinkCard(coach, {
    main: sharingOpen ? 'share' : paymentsStepNow!,
    justPublished: req.query.published === '1',
    sharingOpen,
  });
  const askCard = renderAskCard(await pendingAskForCoach(db, coachId));
  const cascadeCards = renderRunningCascades(await runningCascadesForCoach(db, coachId));
  const phoneState = typeof req.query.phone === 'string' ? req.query.phone : '';
  const phoneCard = !coach.phone
    ? raw('')
    : (await isOptedOut(db, coach.phone))
      ? renderTextsStoppedCard()
      : phoneState === 'done'
        ? html`<p class="muted">Texts about your sessions will go to ${readableMobile(coach.phone)}.</p>`
        : (await hasActiveConsent(db, coach.phone)) || coach.texts_consent_prompt_dismissed_at
          ? raw('')
          : renderTextsOnCard(phoneState);
  const now = new Date();
  const weekOffset = req.query.week === '1' ? 1 : 0;
  const weekLabel = weekOffset === 1 ? 'Next week' : 'This week';
  const { from: weekFrom, to: weekTo } = weekWindowUtc(now, coach.tz, weekOffset);
  const rangeFrom = weekFrom > now ? weekFrom : now;
  const sessions = await db.query<ScheduleSessionRow>(
    `select s.id, s.starts_at_utc, s.tz, st.name, coalesce(s.capacity_override, st.capacity) as capacity, st.price_cents,
            st.duration_min,
            (select count(*) from booking b where b.session_id = s.id and ${soldSql('b')})::text as booked,
            (select count(*) from booking b where b.session_id = s.id and ${liveHoldSql('b')})::text as holding
     from session s
     join session_type st on st.id = s.session_type_id
     where st.coach_id = $1 and s.status = 'scheduled' and s.starts_at_utc >= $2 and s.starts_at_utc < $3
     order by s.starts_at_utc`,
  [coachId, rangeFrom.toISOString(), weekTo.toISOString()],
  );

  // A reply shows once, on the page the coach's own change leads back to; a
  // question still waiting for Yes or No stays until it is answered.
  const assistant = await loadScheduleAssistant(db, coachId);
  const showReply = assistant.reply !== null && (assistant.livePendingId !== null || req.query.reply === '1');
  const calendar = await calendarBlock(db, coachId, req.query.calendar);

  res.status(200).send(
    page(
      'Schedule',
      html`<div class="screen-main">
          ${coachAppHeader(coach, 'schedule')}
          ${paymentsBanner}
          <h1>${weekLabel}</h1>
          ${req.query.published === '1' ? await ownPlacesNote(db, coachId) : raw('')}
          ${askCard}
          ${cascadeCards}
          ${req.query.linked === '1' ? html`<p class="muted">That contact was added to your account. You can sign in with either one.</p>` : raw('')}
          ${showReply && assistant.reply
            ? html`<div class="card ask-reply">
                ${assistant.livePendingId ? html`<p><strong>Proposed change</strong></p>` : raw('')}
                <p>${assistant.reply.body}</p>
                ${assistant.livePendingId
                  ? html`<p class="muted">Nothing changes until you choose.</p>
                      <form class="btn-row" method="post" action="/app/schedule/confirm">
                      <input type="hidden" name="id" value="${assistant.livePendingId}" />
                      <button type="submit" name="answer" value="yes">Yes</button>
                      <button type="submit" name="answer" value="no" class="ghost">No</button>
                    </form>`
                  : html`<p class="muted"><a href="/app/schedule">Dismiss</a></p>`}
              </div>`
            : raw('')}
          ${sessions.rows.length === 0 && !hasSchedule
            ? html`<p class="muted">No sessions yet. Add a session type and its weekly times.</p>
                <a class="action" href="/app/session-types">Session types</a>`
            : renderScheduleSessions(sessions.rows)}
          ${weekOffset === 0
            ? html`<p><a class="action ghost" href="/app/schedule?week=1">Show next week</a></p>`
            : html`<p><a class="action ghost" href="/app/schedule">Back to this week</a></p>`}
          ${live}
          ${calendar}
          ${renderPublicPageEditCard(coach)}
          ${phoneCard}
        </div>
        ${renderScheduleEditPanel()}`,
    ),
  );
});

// Screen 2's "Add to your calendar" block: its form, and the calendar file
// the link opens (src/routes/calendar.ts).
coachRouter.use(calendarRoutes(requireAuth));

// ---- Screen 2 actions: the overflow question and adding a mobile ----

/** The overflow question (SPEC.md §7.3), the same one the text asks:
 * a second group, a backup coach, or not now. */
function renderAskCard(ask: PendingAsk | null) {
  if (!ask) return raw('');
  return html`<div class="card ask-reply overflow-ask">
    <p><strong>${ask.label} is full</strong> with ${ask.waiting} waiting. Open a second group, or add a backup coach? We'll ask your roster one at a time.</p>
    <form class="btn-row" method="post" action="/app/overflow/${ask.sessionId}">
      <button type="submit" name="answer" value="1">Second group</button>
      <button type="submit" name="answer" value="2" class="ghost">Backup coach</button>
      <button type="submit" name="answer" value="no" class="ghost">Not now</button>
    </form>
  </div>`;
}

const OVERFLOW_JOB: Record<RunningCascade['kind'], string> = {
  second_group: 'a second group',
  backup: 'a backup coach',
};

/** Where each cascade under way has got to. */
function renderRunningCascades(cascades: RunningCascade[]) {
  if (cascades.length === 0) return raw('');
  return html`${cascades.map(
    (c) => html`<div class="card overflow-running">
      <p>Asking your roster for ${OVERFLOW_JOB[c.kind]} for <strong>${c.label}</strong>.
        ${c.offeredTo ? `Offered to ${c.offeredTo.name} until ${clockInZone(c.offeredTo.expiresAt, c.tz)}.` : ''}</p>
      ${c.unreachable.length > 0
        ? html`<p class="muted">Not asked, because they can't get texts yet. Send each their link to opt in:</p>
            <ul class="unreachable">
              ${c.unreachable.map((u) => html`<li>${u.name} · <a href="${u.link}">${u.link}</a></li>`)}
            </ul>`
        : raw('')}
    </div>`,
  )}`;
}

/** "6:20 PM" in the session's zone. */
function clockInZone(isoUtc: string, tz: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(isoUtc));
}

const OVERFLOW_ANSWERS: Record<string, OverflowAnswer> = { '1': 'second_group', '2': 'backup', no: 'no' };

const PHONE_NOTICES: Record<string, string> = {
  bad: 'Enter a US or Canadian mobile number.',
  capped: 'Too many codes for that number today. Try again tomorrow.',
  wrong: 'That code did not match. Try again.',
  used: 'That code had too many wrong tries. Ask for a new one.',
  slow: TOO_MANY_TRIES,
  wait: TOO_MANY_CODE_REQUESTS,
  busy: "We can't send texts right now. Try again in a few minutes.",
  failed: SEND_FAILED,
  taken: 'That number is already on another Coachatron account.',
  consent: 'Check the box to get texts from Coachatron.',
};

function phoneNotice(state: string): string | null {
  if (state === 'stopped') return optedOutNotice('first');
  return Object.hasOwn(PHONE_NOTICES, state) ? PHONE_NOTICES[state] : null;
}

/** For a coach who signed in with a mobile but left the box unchecked: the
 * same box, to turn on texts when a session fills. Until then those go by
 * email when there is one, and always wait on this screen. */
/** A coach who texted STOP (or cancel/end/quit): the box cannot turn
 * texts back on while the carrier still blocks them. */
function renderTextsStoppedCard() {
  return html`<div class="card">
    <p class="muted">${optedOutNotice('to get texts about your sessions')}</p>
  </div>`;
}

function renderTextsOnCard(state: string) {
  const notice = state === 'consent' ? PHONE_NOTICES.consent : null;
  return html`<div class="card">
    <p class="muted">Get a text when a session fills, and run your week by text.</p>
    <form method="post" action="/app/phone/consent" class="sms-consent-gated">
      ${smsConsentCheckbox()}
      <button type="submit" class="ghost" disabled>Turn on texts</button>
    </form>
    <form method="post" action="/app/phone/consent/dismiss">
      <button type="submit" class="ghost">Not now</button>
    </form>
    ${notice ? html`<p class="error">${notice}</p>` : raw('')}
    <script>${raw(SMS_CONSENT_GATED_SUBMIT_SCRIPT)}</script>
  </div>`;
}

const EMAIL_NOTICES: Record<string, string> = {
  wrong: 'That code did not match. Try again.',
  used: 'That code had too many wrong tries. Ask for a new one.',
  slow: TOO_MANY_TRIES,
  wait: TOO_MANY_CODE_REQUESTS,
  capped: 'Too many codes for that email today. Try again tomorrow.',
  busy: "We can't send email right now. Try again in a few minutes.",
  failed: SEND_FAILED,
};

const ACCOUNT_SCREEN = '/app/account';

function accountUrl(query: Record<string, string> = {}): string {
  const params = new URLSearchParams(query);
  const q = params.toString();
  return q ? `${ACCOUNT_SCREEN}?${q}` : ACCOUNT_SCREEN;
}

function readableMobile(e164: string): string {
  if (/^\+1\d{10}$/.test(e164)) return `+1 ${e164.slice(2, 5)} ${e164.slice(5, 8)} ${e164.slice(8)}`;
  return displayPhone(e164);
}

type AccountViewState = {
  saved?: boolean;
  profileError?: string;
  profileEdit?: boolean;
  phone: string;
  phoneTo: string;
  email: string;
  emailChange: string;
  emailChangeTo: string;
};

function renderAccountSignInPhone(coach: CoachRow, state: string, to: string): SafeHtml {
  const notice = phoneNotice(state);
  const parsed = to ? normalizePhone(to) : null;
  const changeLabel = coach.phone ? 'New mobile' : 'Your mobile';
  if ((state === 'sent' || state === 'wrong' || state === 'slow') && parsed) {
    return html`<div class="account-contact-block">
      <p class="muted">We texted a code to ${readableMobile(parsed)}.</p>
      <form method="post" action="/app/phone/verify">
        <input type="hidden" name="phone" value="${parsed}" />
        <label for="phone-code">Code</label>
        <input id="phone-code" name="code" inputmode="numeric" autocomplete="one-time-code" required />
        <button type="submit">Save mobile</button>
      </form>
      ${notice ? html`<p class="error">${notice}</p>` : raw('')}
    </div>`;
  }
  return html`<div class="account-contact-block">
    <form method="post" action="/app/phone">
      <label for="add-phone">${changeLabel} (US or Canada)</label>
      <input id="add-phone" name="phone" type="tel" autocomplete="tel" placeholder="(555) 555-0100" required />
      ${smsConsentCheckbox()}
      <button type="submit" class="ghost">Send code</button>
    </form>
    ${notice ? html`<p class="error">${notice}</p>` : raw('')}
  </div>`;
}

function renderAccountSignInEmail(coach: CoachRow, state: AccountViewState): SafeHtml {
  const emailChangeTo = state.emailChangeTo ? normalizeEmail(state.emailChangeTo) : null;
  if (state.emailChange === 'sent' || state.emailChange === 'wrong' || state.emailChange === 'slow') {
    if (!emailChangeTo) return raw('');
    const notice = Object.hasOwn(EMAIL_NOTICES, state.emailChange) ? EMAIL_NOTICES[state.emailChange] : null;
    return html`<div class="account-contact-block">
      <p class="muted">We emailed a code to ${emailChangeTo}.</p>
      <form method="post" action="/app/account/email-change/verify">
        <input type="hidden" name="email" value="${emailChangeTo}" />
        <label for="email-change-code">Code</label>
        <input id="email-change-code" name="code" inputmode="numeric" autocomplete="one-time-code" required />
        <button type="submit">Save email</button>
      </form>
      ${notice ? html`<p class="error">${notice}</p>` : raw('')}
    </div>`;
  }
  if (!coach.email_verified && coach.email) {
    const notice = Object.hasOwn(EMAIL_NOTICES, state.email) ? EMAIL_NOTICES[state.email] : null;
    if (state.email === 'sent' || state.email === 'wrong' || state.email === 'slow') {
      return html`<div class="account-contact-block">
        <p class="muted">We emailed a code to ${coach.email}.</p>
        <form method="post" action="/app/email/verify">
          <label for="email-code">Code</label>
          <input id="email-code" name="code" inputmode="numeric" autocomplete="one-time-code" required />
          <button type="submit">Confirm email</button>
        </form>
        ${notice ? html`<p class="error">${notice}</p>` : raw('')}
      </div>`;
    }
    return html`<div class="account-contact-block">
      <p class="muted">Confirm ${coach.email} with a code to use it to sign in.</p>
      <form method="post" action="/app/email">
        <button type="submit" class="ghost">Email me a code</button>
      </form>
      ${notice ? html`<p class="error">${notice}</p>` : raw('')}
    </div>`;
  }
  const emailNotice =
    state.emailChange === 'bad'
      ? 'Enter a valid email address.'
      : state.emailChange === 'taken'
        ? 'That email is already on another account.'
        : null;
  return html`<div class="account-contact-block">
    <form method="post" action="/app/account/email-change">
      <label for="new-email">${coach.email_verified ? 'New email' : 'Email'}</label>
      <input id="new-email" name="email" type="email" autocomplete="email" value="${emailChangeTo ?? ''}" required />
      <button type="submit" class="ghost">Send code</button>
    </form>
    ${emailNotice ? html`<p class="error">${emailNotice}</p>` : raw('')}
  </div>`;
}

function renderAccountPage(coach: CoachRow, view: AccountViewState): string {
  const profileOpen = view.profileEdit || Boolean(view.profileError);
  const emailLine = coach.email.trim()
    ? html`<p><strong>Email:</strong> ${coach.email}${coach.email_verified ? raw('') : html` <span class="muted">(not confirmed)</span>`}</p>`
    : html`<p class="muted">No email on this account yet.</p>`;
  const phoneLine = coach.phone
    ? html`<p><strong>Mobile:</strong> <a href="tel:${coach.phone}">${readableMobile(coach.phone)}</a></p>`
    : html`<p class="muted">No mobile on this account yet.</p>`;
  return page(
    'Account',
    html`${coachAppHeader(coach, 'schedule')}
      <h1>Account</h1>
      ${view.saved ? html`<p class="account-saved" role="status"><strong>Saved</strong></p>` : raw('')}
      <div class="card account-card">
        ${profileOpen
          ? html`<form method="post" action="/app/account/profile">
              <label for="account-name">Name</label>
              <input id="account-name" name="name" autocomplete="name" value="${coach.name}" required />
              <label for="account-tz">Time zone</label>
              <input id="account-tz" name="tz" value="${coach.tz}" required />
              <div class="btn-row">
                <button type="submit">Save changes</button>
                <a class="action ghost" href="${ACCOUNT_SCREEN}">Cancel</a>
              </div>
              ${view.profileError ? html`<p class="error">${view.profileError}</p>` : raw('')}
              ${TZ_SCRIPT}
            </form>`
          : html`<p><strong>Name:</strong> ${coach.name}</p>
              ${emailLine}
              ${phoneLine}
              <p><strong>Time zone:</strong> ${coach.tz}</p>
              <p><a class="action ghost" href="${accountUrl({ edit: '1' })}">Edit</a></p>`}
      </div>
      <div class="card" id="sign-in-contacts">
        <h2 class="schedule-card-title">Sign-in contacts</h2>
        <p class="muted">Change the email or mobile you use to sign in. We confirm each change with a code.</p>
        ${renderAccountSignInEmail(coach, view)}
        ${renderAccountSignInPhone(coach, view.phone, view.phoneTo)}
      </div>
      <p class="muted account-schedule-link"><a class="text-link" href="/app/schedule#public-page">Edit your public page on Schedule</a></p>
      <p><a class="action ghost" href="/app/schedule">Back to Schedule</a></p>`,
  );
}

coachRouter.get('/app/account', requireAuth, async (req, res) => {
  const db = getDb();
  const coach = await findCoachById(db, res.locals.coachId as number);
  if (!coach) {
    res.redirect(303, '/signin');
    return;
  }
  const phone = typeof req.query.phone === 'string' ? req.query.phone : '';
  const phoneTo = typeof req.query.to === 'string' && phone ? req.query.to : '';
  const email = typeof req.query.email === 'string' ? req.query.email : '';
  const emailChange = typeof req.query.email_change === 'string' ? req.query.email_change : '';
  const emailChangeTo = typeof req.query.email_to === 'string' ? req.query.email_to : '';
  res.status(200).send(
    renderAccountPage(coach, {
      saved: req.query.saved === '1',
      profileEdit: req.query.edit === '1',
      phone,
      phoneTo,
      email,
      emailChange,
      emailChangeTo,
    }),
  );
});

coachRouter.post('/app/account/profile', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const name = field(req.body, 'name').trim();
  const tz = field(req.body, 'tz').trim();
  if (!name) {
    const coach = await findCoachById(db, coachId);
    if (!coach) {
      res.redirect(303, '/signin');
      return;
    }
    res.status(422).send(
      renderAccountPage(coach, { profileEdit: true, profileError: 'Enter your name.', phone: '', phoneTo: '', email: '', emailChange: '', emailChangeTo: '' }),
    );
    return;
  }
  if (!isValidTimeZone(tz)) {
    const coach = await findCoachById(db, coachId);
    if (!coach) {
      res.redirect(303, '/signin');
      return;
    }
    res.status(422).send(
      renderAccountPage(coach, { profileEdit: true, profileError: 'Enter a valid time zone, like America/Chicago.', phone: '', phoneTo: '', email: '', emailChange: '', emailChangeTo: '' }),
    );
    return;
  }
  await updateCoachProfile(db, coachId, { name, tz });
  res.redirect(303, accountUrl({ saved: '1' }));
});

coachRouter.post('/app/account/email-change', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const coach = await findCoachById(db, coachId);
  if (!coach) {
    res.redirect(303, '/signin');
    return;
  }
  const email = normalizeEmail(field(req.body, 'email'));
  if (!email) {
    res.redirect(303, accountUrl({ email_change: 'bad' }));
    return;
  }
  if (coach.email_verified && email.toLowerCase() === coach.email.toLowerCase()) {
    res.redirect(303, ACCOUNT_SCREEN);
    return;
  }
  const holder = await findCoachHoldingEmail(db, email);
  if (holder && holder.id !== coachId) {
    res.redirect(303, accountUrl({ email_change: 'taken' }));
    return;
  }
  if (!(await takeRequest(db, SIGNIN_CODE_LIMITS, clientKey(req)))) {
    res.redirect(303, accountUrl({ email_change: 'wait' }));
    return;
  }
  const outcome = await sendCode(db, { kind: 'email', email }, { coachId, smsConsent: false });
  if (outcome !== 'sent') {
    res.redirect(303, accountUrl({ email_change: outcome === 'refused' ? 'failed' : outcome }));
    return;
  }
  res.redirect(303, accountUrl({ email_change: 'sent', email_to: email }));
});

coachRouter.post('/app/account/email-change/verify', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const email = normalizeEmail(field(req.body, 'email'));
  if (!email) {
    res.redirect(303, accountUrl({ email_change: 'bad' }));
    return;
  }
  const contact: Contact = { kind: 'email', email };
  if (!(await takeCodeCheck(db, req, contact))) {
    res.redirect(303, accountUrl({ email_change: 'slow', email_to: email }));
    return;
  }
  const check = await checkOtp(db, contact, field(req.body, 'code'));
  if (!check.ok) {
    res.redirect(303, accountUrl({ email_change: check.reason === 'used-up' ? 'used' : 'wrong', email_to: email }));
    return;
  }
  if (!(await consumeOtp(db, check.id))) {
    res.redirect(303, accountUrl({ email_change: 'wrong', email_to: email }));
    return;
  }
  const current = await findCoachById(db, coachId);
  const result =
    !current || current.email === '' ? await setCoachEmailVerified(db, coachId, email) : await replaceCoachEmailVerified(db, coachId, email);
  if (result === 'taken') {
    res.redirect(303, accountUrl({ email_change: 'taken' }));
    return;
  }
  res.redirect(303, accountUrl({ saved: '1' }));
});

coachRouter.post('/app/email', requireAuth, async (req, res) => {
  const db = getDb();
  const coach = await findCoachById(db, res.locals.coachId as number);
  if (!coach?.email || coach.email_verified) {
    res.redirect(303, ACCOUNT_SCREEN);
    return;
  }
  if (!(await takeRequest(db, SIGNIN_CODE_LIMITS, clientKey(req)))) {
    res.redirect(303, accountUrl({ email: 'wait' }));
    return;
  }
  const outcome = await sendCode(db, { kind: 'email', email: coach.email }, { coachId: coach.id, smsConsent: false });
  res.redirect(303, accountUrl({ email: outcome === 'refused' ? 'failed' : outcome }));
});

coachRouter.post('/app/email/verify', requireAuth, async (req, res) => {
  const db = getDb();
  const coach = await findCoachById(db, res.locals.coachId as number);
  if (!coach?.email || coach.email_verified) {
    res.redirect(303, ACCOUNT_SCREEN);
    return;
  }
  const contact: Contact = { kind: 'email', email: coach.email };
  if (!(await takeCodeCheck(db, req, contact))) {
    res.redirect(303, accountUrl({ email: 'slow' }));
    return;
  }
  const check = await checkOtp(db, contact, field(req.body, 'code'));
  if (!check.ok) {
    res.redirect(303, accountUrl({ email: check.reason === 'used-up' ? 'used' : 'wrong' }));
    return;
  }
  if (!(await consumeOtp(db, check.id))) {
    res.redirect(303, accountUrl({ email: 'wrong' }));
    return;
  }
  await markEmailVerified(db, coach.id, coach.email);
  res.redirect(303, accountUrl({ saved: '1' }));
});

coachRouter.post('/app/overflow/:sessionId', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const answer = field(req.body, 'answer');
  const sessionId = Number(req.params.sessionId);
  if (Object.hasOwn(OVERFLOW_ANSWERS, answer) && Number.isInteger(sessionId)) {
    await answerAsk(db, coachId, OVERFLOW_ANSWERS[answer], sessionId);
  }
  res.redirect(303, '/app/schedule');
});

coachRouter.post('/app/phone', requireAuth, async (req, res) => {
  const db = getDb();
  const phone = normalizePhone(field(req.body, 'phone'));
  if (!phone || !canText(phone)) {
    res.redirect(303, accountUrl({ phone: 'bad' }));
    return;
  }
  if (!smsConsentChecked(req.body)) {
    res.redirect(303, accountUrl({ phone: 'consent' }));
    return;
  }
  if (!(await takeRequest(db, SIGNIN_CODE_LIMITS, clientKey(req)))) {
    res.redirect(303, accountUrl({ phone: 'wait' }));
    return;
  }
  if (await isOptedOut(db, phone)) {
    res.redirect(303, accountUrl({ phone: 'stopped' }));
    return;
  }
  // The ticked box is recorded once the code proves the number.
  const outcome = await sendCode(db, { kind: 'phone', phone }, {
    coachId: res.locals.coachId as number,
    smsConsent: true,
    text: (code) => `Coachatron: your code to change this mobile is ${code}. Expires in 10 minutes.`,
  });
  if (outcome !== 'sent') {
    res.redirect(303, accountUrl({ phone: outcome === 'refused' ? 'stopped' : outcome }));
    return;
  }
  res.redirect(303, accountUrl({ phone: 'sent', to: phone }));
});

coachRouter.post('/app/phone/consent', requireAuth, async (req, res) => {
  const db = getDb();
  const coach = await findCoachById(db, res.locals.coachId as number);
  if (!coach?.phone) {
    res.redirect(303, '/app/schedule');
    return;
  }
  if (!smsConsentChecked(req.body)) {
    res.redirect(303, '/app/schedule?phone=consent');
    return;
  }
  if (await isOptedOut(db, coach.phone)) {
    res.redirect(303, '/app/schedule?phone=stopped');
    return;
  }
  // The coach's own number, proved when it was added to the account.
  await recordConsent(db, coach.phone, '/app/phone/consent', { ...consentMeta(req), numberVerified: true });
  res.redirect(303, '/app/schedule?phone=done');
});

coachRouter.post('/app/phone/consent/dismiss', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const coach = await findCoachById(db, coachId);
  if (!coach?.phone || (await hasActiveConsent(db, coach.phone))) {
    res.redirect(303, '/app/schedule');
    return;
  }
  await dismissTextsConsentPrompt(db, coachId);
  res.redirect(303, '/app/schedule');
});

coachRouter.post('/app/phone/verify', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const phone = normalizePhone(field(req.body, 'phone'));
  if (!phone) {
    res.redirect(303, accountUrl({ phone: 'bad' }));
    return;
  }
  const contact: Contact = { kind: 'phone', phone };
  if (!(await takeCodeCheck(db, req, contact))) {
    res.redirect(303, accountUrl({ phone: 'slow', to: phone }));
    return;
  }
  const check = await checkOtp(db, contact, field(req.body, 'code'));
  if (!check.ok) {
    res.redirect(303, accountUrl({ phone: check.reason === 'used-up' ? 'used' : 'wrong', to: phone }));
    return;
  }
  if (!(await consumeOtp(db, check.id))) {
    res.redirect(303, accountUrl({ phone: 'wrong', to: phone }));
    return;
  }
  const result = await setCoachPhone(db, coachId, phone);
  if (result === 'taken') {
    res.redirect(303, accountUrl({ phone: 'taken' }));
    return;
  }
  if (check.smsConsent) await recordCodeConsent(db, req, phone, '/app/phone');
  res.redirect(303, accountUrl({ saved: '1' }));
});

coachRouter.post('/app/setup', requireAuth, async (req, res) => {
  const db = getDb();
  const coach = await findCoachById(db, res.locals.coachId as number);
  if (!coach) {
    res.redirect(303, '/signin');
    return;
  }
  const text = field(req.body, 'text');
  if (!text) {
    res.redirect(303, '/app/schedule?setup=1');
    return;
  }
  const result = await handleSetupMessage(db, coach, text, 'web');
  res.setHeader('Set-Cookie', serializeStartCookieAfterSetup(text, result.kind));
  const error = result.kind === 'cap' ? '&e=cap' : result.kind === 'error' ? '&e=read' : '';
  res.redirect(303, `/app/schedule?setup=1${error}`);
});

coachRouter.post('/app/setup/publish', requireAuth, async (req, res) => {
  const db = getDb();
  const coach = await findCoachById(db, res.locals.coachId as number);
  if (!coach) {
    res.redirect(303, '/signin');
    return;
  }
  const counts = await publishSetupPlan(db, coach, rowId(field(req.body, 'id')) ?? 0);
  if (counts) await notePublished(db, (await findCoachById(db, coach.id)) ?? coach);
  res.redirect(303, counts ? '/app/schedule?published=1' : '/app/schedule?setup=1&e=stale');
});

coachRouter.post('/app/setup/discard', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  await discardDraft(db, coachId, rowId(field(req.body, 'id')) ?? 0);
  res.redirect(303, '/app/schedule?setup=1');
});

coachRouter.post('/app/schedule/ask', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const coach = await findCoachById(db, coachId);
  if (!coach) {
    res.redirect(303, '/signin');
    return;
  }
  const text = field(req.body, 'text');
  if (!text) {
    res.redirect(303, '/app/schedule');
    return;
  }
  await handleCoachMessage(db, coach, text, 'web');
  res.redirect(303, '/app/schedule?reply=1');
});

coachRouter.post('/app/schedule/confirm', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const coach = await findCoachById(db, coachId);
  if (!coach) {
    res.redirect(303, '/signin');
    return;
  }
  const pendingId = rowId(field(req.body, 'id')) ?? 0;
  const yes = field(req.body, 'answer') === 'yes';
  if (Number.isInteger(pendingId) && pendingId > 0) {
    await resolvePendingForCoach(db, coach, pendingId, yes);
  }
  res.redirect(303, '/app/schedule?reply=1');
});

// ---- Screen 3: session detail (M5 session management) ----

async function loadSessionForCoach(db: DbClient, coachId: number, sessionId: number): Promise<{
  id: number;
  starts_at_utc: string;
  tz: string;
  name: string;
  status: string;
} | null> {
  const result = await db.query<{ id: number; starts_at_utc: string; tz: string; name: string; status: string }>(
    `select s.id, s.starts_at_utc, s.tz, st.name, s.status
     from session s
     join session_type st on st.id = s.session_type_id
     where s.id = $1 and st.coach_id = $2`,
    [sessionId, coachId],
  );
  return result.rows[0] ?? null;
}

coachRouter.get('/app/sessions/:id', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const sessionId = Number(req.params.id);
  
  const session = await loadSessionForCoach(db, coachId, sessionId);
  if (!session) {
    res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
    return;
  }
  
  // The session's bookings. A pending one is a parent at checkout: it is
  // listed while its hold on the spot stands, and left out once the hold
  // has run out, or when it has no hold time (made before holds existed).
  const bookings = await db.query<SessionBooking>(
    `select b.id, b.athlete_name, b.status, b.manage_token, b.late_cancel, b.waived_at, b.payment_source, b.gross_cents, b.charge_id,
            b.credit_id, b.hold_expires_at, ${CREDIT_WITHDRAWN_SQL}
     from booking b
     where b.session_id = $1 and (b.status <> 'pending' or ${liveHoldSql('b')})
     order by b.id`,
    [sessionId],
  );
  const booked = bookings.rows.filter((b) => SOLD_STATUSES.has(b.status)).length;
  const holding = bookings.rows.filter((b) => b.status === 'pending').length;
  const moves = await sessionMoves(db, sessionId);
  const refunds = await refundsByPayment(
    db,
    bookings.rows.flatMap((b) => (b.charge_id ? [b.charge_id] : [])),
  );
  const refundable = new Map<number, Refundability>();
  for (const b of bookings.rows) {
    if ((b.charge_id && (b.gross_cents ?? 0) > 0) || b.credit_id !== null) {
      refundable.set(b.id, await checkRefund(db, coachId, { bookingId: b.id }));
    }
  }
  
  const listingRow = await db.query<{ hide_from_public: boolean; listing_note: string | null }>(
    'select hide_from_public, listing_note from session where id = $1',
    [sessionId],
  );
  const listing = listingRow.rows[0];
  const reach = session.status === 'cancelled' ? await cancelReach(db, sessionId) : null;
  const confirmId = Number(typeof req.query.refund === 'string' ? req.query.refund : '');
  const confirm =
    Number.isInteger(confirmId) && confirmId > 0 && bookings.rows.some((b) => b.id === confirmId)
      ? await checkRefund(db, coachId, { bookingId: confirmId })
      : null;
  const confirmFeeLowered = await refundFeeLowered(db, confirm);
  const notice = refundNotice(req.query.notice);

  res.status(200).send(
    page(
      session.name,
      html`${coachAppHeader(res.locals.coach as CoachRow, 'schedule')}
        <h1>${session.name}</h1>
        <p class="muted">${formatLocal(session.starts_at_utc, session.tz)}</p>
        ${notice ? html`<div class="card"><p>${notice}</p></div>` : raw('')}
        ${confirm
          ? renderRefundConfirm(confirm, {
              action: `/app/sessions/${sessionId}/bookings/${confirmId}/refund`,
              keepHref: `/app/sessions/${sessionId}`,
              feeLowered: confirmFeeLowered,
            })
          : raw('')}
        ${reach ? renderCancelReach(reach) : raw('')}
        
        <h2>Booked (${booked})${holding > 0 ? ` · Holding (${holding})` : ''}</h2>
        ${bookings.rows.length === 0 && moves.out.length === 0
          ? html`<p class="muted">No bookings yet.</p>`
          : html`<ul>
              ${bookings.rows.map((b) => {
                return html`<li class="card">
                  <strong>${b.athlete_name}</strong> — 
                  ${bookingStatusLabel(b, session.tz)}
                  ${movedHereNote(moves.into.get(b.id))}
                  ${b.waived_at
                    ? html`<p class="muted">Credit given back.</p>`
                    : canWaive(b)
                      ? html`<form method="post" action="/app/sessions/${sessionId}/bookings/${b.id}/waive">
                          <p class="muted">The credit was used${b.status === 'noshow' ? ' (no-show)' : ' (cancelled inside your window)'}.</p>
                          <button type="submit" class="ghost">Give the credit back</button>
                        </form>`
                      : raw('')}
                  ${b.status === 'booked' ? html`
                    <form method="post" action="/app/sessions/${sessionId}/bookings/${b.id}/attendance">
                      <label><input type="radio" name="status" value="attended" checked /> Attended</label>
                      <label><input type="radio" name="status" value="noshow" /> No-show</label>
                      <button type="submit">Mark attendance</button>
                    </form>
                  ` : raw('')}
                  ${renderBookingPayment(b, refunds, refundable.get(b.id) ?? null, `/app/sessions/${sessionId}?refund=${b.id}#refund`)}
                </li>`;
              })}
              ${moves.out.map(
                (m) => html`<li class="card">
                  <strong>${m.athlete_name}</strong> — <span class="muted">Moved to ${formatLocal(m.starts_at_utc, m.tz)}</span>
                </li>`,
              )}
            </ul>`}
        
        ${await sessionPlaceSection(db, coachId, sessionId, req.query)}
        ${session.status === 'scheduled' && new Date(session.starts_at_utc) >= new Date()
          ? html`<h2>Public page</h2>
              <form method="post" action="/app/sessions/${sessionId}/listing">
                <label class="check-row"><input type="checkbox" name="hide_from_public" value="1"${listing?.hide_from_public ? raw(' checked') : raw('')} /> Hide from your booking page</label>
                <label for="listing_note">Note for clients on this date (optional)</label>
                <input id="listing_note" name="listing_note" maxlength="80" value="${listing?.listing_note ?? ''}" placeholder="e.g. Holiday — no session" />
                <button type="submit" class="ghost">Save listing</button>
              </form>`
          : raw('')}
        <h2>Action</h2>
        ${session.status === 'scheduled' && new Date(session.starts_at_utc) >= new Date()
          ? html`<a class="action danger-outline" href="/app/sessions/${sessionId}/cancel">Cancel session</a>`
          : raw('')}
        
        <a class="action" href="/app/schedule">Back to schedule</a>`,
    ),
  );
});

coachRouter.post('/app/sessions/:id/listing', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const sessionId = Number(req.params.id);
  const session = await loadSessionForCoach(db, coachId, sessionId);
  if (!session) {
    res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
    return;
  }
  const hide = field(req.body, 'hide_from_public') === '1';
  const noteRaw = field(req.body, 'listing_note').trim();
  if (noteRaw.length > 80) {
    res.redirect(303, `/app/sessions/${sessionId}`);
    return;
  }
  await db.query('update session set hide_from_public = $2, listing_note = $3 where id = $1', [
    sessionId,
    hide,
    noteRaw === '' ? null : noteRaw,
  ]);
  res.redirect(303, `/app/sessions/${sessionId}`);
});

interface MoveRow {
  booking_id: number;
  athlete_name: string;
  starts_at_utc: string;
  tz: string;
}

/** Bookings a parent moved out of this session from their manage page and
 * that are not back in it, each once with the time of the session it is in
 * now, and where each booking moved into it last came from (SPEC.md §7.2).
 * Screen 3 lists them the way it lists a parent's cancel. */
async function sessionMoves(db: DbClient, sessionId: number): Promise<{ out: MoveRow[]; into: Map<number, MoveRow> }> {
  const out = await db.query<MoveRow>(
    `select booking_id, athlete_name, starts_at_utc, tz from (
       select distinct on (m.booking_id) m.id, m.booking_id, b.athlete_name, t.starts_at_utc, t.tz
       from booking_move m join booking b on b.id = m.booking_id join session t on t.id = b.session_id
       where m.from_session_id = $1 and b.session_id <> $1
       order by m.booking_id, m.id desc
     ) latest
     order by id`,
    [sessionId],
  );
  const into = await db.query<MoveRow>(
    `select distinct on (m.booking_id) m.booking_id, b.athlete_name, f.starts_at_utc, f.tz
     from booking_move m join booking b on b.id = m.booking_id join session f on f.id = m.from_session_id
     where m.to_session_id = $1
     order by m.booking_id, m.id desc`,
    [sessionId],
  );
  return { out: out.rows, into: new Map(into.rows.map((r) => [r.booking_id, r])) };
}

function movedHereNote(from: MoveRow | undefined) {
  return from ? html`<p class="muted">Moved here by the client from ${formatLocal(from.starts_at_utc, from.tz)}.</p>` : raw('');
}

/** Bookings that were sold and still hold their spot: "Booked (N)" on
 * screen 3, and "N of M spots booked" on the schedule. */
const SOLD_STATUSES = new Set(SOLD_BOOKING_STATUSES);

/** What screen 3 says of a booking, in words, never its raw status. A
 * pending booking is listed only while its hold stands. */
function bookingStatusLabel(b: Pick<SessionBooking, 'status' | 'late_cancel' | 'hold_expires_at'>, tz: string): SafeHtml {
  switch (b.status) {
    case 'booked':
      return html`<span>Ready to mark</span>`;
    case 'attended':
      return html`<span class="good">Attended</span>`;
    case 'noshow':
      return html`<span class="alert">No-show</span>`;
    case 'cancelled':
      return html`<span class="muted">${b.late_cancel ? 'Cancelled late' : 'Cancelled'}</span>`;
    case 'refunded':
      return html`<span class="muted">Refunded</span>`;
    case 'pending':
      return b.hold_expires_at
        ? html`<span class="muted">Holding — not paid yet (until ${formatClockLocal(b.hold_expires_at, tz)})</span>`
        : raw('');
    default:
      return raw('');
  }
}

interface SessionBooking {
  id: number;
  athlete_name: string;
  status: string;
  /** While a pending booking holds its spot. */
  hold_expires_at: string | Date | null;
  manage_token: string;
  late_cancel: boolean;
  waived_at: string | null;
  credit_withdrawn: boolean;
  payment_source: string | null;
  gross_cents: number | null;
  charge_id: string | null;
  credit_id: number | null;
}

/** A paid booking's payment on screen 3: what was paid, and its refund,
 * the Refund link, or why it cannot be refunded here. A booking paid with a
 * session credit points to the payment the credit came from. */
function renderBookingPayment(
  b: Pick<SessionBooking, 'payment_source' | 'gross_cents' | 'charge_id'>,
  refunds: Map<string, RefundRow>,
  check: Refundability | null,
  refundHref: string,
) {
  if (!b.charge_id || (b.gross_cents ?? 0) <= 0) {
    if (check && !check.ok && check.block.kind === 'paid_with_credit') {
      return html`<p class="muted">${describeRefundBlock(check.block)}</p>
        ${creditPurchaseLink(check.block)}`;
    }
    return raw('');
  }
  const paid = `Paid ${formatCoachDollars(b.gross_cents ?? 0)} · ${purchaseLabel(b.payment_source)}`;
  const refund = refunds.get(b.charge_id);
  if (refund && !canTryAgain(refund)) {
    return html`<p class="muted">${paid} · ${refundLabel(refund)}</p>`;
  }
  if (check && !check.ok) {
    return html`<p class="muted">${paid}${refund ? ` · ${refundLabel(refund)}` : ''}. ${describeRefundBlock(check.block)}</p>`;
  }
  return html`<p class="muted">${paid}${refund ? ` · ${refundLabel(refund)}` : ''}</p>
    <a class="action ghost" href="${refundHref}">${refund ? 'Try the refund again' : 'Refund'}</a>`;
}

/** A link to the payment a session credit came from, on Money (screen 7). */
function creditPurchaseLink(block: Extract<RefundBlock, { kind: 'paid_with_credit' }>) {
  return block.purchaseBookingId === null
    ? raw('')
    : html`<a class="action ghost" href="${PAYMENTS_SCREEN}?refund=b${block.purchaseBookingId}#refund">See the payment the credit came from</a>`;
}

/** Whether the payment a refund confirmation is about was charged less than
 * the standard fee. A payment that cannot be refunded here shows no fee
 * sentence, so nothing is read for it. */
async function refundFeeLowered(db: DbClient, check: Refundability | null): Promise<boolean> {
  return check !== null && check.ok && (await paymentFeeWasReduced(db, check.plan.paymentRef));
}

const PLAN_KIND: Record<string, string> = {
  'drop-in': 'drop-in',
  package: 'package',
  pack: 'one-time pack',
  'kept-payment': 'payment',
};

/** The step before a refund is sent (screens 3 and 7): what it refunds and
 * what else it changes, or why this payment cannot be refunded here. */
function renderRefundConfirm(
  check: Refundability,
  /** `feeLowered`: Coachatron took less than its standard fee from this
   * payment (SPEC.md §9.6), so the confirmation does not name the rate. */
  opts: { action: string; keepHref: string; hidden?: Record<string, string>; feeLowered?: boolean },
) {
  if (!check.ok) {
    return html`<div class="card" id="refund">
      <p><strong>Refund</strong></p>
      <p>${describeRefundBlock(check.block)}</p>
      ${check.block.kind === 'paid_with_credit' ? creditPurchaseLink(check.block) : raw('')}
      <a class="action ghost" href="${opts.keepHref}">Back</a>
    </div>`;
  }
  const plan = check.plan;
  const amount = plan.amountCents === null ? 'this payment' : formatCoachDollars(plan.amountCents);
  const who = plan.athleteName ?? 'the client';
  const what =
    plan.sessionName && plan.startsAtUtc && plan.tz
      ? `${who} · ${PLAN_KIND[plan.kind]} · ${plan.sessionName}, ${formatLocal(plan.startsAtUtc, plan.tz)}`
      : `${who} · ${PLAN_KIND[plan.kind]}`;
  const effects: string[] = [];
  if (plan.releasesBooking) {
    // A payment for several children ends each of their bookings that stands.
    const whose = plan.endsFor.length > 0 ? namesList(plan.endsFor) : who;
    const several = plan.endsFor.length > 1;
    const bookings = several ? 'bookings are' : 'booking is';
    effects.push(
      plan.sessionStarted
        ? `${whose}'s ${bookings} marked refunded.`
        : `${whose}'s ${bookings} cancelled and the ${several ? 'spots are' : 'spot is'} free again.`,
    );
  } else if (plan.bookingStatus === 'cancelled' && plan.creditsWithdrawn === 0) {
    effects.push(`${who}'s booking was already cancelled, so nothing else changes.`);
  }
  if (plan.creditsWithdrawn > 0) {
    effects.push(`The ${plan.creditsWithdrawn} unused session ${plan.creditsWithdrawn === 1 ? 'credit' : 'credits'} it bought ${plan.creditsWithdrawn === 1 ? 'is' : 'are'} withdrawn.`);
  }
  if (plan.kind === 'kept-payment') effects.push('This payment booked nothing, so nothing else changes.');
  const feeReturned = opts.feeLowered ? "Coachatron's fee on this payment is returned with it" : `Coachatron's ${platformFeePercent()} fee is returned with it`;
  effects.push(`The whole ${amount} goes back to the card it came from. ${feeReturned}; Stripe keeps its card processing fee.`);
  effects.push(
    plan.reachable
      ? 'The client is told by text if they chose texts, and by email if they gave one.'
      : 'We have no way to reach this client, so please tell them yourself.',
  );
  return html`<div class="card" id="refund">
    <p><strong>Refund ${amount}?</strong></p>
    <p class="muted">${what}</p>
    <ul class="muted">
      ${effects.map((e) => html`<li>${e}</li>`)}
    </ul>
    <form method="post" action="${opts.action}">
      ${Object.entries(opts.hidden ?? {}).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}" />`)}
      <div class="btn-row">
        <button type="submit" class="action danger">Confirm refund</button>
        <a class="action ghost" href="${opts.keepHref}">Keep payment</a>
      </div>
    </form>
  </div>`;
}

const REFUND_NOTICES: Record<string, string> = {
  'refund-refunded': 'Refunded.',
  'refund-pending': 'Refund sent. Stripe confirms it shortly.',
  'refund-failed': 'The refund did not go through. See the payment below.',
  'refund-unavailable': 'Payments did not answer. Try again in a minute: the refund will not be made twice.',
  'refund-blocked': 'This payment cannot be refunded again here.',
};

function refundNotice(value: unknown): string | null {
  return typeof value === 'string' && Object.hasOwn(REFUND_NOTICES, value) ? REFUND_NOTICES[value] : null;
}

function refundOutcomeNotice(outcome: RefundRequestOutcome): string {
  return `refund-${outcome.kind}`;
}

const UNREACHED_REASON: Record<CancelReach['unreached'][number]['reason'], string> = {
  'no-texts': 'has not opted in to texts',
  'not-sent': 'text not sent (daily limit)',
  failed: 'text failed to send',
};

/** The cancel's confirmation on screen 3: how many parents were texted or
 * emailed, and who still needs to be told by the coach. */
function renderCancelReach(reach: CancelReach) {
  const parents = reach.athletesTotal === 1 ? 'client' : 'clients';
  const credits = reach.creditsReturned === 1 ? 'credit' : 'credits';
  if (reach.athletesTotal === 0) {
    return html`<div class="card cancel-reach"><p><strong>Cancelled.</strong> No clients had booked this session.</p></div>`;
  }
  return html`<div class="card cancel-reach">
    <p><strong>Cancelled.</strong> Texted ${reach.athletesNotified}${reach.athletesEmailed > 0 ? ` and emailed ${reach.athletesEmailed}` : ''} of ${reach.athletesTotal} ${parents}. ${reach.creditsReturned} ${credits} returned${dropInCreditNote(reach)}.</p>
    ${reach.unreached.length > 0
      ? html`<p class="error">Not reached — please contact them yourself:</p>
          <ul class="unreached">
            ${reach.unreached.map(
              (u) => html`<li>${u.athleteName} · <a href="tel:${u.contactPhone}">${u.contactPhone}</a> · ${UNREACHED_REASON[u.reason]}</li>`,
            )}
          </ul>`
      : raw('')}
  </div>`;
}

coachRouter.post('/app/sessions/:id/bookings/:bookingId/refund', requireAuth, async (req, res) => {
  const db = getDb();
  const coach = await findCoachById(db, res.locals.coachId as number);
  const sessionId = Number(req.params.id);
  const bookingId = Number(req.params.bookingId);
  const session = coach ? await loadSessionForCoach(db, coach.id, sessionId) : null;
  const inSession = session
    ? await db.query<{ id: number }>('select id from booking where id = $1 and session_id = $2', [bookingId, sessionId])
    : null;
  if (!coach || !session || !inSession || inSession.rows.length === 0) {
    res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
    return;
  }
  const outcome = await requestRefund(db, coach, { bookingId });
  if (outcome.kind === 'blocked') {
    res.redirect(303, `/app/sessions/${sessionId}?refund=${bookingId}#refund`);
    return;
  }
  res.redirect(303, `/app/sessions/${sessionId}?notice=${refundOutcomeNotice(outcome)}`);
});

coachRouter.post('/app/sessions/:id/bookings/:bookingId/attendance', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const sessionId = Number(req.params.id);
  const bookingId = Number(req.params.bookingId);
  
  // Verify session belongs to this coach
  const session = await loadSessionForCoach(db, coachId, sessionId);
  if (!session) {
    res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
    return;
  }
  
  const status = field(req.body, 'status');
  if (status !== 'attended' && status !== 'noshow') {
    res.status(422).send(page('Error', html`<h1>Invalid status</h1>`));
    return;
  }

  await db.query(
    `update booking set status = $1 where id = $2 and session_id = $3 and status = 'booked'`,
    [status, bookingId, sessionId],
  );

  res.redirect(303, `/app/sessions/${sessionId}`);
});

// A no-show or a late cancel uses the booking's credit (SPEC.md §9.5); the
// coach can give it back, once.
coachRouter.post('/app/sessions/:id/bookings/:bookingId/waive', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const sessionId = Number(req.params.id);
  const bookingId = Number(req.params.bookingId);
  if (!Number.isInteger(sessionId) || !Number.isInteger(bookingId) || !(await loadSessionForCoach(db, coachId, sessionId))) {
    res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
    return;
  }
  await waiveBooking(db, coachId, sessionId, bookingId);
  res.redirect(303, `/app/sessions/${sessionId}`);
});

coachRouter.get('/app/sessions/:id/cancel', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const sessionId = Number(req.params.id);

  const session = await loadSessionForCoach(db, coachId, sessionId);
  if (!session) {
    res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
    return;
  }
  if (session.status === 'cancelled') {
    res.redirect(303, '/app/schedule');
    return;
  }
  if (new Date(session.starts_at_utc) < new Date()) {
    res.status(409).send(
      page('Cannot cancel', html`<h1>Session already started</h1>
        <p class="error">This session has already passed and cannot be cancelled.</p>
        <a class="action" href="/app/sessions/${sessionId}">Back to session detail</a>`),
    );
    return;
  }

  const preview = await previewSessionCancel(db, sessionId);
  const when = formatLocal(session.starts_at_utc, session.tz);
  const untextable = preview.total - preview.textable;
  res.status(200).send(
    page(
      'Cancel session',
      html`${coachAppHeader(res.locals.coach as CoachRow, 'schedule')}
        <h1>Cancel session</h1>
        <p>Cancel ${session.name} on ${when}? ${preview.textable} ${preview.textable === 1 ? 'client' : 'clients'} will be texted and ${preview.credits} ${preview.credits === 1 ? 'credit' : 'credits'} returned.</p>
        ${untextable > 0
          ? html`<p class="muted">${untextable} ${untextable === 1 ? 'client has' : 'clients have'} not opted in to texts${preview.emailable > 0
              ? `; ${preview.emailable} will get an email instead`
              : ''}. You'll see who to contact after you cancel.</p>`
          : raw('')}
        <form method="post" action="/app/sessions/${sessionId}/cancel">
          <div class="btn-row">
            <button type="submit" class="action danger">Confirm cancel</button>
            <a class="action ghost" href="/app/sessions/${sessionId}">Keep session</a>
          </div>
        </form>`,
    ),
  );
});

coachRouter.post('/app/sessions/:id/cancel', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const sessionId = Number(req.params.id);

  const session = await loadSessionForCoach(db, coachId, sessionId);
  if (!session) {
    res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
    return;
  }

  const result = await cancelScheduledSession(db, coachId, sessionId);
  if (result.kind === 'not_found') {
    res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
    return;
  }
  if (result.kind === 'already_started') {
    res.status(409).send(
      page('Cannot cancel', html`<h1>Session already started</h1>
        <p class="error">This session has already passed and cannot be cancelled.</p>
        <a class="action" href="/app/sessions/${sessionId}">Back to session detail</a>`),
    );
    return;
  }

  // The session screen shows who was texted and who was not reached.
  res.redirect(303, `/app/sessions/${sessionId}`);
});

registerPricingRoutes(coachRouter, requireAuth);

// ---- Screen 6: roster (M4 overflow cascade) ----

coachRouter.get('/app/roster', requireAuth, async (_req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const assistantPay = await renderAssistantPay(db, coachId, _req.query.pay);
  const members = await listRosterMembers(db, coachId);
  const consented = new Set<string>();
  const optInLinks = new Map<number, string>();
  for (const m of members) {
    if (await hasActiveConsent(db, m.phone)) consented.add(m.phone);
    else optInLinks.set(m.id, await rosterOptInLink(db, m.id));
  }

  res.status(200).send(
    page(
      'Roster',
      html`${coachAppHeader(res.locals.coach as CoachRow, 'roster')}
        <h1>Overflow roster</h1>
        ${members.length === 0
          ? html`<p class="muted">No roster members yet.</p>`
          : html`<ul class="roster-list">
              ${members.map(
                (m) =>
                  html`<li class="card">
                    <div class="row"><span>${m.name}</span><span class="muted">${m.phone}</span></div>
                    ${consented.has(m.phone)
                      ? html`<p class="muted">Texts on</p>`
                      : html`<p class="muted">Not opted in yet: no offers until they do. Send them their link to opt in:</p>
                          <p class="optin-link"><a href="${optInLinks.get(m.id) ?? ''}">${optInLinks.get(m.id) ?? ''}</a></p>`}
                    <form class="roster-priority-form" method="post" action="/app/roster/${m.id}/priority">
                      <input type="number" name="priority" value="${m.priority}" min="${LIMITS.rosterPriority.min}" max="${LIMITS.rosterPriority.max}" required aria-label="Priority for ${m.name}" />
                      <button type="submit">Update priority</button>
                    </form>
                  </li>`,
              )}
            </ul>`}
        ${assistantPay}
        <h2>Add member</h2>
        <form method="post" action="/app/roster">
          <label for="name">Name</label>
          <input id="name" name="name" required />
          <label for="phone">Phone</label>
          <input id="phone" name="phone" type="tel" required />
          <button type="submit">Add to roster</button>
        </form>
        <p class="muted">We don't text the people you add. Send each one their opt-in link. Offers go only to people who have opted in.</p>`,
    ),
  );
});

coachRouter.post('/app/roster', requireAuth, async (_req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const name = field(_req.body, 'name');
  const phone = normalizePhone(field(_req.body, 'phone'));

  if (!name || !phone) {
    res.status(422).send(
      page(
        'Roster',
        html`<h1>Overflow roster</h1>
          <p class="error">Enter name and a valid phone.</p>
          <a class="action" href="/app/roster">Back</a>`,
      ),
    );
    return;
  }

  await addRosterMember(db, coachId, name, phone);
  res.redirect(303, '/app/roster');
});

coachRouter.post('/app/roster/:id/priority', requireAuth, async (req, res) => {
  const db = getDb();
  const coachId = res.locals.coachId as number;
  const id = Number(req.params.id);
  const newPriority = wholeNumber(field(req.body, 'priority'), LIMITS.rosterPriority);

  if (newPriority === null) {
    res.status(422).send(
      page('Error', html`<h1>Invalid priority</h1><p class="error">Use a whole number from ${LIMITS.rosterPriority.min} to ${LIMITS.rosterPriority.max}.</p>`),
    );
    return;
  }

  const success = await updateRosterPriority(db, coachId, id, newPriority);
  if (!success) {
    res.status(404).send(page('Not found', html`<h1>Member not found</h1>`));
    return;
  }

  res.redirect(303, '/app/roster');
});

// Assistant pay: the roster's record of what each assistant is owed.
coachRouter.use('/app/roster', requireAuth, assistantPayRouter);

// ---- Screen 7: money (read-only summary + connecting payments) ----

type PaymentsState =
  /** testOnly: a test account where only a live one takes payments (production). */
  | { kind: 'connected'; payoutsEnabled: boolean; testOnly: boolean }
  | { kind: 'finish' }
  | { kind: 'start' }
  | { kind: 'unavailable' };

/** Asks the relay, and saves the answer: this is where a coach lands back
 * from onboarding (?seller=connected|pending|failed). */
async function loadPaymentsState(db: DbClient, coach: CoachRow): Promise<PaymentsState> {
  try {
    const status = await getSellerStatus(getConnectRecipientKey(coach));
    await recordSellerStatus(db, coach, status);
    if (status?.chargesEnabled) {
      return { kind: 'connected', payoutsEnabled: status.payoutsEnabled, testOnly: !testPaymentsAllowed() && status.mode !== 'live' };
    }
    if (status?.agreementVersion === SELLER_AGREEMENT_VERSION) return { kind: 'finish' };
    return { kind: 'start' };
  } catch {
    return { kind: 'unavailable' };
  }
}

const RETURN_NOTICES: Record<string, string> = {
  connected: 'Payments are connected.',
  pending: 'Your payment account is still being reviewed. Athletes can pay you once it is approved.',
  failed: 'Payments were not connected. Try again.',
};

const PAYMENTS_CONNECT_PATH = '/app/money/payments';

/** While a monthly cap is set (SPEC.md §9.3): what counts toward it so far
 * this month, or that it is reached. */
function renderFeeCapLine(standing: { capCents: number; countedCents: number } | null): SafeHtml {
  if (!standing) return raw('');
  const cap = formatCoachDollars(standing.capCents);
  if (standing.countedCents >= standing.capCents) {
    return html`
          <p class="muted fee-cap-line">You reached ${cap} this month. Coachatron takes 1 cent a payment until next month. If we ever take more, the difference comes off your next fees.</p>`;
  }
  return html`
          <p class="muted fee-cap-line">Coachatron's fee this month: ${formatCoachDollars(standing.countedCents)}. It never goes over ${cap}.</p>`;
}

function netAfterPlatformFee(grossCents: number): number {
  return Math.round((grossCents * (10000 - platformFeeBps())) / 10000);
}

function renderPaymentsPageTopBanner(state: PaymentsState, notice: string | null, error: string | null) {
  if (state.kind !== 'start' && state.kind !== 'finish') return raw('');
  const feePercent = platformFeePercent();
  if (state.kind === 'finish') {
    return html`<div class="payments-banner" role="status">
        <p><strong>Clients can't book yet</strong></p>
        <p class="payments-banner-lead">Finish connecting payments to open your booking page.</p>
        ${notice ? html`<p>${notice}</p>` : raw('')}
        <form method="post" action="${PAYMENTS_CONNECT_PATH}">
          <button type="submit" class="action">${FINISH_CONNECTING_PAYMENTS}</button>
        </form>
        ${error ? html`<p class="error">${error}</p>` : raw('')}
      </div>`;
  }
  return html`<div class="payments-banner" role="status">
      <p><strong>Clients can't book yet</strong></p>
      <p class="payments-banner-lead">Connect a payment account so clients can pay you when they book. Coachatron keeps ${feePercent} of each payment${platformFeeCapWords()}.</p>
      ${notice ? html`<p>${notice}</p>` : raw('')}
      <form method="post" action="${PAYMENTS_CONNECT_PATH}">
        <label><input type="checkbox" name="agree" value="1" /> I accept the Coachatron marketplace terms (${SELLER_AGREEMENT_VERSION}).</label>
        <button type="submit" class="action">${CONNECT_PAYMENTS}</button>
      </form>
      ${error ? html`<p class="error">${error}</p>` : raw('')}
    </div>`;
}

function renderPaymentsStatusCompact(state: PaymentsState, notice: string | null, error: string | null) {
  if (state.kind === 'connected') {
    if (!notice && !error && !state.testOnly && state.payoutsEnabled) return raw('');
    return html`<div class="card payments-banner">
        ${notice ? html`<p>${notice}</p>` : raw('')}
        ${state.testOnly ? html`<p class="error">${TEST_ONLY_PAYMENTS}</p>` : raw('')}
        ${!state.payoutsEnabled
          ? html`<p class="muted">Payouts are paused until your bank details are complete.</p>
              <form method="post" action="${PAYMENTS_CONNECT_PATH}">
                <button type="submit" class="ghost">Update payout details</button>
              </form>`
          : raw('')}
        ${error ? html`<p class="error">${error}</p>` : raw('')}
      </div>`;
  }
  if (state.kind === 'unavailable') {
    return html`<div class="card payments-banner">
        <p class="muted">Payments status is unavailable right now. Try again in a minute.</p>
        ${error ? html`<p class="error">${error}</p>` : raw('')}
      </div>`;
  }
  return raw('');
}

/** Payments that did not simply become a booking, and refunds that did not
 * go through, for the coach to sort out with the parent. Each kept payment
 * can be refunded with one tap (and a confirmation). */
function renderPaymentAttention(items: AttentionItem[], refunds: Map<string, RefundRow>, needing: RefundItem[]) {
  if (items.length === 0 && needing.length === 0) return raw('');
  return html`<h2>Payments to resolve</h2>
    <p class="muted">These payments reached you but did not book as they stood, or a refund did not go through. Contact the client to sort each one out, or refund it.</p>
    ${items.map((item) => {
      const refund = item.payment_ref ? refunds.get(item.payment_ref) : undefined;
      const amount = item.amount_cents === null ? 'amount unknown' : formatCoachDollars(item.amount_cents);
      return html`<div class="card payment-attention">
        <p><strong>${item.athlete_name ?? 'Unknown athlete'}</strong>${item.contact_phone ? html` · <a href="tel:${item.contact_phone}">${item.contact_phone}</a>` : raw('')}
          · ${amount}</p>
        ${item.session_name && item.starts_at_utc && item.tz
          ? html`<p class="muted">${item.session_name} — ${formatLocal(item.starts_at_utc, item.tz)}</p>`
          : raw('')}
        <p>${describeAttention(item)}</p>
        ${refund ? html`<p class="muted">${describeRefund(refund)}</p>` : raw('')}
        ${item.payment_ref && (!refund || canTryAgain(refund))
          ? html`<a class="action ghost" href="${PAYMENTS_SCREEN}?refund=a${item.id}#refund">${refund ? 'Try the refund again' : `Refund ${amount}`}</a>`
          : raw('')}
      </div>`;
    })}
    ${needing.map(
      (r) => html`<div class="card refund-attention">
        <p><strong>${r.athlete_name ?? 'Unknown athlete'}</strong>${r.contact_phone ? html` · <a href="tel:${r.contact_phone}">${r.contact_phone}</a>` : raw('')}
          · ${r.amount_cents === null ? 'amount unknown' : formatCoachDollars(r.amount_cents)}</p>
        ${r.session_name && r.starts_at_utc && r.tz ? html`<p class="muted">${r.session_name} — ${formatLocal(r.starts_at_utc, r.tz)}</p>` : raw('')}
        <p>${describeRefund(r)}</p>
        ${canTryAgain(r) && r.booking_id !== null
          ? html`<a class="action ghost" href="${PAYMENTS_SCREEN}?refund=b${r.booking_id}#refund">Try the refund again</a>`
          : raw('')}
      </div>`,
    )}`;
}

const DISPUTE_STATE: Record<string, string> = { open: 'Open', won: 'Decided for you', lost: 'Decided for the cardholder' };

/** Card disputes on the coach's payments, as Stripe reports them. */
function renderDisputes(items: DisputeItem[]) {
  if (items.length === 0) return raw('');
  return html`<h2>Card disputes</h2>
    <p class="muted">Stripe handles card disputes between a client's bank and your payment account. Coachatron holds no funds and does not decide them.</p>
    ${items.map(
      (d) => html`<div class="card payment-dispute">
        <p><strong>${d.athlete_name ?? 'Unknown athlete'}</strong>${d.contact_phone ? html` · <a href="tel:${d.contact_phone}">${d.contact_phone}</a>` : raw('')}
          · ${d.amount_cents === null ? 'amount unknown' : formatCoachDollars(d.amount_cents)} · ${DISPUTE_STATE[d.state] ?? d.state}</p>
        ${d.session_name && d.starts_at_utc && d.tz ? html`<p class="muted">${d.session_name} — ${formatLocal(d.starts_at_utc, d.tz)}</p>` : raw('')}
        <p>${describeDispute(d)}</p>
      </div>`,
    )}`;
}

type PaymentListEntry =
  | { kind: 'payment'; sortKey: number; item: PaymentItem }
  | { kind: 'refund'; sortKey: number; item: RefundItem };

function paymentListSortKey(isoUtc: string | null): number {
  if (!isoUtc) return 0;
  const t = new Date(isoUtc).getTime();
  return Number.isNaN(t) ? 0 : t;
}

function buildPaymentListEntries(recent: PaymentItem[], orphanRefunds: RefundItem[]): PaymentListEntry[] {
  const entries: PaymentListEntry[] = [
    ...recent.map((item) => ({ kind: 'payment' as const, sortKey: item.booking_id, item })),
    ...orphanRefunds.map((item) => ({
      kind: 'refund' as const,
      sortKey: paymentListSortKey(item.requested_at),
      item,
    })),
  ];
  entries.sort((a, b) => {
    if (b.sortKey !== a.sortKey) return b.sortKey - a.sortKey;
    if (a.kind !== b.kind) return a.kind === 'payment' ? -1 : 1;
    return 0;
  });
  return entries;
}

function paymentListRefundHref(bookingId: number | null, attentionId: number | null): string | null {
  if (bookingId !== null) return `${PAYMENTS_SCREEN}?refund=b${bookingId}#refund`;
  if (attentionId !== null) return `${PAYMENTS_SCREEN}?refund=a${attentionId}#refund`;
  return null;
}

function renderPaymentListAside(
  chargeId: string | null,
  bookingId: number | null,
  attentionId: number | null,
  refunds: Map<string, RefundRow>,
  check: Refundability | null,
  refundRow: RefundRow | null,
  refundHref: string | null,
) {
  if (refundRow && !canTryAgain(refundRow)) {
    return html`<span class="payment-status">${refundLabel(refundRow)}</span>`;
  }
  if (!chargeId || !refundHref) return raw('');
  if (check && !check.ok && check.block.kind === 'paid_with_credit') {
    return raw('');
  }
  if (check && !check.ok) {
    return html`<span class="payment-status muted">${refundRow ? refundLabel(refundRow) : 'Refund'}</span>`;
  }
  return html`<a class="action ghost payment-refund-btn" href="${refundHref}">${refundRow ? 'Try the refund again' : 'Refund'}</a>`;
}

function paymentListMeta(sessionName: string | null, startsAtUtc: string | null, tz: string | null, amountCents: number | null): SafeHtml {
  if (!sessionName || !startsAtUtc || !tz) {
    return html`<p class="muted">${amountCents === null ? 'amount unknown' : formatCoachDollarsGrouped(amountCents)}</p>`;
  }
  const amount = amountCents === null ? 'amount unknown' : formatCoachDollarsGrouped(amountCents);
  return html`<p class="muted">${sessionName} · ${formatCalendarDay(startsAtUtc, tz)} · ${amount}</p>`;
}

function renderRecentPaymentsList(
  recent: PaymentItem[],
  orphanRefunds: RefundItem[],
  refunds: Map<string, RefundRow>,
  checks: Map<number, Refundability>,
) {
  const entries = buildPaymentListEntries(recent, orphanRefunds);
  if (entries.length === 0) return raw('');
  return html`<h2>Recent payments</h2>
    <div class="payment-list">
      ${entries.map((entry) => {
        if (entry.kind === 'payment') {
          const p = entry.item;
          const refund = p.charge_id ? refunds.get(p.charge_id) : undefined;
          const href = paymentListRefundHref(p.booking_id, null);
          const tellCoach =
            refund?.status === 'refunded' && refund.parent_told === 'none'
              ? html`<p class="muted payment-list-note">The client could not be told: please let them know.</p>`
              : raw('');
          return html`<div class="payment-list-row">
            <div class="payment-list-main">
              <p class="payment-list-name"><strong>${p.athlete_name}</strong></p>
              ${paymentListMeta(p.session_name, p.starts_at_utc, p.tz, p.gross_cents)}
              ${tellCoach}
            </div>
            ${renderPaymentListAside(p.charge_id, p.booking_id, null, refunds, checks.get(p.booking_id) ?? null, refund ?? null, href)}
          </div>`;
        }
        const r = entry.item;
        const href = paymentListRefundHref(r.booking_id, r.attention_id);
        const tellCoach =
          r.status === 'refunded' && r.parent_told === 'none'
            ? html`<p class="muted payment-list-note">The client could not be told: please let them know.</p>`
            : raw('');
        return html`<div class="payment-list-row">
          <div class="payment-list-main">
            <p class="payment-list-name"><strong>${r.athlete_name ?? 'Unknown athlete'}</strong></p>
            ${paymentListMeta(r.session_name, r.starts_at_utc, r.tz, r.amount_cents)}
            ${tellCoach}
          </div>
          ${renderPaymentListAside(r.payment_ref, r.booking_id, r.attention_id, refunds, null, r, href)}
        </div>`;
      })}
    </div>`;
}

/** `b12` is booking 12's payment, `a5` the kept payment 5. */
function parseRefundTarget(value: unknown): RefundTarget | null {
  const match = typeof value === 'string' ? /^([ab])(\d{1,9})$/.exec(value) : null;
  if (!match) return null;
  const id = Number(match[2]);
  return match[1] === 'b' ? { bookingId: id } : { attentionId: id };
}

async function renderPaymentsPage(
  res: Response,
  coach: CoachRow,
  /** `invite`: the page's ?invite= value, the state of the invite block. */
  opts: { status?: number; notice?: string | null; error?: string | null; refund?: RefundTarget | null; invite?: unknown } = {},
) {
  const db = getDb();
  const summary = await summarizeMoney(db, coach.id, new Date());
  const payments = await loadPaymentsState(db, coach);
  // After the line above, which saves what the relay says now about whether
  // clients can pay this coach: the block reads that saved answer. Nothing,
  // and no query, while invite links are off.
  const invite = await inviteBlock(db, coach.id, opts.invite);
  // For a coach who joined with a link before an invite could lower a fee:
  // the card that asks them. Nothing, and no query, for everyone else.
  const inviteAsk = await inviteNoticeCard(db, coach.id);
  const attention = await listPaymentAttention(db, coach.id);
  const refundList = await listRefunds(db, coach.id);
  const disputes = await listDisputes(db, coach.id);
  const recent = await listRecentPayments(db, coach.id);
  const recentChargeIds = new Set(recent.map((p) => p.charge_id).filter((id): id is string => id !== null));
  const settledRefunds = refundList.filter((r) => !needsAttention(r));
  const orphanRefunds = settledRefunds.filter((r) => !recentChargeIds.has(r.payment_ref));
  const refunds = await refundsByPayment(db, [
    ...attention.flatMap((a) => (a.payment_ref ? [a.payment_ref] : [])),
    ...recent.map((p) => p.charge_id).filter((id): id is string => id !== null),
    ...orphanRefunds.map((r) => r.payment_ref),
  ]);
  const checks = new Map<number, Refundability>();
  for (const p of recent) checks.set(p.booking_id, await checkRefund(db, coach.id, { bookingId: p.booking_id }));
  const attentionRefs = new Set(attention.flatMap((a) => (a.payment_ref ? [a.payment_ref] : [])));
  const needing = refundList.filter((r) => needsAttention(r) && !attentionRefs.has(r.payment_ref));
  const confirm = opts.refund ? await checkRefund(db, coach.id, opts.refund) : null;
  const confirmFeeLowered = await refundFeeLowered(db, confirm);
  const confirmTarget = opts.refund ? ('bookingId' in opts.refund ? `b${opts.refund.bookingId}` : `a${opts.refund.attentionId}`) : '';

  const formatDollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
  // What came off Coachatron's fee this week reached the coach as well.
  const feeOffCents = summary.feeReducedThisWeekCents;
  const receiveCents = netAfterPlatformFee(summary.collectedThisWeekCents) + feeOffCents;
  const now = new Date();
  const nextWeekNetCents = netAfterPlatformFee(summary.nextWeekCents);
  const nextWeekDates = formatCoachWeekHeading(now, coach.tz, 1);
  const { from: weekFrom, to: weekTo } = weekWindowUtc(now, coach.tz, 0);
  const weekDates = formatWeekRangeLabel(weekFrom, weekTo, coach.tz);
  const notice = opts.notice ?? null;
  const error = opts.error ?? null;
  const capLine = renderFeeCapLine(await monthCapStanding(db, coach.id, now));

  res.status(opts.status ?? 200).send(
    page(
      'Payments',
      html`${coachAppHeader(coach, 'payments')}
        <h1>Payments</h1>
        ${confirm ? renderRefundConfirm(confirm, { action: '/app/payments/refund', keepHref: PAYMENTS_SCREEN, hidden: { target: confirmTarget }, feeLowered: confirmFeeLowered }) : raw('')}
        ${renderPaymentsPageTopBanner(payments, notice, error)}${inviteAsk}
        <h2>This week <span class="muted">· ${weekDates}</span></h2>
        <div class="card">
          <p class="muted money-card-hero-label">You receive, after fees</p>
          <p class="money-figure">${formatDollars(receiveCents)}</p>${feeOffCents > 0 ? html`
          <p class="muted">Includes ${formatDollars(feeOffCents)} off Coachatron's fee.</p>` : raw('')}
          <div class="meta"><span>Paid by clients</span><span>${formatDollars(summary.collectedThisWeekCents)}</span></div>
          <div class="meta"><span>Sessions booked</span><span>${summary.bookedThisWeekCount} · ${formatDollars(summary.bookedThisWeekCents)}</span></div>
          ${summary.refundedThisWeekCount > 0
            ? html`<p class="muted">Refunded: ${formatDollars(summary.refundedThisWeekCents)} (${summary.refundedThisWeekCount} ${summary.refundedThisWeekCount === 1 ? 'payment' : 'payments'}). Refunded bookings are not counted above.</p>`
            : raw('')}
          <p class="muted">${feeOffCents > 0 ? platformFeeDisclosureLowered() : platformFeeDisclosure()}</p>${capLine}
        </div>
        <div class="pair payments-summary-pair">
          <div class="stat">
            <span>Session credits</span>
            <b>${summary.outstandingCreditCount}</b>
          </div>
          <div class="stat">
            <span>Next week</span>
            <b>${summary.nextWeekCount} sessions · ${formatCoachDollarsGrouped(nextWeekNetCents)}</b>
          </div>
        </div>
        <p class="muted">${SESSION_CREDITS_EXPLANATION}</p>
        <p class="muted">If every spot is booked <span class="week-dates">${nextWeekDates}</span>, based on your scheduled spots and prices today. This is not money received.</p>
        ${await renderOwedToAssistants(db, coach.id)}
        ${renderPaymentAttention(attention, refunds, needing)}
        ${renderDisputes(disputes)}
        ${renderPaymentsStatusCompact(payments, notice, error)}
        ${renderRecentPaymentsList(recent, orphanRefunds, refunds, checks)}
        ${renderDownloadBlock(coach.tz)}
        ${invite}`,
    ),
  );
}

async function sendPaymentsPage(req: Request, res: Response): Promise<void> {
  const coach = await findCoachById(getDb(), res.locals.coachId as number);
  if (!coach) {
    res.redirect(303, '/signin');
    return;
  }
  const returned = typeof req.query.seller === 'string' ? req.query.seller : '';
  await renderPaymentsPage(res, coach, {
    notice: Object.hasOwn(RETURN_NOTICES, returned) ? RETURN_NOTICES[returned] : refundNotice(req.query.notice),
    refund: parseRefundTarget(req.query.refund),
    invite: req.query.invite,
  });
}

// The payments and bookings downloads behind the Payments screen's Download block.
coachRouter.use(moneyDownloadRouter(requireAuth));

// The Payments screen's "Invite a coach to Coachatron" block: its form, and
// the link a coach sends, which goes on to sign-in (src/routes/coachInvite.ts).
coachRouter.use(coachInviteRoutes(requireAuth));

coachRouter.get('/app/payments', requireAuth, sendPaymentsPage);

coachRouter.get('/app/money', requireAuth, (req, res) => {
  const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  res.redirect(303, `${PAYMENTS_SCREEN}${query}`);
});

/** The confirmed refund of a booking's payment or of a kept payment. */
async function postPaymentsRefund(req: Request, res: Response): Promise<void> {
  const db = getDb();
  const coach = await findCoachById(db, res.locals.coachId as number);
  if (!coach) {
    res.redirect(303, '/signin');
    return;
  }
  const target = parseRefundTarget(field(req.body, 'target'));
  if (!target) {
    res.status(404).send(page('Not found', html`<h1>Not found</h1>`));
    return;
  }
  const outcome = await requestRefund(db, coach, target);
  if (outcome.kind === 'blocked') {
    res.redirect(303, `${PAYMENTS_SCREEN}?refund=${field(req.body, 'target')}#refund`);
    return;
  }
  res.redirect(303, `${PAYMENTS_SCREEN}?notice=${refundOutcomeNotice(outcome)}`);
}

coachRouter.post('/app/money/refund', requireAuth, postPaymentsRefund);
coachRouter.post('/app/payments/refund', requireAuth, postPaymentsRefund);

async function postPaymentsConnect(req: Request, res: Response): Promise<void> {
  const coach = await findCoachById(getDb(), res.locals.coachId as number);
  if (!coach) {
    res.redirect(303, '/signin');
    return;
  }
  const db = getDb();
  const sellerKey = getConnectRecipientKey(coach);
  try {
    const status = await getSellerStatus(sellerKey);
    await recordSellerStatus(db, coach, status);
    if (status?.agreementVersion !== SELLER_AGREEMENT_VERSION) {
      if (field(req.body, 'agree') !== '1') {
        await renderPaymentsPage(res, coach, { status: 422, error: 'Check the box to accept the marketplace terms.' });
        return;
      }
      await acceptSellerAgreement(sellerKey, SELLER_AGREEMENT_VERSION);
    }
    await markPaymentsStarted(db, coach.id);
    const url = await startSellerOnboarding(sellerKey, {
      returnUrl: `${appBaseUrl()}${PAYMENTS_SCREEN}`,
      email: coach.email,
      profile: {
        phone: coach.phone,
        entityType: 'individual',
        businessUrl: coachPageUrl(coach.handle),
        productDescription: SELLER_PRODUCT_DESCRIPTION,
      },
    });
    res.redirect(303, url);
  } catch {
    await renderPaymentsPage(res, coach, { status: 502, error: 'Payments could not start. Try again in a minute.' });
  }
}

coachRouter.post('/app/money/payments', requireAuth, postPaymentsConnect);
coachRouter.post('/app/payments/payments', requireAuth, postPaymentsConnect);

export { requireAuth, formatLocal };
