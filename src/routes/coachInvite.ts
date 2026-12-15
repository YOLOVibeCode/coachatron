import { Router, type Request, type RequestHandler, type Response } from 'express';
import {
  coachInviteStage,
  INVITE_COUNTED_MAX,
  INVITE_CREDIT_BPS,
  INVITE_CREDIT_WAIT_DAYS,
  INVITE_WELCOME_CENTS,
  platformFeeCapCents,
} from '../config.js';
import { getDb, type DbClient } from '../db/client.js';
import { feeReductionsPaused, planFeeCheckout, standardFeeCents } from '../domain/feeCredit.js';
import {
  answerInviteNotice,
  fiveRulesShown,
  hasFeeCreditRow,
  inviteCreditCents,
  inviterToAnswer,
  noticeField,
  noticeShown,
  rulesField,
  type NoticeShown,
} from '../domain/inviteCredit.js';
import {
  acceptInviteRules,
  canInvite,
  coachInvitesOn,
  countAdmitted,
  findInvite,
  getInviteCode,
  getInviteLink,
  INVITE_COOKIE,
  INVITE_COOKIE_MAX_AGE,
  INVITE_LOOKUP_LIMITS,
  inviteAdmitLimit,
  inviteFromCookies,
  listJoined,
  listJoinedNames,
  makeInviteLink,
  replaceInviteLink,
  shownCoachName,
  turnOffInviteLink,
  usableInvite,
  type FoundInvite,
} from '../domain/invites.js';
import { appBaseUrl } from '../domain/payments.js';
import { clientKey, takeRequest } from '../domain/requestLimits.js';
import { dropStartLinkInvite, isStartToken } from '../domain/startLink.js';
import { clearCookie, parseCookies, serializeCookie } from '../lib/cookies.js';
import { html, page, raw, type SafeHtml } from '../lib/html.js';
import { formatCoachDollars } from '../lib/time.js';
import { inviteByTextRoutes } from './inviteByText.js';

/** A coach's invite link (SPEC.md §9.6): the address a coach sends to a
 * coach they know, the "Invite a coach to Coachatron" block on Payments
 * (screen 7) that makes, replaces and turns off that link, the notice the
 * sign-up forms show a person who opened one, and the card on Payments
 * that asks a coach who joined before an invite could lower a fee. No
 * screen of its own.
 *
 * Coachatron sends and writes nothing for an invite: the block holds no
 * text or email link, no message for the coach to send, and no field for
 * another person's phone number or email.
 *
 * While COACH_INVITE_LINKS is "on" an invite changes no fee, and every
 * word here is as it was. Once it is "credit" an invite can lower a fee,
 * and the notice, the block and the card say what that means. Nothing they
 * say is a total, a count of payments, or what any one coach is paid. */

// ---- The numbers the screens say, each written from its constant ----

/** "25%": the share of Coachatron's fee on a payment to an invited coach. */
const SHARE = `${INVITE_CREDIT_BPS / 100}%`;
/** "a week": how long after a payment it first lowers a fee. */
const WAIT = INVITE_CREDIT_WAIT_DAYS === 7 ? 'a week' : `${INVITE_CREDIT_WAIT_DAYS} days`;
/** "$10": what comes off Coachatron's own fee for an invited coach. */
const WELCOME = formatCoachDollars(INVITE_WELCOME_CENTS);

/** While a monthly cap is set (SPEC.md §9.3): that what comes off still
 * lowers what a coach who reaches the cap pays, since the fee credit they
 * use counts toward it. Empty with no cap. */
export function capStillLowers(): string {
  const cap = platformFeeCapCents();
  return cap === null ? '' : `If you reach ${formatCoachDollars(cap)} a month, what comes off still lowers what you pay.`;
}

// ---- The fee picture ----

/** The example payment the fee picture is drawn for: $100. */
export const FEE_PICTURE_CENTS = 10_000;

