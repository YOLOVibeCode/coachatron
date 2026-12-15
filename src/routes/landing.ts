import { Router, type Request } from 'express';
import {
  coachatronSmsNumber,
  coachInvitePageOn,
  coachInviteStage,
  INVITE_COUNTED_MAX,
  INVITE_CREDIT_BPS,
  INVITE_CREDIT_WAIT_DAYS,
  INVITE_WELCOME_CENTS,
  OTP_DAILY_MAX_PER_CONTACT,
  platformFeePercent,
  SUPPORT_EMAIL,
} from '../config.js';
import { standardFeeCents } from '../domain/feeCredit.js';
import { inviteCreditCents } from '../domain/inviteCredit.js';
import { getDb } from '../db/client.js';
import {
  contactKey,
  createCoach,
  createCoachSession,
  emailTakenNotice,
  findCoachByPhone,
  findCoachHoldingEmail,
  normalizeEmail,
  normalizePhone,
  type CoachRow,
} from '../domain/auth.js';
import {
  CoachInviteRequired,
  coachInvitesOn,
  findInvite,
  findInviteByInviter,
  INVITE_COOKIE,
  INVITE_COOKIE_MAX_AGE,
  INVITE_LINK_FULL,
  INVITE_LOOKUP_LIMITS,
  inviteRefusal,
  isInvited,
  shownCoachName,
  signupAllowed,
  type FoundInvite,
} from '../domain/invites.js';
import { consumeStartLink, getOpenStartLink, newStartToken, reopenStartLink, saveStartLink } from '../domain/startLink.js';
import { canText, fitsOneSegment, sendText, textsAreCaptured, type SendOutcome } from '../domain/outbound.js';
import { appBaseUrl } from '../domain/payments.js';
import { clientKey, SIGNIN_RESEND_LIMITS, START_BOX_LIMITS, takeRequest } from '../domain/requestLimits.js';
import { handleSetupMessage } from '../domain/setup.js';
import { html, landingPage, landingSmsDisclosure, page, platformFeeCapWords, raw, smsConsentCheckbox, type SafeHtml } from '../lib/html.js';
import {
  capStillLowers,
  clearInviteCookie,
  feePicture,
  inviteNotice,
  inviteOnForm,
  linkNotWorkingPage,
  signUpInvite,
  startInviteKey,
  tooManyLookups,
  visitorInvite,
  type InviteOnForm,
} from './coachInvite.js';
import { codeRequestRefusal } from './codeRequests.js';
import {
  COPY_SMS_NUMBER_SCRIPT,
  LANDING_PREVIEW_SCRIPT,
  LANDING_WEEK_EXAMPLE,
  renderLandingPhonePreview,
} from '../lib/landingPreview.js';
import { isOptedOut, optedOutNotice, recordConsent } from '../domain/sms-consent.js';
import { clearCookie, serializeCookie } from '../lib/cookies.js';
import { displayPhone } from '../lib/phone.js';
import {
  encodeStartCookie,
  serializeStartCookieAfterSetup,
  START_COOKIE,
  START_COOKIE_MAX_AGE,
} from '../lib/startCookie.js';
import { DEFAULT_TZ, isValidTimeZone } from '../lib/time.js';
import { HOME_SEO_DESCRIPTION, HOME_SEO_TITLE, PRIVATE_LESSONS_PATH, softwareApplicationJsonLd } from '../lib/seo.js';

const SESSION_COOKIE = 'cx_session';

export const landingRouter = Router();

// The headline, "Say your week. Start taking bookings.", is in the hero's
// <h1>; the tab and search title is HOME_SEO_TITLE (src/lib/seo.ts).
const DESCRIPTION =
  "Tell us your week in plain words. We'll give you a link clients can book and pay on, in about five minutes, right from your phone.";
const INVITE_MAIL_SUBJECT = 'Coachatron invite request';
const FIELD_HINT =
  'Include your days, times, prices, and how many can join. Plain words are fine.';
// Every time says am or pm: a bare hour is read as pm (src/domain/setup.ts),
// so "Saturday at 9" would mean 9pm.
const WEEK_EXAMPLE = LANDING_WEEK_EXAMPLE;

function field(body: unknown, key: string): string {
  const value = (body as Record<string, unknown> | undefined)?.[key];
  return typeof value === 'string' ? value.trim() : '';
}

function displaySmsNumber(raw: string): { href: string; label: string; e164: string } | null {
  const phone = normalizePhone(raw);
  if (!phone) return null;
  const label =
    phone.startsWith('+1') && phone.length === 12
      ? `(${phone.slice(2, 5)}) ${phone.slice(5, 8)}-${phone.slice(8)}`
      : phone;
  return { href: `sms:${phone}`, label, e164: phone };
}

