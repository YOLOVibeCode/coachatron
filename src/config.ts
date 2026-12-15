/** Coachatron's fee on a payment when PLATFORM_FEE_BPS is unset: 2%
 * (owner's decision, 2026-12-03; it was 5% before). */
export const DEFAULT_PLATFORM_FEE_BPS = 200;

/**
 * Coachatron's fee on each payment, in basis points: the rate the relay's
 * Connect row for this environment takes (`app_fee_bps`), which a signed
 * buy link always charges. The two must agree, so they are changed
 * together, environment by environment (docs/PLATFORM.md §1.1): the env
 * var and the row within a minute of each other. Read at call time, so an
 * environment moves without a deploy of code and tests can set it.
 * Unset, blank, or not a whole number from 0 to 1000: the default.
 */
export function platformFeeBps(): number {
  const raw = (process.env.PLATFORM_FEE_BPS ?? '').trim();
  if (!/^\d{1,4}$/.test(raw)) return DEFAULT_PLATFORM_FEE_BPS;
  const bps = Number(raw);
  return bps <= 1000 ? bps : DEFAULT_PLATFORM_FEE_BPS;
}

/** The rate as a coach reads it: "2%", or "2.5%". */
export function platformFeePercent(): string {
  return `${platformFeeBps() / 100}%`;
}

/**
 * The most Coachatron takes from one coach in a calendar month (in the
 * coach's own time zone), in cents, from PLATFORM_FEE_CAP_CENTS: 7900 is
 * $79 (owner's decision, 2026-12-03). Unset, blank, 0 or not a whole number
 * of cents: no cap. Read at call time so tests can set it.
 *
 * A checkout that would pass it asks the relay for a lower fee
 * (src/domain/feeCredit.ts), and a week after each month ends anything
 * taken above it comes off the coach's next fees (settleMonthlyCaps).
 */
export function platformFeeCapCents(): number | null {
  const raw = (process.env.PLATFORM_FEE_CAP_CENTS ?? '').trim();
  if (!/^\d{1,7}$/.test(raw)) return null;
  const cents = Number(raw);
  return cents > 0 ? cents : null;
}
/** The marketplace terms the Money screen shows; must equal the relay Connect app's agreement_version. */
export const SELLER_AGREEMENT_VERSION = 'v1';
/** What a coach sells, for the payment provider's business profile. */
export const SELLER_PRODUCT_DESCRIPTION = 'Private and group coaching sessions booked through Coachatron';
export const PORT = Number(process.env.PORT ?? 3000);
export const DATABASE_URL = process.env.DATABASE_URL ?? '';
export const NODE_ENV = process.env.NODE_ENV ?? 'development';
export const RELAY_BASE_URL = process.env.RELAY_BASE_URL ?? 'http://localhost:4000';
export const RELAY_API_KEY = process.env.RELAY_API_KEY ?? '';
/** HMAC secret for connect buy links and event v1. Never a Square/Stripe key. */
export const RELAY_WEBHOOK_SECRET = process.env.RELAY_WEBHOOK_SECRET ?? '';
export const STORE_BASE_URL = (process.env.STORE_BASE_URL ?? process.env.RELAY_BASE_URL ?? 'https://store.noctusoft.com').replace(
  /\/$/,
  '',
);
export const STORE_WEBHOOK_URL =
  process.env.STORE_WEBHOOK_URL ?? `${process.env.APP_BASE_URL ?? 'https://coachatron.com'}/webhooks/store`;
/** When set to `dev`, relay email sends are captured (e.g. smtp4dev) instead of delivered. */
export const RELAY_APP_ENV = process.env.RELAY_APP_ENV ?? '';
export const SESSION_SECRET = process.env.SESSION_SECRET ?? 'dev-only-not-a-secret';
export const APP_BASE_URL = process.env.APP_BASE_URL ?? 'https://coachatron.com';
/** True when APP_BASE_URL is set to an https address, as it is in every
 * deployed environment. Unset (a local run) counts as not https. Read at
 * call time so tests can set it. */
export function appBaseUrlIsHttps(): boolean {
  return /^https:\/\//i.test((process.env.APP_BASE_URL ?? '').trim());
}
/** True only where APP_ENV is "production". Every other environment
 * (development, uat, a local run) asks search engines to stay away. Read at
 * call time so tests can set it. */