/**
 * Coachatron's fee on one example payment, as two bars drawn to scale: the
 * fee when a client pays the invited coach, and the fee on the inviting
 * coach's own payment of the same amount a week later, with the part they
 * no longer pay as a dashed outline. It shows how one payment works, not
 * what anyone will save: no total, no count of coaches, no projection.
 *
 * Every figure comes from the arithmetic the checkout uses
 * (standardFeeCents, inviteCreditCents, planFeeCheckout), so the picture
 * cannot drift from what a coach is charged. `fee` is how the page names the
 * fee: "Our fee" on the landing page, "Coachatron's fee" on Payments.
 * Nothing when the example would lower no fee.
 */
export function feePicture(fee: 'Our fee' | "Coachatron's fee"): SafeHtml {
  const full = standardFeeCents(FEE_PICTURE_CENTS);
  const plan = planFeeCheckout(FEE_PICTURE_CENTS, inviteCreditCents(full));
  if (!plan) return raw('');
  const paidPart = Math.round((plan.feeCents * 100) / full);
  const later = `${WAIT.charAt(0).toUpperCase()}${WAIT.slice(1)} later`;
  return html`<figure class="fee-picture">
      <figcaption>${fee} on a ${formatCoachDollars(FEE_PICTURE_CENTS)} payment</figcaption>
      <p class="fee-picture-who">A client pays the coach you invited</p>
      <div class="fee-picture-row">
        <div class="fee-picture-bar" aria-hidden="true"><span class="fee-picture-fee" style="width:100%"></span></div>
        <p class="fee-picture-figure">${formatCoachDollars(full)}</p>
      </div>
      <p class="fee-picture-who">${later}, a client pays you</p>
      <div class="fee-picture-row">
        <div class="fee-picture-bar" aria-hidden="true"><span class="fee-picture-fee" style="width:${paidPart}%"></span><span class="fee-picture-off" style="width:${100 - paidPart}%"></span></div>
        <p class="fee-picture-figure">${formatCoachDollars(plan.feeCents)}<span class="fee-picture-off-label">${formatCoachDollars(plan.useCents)} off</span></p>
      </div>
    </figure>`;
}

// ---- The link, and the person who opened it ----

/** The address a coach sends: https://coachatron.com/i/<code>. */
export function inviteLinkUrl(code: string): string {
  return `${appBaseUrl()}/i/${code}`;
}

/** Signs a person up without the invite they hold: it clears the cookie. */
const WITHOUT_INVITE = '/i/none';

/** The sign-up forms past the sign-in page that show the invite line, each
 * by the word "Sign up without this invite" carries for it. The address
 * comes back to that form, so a person part of the way through keeps the
 * phone or email they have already proved. */
const STEP_FORMS = { profile: '/signin/profile', confirm: '/signin/confirm-phone' } as const;

/** Where the invite line is shown: the sign-in page, one of the forms
 * above, or the start form, with its start link's token. */
export type InviteNoticePlace = 'signin' | keyof typeof STEP_FORMS | { start: string };

/** The address "Sign up without this invite" has on that form. */
function withoutInviteHref(place: InviteNoticePlace): string {
  if (place === 'signin') return WITHOUT_INVITE;
  if (typeof place === 'string') return `${WITHOUT_INVITE}?step=${place}`;
  return isStartToken(place.start) ? `${WITHOUT_INVITE}?start=${place.start}` : WITHOUT_INVITE;
}

/** Where that address goes on to: the start form when `start` is shaped
 * like a start link's token, else one of the two forms above when `step`
 * is exactly its word, else sign-in. Nowhere else: the query is whatever
 * was sent, and a list of values, another path or another site's address
 * is none of these. */
function formWithoutInvite(query: Request['query']): string {
  const { start, step } = query;
  if (isStartToken(start)) return `/start/${start}`;
  // Only the two words themselves: "constructor" and the like name no form.
  if (typeof step === 'string' && Object.hasOwn(STEP_FORMS, step)) return STEP_FORMS[step as keyof typeof STEP_FORMS];
  return '/signin';
}

/** The invite this visitor holds, if it still works. The database is read
 * only when invite links are on and the request carries the cookie, so a
 * page that shows this needs no database for anyone else. */
export async function visitorInvite(req: Request): Promise<FoundInvite | null> {
  if (coachInviteStage() === 'off' || !parseCookies(req.headers.cookie)[INVITE_COOKIE]) return null;
  return inviteFromCookies(getDb(), req.headers.cookie);
}

