import { Router, type Request, type Response } from 'express';
import { coachInviteByTextOn } from '../config.js';
import { getDb } from '../db/client.js';
import { findInvite, INVITE_LOOKUP_LIMITS, isInviteCode } from '../domain/invites.js';
import { inviteSmsBodyForPage } from '../domain/inviteByText.js';
import { clientKey, takeRequest } from '../domain/requestLimits.js';
import { html, page, raw } from '../lib/html.js';

/** GET /i/:code/send: opens the coach's own Messages with the invite
 * written. The other person's number rides after `#`, so this request
 * never carries it. Coachatron never texts that number. */

function smsHref(body: string): string {
  return `sms:?body=${encodeURIComponent(body)}`;
}

/** Same words as GET /i/:code when the link is gone (#116). */
function linkNotWorkingPage(): string {
  return page(
    'Invite link not working',
    html`<h1>That invite link is not working.</h1>
      <p class="muted">Ask the coach who sent it for their current link.</p>
      <a class="action" href="/signin">Sign in</a>`,
  );
}

function tooManyLookups(res: Response): void {
  res.status(429).send(
    page(
      'Try again later',
      html`<h1>Too many tries</h1>
        <p class="muted">Too many from here for now. Try again later.</p>
        <a class="action ghost" href="/signin">Sign in</a>`,
    ),
  );
}

function sendPage(name: string, code: string): string {
  const message = inviteSmsBodyForPage(name, code);
  const href = smsHref(message);
  return page(
    'Send your invite',
    html`<h1>Send your invite</h1>
      <p class="muted">Opens Messages with your invite written. You can change it before you send.</p>
      <p>${message}</p>
      <p><a class="action" id="open-messages" href="${raw(href)}">Open Messages</a></p>
      <script>
(function(){
  var a = document.getElementById('open-messages');
  if (!a) return;
  var hash = (location.hash || '').replace(/^#/, '');
  var digits = hash.replace(/\\D/g, '');
  var num = '';
  if (/^1\\d{10}$/.test(digits)) num = '+' + digits;
  else if (/^\\d{10}$/.test(digits)) num = '+1' + digits;
  var href = a.getAttribute('href') || '';
  var q = href.indexOf('?');
  var query = q >= 0 ? href.slice(q + 1) : '';
  if (num) {
    var sep = /iPhone|iPad|iPod/i.test(navigator.userAgent) ? '&' : '?';
    a.setAttribute('href', 'sms:' + num + sep + query);
  }
  location.replace(a.getAttribute('href'));
})();
      </script>`,
  );
}

async function handleSend(req: Request, res: Response): Promise<void> {
  const code = String(req.params.code);
  const db = getDb();
  if (!(await takeRequest(db, INVITE_LOOKUP_LIMITS, clientKey(req)))) {
    tooManyLookups(res);
    return;
  }
  if (!isInviteCode(code)) {
    res.status(410).send(linkNotWorkingPage());
    return;
  }
  const invite = await findInvite(db, code);
  if (!invite) {
    res.status(410).send(linkNotWorkingPage());
    return;
  }
  res.status(200).type('html').send(sendPage(invite.inviterName, code));
}

export function inviteByTextRoutes(): Router {
  const router = Router();
  router.use((_req, _res, next) => (coachInviteByTextOn() ? next() : next('router')));
  router.get('/i/:code/send', handleSend);
  return router;
}
