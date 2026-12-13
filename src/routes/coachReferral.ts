import { Router, type RequestHandler } from 'express';
import { REFERRAL_REWARD_BPS } from '../config.js';
import { getDb, type DbClient } from '../db/client.js';
import { type CoachRow } from '../domain/auth.js';
import { canInvite, getInviteCode, makeInviteLink } from '../domain/invites.js';
import { appBaseUrl } from '../domain/payments.js';
import { inviteLinkUrl } from './coachInvite.js';
import {
  listReferralInvitees,
  sendReferralInvite,
  totalReferralEarnedCents,
} from '../domain/referralRewards.js';
import { html, page, raw, type SafeHtml } from '../lib/html.js';
import { formatCoachDollars } from '../lib/time.js';
const FINISH_CONNECTING_PAYMENTS = 'Finish connecting payments';

const REFERRAL_HELP = '/app/payments/referral-rewards';
const PAYMENTS_BLOCK = '/app/payments#invite';
const SEND_INVITE = '/app/payments/referral-invite';
const PAYMENTS_CONNECT_PATH = '/app/money/payments';

const COPY_LINK_SCRIPT =
  "var b=this,i=document.getElementById('invite-link');i.focus();i.select();" +
  "function done(){b.textContent='Copied'}" +
  "function old(){try{if(document.execCommand('copy'))done()}catch(e){}}" +
  "try{navigator.clipboard.writeText(i.value).then(done,old)}catch(e){old()}";

const INTRO =
  'Know another coach who would like simple booking and payments? Invite them and earn every time their clients pay them.';
const REWARD_BOX =
  'You earn 5% of every payment that the clients of a coach you invite make to them. This 5% comes from Coachatron. It is not deducted from the coach you invite.';
const LINK_NOT_READY =
  'Your personal invite link is ready once payments are connected, so rewards can be paid out to you.';

function rewardShareText(): string {
  return `${REFERRAL_REWARD_BPS / 100}%`;
}

export function renderReferralHelpPage(): string {
  const share = rewardShareText();
  return page(
    'How referral rewards work',
    html`<p><a class="action ghost" href="/app/payments">Back to Payments</a></p>
      <h1>How referral rewards work</h1>
      <p>Invite another coach to Coachatron and earn cash every time their clients pay them.</p>
      <h2>Your reward</h2>
      <p><strong>${share} of every payment their clients make.</strong></p>
      <p class="muted">This ${share} comes from Coachatron. It is never deducted from the coach you invite, and their earnings stay the same.</p>
      <h2>The three steps</h2>
      <ol>
        <li><strong>Share your link.</strong> Send your personal invite link, or invite a coach by email or phone number.</li>
        <li><strong>They sign up and connect payments.</strong> They sign up through your link and connect their payments so their clients can pay them.</li>
        <li><strong>You earn.</strong> Every time their clients pay them, you earn ${share} of that payment. For example, if their clients pay them $2,000, you earn $100. Your total is on your Payments page under "Coaches you invited".</li>
      </ol>
      <h2>Common questions</h2>
      <dl class="faq">
        <dt>Do I earn from every coach I invite?</dt>
        <dd>Yes. Every coach who signs up through your link or invite counts, with no limit on how many you invite.</dd>
        <dt>How much can I earn?</dt>
        <dd>There is no limit. You keep earning ${share} of every payment their clients make.</dd>
        <dt>Does it cost the coach I invite anything?</dt>
        <dd>No. Their pricing is the same as yours. Your ${share} is paid by Coachatron and is never deducted from what they receive.</dd>
        <dt>Does it reduce my own earnings?</dt>
        <dd>No. Your reward is on top of what you already receive.</dd>
        <dt>What if the coach already has an account?</dt>
        <dd>Rewards only apply to new coaches who sign up through your link or invite.</dd>
        <dt>Can I invite myself or a second account?</dt>
        <dd>No. Rewards are for new coaches only.</dd>
      </dl>
      <p class="muted">Questions about referral rewards? <a href="mailto:support@coachatron.com">Contact us</a></p>`,
  );
}

type ReferralView = {
  canInvite: boolean;
  link: string | null;
  invitees: Awaited<ReturnType<typeof listReferralInvitees>>;
  earnedCents: number;
  sentOk: boolean;
  sentError: string | null;
};