/** Which notice the sign-up forms show for an invite once an invite can
 * lower a fee: the long one while another coach can still count for the
 * inviting coach, else the short one. Null while an invite changes no fee:
 * the invite was then read without that count, and the forms say only who
 * invited the person. */
function noticeFor(invite: FoundInvite): NoticeShown | null {
  if (invite.canCount === undefined) return null;
  return invite.canCount ? 'long' : 'short';
}

/** The words of the notice. The inviting coach's name is said as it is
 * cleaned (shownCoachName), every time. */
function noticeWords(invite: FoundInvite): string {
  const name = shownCoachName(invite.inviterName);
  const invited = `${name} invited you to Coachatron.`;
  const notice = noticeFor(invite);
  if (notice === null) return invited;
  const ownFee = `Coachatron also takes ${WELCOME} off its own fee on your first client payments.`;
  if (notice === 'short') return `${invited} ${ownFee}`;
  return (
    `${invited} If you sign up with this link, ${name}'s Coachatron fee goes down: ${SHARE} of Coachatron's fee on each payment your clients make to you comes off ${name}'s own fee. ` +
    `It costs you nothing and your fee stays the same. From it, ${name} can tell about how much you are paid in total, and nothing else about your clients or sessions. ${ownFee}`
  );
}

/** The notice a sign-up form shows a person whose invite can let them in:
 * who invited them and, once an invite can lower a fee, what follows from
 * signing up with it (noticeWords). Where anyone may sign up, it also
 * offers to go on without the invite, back on the form it is shown on
 * (`shownOn`). Nothing for no invite, or one that cannot let in more
 * coaches (usableInvite): that one is not recorded either. */
export function inviteNotice(invite: FoundInvite | null, shownOn: InviteNoticePlace = 'signin'): SafeHtml | null {
  const usable = usableInvite(invite);
  if (!usable) return null;
  return html`<p class="muted invite-notice">${noticeWords(usable)}${
    coachInvitesOn() ? raw('') : html` <a href="${withoutInviteHref(shownOn)}">Sign up without this invite</a>`
  }</p>`;
}

/** The field a form that can make the account carries to say which notice
 * it showed (noticeField). */
const NOTICE_FIELD = 'invite_notice';

/** The code of the invite link this visitor holds, as their cookie has it. */
function heldCode(req: Request): string | undefined {
  return parseCookies(req.headers.cookie)[INVITE_COOKIE];
}

/** What a form that can make the account shows for an invite: the notice
 * above the form, and inside the form a hidden field that says which
 * notice that was and for which link. The field is empty while an invite
 * changes no fee.
 *
 * `boundTo`: what the field is signed over. The code of the link the
 * visitor's cookie holds, unless the invite came with a start link texted
 * from an invite page (startInviteKey), which carries no code. */
export interface InviteOnForm {
  line: SafeHtml;
  field: SafeHtml;
}

export function inviteOnForm(
  req: Request,
  invite: FoundInvite | null,
  shownOn: InviteNoticePlace,
  boundTo: string | undefined = heldCode(req),
): InviteOnForm | null {
  const usable = usableInvite(invite);
  const line = inviteNotice(usable, shownOn);
  if (!usable || !line) return null;
  const notice = noticeFor(usable);
  const code = boundTo;
  const field = notice && code ? html`<input type="hidden" name="${NOTICE_FIELD}" value="${noticeField(notice, code)}" />` : raw('');
  return { line, field };
}

/** The invite as a sign-up records it: the one the forms named
 * (usableInvite), with the notice the posted form showed for the link this
 * visitor holds now. A field made for another link, or none, counts as no
 * notice shown. */
export function signUpInvite(
  req: Request,
  invite: FoundInvite | null,
  boundTo: string | undefined = heldCode(req),
): { inviterId: number; shown: NoticeShown | null } | null {
  const usable = usableInvite(invite);
  if (!usable) return null;
  const code = boundTo;
  const field = (req.body as Record<string, unknown> | undefined)?.[NOTICE_FIELD];
  return { inviterId: usable.inviterId, shown: code ? noticeShown(field, code) : null };
}

/** What the start form's notice field is signed over when the invite came
 * with the start link itself (SPEC.md §9.6): that link, as no code travels
 * with it. */