const VOICE_SCRIPT = raw(`<script>(function(){
var SR=window.SpeechRecognition||window.webkitSpeechRecognition;
var btn=document.getElementById("week-voice");
var ta=document.getElementById("week");
var status=document.getElementById("week-voice-status");
if(!btn||!ta)return;
if(!SR){btn.hidden=true;if(status)status.textContent="Voice isn't available here, but you can type it in instead.";return;}
var rec=new SR();rec.continuous=true;rec.interimResults=true;var listening=false;var active=false;var heard=false;var base="";
btn.addEventListener("click",function(){if(listening){rec.stop();return;}try{rec.start();}catch(e){btn.hidden=true;if(status)status.textContent="Voice isn't available here, but you can type it in instead.";}});
ta.addEventListener("input",function(){active=false;if(listening)rec.stop();});
rec.onstart=function(){listening=true;active=true;heard=false;base=ta.value;btn.setAttribute("aria-pressed","true");if(status)status.textContent="Listening… tap when you're done";};
rec.onend=function(){listening=false;btn.setAttribute("aria-pressed","false");if(status){if(status.textContent==="Listening… tap when you're done")status.textContent=heard?"Got it! Feel free to edit anything below.":"";}};
rec.onerror=function(){listening=false;btn.setAttribute("aria-pressed","false");btn.hidden=true;if(status)status.textContent="Voice isn't available here, but you can type it in instead.";};
rec.onresult=function(ev){if(!active)return;var fin="",live="";for(var i=0;i<ev.results.length;i++){var r=ev.results[i],t=String(r[0].transcript||"").trim();if(!t)continue;if(!r.isFinal){live+=(live?" ":"")+t;continue;}var lf=fin.toLowerCase(),lt=t.toLowerCase();if(lf&&lt.indexOf(lf)===0)fin=t;else if(!lf||lf.slice(-lt.length)!==lt)fin+=(fin?" ":"")+t;}var said=(fin+(fin&&live?" ":"")+live).trim();if(said)heard=true;ta.value=base+(base&&said&&!/\\s$/.test(base)?" ":"")+said;};
})();</script>`);

const MOBILE_CTA_SCRIPT = raw(`<script>(function(){
var mobile=window.matchMedia("(max-width: 899px)");
var cta=document.getElementById("landing-mobile-cta");
var anchor=document.getElementById("week-cta");
var week=document.getElementById("week");
if(!cta||!anchor)return;
var heroInView=true;
var keyboardOpen=false;
function setVisible(on){
  cta.classList.toggle("is-visible",on);
  cta.setAttribute("aria-hidden",on?"false":"true");
  document.body.classList.toggle("landing-mobile-cta-on",on);
}
function refreshKeyboard(){
  var vv=window.visualViewport;
  keyboardOpen=!!(vv&&vv.height<window.innerHeight-120);
}
function update(){
  if(!mobile.matches||keyboardOpen||document.activeElement===week){
    setVisible(false);
    return;
  }
  setVisible(!heroInView);
}
if("IntersectionObserver"in window){
  new IntersectionObserver(function(entries){heroInView=entries[0].isIntersecting;update();},{threshold:0}).observe(anchor);
}else{
  function scrollFallback(){
    var r=anchor.getBoundingClientRect();
    heroInView=r.bottom>0&&r.top<window.innerHeight;
    update();
  }
  window.addEventListener("scroll",scrollFallback,{passive:true});
  scrollFallback();
}
if(window.visualViewport){
  window.visualViewport.addEventListener("resize",function(){refreshKeyboard();update();});
}
if(week){
  week.addEventListener("focus",function(){setVisible(false);});
  week.addEventListener("blur",function(){refreshKeyboard();update();});
}
mobile.addEventListener("change",update);
refreshKeyboard();
update();
})();</script>`);

/** Whole dollars with a thousands comma, cents only when there are some. */
function landingDollars(cents: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
  }).format(cents / 100);
}

/** The example payment total the "Bring a coach" section works through. */
export const BRING_A_COACH_EXAMPLE_CENTS = 100_000;

/** Only while an invite can lower a fee (COACH_INVITE_LINKS=credit): with
 * the switch unset or "on" no fee changes, so the page says nothing about
 * it. Every figure comes from the constants and functions that do the
 * arithmetic, so the page cannot drift from what a coach gets. */