async function loadReferralView(db: DbClient, coach: CoachRow, query: Record<string, unknown>): Promise<ReferralView> {
  const allowed = await canInvite(db, coach.id);
  let code = await getInviteCode(db, coach.id);
  if (allowed && !code) code = await makeInviteLink(db, coach.id);
  const link = code ? inviteLinkUrl(code) : null;
  return {
    canInvite: allowed,
    link,
    invitees: await listReferralInvitees(db, coach.id, new Date()),
    earnedCents: await totalReferralEarnedCents(db, coach.id),
    sentOk: query.sent === '1',
    sentError: typeof query.e === 'string' ? query.e : null,
  };
}

function renderReferralCard(view: ReferralView): SafeHtml {
  const help = html`<p><a href="${REFERRAL_HELP}">See how referral rewards work</a></p>`;
  const intro = html`<p>${INTRO}</p>
    <div class="coach-invite-highlight"><p>${REWARD_BOX}</p></div>`;

  if (!view.canInvite) {
    return html`<div class="card">
      ${intro}
      <p class="muted">${LINK_NOT_READY}</p>
      <form method="post" action="${PAYMENTS_CONNECT_PATH}">
        <button type="submit" class="action">${FINISH_CONNECTING_PAYMENTS}</button>
      </form>
      ${help}
    </div>`;
  }

  const share = view.link ? `sms:?&body=${encodeURIComponent(`Join me on Coachatron: ${view.link}`)}` : '';
  const list =
    view.invitees.length === 0
      ? raw('')
      : html`<h3>Coaches you invited</h3>
          <p><strong>Earned so far:</strong> ${formatCoachDollars(view.earnedCents)}</p>
          <ul class="coach-invite-list">
            ${view.invitees.map((row) => html`<li><strong>${row.label}</strong><span class="muted">${row.status}</span></li>`)}
          </ul>`;

  return html`<div class="card">
    ${view.sentOk ? html`<p>Invite sent.</p>` : raw('')}
    ${view.sentError ? html`<p class="error">${view.sentError}</p>` : raw('')}
    ${intro}
    <label for="invite-link">Your invite link</label>
    <input id="invite-link" type="text" readonly value="${view.link ?? ''}" onfocus="this.select()" />
    <div class="btn-row">
      <button type="button" class="ghost" onclick="${COPY_LINK_SCRIPT}">Copy link</button>
      ${view.link ? html`<a class="action ghost" href="${share}">Share</a>` : raw('')}
    </div>
    <h3>Or invite by email or phone</h3>
    <form method="post" action="${SEND_INVITE}">
      <label for="coach-invite-contact">Email or mobile number</label>
      <input id="coach-invite-contact" name="contact" type="text" autocomplete="email" />
      <button type="submit" class="action">Send invite</button>
    </form>
    ${list}
    ${help}
  </div>`;
}

export function renderReferralInviteBlock(view: ReferralView, state: string): SafeHtml {
  const open = state !== '' || view.link !== null || view.invitees.length > 0;
  return html`<details id="invite" class="invite-coach"${open ? raw(' open') : raw('')}>
    <summary><h2>Invite a coach to Coachatron</h2></summary>
    ${renderReferralCard(view)}
  </details>`;
}

export async function referralInviteBlock(db: DbClient, coach: CoachRow, state: unknown, query: Record<string, unknown>): Promise<SafeHtml> {
  const shown = typeof state === 'string' ? state : '';
  const view = await loadReferralView(db, coach, query);
  return renderReferralInviteBlock(view, shown);
}

export function referralRewardRoutes(requireAuth: RequestHandler): Router {
  const router = Router();
  router.get(REFERRAL_HELP, requireAuth, (_req, res) => {
    res.status(200).send(renderReferralHelpPage());
  });
  router.post(SEND_INVITE, requireAuth, async (req, res) => {
    const db = getDb();
    const coachId = res.locals.coachId as number;
    const contact = (req.body as Record<string, unknown> | undefined)?.contact;
    const result = await sendReferralInvite(db, coachId, typeof contact === 'string' ? contact : '');
    if (!result.ok) {
      res.redirect(303, `${PAYMENTS_BLOCK}?e=${encodeURIComponent(result.error)}#invite`);
      return;
    }
    res.redirect(303, `${PAYMENTS_BLOCK}?sent=1#invite`);
  });
  return router;
}