export function startInviteKey(token: string): string {
  return `start:${token}`;
}

/** Added to a response's cookies once the person is signed in: the invite
 * has been used, or was not needed. Nothing when they carry none. */
export function clearInviteCookie(req: Request): string[] {
  return parseCookies(req.headers.cookie)[INVITE_COOKIE] ? [clearCookie(INVITE_COOKIE)] : [];
}

// ---- The block on Payments ----

const PAYMENTS_BLOCK = '/app/payments#invite';
const CHANGE_LINK = '/app/payments/invite';
const ANSWER_NOTICE = '/app/payments/invite-notice';
/** The field a form of the block carries to say that the five rules were
 * above its button (rulesField). */
const RULES_FIELD = 'rules';

/** The Payments address that shows the block in one of its states. Any
 * state opens the block: the request came back from its form. */
function blockIn(state: string): string {
  return `/app/payments?invite=${state}#invite`;
}

/** Copies the link box, as the calendar block on Schedule copies its own
 * (calendar.ts). Where the clipboard API is missing or refused, the older
 * copy command is tried on the selected box, and if that fails too the
 * link is left selected to copy by hand. */
const COPY_INVITE_LINK_SCRIPT =
  "var b=this,i=document.getElementById('invite-link');i.focus();i.select();" +
  "function done(){b.textContent='Copied'}" +
  "function old(){try{if(document.execCommand('copy'))done()}catch(e){}}" +
  "try{navigator.clipboard.writeText(i.value).then(done,old)}catch(e){old()}";

const NOT_YET = 'You can invite a coach once clients can pay you here.';
const INVITE_ONLY_NOW = 'Coachatron is invite-only for now.';
const LINK_LETS_IN = 'Your link lets a coach you know sign up.';
const INTRO_OPEN = 'Know a coach who could use Coachatron? Send them your link.';
const SAME_FEE = 'Inviting a coach does not change your fee.';
/** In place of SAME_FEE once an invite can lower a fee. */
const LOWER_FEE =
  `While you both take payments on Coachatron, ${SHARE} of Coachatron's fee on each payment their clients make comes off Coachatron's fee on your own client payments, starting ${WAIT} after each payment. ` +
  `It only lowers your fee. It is never paid out, and you get nothing for a sign-up alone. A payment that is refunded stops counting. At most ${INVITE_COUNTED_MAX} coaches you invited count. ` +
  'Coachatron may change or end this and will say so here first.';
/** LOWER_FEE, with the cap's sentence before its last while a cap is set. */
function lowerFee(): string {
  const cap = capStillLowers();
  const last = 'Coachatron may change or end this and will say so here first.';
  return cap ? LOWER_FEE.replace(last, `${cap} ${last}`) : LOWER_FEE;
}
const REDUCTIONS_PAUSED = 'Fee reductions are paused right now.';
/** What a coach agrees to by getting a link while an invite changes no fee
 * (INVITE_LINK_RULES_VERSION). */
const INVITE_RULES = [
  'Invite only coaches you know.',
  'One account per coach.',
  'Do not post your link in public.',
  'Do not say what anyone will make or save.',
];
/** The same once an invite can lower a fee (INVITE_RULES_VERSION): one
 * more rule, second. */
const INVITE_RULES_LOWER_FEE = [INVITE_RULES[0], 'Tell them your fee goes down if they join.', ...INVITE_RULES.slice(1)];
const SEND_IT_YOURSELF = 'Send it yourself. Coachatron does not text or email anyone because you invited them.';
const LINK_REPLACED = 'This is your new link. The one before no longer works.';
const LINK_FULL = 'Your link has let in as many coaches as it can for now.';

export interface InviteBlockView {
  /** Clients can pay this coach, so they may have a link. */
  canInvite: boolean;
  /** The coach's link, or null while they have none. */
  link: string | null;
  /** The coaches who signed up with the link, as they are shown. */
  joined: string[];
  /** Sign-up is invite-only. */
  inviteOnly: boolean;
  /** Sign-up is invite-only and this coach's link can let in no more
   * coaches, whether they hold a link now or would get one. */
  full: boolean;
  /** Fee reductions are paused, and the block says so. */
  paused: boolean;
  /** Only once an invite can lower a fee: what the block then also needs. */
  lowerFee?: {
    /** The coach has accepted the five rules. Until they have, a link they
     * hold is not shown: the rules are, to read first. */
    rulesAccepted: boolean;
    /** The coaches who joined while an invite changed no fee and have yet
     * to answer the card on their own Payments screen, listed apart. */
    joinedBefore: string[];
    /** What a form that lists the five rules carries to say so, made for
     * this coach (rulesField). */
    rulesField: string;
  };
}