function renderBringACoach() {
  const share = `${INVITE_CREDIT_BPS / 100}%`;
  const rate = platformFeePercent();
  const wait = INVITE_CREDIT_WAIT_DAYS === 7 ? 'a week' : `${INVITE_CREDIT_WAIT_DAYS} days`;
  const fee = standardFeeCents(BRING_A_COACH_EXAMPLE_CENTS);
  const off = inviteCreditCents(fee);
  const cap = capStillLowers();
  return html`<section class="price" id="bring-a-coach">
        <h2>Bring a coach you know</h2>
        <p class="price-lede">Your fee goes down while they coach here.</p>
        ${feePicture('Our fee')}
        <p>Once clients can pay you, you get an invite link to send yourself. On each payment their clients make, ${share} of our fee comes off our fee on your own client payments, ${wait} later. Their fee stays the same.${cap ? ` ${cap}` : ''}</p>
        <p class="bring-example">For example: a coach you invited is paid ${landingDollars(BRING_A_COACH_EXAMPLE_CENTS)} in a month. We keep ${landingDollars(fee)} of it as our ${rate}, and ${landingDollars(off)} comes off your fees.</p>
        <p>The coach you invite gets ${landingDollars(INVITE_WELCOME_CENTS)} off our fee on their first client payments.</p>
        <p class="fine">Nothing is paid out, and a sign-up alone changes nothing. Coaches they invite do not count for you. Up to ${INVITE_COUNTED_MAX} coaches count. A refunded payment stops counting. We may change or end this and will say so on your Payments screen first.</p>
      </section>`;
}

const BRING_A_COACH_FAQ = `<dt>Do I get paid for inviting coaches?</dt>
          <dd>No. Nothing is paid out. Your fee goes down while coaches you invited are paid here.</dd>`;

export function inviteRequestMailto(): string {
  const subject = encodeURIComponent(INVITE_MAIL_SUBJECT);
  return `mailto:${SUPPORT_EMAIL}?subject=${subject}`;
}

// ---- The invite page (SPEC.md §9.6) ----

/** The landing page as a person who opened a coach's invite link sees it,
 * while COACH_INVITE_PAGE is on: who invited them on top, and in place of
 * the week box a form that texts them a link to start. Not a screen of its
 * own: the landing page with the invite on it. */
interface InvitePage {
  code: string;
  invite: FoundInvite;
  /** The form, with what was typed and what to fix; or the link was sent. */
  state: { sent: false; phone?: string; error?: string } | { sent: true; phone: string; devLink: string | null };
}

const INVITE_START_TEMPLATE = 'invite-start';
const START_LINK_WORDS = "Here's your link to start. It works once, for 24 hours:";
const START_LINK_SHORT = 'Your link to start:';
const PHONE_UNCLEAR = 'Enter your mobile number, like (555) 555-0100.';
const PHONE_NOT_TEXTABLE = 'We text only US and Canadian mobile numbers. Sign up with email instead.';
const RESEND_TOO_SOON = 'Wait about a minute before sending another.';
const TEXT_CAPPED = 'Too many texts to this number today. Try again tomorrow, or sign up with email.';
const TEXT_BUSY = "We can't text right now. Try again later, or sign up with email.";
const TEXT_REFUSED = "We couldn't text that number. Sign up with email instead.";
const TEXT_FAILED = "We couldn't send a text just now. Try again in a minute.";

/** The one text a person asks for on an invite page: a link to start.
 * Nothing in it is written by a coach, so a link cannot be used to put
 * someone's words in a text to any number. */
function startLinkText(token: string): string {
  const url = `${appBaseUrl()}/start/${token}`;
  const words = `${START_LINK_WORDS} ${url}`;
  return fitsOneSegment(words, INVITE_START_TEMPLATE) ? words : `${START_LINK_SHORT} ${url}`;
}

/** The same text for a number that already has an account: no start link,
 * a way to sign in. The page says the same either way. */
function signInLinkText(): string {
  return `You already have an account. Sign in here: ${appBaseUrl()}/signin`;
}

/** The box in the hero on the invite page: the form, the link sent, or
 * the words for a link that cannot let in more coaches. */
