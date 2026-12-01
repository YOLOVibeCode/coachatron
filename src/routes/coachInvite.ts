import { Router, type Request, type RequestHandler, type Response } from 'express';
import { coachInviteStage } from '../config.js';
import { getDb, type DbClient } from '../db/client.js';
import {
  canInvite,
  coachInvitesOn,
  countAdmitted,
  findInvite,
  getInviteCode,
  INVITE_COOKIE,
  INVITE_COOKIE_MAX_AGE,
  INVITE_LOOKUP_LIMITS,
  inviteAdmitLimit,
  inviteFromCookies,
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
import { isStartToken } from '../domain/startLink.js';
import { clearCookie, parseCookies, serializeCookie } from '../lib/cookies.js';
import { html, page, raw, type SafeHtml } from '../lib/html.js';
import { inviteByTextRoutes } from './inviteByText.js';

/** A coach's invite link (SPEC.md §9.6): the address a coach sends to a
 * coach they know, the "Invite a coach to Coachatron" block on Payments
 * (screen 7) that makes, replaces and turns off that link, and the line the
 * sign-up forms show a person who opened one. No screen of its own.
 *
 * Coachatron sends and writes nothing for an invite: the block holds no
 * text or email link, no message for the coach to send, and no field for
 * another person's phone number or email. */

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

/** The line a sign-up form shows a person whose invite can let them in:
 * who invited them. Where anyone may sign up, it also offers to go on
 * without the invite, back on the form it is shown on (`shownOn`). Nothing
 * for no invite, or one that cannot let in more coaches (usableInvite):
 * that one is not recorded either. */
export function inviteNotice(invite: FoundInvite | null, shownOn: InviteNoticePlace = 'signin'): SafeHtml | null {
  const usable = usableInvite(invite);
  if (!usable) return null;
  return html`<p class="muted invite-notice">${shownCoachName(usable.inviterName)} invited you to Coachatron.${
    coachInvitesOn() ? raw('') : html` <a href="${withoutInviteHref(shownOn)}">Sign up without this invite</a>`
  }</p>`;
}

/** Added to a response's cookies once the person is signed in: the invite
 * has been used, or was not needed. Nothing when they carry none. */
export function clearInviteCookie(req: Request): string[] {
  return parseCookies(req.headers.cookie)[INVITE_COOKIE] ? [clearCookie(INVITE_COOKIE)] : [];
}

// ---- The block on Payments ----

const PAYMENTS_BLOCK = '/app/payments#invite';
const CHANGE_LINK = '/app/payments/invite';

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
/** What a coach agrees to by getting a link (INVITE_LINK_RULES_VERSION). */
const INVITE_RULES = [
  'Invite only coaches you know.',
  'One account per coach.',
  'Do not post your link in public.',
  'Do not say what anyone will make or save.',
];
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
}

function confirmCard(opts: { question: string; effect: string; action: string; confirm: string; keep: string }): SafeHtml {
  return html`<div class="card">
    <p><strong>${opts.question}</strong></p>
    <p class="muted">${opts.effect}</p>
    <form method="post" action="${CHANGE_LINK}">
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
    <p class="muted">${SAME_FEE}</p>`;
  // Names only: no count, and nothing about what a coach who joined is paid.
  const joined = view.joined.length > 0 ? html`<p>Joined with your link: ${view.joined.join(', ')}.</p>` : raw('');
  const full = view.full ? html`<p class="muted">${LINK_FULL}</p>` : raw('');
  if (view.link === null) {
    return html`<div class="card">
      ${intro}
      <ul class="invite-rules muted">
        ${INVITE_RULES.map((rule) => html`<li>${rule}</li>`)}
      </ul>
      <form method="post" action="${CHANGE_LINK}">
        <button type="submit" name="action" value="get" class="ghost">Get your invite link</button>
      </form>
      ${joined}
      ${full}
    </div>`;
  }
  if (state === 'new' && view.canInvite) {
    return confirmCard({
      question: 'Get a new link?',
      effect: 'The link you have now stops working at once. A coach who has it and has not signed up yet will need the new one.',
      action: 'new',
      confirm: 'Get a new link',
      keep: 'Keep this link',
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
  return html`<div class="card">
    ${state === 'replaced' ? html`<p>${LINK_REPLACED}</p>` : raw('')}
    ${intro}
    <label for="invite-link">Your invite link</label>
    <input id="invite-link" type="text" readonly value="${view.link}" onfocus="this.select()" />
    <button type="button" class="ghost" onclick="${COPY_INVITE_LINK_SCRIPT}">Copy invite link</button>
    <p class="muted">${SEND_IT_YOURSELF}</p>
    ${joined}
    ${full}
    <div class="btn-row">
      ${view.canInvite ? html`<a class="action ghost" href="${blockIn('new')}">Get a new link</a>` : raw('')}
      <a class="action ghost" href="${blockIn('off')}">Turn off</a>
    </div>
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
export async function inviteBlock(db: DbClient, coachId: number, state: unknown): Promise<SafeHtml> {
  if (coachInviteStage() === 'off') return raw('');
  const shown = typeof state === 'string' ? state : '';
  const inviteOnly = coachInvitesOn();
  const allowed = await canInvite(db, coachId);
  const code = await getInviteCode(db, coachId);
  // Clients cannot pay this coach and they hold no link: the one line.
  if (!allowed && code === null) {
    return renderInviteBlock({ canInvite: false, link: null, joined: [], inviteOnly, full: false }, shown);
  }
  // Whether this coach's link can let in no more coaches, counted for the
  // coach the way a sign-up counts it (createCoach), so the block and the
  // gate agree. It holds with a link or without one: a link that was turned
  // off keeps the places it used, and with a limit of 0 no link has any.
  // Nothing is read while sign-up is open, when no link has to let anyone in.
  const full = inviteOnly && (await countAdmitted(db, coachId)) >= (await inviteAdmitLimit(db, coachId));
  return renderInviteBlock(
    {
      canInvite: allowed,
      link: code === null ? null : inviteLinkUrl(code),
      joined: (await listJoinedNames(db, coachId)).map(shownCoachName),
      inviteOnly,
      full,
    },
    shown,
  );
}

// ---- The address, and the block's one form ----

/** For a link that was never made, was replaced, or was turned off: the
 * shape of the page a used payments link gets (coach.ts). */
function linkNotWorkingPage(): string {
  return page(
    'Invite link not working',
    html`<h1>That invite link is not working.</h1>
      <p class="muted">Ask the coach who sent it for their current link.</p>
      <a class="action" href="/signin">Sign in</a>`,
  );
}

function tooManyLookups(res: Response): void {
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
    const action = (req.body as Record<string, unknown> | undefined)?.action;
    if (action === 'get') {
      // Makes nothing for a coach clients cannot pay yet; the block says why.
      await makeInviteLink(db, coachId);
    } else if (action === 'new') {
      // A form left open after the link was turned off makes nothing.
      if ((await replaceInviteLink(db, coachId)) !== null) {
        res.redirect(303, blockIn('replaced'));
        return;
      }
    } else if (action === 'off') {
      await turnOffInviteLink(db, coachId);
      res.redirect(303, blockIn('turned-off'));
      return;
    }
    // Anything else changes nothing, like the screen's other forms.
    res.redirect(303, blockIn('open'));
  });

  return router;
}