/** What the block says about the fee. While an invite changes no fee: that
 * it does not, or, for a coach who holds fee credit from a time it did,
 * that reductions are paused. Once it can lower a fee: how, and under it
 * the paused line while the rate reading does not match. */
function feeLines(view: InviteBlockView): SafeHtml {
  const paused = html`<p class="muted">${REDUCTIONS_PAUSED}</p>`;
  if (!view.lowerFee) return view.paused ? paused : html`<p class="muted">${SAME_FEE}</p>`;
  const how = html`${feePicture("Coachatron's fee")}
    <p class="muted">${lowerFee()}</p>`;
  return view.paused
    ? html`${how}
    ${paused}`
    : how;
}

/** Names only: no count, nothing about what a coach who joined is paid,
 * and nothing about which of them count. */
function joinedLines(view: InviteBlockView): SafeHtml {
  const lines: SafeHtml[] = [];
  if (view.joined.length > 0) lines.push(html`<p>Joined with your link: ${view.joined.join(', ')}.</p>`);
  const before = view.lowerFee?.joinedBefore ?? [];
  if (before.length > 0) lines.push(html`<p>Joined before fees could change: ${before.join(', ')}.</p>`);
  return raw(lines.map((line) => line.value).join('\n      '));
}

/** The rules a coach reads above the button that records them. */
function rulesList(view: InviteBlockView): SafeHtml {
  return html`<ul class="invite-rules muted">
        ${(view.lowerFee ? INVITE_RULES_LOWER_FEE : INVITE_RULES).map((rule) => html`<li>${rule}</li>`)}
      </ul>`;
}

/** Inside the form under that list, once an invite can lower a fee: the
 * field that says the form showed the five rules. Only what a form showed
 * is recorded as accepted, so a form drawn under the four rules and sent
 * later records the four. Nothing while an invite changes no fee: the form
 * is then what it always was. */
function rulesShownField(view: InviteBlockView): SafeHtml {
  return view.lowerFee ? html`<input type="hidden" name="${RULES_FIELD}" value="${view.lowerFee.rulesField}" />` : raw('');
}

/** `rules`: the list of rules to show above the button, and the field that
 * says so, for a card whose button records them. */
function confirmCard(opts: {
  question: string;
  effect: string;
  action: string;
  confirm: string;
  keep: string;
  rules?: { list: SafeHtml; field: SafeHtml };
}): SafeHtml {
  return html`<div class="card">
    <p><strong>${opts.question}</strong></p>
    <p class="muted">${opts.effect}</p>${
      opts.rules
        ? html`
    ${opts.rules.list}`
        : raw('')
    }
    <form method="post" action="${CHANGE_LINK}">${opts.rules?.field ?? raw('')}
      <div class="btn-row">
        <button type="submit" name="action" value="${opts.action}" class="action danger">${opts.confirm}</button>
        <a class="action ghost" href="${PAYMENTS_BLOCK}">${opts.keep}</a>
      </div>
    </form>
  </div>`;
}