function inviteStartBox(view: InvitePage): SafeHtml {
  const action = `/i/${view.code}/text`;
  if (view.state.sent) {
    const { phone, devLink } = view.state;
    return html`<div class="box invite-start" id="start-link" role="status">
        <p class="invite-start-title"><strong>Check your texts.</strong></p>
        <p>We texted your link to ${displayPhone(phone)}. Tap it on your phone. It works once, for 24 hours.</p>
        ${devLink
          ? html`<p class="field-hint">Texts are not delivered in development. Your link: <a href="${devLink}">${devLink}</a></p>`
          : raw('')}
        <form method="post" action="${action}">
          <input type="hidden" name="phone" value="${phone}" />
          <input type="hidden" name="resend" value="1" />
          <button type="submit" id="week-cta">Send it again</button>
        </form>
        <p class="form-alt">Wrong number? <a href="/i/${view.code}">Change it</a></p>
      </div>`;
  }
  if (view.invite.full) {
    return html`<div class="box invite-start" id="start-link">
        <p>${INVITE_LINK_FULL}</p>
        <p class="invite-note"><a href="${inviteRequestMailto()}">Ask us for an invite</a></p>
      </div>`;
  }
  const { phone, error } = view.state;
  return html`<form class="box invite-start" id="start-link" method="post" action="${action}">
      <label for="mobile">Your mobile</label>
      <input id="mobile" name="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="(555) 555-0100" value="${phone ?? ''}" required />
      ${error ? html`<p class="error" role="alert">${error}</p>` : raw('')}
      <button type="submit" id="week-cta">Text me my link</button>
      <p class="field-hint">We'll text this number one link to start. It works once, for 24 hours. US and Canadian mobiles only. Message and data rates may apply. <a href="/terms#sms">SMS Terms</a> · <a href="/privacy">Privacy</a></p>
    </form>`;
}

/** What follows from signing up with this invite, once an invite can lower
 * a fee: the sign-up forms' own words (inviteNotice). While an invite
 * changes no fee those words only say who invited them, which the page
 * already says on top. */
function inviteAbout(invite: FoundInvite): SafeHtml {
  if (invite.canCount === undefined || invite.full) return raw('');
  const notice = inviteNotice(invite);
  if (!notice) return raw('');
  return html`<div class="invite-about">
      <h2>About ${shownCoachName(invite.inviterName)}'s invite</h2>
      ${notice}
    </div>`;
}