export function isProductionSite(): boolean {
  return (process.env.APP_ENV ?? '').trim().toLowerCase() === 'production';
}
export const LITELLM_BASE = process.env.LITELLM_BASE ?? 'https://ai.noctusoft.com/v1';
export const LITELLM_MODEL = process.env.LITELLM_MODEL ?? 'coachatron';
export const LITELLM_API_KEY = process.env.LITELLM_API_KEY ?? '';
export const LITELLM_TIMEOUT_MS = 3000;
export const ASSISTANT_CONFIRM_TTL_MS = 10 * 60 * 1000;
export const ASSISTANT_MODEL_DAILY_CAP = 30;
export const ASSISTANT_MODEL_MONTHLY_CAP = 400;
/** Outbound SMS ceilings (SPEC.md §10, PLATFORM.md §4.5). A loop stops here. */
export const SMS_COACH_DAILY_CAP = 300;
export const SMS_COACH_MONTHLY_CAP = 2000;
export const SMS_PRODUCT_DAILY_PER_COACH = 400;
export const SMS_PRODUCT_DAILY_FLOOR = 500;
/** Texts set off by someone who is not signed in, across the whole app: at
 * most `hourly` in an hour and `daily` in a UTC day, and none once fewer
 * than `reserve` texts are left in the product's day, so reminders and
 * replies to people already texted still go. Two budgets are counted
 * apart, each with these limits: the web forms' (sign-in codes, opt-in
 * confirmations, booking and waitlist texts to a number never texted
 * before), and the start links that answer a text from a number we do not
 * know, which go only to the number that texted, so web traffic cannot
 * hold them back. SMS_VISITOR_HOURLY_CAP, SMS_VISITOR_DAILY_CAP and
 * SMS_DAILY_RESERVE change them. Read at call time so tests can set them. */
export function visitorTextLimits(): { hourly: number; daily: number; reserve: number } {
  return {
    hourly: envCount('SMS_VISITOR_HOURLY_CAP', 30),
    daily: envCount('SMS_VISITOR_DAILY_CAP', 100),
    reserve: envCount('SMS_DAILY_RESERVE', 100),
  };
}