function blockBody(view: InviteBlockView, state: string): SafeHtml {
  // Getting or replacing a link needs payments. A coach who already holds
  // one still sees it and can turn it off when clients cannot pay them for
  // now, because the link they sent keeps working until they do.
  if (!view.canInvite && view.link === null) return html`<div class="card"><p class="muted">${NOT_YET}</p></div>`;
  // While sign-up is invite-only the link is how a coach they know gets
  // in, unless theirs can let in no more: then the block does not say it
  // does, and says below that it cannot, with a link or without one.
  const opening = !view.inviteOnly ? INTRO_OPEN : view.full ? INVITE_ONLY_NOW : `${INVITE_ONLY_NOW} ${LINK_LETS_IN}`;
  const intro = html`<p class="muted">${opening}</p>
    ${feeLines(view)}`;
  const joined = joinedLines(view);
  const full = view.full ? html`<p class="muted">${LINK_FULL}</p>` : raw('');
  if (view.link === null) {
    return html`<div class="card">
      ${intro}
      ${rulesList(view)}
      <form method="post" action="${CHANGE_LINK}">${rulesShownField(view)}
        <button type="submit" name="action" value="get" class="ghost">Get your invite link</button>
      </form>
      ${joined}
      ${full}
    </div>`;
  }
  // A coach whose link was made under the four rules, now that an invite
  // can lower a fee, has the five to read before a link of theirs shows.
  const rulesUnread = view.lowerFee !== undefined && !view.lowerFee.rulesAccepted;
  if (state === 'new' && view.canInvite) {
    return confirmCard({
      question: 'Get a new link?',
      effect: 'The link you have now stops working at once. A coach who has it and has not signed up yet will need the new one.',
      action: 'new',
      confirm: 'Get a new link',
      keep: 'Keep this link',
      // The new link is theirs to send at once, so the rules they have yet
      // to read are listed here, above the button that records them. For a
      // coach who has accepted them this card lists none and records none.
      ...(rulesUnread ? { rules: { list: rulesList(view), field: rulesShownField(view) } } : {}),
    });
  }
  if (state === 'off') {
    return confirmCard({
      question: 'Turn off your invite link?',
      // Getting a link needs payments, so a coach clients cannot pay for
      // now is not told a new one is theirs any time.
      effect: `The link stops working at once. Coaches who already joined with it stay as they are. ${
        view.canInvite ? 'You can get a new link any time.' : 'You can get a new link once clients can pay you here.'
      }`,
      action: 'off',
      confirm: 'Turn off',
      keep: 'Keep it on',
    });
  }
  const changeLink = html`<div class="btn-row">
      ${view.canInvite ? html`<a class="action ghost" href="${blockIn('new')}">Get a new link</a>` : raw('')}
      <a class="action ghost" href="${blockIn('off')}">Turn off</a>
    </div>`;
  if (rulesUnread) {
    // The coach reads the five rules before the link shows again. The link
    // itself keeps working for the people it was sent to in the meantime.
    return html`<div class="card">
      ${intro}
      ${rulesList(view)}
      <form method="post" action="${CHANGE_LINK}">${rulesShownField(view)}
        <button type="submit" name="action" value="rules" class="ghost">Show my invite link</button>
      </form>
      ${joined}
      ${full}
      ${changeLink}
    </div>`;
  }
  return html`<div class="card">
    ${state === 'replaced' ? html`<p>${LINK_REPLACED}</p>` : raw('')}
    ${intro}
    <label for="invite-link">Your invite link</label>
    <input id="invite-link" type="text" readonly value="${view.link}" onfocus="this.select()" />
    <button type="button" class="ghost" onclick="${COPY_INVITE_LINK_SCRIPT}">Copy invite link</button>
    <p class="muted">${SEND_IT_YOURSELF}</p>
    ${joined}
    ${full}
    ${changeLink}
  </div>`;
}

/** The "Invite a coach to Coachatron" block: closed until the coach opens
 * it, and open when it holds a link or the request came back from its form
 * (`state` is the page's ?invite= value). "new" or "off" asks the coach to
 * confirm that change first, since either one stops the link a coach they
 * sent it to may still be about to use. */
export function renderInviteBlock(view: InviteBlockView, state: string): SafeHtml {
  const open = state !== '' || view.link !== null;
  return html`<details id="invite" class="invite-coach"${open ? raw(' open') : raw('')}>
    <summary><h2>Invite a coach to Coachatron</h2></summary>
    ${blockBody(view, state)}
  </details>`;
}

/** The block for this coach, for the Payments screen to place. Nothing,
 * and no query, while invite links are off. */