function renderLanding(view: InvitePage | null = null): string {
  const sms = displaySmsNumber(coachatronSmsNumber());
  const bringACoach = coachInviteStage() === 'credit' && !view;
  const inviteMail = inviteRequestMailto();
  const inviteNote = html`Coachatron is invite-only while we test. Have an invite? Go ahead and set up. No invite yet? <a href="${inviteMail}">Ask us for one</a>.`;
  // The invite-only notes ask for an invite; a person on the invite page has one.
  const inviteOnlyNotes = coachInvitesOn() && !view;
  const inviter = view ? shownCoachName(view.invite.inviterName) : null;
  const cta = view ? { href: '#start-link', label: 'Get my link' } : { href: '#week', label: 'Set it up' };
  return landingPage(
    inviter ? `${inviter} invited you to Coachatron` : HOME_SEO_TITLE,
    HOME_SEO_DESCRIPTION,
    html`<header class="site-header">
      <div class="site-header-inner">
        <a class="site-brand" href="/">Coachatron</a>
        <nav class="site-nav" aria-label="On this page">
          <a href="#how-it-works">How it works</a>
          <a href="#pricing">Pricing</a>
          <a href="#questions">Questions</a>
          <a href="/make-it-pay">Make it pay</a>
        </nav>
        <div class="site-header-actions">
          <a class="header-cta" href="${cta.href}">${cta.label}</a>
          <a class="btn-outline" href="/signin">Sign in</a>
        </div>
      </div>
    </header>
    <div class="wrap">
      <div class="hero">
        <div>
          <div class="kicker">${inviter ? `${inviter} invited you to Coachatron` : 'For coaches and trainers'}</div>
          <h1><span class="headline-line">Say your week.</span><span class="headline-line">Start taking bookings.</span></h1>
          <p class="lede">${DESCRIPTION}</p>
          ${view
            ? html`${inviteStartBox(view)}
              ${inviteAbout(view.invite)}
              <p class="form-alt">Prefer email? <a href="/signin">Sign up with email</a></p>`
            : html`<form class="box" method="post" action="/start">
            <label for="week">Tell us about your week</label>
            <div class="week-field">
              <div class="week-input-row">
                <textarea id="week" name="text" rows="5" placeholder="${WEEK_EXAMPLE}"></textarea>
                <button type="button" id="week-voice" class="week-voice" aria-label="Talk instead of typing"><span class="week-voice-glyph" aria-hidden="true">🎙</span><span class="week-voice-text">Talk instead of typing</span></button>
              </div>
              <p class="field-hint">${FIELD_HINT}</p>
              <p id="week-voice-status" class="voice-status" aria-live="polite"></p>
            </div>
            <button type="submit" id="week-cta" data-umami-event="signup-click">Set it up</button>
            ${inviteOnlyNotes ? html`<p class="invite-note">${inviteNote}</p>` : raw('')}
          </form>
          <p class="form-alt">Prefer forms? <a href="/signin">Set up with a form instead</a></p>`}
          ${sms && !view
            ? html`<div class="sms-card">
                <strong>Or just text it</strong>
                <p class="sms-card-detail">Text your week to this number and we&rsquo;ll set it up with you.</p>
                <a class="sms-number" href="${sms.href}">${sms.label}</a>
                <input class="sms-number-digits" id="landing-sms-number" type="text" readonly tabindex="-1" value="${sms.e164}" aria-hidden="true" />
                <button type="button" class="sms-copy" onclick="${COPY_SMS_NUMBER_SCRIPT}">Copy number</button>
                ${landingSmsDisclosure()}
              </div>`
            : raw('')}
        </div>
        ${renderLandingPhonePreview()}
      </div>
      ${LANDING_PREVIEW_SCRIPT}
      <section class="steps" id="how-it-works">
        <h2>How it works</h2>
        <ol>
          <li><strong>Say it</strong><span>One box, or one text. What you coach, how long, how many, the price, your days.</span></li>
          <li><strong>Check it</strong><span>We show what we understood and ask about anything missing. We never guess a price. Nothing goes live until you tap Publish.</span></li>
          <li><strong>Share it</strong><span>Clients pick a time and pay. No app. No account.</span></li>
        </ol>
      </section>
      <section class="faq" id="questions">
        <h2>Questions</h2>
        <dl>
          <dt>Is there a setup wizard?</dt>
          <dd>No. One box, or one text, and you're started.</dd>
          <dt>Do I need a password?</dt>
          <dd>No. Your email or phone is the sign-in.</dd>
          <dt>Do clients need an app?</dt>
          <dd>No. They pick a time and pay on your link.</dd>
          ${bringACoach ? raw(BRING_A_COACH_FAQ) : raw('')}
        </dl>
      </section>
      <section class="price" id="pricing">
        <h2>Pricing</h2>
        <p class="price-lede">Free to start. We only take ${platformFeePercent()} when a client pays you${platformFeeCapWords()}.</p>
        <p>Money goes straight to your own account. We never hold it. Card processing is extra, on top.</p>
      </section>
      ${bringACoach ? renderBringACoach() : raw('')}
      <section class="landing-close" aria-label="Get started">
        <p class="closing-cta">${view
          ? html`<a href="#start-link">Ready to try? Get your link.</a>`
          : html`<a href="#week">Ready? Tell us your week.</a>`}</p>
        ${inviteOnlyNotes
          ? html`<p class="invite-note invite-note-compact">Invite-only while we test. <a href="${inviteMail}">Ask us for one</a>.</p>`
          : raw('')}
        <a class="action" href="${cta.href}">${cta.label}</a>
      </section>
      <footer class="colophon">
        <p>Already set up? <a href="/signin">Sign in</a></p>
        <p>Prefer forms? <a href="/signin">Set up with a form instead</a></p>
        <p>Looking for ideas? <a href="/make-it-pay">Find what you love. Make it pay.</a></p>
        <p>Teach private lessons? <a href="${PRIVATE_LESSONS_PATH}">Private lesson scheduling with Coachatron</a></p>
      </footer>
    </div>
    <div class="landing-mobile-cta" id="landing-mobile-cta" aria-hidden="true">
      <a href="${cta.href}">${cta.label}</a>
    </div>
    ${view ? raw('') : VOICE_SCRIPT}
    ${MOBILE_CTA_SCRIPT}`,
    // The invite page names no canonical address and carries no visitor
    // counter: its address holds the invite link's code.
    view ? {} : { canonicalPath: '/', jsonLd: softwareApplicationJsonLd() },
  );
}

landingRouter.get('/', (_req, res) => {
  res.status(200).send(renderLanding());
});

// The invite page's routes (SPEC.md §9.6). While it is off no route below
// is matched: a matched route answers an OPTIONS request, and refuses an
// address it cannot decode, before its handler runs, so the check is here
// and the coach routes (coachInvite.ts) answer as they do without it.
const invitePageRouter = Router();
invitePageRouter.use((_req, _res, next) => (coachInvitePageOn() ? next() : next('router')));
landingRouter.use(invitePageRouter);