/** A whole number of 0 or more from the environment, or the default. */
function envCount(name: string, fallback: number): number {
  const raw = (process.env[name] ?? '').trim();
  const n = Number(raw);
  return raw !== '' && Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** Coach invite links and the lower fee (SPEC.md §9.6), from
 * COACH_INVITE_LINKS: unset, blank or any other value is 'off' (no link
 * works and no coach sees the block), "on" turns the links on, and "credit"
 * also lets an invite lower a fee: a payment to an invited coach gives the
 * coach who invited them fee credit, an invited coach gets some of their
 * own (src/domain/inviteCredit.ts), and a checkout takes a lower fee for a
 * coach who holds fee credit (src/domain/feeCredit.ts). With "on" an invite
 * changes no fee. Only new fee credit and new reservations look at
 * "credit": recording a payment's fee and reading what was recorded do
 * not. Read at call time so tests can set it. */
export type CoachInviteStage = 'off' | 'on' | 'credit';

export function coachInviteStage(): CoachInviteStage {
  const raw = (process.env.COACH_INVITE_LINKS ?? '').trim().toLowerCase();
  return raw === 'on' || raw === 'credit' ? raw : 'off';
}

/** One-tap invite by text (SPEC.md §9.6): a coach texts `refer` or
 * `invite` and gets a link that opens their own Messages. Only while
 * invite links are on, and only when COACH_INVITE_BY_TEXT is "on". Unset,
 * those texts are handled as they are today and `/i/:code/send` is not
 * found. Read at call time so tests can set it. I set no variable. */
export function coachInviteByTextOn(): boolean {
  return (process.env.COACH_INVITE_BY_TEXT ?? '').trim().toLowerCase() === 'on' && coachInviteStage() !== 'off';
}

/** The invite page (SPEC.md §9.6): a coach's invite link opens the landing
 * page with the invite on top, where the invited coach can ask for a link
 * to start, texted to their own mobile. Only while invite links are on, and
 * only when COACH_INVITE_PAGE is "on". Unset, the link goes on to sign-in
 * as before. Read at call time so tests can set it. */
export function coachInvitePageOn(): boolean {
  return (process.env.COACH_INVITE_PAGE ?? '').trim().toLowerCase() === 'on' && coachInviteStage() !== 'off';
}

/** How many sign-ups one coach's link lets in while sign-up is invite-only
 * (COACH_INVITES is set). COACH_INVITE_LIMIT changes it; with 0 no link
 * lets anyone in. Read at call time so tests can set it. */
export function coachInviteLimit(): number {
  return envCount('COACH_INVITE_LIMIT', 5);
}

/** The version of the invite rules a coach reads above "Get your invite
 * link" while an invite changes no fee (COACH_INVITE_LINKS is "on"): four
 * rules. Recorded on their link when they get or replace it. */
export const INVITE_LINK_RULES_VERSION = 'links-1';
/** The version of the invite rules once an invite can lower a fee
 * (COACH_INVITE_LINKS is "credit"): five rules, and the version in the
 * title of docs/legal/invite-rules.md. No payment gives fee credit to a
 * coach who has not accepted it. */
export const INVITE_RULES_VERSION = 'v1';
/** The notice that tells an invited coach, before anything counts, that
 * their client payments lower the fee of the coach who invited them. v1
 * named 20% of Coachatron's fee; v2 names 25% (2026-12-03). A coach told v1
 * keeps counting: the share only grew, for the coach who invited them, and
 * the coach who was told pays the same. */
export const INVITE_NOTICE_VERSION = 'v2';
/** The notice for an invited coach who was told only about their own fee,
 * because the coach who invited them already had as many coaches counting
 * as may count. A coach told this way never counts. */
export const INVITE_NOTICE_OWN_FEE_VERSION = 'v1-nofee';
/** The share of the fee Coachatron took from a payment to an invited coach
 * that becomes fee credit for the coach who invited them, in basis points:
 * a quarter (owner's decision, 2026-12-03; it was 20% before). The sign-up
 * notice names it, so a change to it is a new INVITE_NOTICE_VERSION and a
 * change to docs/legal/invite-rules.md. */
export const INVITE_CREDIT_BPS = 2500;
/** How many days after the payment that fee credit can first be used. */
export const INVITE_CREDIT_WAIT_DAYS = 7;
/** What comes off Coachatron's own fee for a coach who was invited, in cents. */
export const INVITE_WELCOME_CENTS = 1000;
/** How many invited coaches count for one inviting coach at one time. */
export const INVITE_COUNTED_MAX = 25;

/** Sign-in codes per phone or email address in 24 hours. */
export const OTP_DAILY_MAX_PER_CONTACT = 5;
/** Wrong tries before a sign-in code stops working. */
export const OTP_MAX_ATTEMPTS = 5;
/** "Moved" confirmations (template booking-moved) to one phone or email
 * address in 24 hours. A move of the largest pass a booking takes
 * (MAX_CHILDREN_PER_BOOKING) still reaches every child's confirmation, and
 * moving back and forth stops here instead of using up the coach's daily
 * text ceiling, which every family of the coach shares. */
export const MOVED_CONFIRMATIONS_DAILY_MAX_PER_CONTACT = 10;
/** How long a pending booking holds its spot while the parent pays. */
export const BOOKING_HOLD_MINUTES = 15;
/** Empty: the relay's shared authenticated sender. Set to
 * no-reply@coachatron.com once coachatron.com is authenticated in SendGrid.
 * Read at call time so tests can set it. */
export function coachatronEmailFrom(): string {
  return (process.env.COACHATRON_EMAIL_FROM ?? '').trim();
}

/** Which deployment this is: development, uat or production. Read at call
 * time so tests can set it. */
export function appEnv(): string {
  return process.env.APP_ENV ?? process.env.RAILWAY_ENVIRONMENT_NAME ?? 'dev';
}

/** Whether test-mode payments count here. Outside production they always
 * do. In production a test-mode paid event books nothing and a coach whose
 * payment account is a test one cannot take bookings, unless
 * ALLOW_TEST_PAYMENTS is set to 1 or true (off by default). */
export function testPaymentsAllowed(): boolean {
  if (appEnv() !== 'production') return true;
  return ['1', 'true'].includes((process.env.ALLOW_TEST_PAYMENTS ?? '').trim().toLowerCase());
}

export const SMS_BRAND = 'Coachatron';
export const SMS_PURPOSE = 'booking confirmations, reminders, and session updates';
export const SMS_CONSENT_TEXT_VERSION = 'v1';
/** Sent once when someone opts in at /sms, so the owner of the number can
 * say STOP if it was not them. */
export const SMS_OPT_IN_CONFIRMATION =
  "Coachatron: you're opted in to booking and session texts. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to opt out.";
export const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL ?? 'support@coachatron.com';
/** E.164 of the product SMS number. Empty until provisioned; the landing
 * page hides the "text it" line when unset. Read at request time so tests
 * can set the env without reloading the module. */
export function coachatronSmsNumber(): string {
  return (process.env.COACHATRON_SMS_NUMBER ?? '').trim();
}