export async function inviteBlock(db: DbClient, coachId: number, state: unknown, now: Date = new Date()): Promise<SafeHtml> {
  const stage = coachInviteStage();
  if (stage === 'off') return raw('');
  const shown = typeof state === 'string' ? state : '';
  const inviteOnly = coachInvitesOn();
  const allowed = await canInvite(db, coachId);
  // Once an invite can lower a fee, the link is read with whether its
  // coach has accepted the five rules. Before that, as it always was.
  const held = stage === 'credit' ? await getInviteLink(db, coachId) : null;
  const code = held ? held.code : await getInviteCode(db, coachId);
  // Clients cannot pay this coach and they hold no link: the one line.
  if (!allowed && code === null) {
    return renderInviteBlock({ canInvite: false, link: null, joined: [], inviteOnly, full: false, paused: false }, shown);
  }
  // Whether this coach's link can let in no more coaches, counted for the
  // coach the way a sign-up counts it (createCoach), so the block and the
  // gate agree. It holds with a link or without one: a link that was turned
  // off keeps the places it used, and with a limit of 0 no link has any.
  // Nothing is read while sign-up is open, when no link has to let anyone in.
  const full = inviteOnly && (await countAdmitted(db, coachId)) >= (await inviteAdmitLimit(db, coachId));
  const link = code === null ? null : inviteLinkUrl(code);
  if (!held) {
    return renderInviteBlock(
      {
        canInvite: allowed,
        link,
        joined: (await listJoinedNames(db, coachId)).map(shownCoachName),
        inviteOnly,
        full,
        // A coach who holds fee credit while an invite changes no fee: an
        // invite could lower a fee before, and the switch was set back.
        // Nothing they hold lowers a fee for now, and the block says so.
        paused: await hasFeeCreditRow(db, coachId),
      },
      shown,
    );
  }
  const joined = await listJoined(db, coachId);
  const names = (notToldYet: boolean) => joined.filter((coach) => coach.notToldYet === notToldYet).map((coach) => shownCoachName(coach.name));
  return renderInviteBlock(
    {
      canInvite: allowed,
      link,
      joined: names(false),
      inviteOnly,
      full,
      paused: await feeReductionsPaused(db, now),
      lowerFee: { rulesAccepted: held.rulesAccepted, joinedBefore: names(true), rulesField: rulesField(coachId) },
    },
    shown,
  );
}

/** The card a coach who joined with a link while an invite changed no fee
 * sees above "This week" on Payments, once an invite can lower a fee and
 * until they answer it: nothing counts for the coach who invited them, and
 * nothing comes off their own fee, before they say OK. Nothing, and no
 * query, while an invite changes no fee. */
export async function inviteNoticeCard(db: DbClient, coachId: number): Promise<SafeHtml> {
  if (coachInviteStage() !== 'credit') return raw('');
  const asked = await inviterToAnswer(db, coachId);
  if (!asked) return raw('');
  const name = shownCoachName(asked.inviterName);
  return html`<div class="card" id="invite-ask">
      <p>${name} invited you to Coachatron. From now on, ${SHARE} of Coachatron's fee on each payment your clients make to you can come off ${name}'s own fee. It costs you nothing and your fee stays the same. From it, ${name} can tell about how much you are paid in total. If you agree, Coachatron also takes ${WELCOME} off its own fee on your next client payments.</p>
      <form method="post" action="${ANSWER_NOTICE}">
        <div class="btn-row">
          <button type="submit" name="answer" value="ok">OK</button>
          <button type="submit" name="answer" value="no" class="ghost">No thanks</button>
        </div>
      </form>
    </div>`;
}

// ---- The address, and the block's one form ----

/** For a link that was never made, was replaced, or was turned off: the
 * shape of the page a used payments link gets (coach.ts). */
/** The page for an invite link that was never made, was replaced or was
 * turned off. Also the invite page's (landing.ts). */
export function linkNotWorkingPage(): string {
  return page(
    'Invite link not working',
    html`<h1>That invite link is not working.</h1>
      <p class="muted">Ask the coach who sent it for their current link.</p>
      <a class="action" href="/signin">Sign in</a>`,
  );
}

/** Too many invite links opened from one address. Also the invite page's. */
export function tooManyLookups(res: Response): void {
  res
    .status(429)
    .send(
      page(
        'Try again later',
        html`<h1>Too many tries</h1>
          <p class="muted">Too many from here for now. Try again later.</p>
          <a class="action ghost" href="/signin">Sign in</a>`,
      ),
    );
}