// A coach's invite link. /i/none is the coach routes' own. As there, every
// look counts against the address that asks, a link that works leaves its
// code in the cookie (so "Sign up with email" still carries it), and the
// link is logged as /i/:token.
invitePageRouter.get('/i/:code', async (req, res, next) => {
  const code = String(req.params.code);
  if (code === 'none') {
    next();
    return;
  }
  const db = getDb();
  if (!(await takeRequest(db, INVITE_LOOKUP_LIMITS, clientKey(req)))) {
    tooManyLookups(res);
    return;
  }
  const invite = await findInvite(db, code);
  if (!invite) {
    res.status(410).send(linkNotWorkingPage());
    return;
  }
  res.setHeader('Set-Cookie', serializeCookie(INVITE_COOKIE, code, INVITE_COOKIE_MAX_AGE));
  res.status(200).send(renderLanding({ code, invite, state: { sent: false } }));
});

// "Text me my link": one text to the number the person typed, which they
// asked for themselves, like a sign-in code. A new person gets a link to
// start that carries the invite; a number that already has an account gets
// a way to sign in, and the page says the same either way. The same limits
// as a sign-in code hold (codeRequestRefusal), and the start link is kept
// only once its text has gone out.
invitePageRouter.post('/i/:code/text', async (req, res) => {
  const code = String(req.params.code);
  const db = getDb();
  if (!(await takeRequest(db, INVITE_LOOKUP_LIMITS, clientKey(req)))) {
    tooManyLookups(res);
    return;
  }
  const invite = await findInvite(db, code);
  if (!invite) {
    res.status(410).send(linkNotWorkingPage());
    return;
  }
  const typed = field(req.body, 'phone');
  const again = (status: number, error: string) => {
    res.status(status).send(renderLanding({ code, invite, state: { sent: false, phone: typed, error } }));
  };
  const phone = normalizePhone(typed);
  if (!phone) {
    again(422, PHONE_UNCLEAR);
    return;
  }
  if (!canText(phone)) {
    again(422, PHONE_NOT_TEXTABLE);
    return;
  }
  const existing = await findCoachByPhone(db, phone);
  // Not a coach yet and not on the list: only this link lets them ask, and
  // the ask counts for the coach whose link it is.
  const refused = await codeRequestRefusal(db, req, invite, !existing && !isInvited({ kind: 'phone', phone }));
  if (refused) {
    again(refused.status, refused.error);
    return;
  }
  if (await isOptedOut(db, phone)) {
    again(422, optedOutNotice('first, or sign up with email'));
    return;
  }
  if (field(req.body, 'resend') === '1' && !(await takeRequest(db, SIGNIN_RESEND_LIMITS, contactKey({ kind: 'phone', phone })))) {
    again(429, RESEND_TOO_SOON);
    return;
  }
  const token = existing ? null : newStartToken();
  let outcome: SendOutcome | 'failed';
  try {
    outcome = await sendText(db, {
      to: phone,
      body: token ? startLinkText(token) : signInLinkText(),
      // The link signs a person in: message_log keeps the words, not the link.
      logBody: token ? startLinkText('[link]') : signInLinkText(),
      coachId: null,
      template: INVITE_START_TEMPLATE,
      perRecipientDailyMax: OTP_DAILY_MAX_PER_CONTACT,
      visitor: 'always',
    });
  } catch (err) {
    console.error('invite page text not sent:', err instanceof Error ? err.message : err);
    outcome = 'failed';
  }
  if (outcome === 'sent') {
    if (token) await saveStartLink(db, token, phone, '', new Date(), invite.inviterId);
    // Texts are captured in development and reach no phone, so the page
    // shows the link there; nowhere else.
    const devLink = token && textsAreCaptured() ? `${appBaseUrl()}/start/${token}` : null;
    res.status(200).send(renderLanding({ code, invite, state: { sent: true, phone, devLink } }));
    return;
  }
  if (outcome === 'capped') again(429, TEXT_CAPPED);
  else if (outcome === 'busy') again(429, TEXT_BUSY);
  else if (outcome === 'refused') again(422, TEXT_REFUSED);
  else again(502, TEXT_FAILED);
});

landingRouter.post('/start', async (req, res) => {
  if (!(await takeRequest(getDb(), START_BOX_LIMITS, clientKey(req)))) {
    res.status(429).send(
      page(
        'Slow down',
        html`<h1>Too many tries.</h1>
          <p class="muted">Wait a few minutes, then try again.</p>
          <a class="action" href="/">Say your week</a>`,
      ),
    );
    return;
  }
  const text = field(req.body, 'text');
  if (!text) {
    res.setHeader('Set-Cookie', clearCookie(START_COOKIE));
    res.redirect(303, '/signin');
    return;
  }
  res.setHeader('Set-Cookie', serializeCookie(START_COOKIE, encodeStartCookie(text), START_COOKIE_MAX_AGE));
  res.redirect(303, '/signin');
});

const TZ_SCRIPT = raw(
  `<script>try{var t=document.getElementById('tz');if(t&&!t.value)t.value=Intl.DateTimeFormat().resolvedOptions().timeZone||''}catch(e){}</script>`,
);

function smsConsentChecked(body: unknown): boolean {
  const value = (body as Record<string, unknown> | undefined)?.sms_consent;
  return value === '1' || value === 'on' || value === true;
}

const TRY_AGAIN = 'That did not go through. Tap Continue to try again.';
/** The unique index on a coach's email (migration 0011). */
const EMAIL_INDEX = 'coach_email_unique';

/** The constraint a unique violation names ('' when it names none), or null for any other error. */
function uniqueViolation(err: unknown): string | null {
  if (typeof err !== 'object' || err === null || (err as { code?: unknown }).code !== '23505') return null;
  const constraint = (err as { constraint?: unknown }).constraint;
  return typeof constraint === 'string' ? constraint : '';
}

function gonePage(): string {
  return page(
    'Link expired',
    html`<h1>That link is done.</h1>
      <p class="muted">Start again from the home page.</p>
      <a class="action" href="/">Say your week</a>`,
  );
}

/** The invite a start link's form names: the one the link was asked for
 * with on an invite page (its notice field then signed over the link
 * itself), or else the invite link this person opened, as its cookie
 * holds it. The start link's own invite comes first: it is the one this
 * person asked with, and on another phone there is no cookie. */
async function startLinkInvite(
  req: Request,
  inviterId: number | null,
  token: string,
): Promise<{ invite: FoundInvite | null; boundTo: string | undefined } | null> {
  if (inviterId !== null) return { invite: await findInviteByInviter(getDb(), inviterId), boundTo: startInviteKey(token) };
  const invite = await visitorInvite(req);
  return { invite, boundTo: undefined };
}

/** `notice`: the notice for a person who opened a coach's invite link that
 * can let them in, as on the sign-in page, with the field that says which
 * notice this form showed (inviteOnForm). */
function renderStartForm(
  token: string,
  values: { name?: string; email?: string; tz?: string },
  error?: string,
  notice: InviteOnForm | null = null,
): string {
  return page(
    'Your name',
    html`<h1>Your name</h1>
      ${notice?.line ?? raw('')}
      <p class="muted">We already have your phone from the text. Then we'll show your week.</p>
      <form method="post" action="/start/${token}">
        <label for="name">Your name</label>
        <input id="name" name="name" autocomplete="name" value="${values.name ?? ''}" required />
        <label for="email">Email (optional)</label>
        <input id="email" name="email" type="email" autocomplete="email" value="${values.email ?? ''}" />
        <input id="tz" name="tz" type="hidden" value="${values.tz ?? ''}" />${notice?.field ?? raw('')}
        <p class="muted">Check the box to get your page link and a link to set up payments by text when you go live.</p>
        ${smsConsentCheckbox()}
        <button type="submit">Continue</button>
      </form>
      ${error ? html`<p class="error">${error}</p>` : raw('')}
      ${TZ_SCRIPT}`,
  );
}

landingRouter.get('/start/:token', async (req, res) => {
  const token = typeof req.params.token === 'string' ? req.params.token : '';
  const db = getDb();
  const link = await getOpenStartLink(db, token);
  if (!link) {
    res.status(410).send(gonePage());
    return;
  }
  const existing = await findCoachByPhone(db, link.phone);
  const held = existing ? null : await startLinkInvite(req, link.inviterId, token);
  res.status(200).send(renderStartForm(token, {}, undefined, held ? inviteOnForm(req, held.invite, { start: token }, held.boundTo) : null));
});