/** The invite routes. `requireAuth` is the coach screens' sign-in check,
 * handed in so this file does not import the one that mounts it. */
export function coachInviteRoutes(requireAuth: RequestHandler): Router {
  const router = Router();

  // While invite links are off no route below is matched: every request
  // leaves this router here and ends at the same 404 as any address nothing
  // answers. The check is here and not in the handlers because a route that
  // is matched answers an OPTIONS request, and refuses an address it cannot
  // decode, before its handler runs. The switch is read on each request.
  router.use((_req, _res, next) => (coachInviteStage() === 'off' ? next('router') : next()));
  router.use(inviteByTextRoutes());

  // The link a coach sent. It answers no page of its own: a link that works
  // leaves its code in a cookie and goes on to sign-in, which says who
  // invited them. No sign-in is needed, and an error on the way is logged
  // as /i/:token (pathForLog in lib/headers.ts), never the link.
  router.get('/i/:code', async (req, res) => {
    const code = String(req.params.code);
    if (code === 'none') {
      // "Sign up without this invite": back to the form it was pressed on.
      // A start link texted from an invite page carries the invite itself,
      // so pressed on its form it stops naming that coach too. The way back
      // needs no database: when it is away, the form names the invite again
      // and the person can press this again.
      if (isStartToken(req.query.start)) {
        await dropStartLinkInvite(getDb(), req.query.start).catch((err: unknown) => {
          console.error('start link invite not dropped:', err instanceof Error ? err.message : err);
        });
      }
      res.setHeader('Set-Cookie', clearCookie(INVITE_COOKIE));
      res.redirect(303, formWithoutInvite(req.query));
      return;
    }
    const db = getDb();
    // Every look counts against the address that asks, whatever the link.
    if (!(await takeRequest(db, INVITE_LOOKUP_LIMITS, clientKey(req)))) {
      tooManyLookups(res);
      return;
    }
    if (!(await findInvite(db, code))) {
      // Never made, replaced, or turned off.
      res.status(410).send(linkNotWorkingPage());
      return;
    }
    res.setHeader('Set-Cookie', serializeCookie(INVITE_COOKIE, code, INVITE_COOKIE_MAX_AGE));
    res.redirect(303, '/signin');
  });

  router.post(CHANGE_LINK, requireAuth, async (req, res) => {
    const db = getDb();
    const coachId = res.locals.coachId as number;
    const body = req.body as Record<string, unknown> | undefined;
    const action = body?.action;
    // Whether the form that was sent listed the five rules for this coach.
    // Only then are they recorded as accepted: a form drawn while an invite
    // changed no fee listed four, whatever the switch says by now, and the
    // block then shows the five to read before the link shows.
    const readFive = fiveRulesShown(body?.[RULES_FIELD], coachId);
    if (action === 'get') {
      // Makes nothing for a coach clients cannot pay yet; the block says why.
      await makeInviteLink(db, coachId, readFive);
    } else if (action === 'new') {
      // A form left open after the link was turned off makes nothing.
      if ((await replaceInviteLink(db, coachId, readFive)) !== null) {
        res.redirect(303, blockIn('replaced'));
        return;
      }
    } else if (action === 'off') {
      await turnOffInviteLink(db, coachId);
      res.redirect(303, blockIn('turned-off'));
      return;
    } else if (action === 'rules') {
      // "Show my invite link": the five rules, read. It changes nothing
      // while an invite changes no fee, when the block does not show them.
      await acceptInviteRules(db, coachId, readFive, new Date());
    }
    // Anything else changes nothing, like the screen's other forms.
    res.redirect(303, blockIn('open'));
  });

  // The card's two buttons. It changes the signed-in coach's own row and
  // no other, only while an invite can lower a fee, and only while that
  // row is unanswered. Anything else changes nothing.
  router.post(ANSWER_NOTICE, requireAuth, async (req, res) => {
    const answer = (req.body as Record<string, unknown> | undefined)?.answer;
    if (answer === 'ok' || answer === 'no') await answerInviteNotice(getDb(), res.locals.coachId as number, answer, new Date());
    res.redirect(303, '/app/payments');
  });

  return router;
}