landingRouter.post('/start/:token', async (req, res) => {
  const token = typeof req.params.token === 'string' ? req.params.token : '';
  const name = field(req.body, 'name');
  const email = field(req.body, 'email');
  const tz = field(req.body, 'tz');
  const db = getDb();
  const open = await getOpenStartLink(db, token);
  if (!open) {
    res.status(410).send(gonePage());
    return;
  }
  const existing = await findCoachByPhone(db, open.phone);
  // The invite this start link was asked for with, or else a coach's
  // invite link this person opened, if it still works. A coach who already
  // has an account needs none.
  const held = existing ? null : await startLinkInvite(req, open.inviterId, token);
  const invite = held?.invite ?? null;
  const notice = held ? inviteOnForm(req, invite, { start: token }, held.boundTo) : null;
  if (!existing && !name) {
    res.status(422).send(renderStartForm(token, { name, email, tz }, 'Enter your name.', notice));
    return;
  }
  // The optional email stays unproved, and must not be on another account.
  // Checked before the link is used, so the coach can fix it and try again
  // with the same link.
  const extraEmail = existing ? null : normalizeEmail(email);
  // The list is asked about the phone alone, which the text proved. The
  // email typed here is not proved, so it does not put them on the list.
  if (!existing && !signupAllowed(open.phone, '')) {
    // Not on the list: an invite link that can still let someone in does.
    const refusal = inviteRefusal(invite);
    if (refusal) {
      res.status(422).send(renderStartForm(token, { name, email, tz }, refusal, notice));
      return;
    }
  }
  const holder = extraEmail ? await findCoachHoldingEmail(db, extraEmail) : null;
  if (holder) {
    res.status(422).send(renderStartForm(token, { name, email, tz }, emailTakenNotice(holder), notice));
    return;
  }
  const consumed = await consumeStartLink(db, token);
  if (!consumed) {
    res.status(410).send(gonePage());
    return;
  }
  // The phone is proven by the text that sent this link. The box is what
  // allows the texts after this one (SPEC.md §10).
  if (smsConsentChecked(req.body)) {
    await recordConsent(db, consumed.phone, '/start', {
      ip: typeof req.ip === 'string' ? req.ip : null,
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
    });
  }
  let coach: CoachRow | null = existing;
  // Two tries: the handle (picked from the name) or the phone can be taken
  // between the check and the insert by a coach signing up at the same time.
  for (let attempt = 0; !coach && attempt < 2; attempt += 1) {
    try {
      coach = await createCoach(db, {
        phone: consumed.phone,
        name,
        email: extraEmail ?? '',
        emailVerified: false,
        tz: isValidTimeZone(tz) ? tz : DEFAULT_TZ,
        // Recorded only when the form named the coach who invited them,
        // with the notice that form showed.
        invite: held ? signUpInvite(req, invite, held.boundTo) : null,
      });
    } catch (err) {
      if (err instanceof CoachInviteRequired) {
        // The invite link let in its last coach between the check above and
        // here. The start link was used a moment ago, so it is put back.
        await reopenStartLink(db, token);
        res.status(422).send(renderStartForm(token, { name, email, tz }, err.message));
        return;
      }
      const constraint = uniqueViolation(err);
      if (constraint === null) throw err;
      if (constraint === EMAIL_INDEX) {
        await reopenStartLink(db, token);
        // Said the same way as when the email was already taken above.
        const taken = extraEmail ? await findCoachHoldingEmail(db, extraEmail) : null;
        res.status(422).send(renderStartForm(token, { name, email, tz }, emailTakenNotice(taken ?? { email_verified: false }), notice));
        return;
      }
      // The phone was proven by the text with this link, so the coach who
      // now has it is this coach; otherwise the next try picks another handle.
      coach = await findCoachByPhone(db, consumed.phone);
    }
  }
  if (!coach) {
    await reopenStartLink(db, token);
    res.status(422).send(renderStartForm(token, { name, email, tz }, TRY_AGAIN, notice));
    return;
  }
  const session = await createCoachSession(db, coach.id);
  const cookies = [serializeCookie(SESSION_COOKIE, session, 30 * 24 * 60 * 60)];
  // Signed in: an invite link they opened has been used, or was not needed.
  const signedIn = () => [...cookies, ...clearInviteCookie(req)];
  // A link asked for on an invite page carries no week: the coach says it
  // next, on Schedule. Nothing is read, so the model is not called.
  if (!consumed.text.trim()) {
    res.setHeader('Set-Cookie', signedIn());
    res.redirect(303, '/app/schedule?setup=1');
    return;
  }
  const result = await handleSetupMessage(db, coach, consumed.text, 'web');
  cookies.push(serializeStartCookieAfterSetup(consumed.text, result.kind));
  res.setHeader('Set-Cookie', signedIn());
  const error = result.kind === 'cap' ? '&e=cap' : result.kind === 'error' ? '&e=read' : '';
  res.redirect(303, `/app/schedule?setup=1${error}`);
});
