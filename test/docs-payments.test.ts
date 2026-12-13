import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import {
  DEFAULT_PLATFORM_FEE_BPS,
  BOOKING_HOLD_MINUTES,
  INVITE_COUNTED_MAX,
  INVITE_CREDIT_BPS,
  INVITE_CREDIT_WAIT_DAYS,
  INVITE_RULES_VERSION,
  INVITE_WELCOME_CENTS,
  OTP_MAX_ATTEMPTS,
  SELLER_AGREEMENT_VERSION,
} from '../src/config.js';
import { withServer } from './helpers/server.js';

/** The docs say how payments really run: Stripe Connect behind the relay,
 * the coach as merchant, the configured platform fee, a plan sold as a
 * one-time pack, booking that opens once the coach can take charges, spot
 * holds, payments kept for the coach when they cannot book, a credit for
 * every paid booking a coach cancels, and refunds as built: whole payments,
 * through the relay's seller refund route. The drafts in docs/legal are
 * marked as drafts and are not served by the app. */

const root = new URL('..', import.meta.url);
const read = (p: string) => readFileSync(new URL(p, root), 'utf8');

const BANNER = '**DRAFT for attorney review. Not in effect. Not legal advice.**';
const LEGAL_DRAFTS = ['invite-rules.md', 'marketplace-terms.md', 'parent-terms.md', 'privacy-payments.md'];

/** Payment flows the docs used to describe, none of which exist. */
const RETIRED_PAYMENT_CLAIMS = [
  /\(Square OAuth, one redirect\)/,
  /Square OAuth connect/,
  /Square hosted (checkout|payment)/,
  /coach's Square account/,
  /own Square dashboard/,
  /issued through Square/,
  /Square Connect with/,
  /Square marketplace\s+payments/,
  /connects their Square/,
  /Square\/Twilio-shaped/,
  /Square billing/,
  /"squareEnv"/,
  /NOCTUSOFT_SQUARE_CLIENT_SECRET/,
  /api\.square\.noctusoft\.com/,
  /connect after the change/,
  /zero-rated without a deploy/,
  /configurable per-coach and per-transaction-type from day one/,
];

/** What the legal drafts said before plans became one-time packs and a
 * coach's cancel credited paid drop-ins. */
const RETIRED_LEGAL_CLAIMS = [
  /monthly plans?/i,
  /Plan credits are meant to expire/,
  /nothing is returned automatically/,
  /gets nothing back\s+automatically/,
  /credits returned when a coach\s+cancels, do not expire/,
  /These credits do not\s+expire/,
];

function section(text: string, heading: string): string {
  const start = text.indexOf(heading);
  assert.ok(start >= 0, `missing heading ${heading}`);
  const next = text.indexOf('\n#', start + heading.length);
  return next < 0 ? text.slice(start) : text.slice(start, next);
}

test('payment docs describe Stripe Connect, not a Square payment flow', () => {
  for (const doc of ['SPEC.md', 'docs/PLATFORM.md', 'README.md', 'ROADMAP.md', 'AGENTS.md']) {
    const text = read(doc);
    assert.match(text, /Stripe/, `${doc} names Stripe`);
    for (const claim of RETIRED_PAYMENT_CLAIMS) {
      assert.doesNotMatch(text, claim, `${doc} still says ${claim}`);
    }
  }
  for (const doc of ['SPEC.md', 'docs/PLATFORM.md', 'README.md']) {
    assert.match(read(doc), /Stripe Connect/, `${doc} names Stripe Connect`);
  }
  const architecture = section(read('SPEC.md'), '### 9.1 Architecture');
  assert.match(architecture, /dashboard: "none"/);
  assert.match(architecture, /fees_collector: "stripe", losses_collector: "stripe"/);
  assert.match(architecture, /merchant of record/);
});

test('docs state the platform fee the app is configured with, and the coach terms allow it', () => {
  const percent = `${DEFAULT_PLATFORM_FEE_BPS / 100}%`;
  assert.match(section(read('SPEC.md'), '### 9.1 Architecture'), new RegExp(`${DEFAULT_PLATFORM_FEE_BPS} bps \\(${percent}\\)`));
  assert.match(read('docs/PLATFORM.md'), new RegExp(`"appFeeBps": ${DEFAULT_PLATFORM_FEE_BPS}`));
  assert.match(read('README.md'), new RegExp(`\\| \`PLATFORM_FEE_BPS\` \\| Optional\\. Coachatron's fee on each payment, in basis points \\(default \`${DEFAULT_PLATFORM_FEE_BPS}\`, ${percent}\\)`));
  // The v1 terms coaches accepted name 5%. The fee is lower, which they
  // allow without a new version; a higher fee would need one.
  const terms = read('docs/legal/marketplace-terms.md');
  assert.match(terms, /\*\*Platform fee: 15% \(1500 basis points\) of each payment\*\*/);
  assert.match(terms, /We may lower or waive the platform fee for you \(for example, during a pilot\)\s+without a new version of these terms\./);
  assert.ok(DEFAULT_PLATFORM_FEE_BPS <= 1500, 'the fee is never above what the accepted terms allow');
});

test('docs say the fee is one rate per environment, that a lower fee on one payment needs no relay change, and that a per-coach rate is not built', () => {
  const cut = section(read('SPEC.md'), '### 9.3 Our cut');
  assert.match(cut, /one number per environment/);
  assert.match(cut, /every coach in that environment at once/);
  assert.match(cut, /A lower fee on one payment needs no relay change/);
  assert.match(cut, /authenticated charge route takes another rate for one checkout/);
  assert.match(cut, /A rate of a coach's own, or one by transaction type, is still\s+not built/);
  const platform = section(read('docs/PLATFORM.md'), '### 1.1 Adding Coachatron as a product');
  assert.match(platform, /one rate per environment/);
  assert.match(platform, /every coach in that environment at\s+once/);
  assert.match(platform, /a lower fee on one payment\s+needs no relay change/);
  assert.match(platform, /A per-coach rate as such[^.]*is not\s+built/);
  const note = read('docs/legal/marketplace-terms.md');
  assert.match(note, /\[Attorney: the relay can take a lower fee on a single payment/);
  assert.match(note, /A lower or waived rate for one coach as such is still not built/);
  // What these three places said before the app asked the relay for a
  // checkout itself is no longer true anywhere.
  for (const doc of ['SPEC.md', 'docs/PLATFORM.md', 'docs/legal/marketplace-terms.md', 'README.md', 'AGENTS.md']) {
    assert.doesNotMatch(read(doc), /fee needs a relay change|rate[^.]*needs a relay change|needs a relay change\s+before it can be offered/, `${doc} still says a lower fee needs a relay change`);
    assert.doesNotMatch(read(doc), /authenticated checkout call, which Coachatron does not make/, `${doc} still says the app makes no authenticated checkout call`);
  }
});

test('docs name the signed buy link as the default and the relay charge route for a checkout with a lower fee', () => {
  const architecture = section(read('SPEC.md'), '### 9.1 Architecture');
  assert.match(architecture, /Checkout is by default a signed relay buy link/);
  assert.match(architecture, /`POST \/connect\/coachatron\/recipients\/:seller\/charge`/);
  assert.match(architecture, /`\/pay\/<checkout ref>`/);
  assert.doesNotMatch(architecture, /Coachatron never sends the fee/);
  const invites = section(read('SPEC.md'), '### 9.6 Coach invites');
  assert.match(invites, /At least 1 cent of fee\s+stays on every payment/);
  assert.match(invites, /never paid out, moved or held for anyone/);
  assert.match(invites, /stops counting while\s+that payment is refunded/);
  // What gives a coach fee credit is built now, and the section says so.
  assert.doesNotMatch(invites, /Not built yet|nothing gives a coach fee credit/);
  const platform = read('docs/PLATFORM.md');
  assert.match(platform, /\| Pay at a lower fee \| `POST …\/recipients\/:seller\/charge`/);
  assert.match(platform, /`marketplace\.checkout\.expired`/);
  assert.doesNotMatch(platform, /The app never sends it/);
  assert.match(section(platform, '### 2.2 From publish to a paid booking'), /\*\*A lower fee at checkout\*\*/);
  assert.match(read('AGENTS.md'), /`POST \/connect\/coachatron\/recipients\/:seller\/charge`/);
  assert.match(read('AGENTS.md'), /signed Noctusoft marketplace buy links \(`GET \/buy\/connect\/coachatron\/:seller`\)/);
  const readme = read('README.md');
  assert.match(readme, /^\| `STORE_BASE_URL` \|[^\n]*hosted page a checkout with a lower fee sends the parent to/m);
  assert.match(readme, /^\| `COACH_INVITE_LINKS` \|[^\n]*`credit`: the links as with `on`, and a checkout for a coach who holds fee credit takes a lower Coachatron fee/m);
  assert.match(readme, /^\| `COACH_INVITE_LINKS` \|[^\n]*A coach comes to hold it from payments made to coaches they invited/m);
  assert.doesNotMatch(readme, /Nothing gives a coach fee credit yet/);
  assert.doesNotMatch(readme, /`credit` is reserved/);
  assert.match(read('docs/legal/privacy-payments.md'), /asks the relay for the checkout directly instead\s+of creating a signed link\. The request carries the same details/);
});

test('docs say a tap made while the first relay call is still running is counted like any new checkout', () => {
  const paid = section(read('docs/PLATFORM.md'), '### 2.2 From publish to a paid booking');
  assert.match(paid, /A tap\s+made\s+while\s+the\s+first\s+relay\s+call\s+is\s+still\s+running[^.]*is\s+a\s+new\s+checkout\s+like\s+any\s+other,\s+counted\s+by\s+the\s+limits\s+above/);
  assert.match(paid, /when\s+something\s+is\s+left\s+to\s+use\s+and\s+none\s+of\s+those\s+limits\s+is\s+reached,\s+and\s+the\s+signed\s+buy\s+link\s+otherwise/);
  // It said that what is left to use decides by itself. Since one address
  // is limited to two new checkouts a day for one coach, such a tap can get
  // the signed buy link with fee credit left (test/fee-credit-checkout.test.ts).
  for (const doc of ['SPEC.md', 'docs/PLATFORM.md']) {
    assert.doesNotMatch(read(doc), /left\s+to\s+use,\s+and\s+the\s+signed\s+buy\s+link\s+when\s+nothing\s+is/, `${doc} still says only what is left to use decides`);
  }
});

test('docs say how an invite lowers a fee, with the numbers the code works with, and that only one level exists', () => {
  const share = `${INVITE_CREDIT_BPS / 100}%`;
  const welcome = `\\$${INVITE_WELCOME_CENTS / 100}`;
  assert.deepEqual([share, INVITE_CREDIT_WAIT_DAYS, INVITE_WELCOME_CENTS, INVITE_COUNTED_MAX], ['25%', 7, 1000, 25], 'the documents below are written for these');
  const invites = section(read('SPEC.md'), '### 9.6 Coach invites');
  assert.match(invites, /\*\*Fee credit from invited coaches\.\*\* \*\(Built 2026-11-30, behind the same\s+switch: `COACH_INVITE_LINKS=credit`\. Not switched on in production\.\)\*/);
  assert.match(invites, new RegExp(`${share} of the fee Coachatron took from that payment`));
  assert.match(invites, new RegExp(`usable ${INVITE_CREDIT_WAIT_DAYS} days after the payment`));
  assert.match(invites, new RegExp(`${welcome} comes off Coachatron's own fee on their first\\s+client payments`));
  assert.match(invites, new RegExp(`At most ${INVITE_COUNTED_MAX} invited coaches count for one inviting coach`));
  assert.match(invites, /Nothing counts until the invited coach was told/);
  assert.match(invites, /one card\s+on Payments, above "This week", with "OK" and "No thanks"/);
  assert.match(invites, /Whether a payment gives fee credit is settled as its fee\s+record is first written, in the same transaction/);
  assert.match(invites, /No payment gives\s+fee credit to a coach who has\s+not accepted them/);
  assert.match(invites, new RegExp(`version \`${INVITE_RULES_VERSION}\`, the title of \`docs/legal/invite-rules\\.md\``));
  assert.match(invites, /\*\*Set back to `on`\.\*\* New fee credit stops, and no checkout takes a lower\s+fee\. What was recorded stays/);
  // One level, and a second is not one line away.
  assert.match(invites, /a database check pins `coach_inviter\.level` to 1/);
  assert.match(invites, /a second check pins\s+`fee_credit\.level` to 1/);
  assert.match(invites, /A second level is not planned, and would need\s+legal review and the payment provider's review first/);
  // The inviting coach is shown names and one weekly line, and no more.
  assert.match(invites, /No running total, no count, no line per coach or per payment,\s+and nothing an invited coach was paid/);

  const platform = section(read('docs/PLATFORM.md'), '### 2.2 From publish to a paid booking');
  assert.match(platform, /\*\*Fee credit from invited coaches\*\* \*\(2026-11-30, SPEC\.md §9\.6;\s+`src\/domain\/inviteCredit\.ts`, migration 0048\)\*/);
  assert.match(platform, /\*\*Decided once\.\*\* Only the call that first inserts the payment's\s+`payment_fee` row decides/);
  assert.match(platform, new RegExp(`\`amount_cents\` \`floor\\(fee × ${INVITE_CREDIT_BPS} \\/ 10000\\)\``));
  assert.match(platform, /`POST \/app\/payments\/invite-notice`/);
  assert.match(platform, /nobody else is looked up, and `level` is 1 on every row/);
  assert.doesNotMatch(platform, /Nothing gives\s+a coach fee credit yet/);

  const readme = read('README.md');
  assert.match(readme, new RegExp(`^\\| \`COACH_INVITE_LINKS\` \\|[^\\n]*${share} of the fee Coachatron took from each, usable ${INVITE_CREDIT_WAIT_DAYS} days later`, 'm'));
  assert.match(readme, /^\| `COACH_INVITE_LINKS` \|[^\n]*Nothing is paid out\./m);
  assert.match(readme, /^\| `COACH_INVITE_LINKS` \|[^\n]*`referral`/m);
  assert.match(readme, /^\| `COACH_INVITE_LINKS` \|[^\n]*Not set in production\./m);
  assert.match(readme, /^\| 7 \| Money[^\n]*`\/app\/payments\/invite`, `\/app\/payments\/invite-notice`/m);

  // The legal drafts say what is built, and the parent terms no longer say every payment takes 5%.
  const rules = read('docs/legal/invite-rules.md');
  assert.match(rules, /They are built behind a switch\s+\(`COACH_INVITE_LINKS=credit`\) that is not set in production/);
  assert.doesNotMatch(rules, /Nothing here is built or switched on yet/);
  assert.match(rules, new RegExp(`\\*\\*${share} of the fee\\s+Coachatron took on that payment\\*\\*`));
  assert.match(rules, new RegExp(`It starts ${INVITE_CREDIT_WAIT_DAYS} days after each payment`));
  assert.match(rules, new RegExp(`At most ${INVITE_COUNTED_MAX} coaches you invited count at one time`));
  assert.match(rules, new RegExp(`We take ${welcome} off our own fee on their first client payments`));
  assert.match(rules, /You get nothing from coaches they\s+invite/);
  // What comes off still counts toward the monthly cap (SPEC.md §9.3).
  assert.match(rules, /Our fee is never more than \$79 in a calendar month\. What comes off still\s+counts toward that \$79/);
  assert.match(invites, /the fee credit a coach uses\s+counts toward it, so it still lowers what a coach who reaches the cap\s+pays/);
  const privacy = read('docs/legal/privacy-payments.md');
  assert.match(privacy, /Built behind a\s+switch \(`COACH_INVITE_LINKS=credit`\) that is not set in production/);
  assert.doesNotMatch(privacy, /\(`invite-rules\.md`\)\. Not built\./);
  assert.match(privacy, /the version of the invite rules the inviting\s+coach accepted and when/);
  const parents = read('docs/legal/parent-terms.md');
  assert.match(parents, /Coachatron's fee \(up to 15%\)\s+comes out of the coach's side of the payment/);
  assert.doesNotMatch(parents, /Coachatron's fee \(5%\)/);
});

test('docs say that a payment counts only when it was made after its coach was told and the rules were accepted, and that what a form showed is signed', () => {
  const invites = section(read('SPEC.md'), '### 9.6 Coach invites').replace(/\s+/g, ' ');
  const platform = section(read('docs/PLATFORM.md'), '### 2.2 From publish to a paid booking').replace(/\s+/g, ' ');

  // Only a payment made after its coach was told, and after the inviting
  // coach accepted the rules, counts.
  assert.match(invites, /Only a payment made after its coach was told counts: one made before they said OK gives nothing, however late its event arrives\./);
  assert.match(invites, /No payment gives fee credit to a coach who has not accepted them, and none that was made before they did\./);
  assert.match(platform, /the payment was made \(`paid_at`\) no earlier than that `notice_at` and that row's `rules_at`/);

  // What a form showed is said by a field the server signs, and the rules
  // recorded are the ones the form listed.
  assert.match(invites, /tied to the link it was shown for and signed by the server/);
  assert.match(invites, /What is recorded is what the form listed, not what the switch says when the form is sent/);
  assert.match(invites, /keeps when the coach first accepted them \(`coach_invite\.rules_at`\); a new link does not move that time/);
  assert.match(platform, /the first 16 hex characters of an HMAC-SHA256 over that version and the link's code\. The key is derived from `SESSION_SECRET` for this use only/);
  assert.doesNotMatch(platform, /SHA-256 over that version/);
  assert.match(platform, /a hidden field, `rules`: the version and a signature over it and the coach's id/);
  assert.match(platform, /`rules_at` is written only when the version on the row changes, so a new link does not move it/);
  assert.match(read('README.md'), /^\| `SESSION_SECRET` \|[^\n]*the hidden fields that say which notice a sign-up form showed and which rules the invite block listed/m);
});

test('docs say that a payment is settled by the switch when its fee record is first written, and where the rate reading is described', () => {
  const invites = section(read('SPEC.md'), '### 9.6 Coach invites').replace(/\s+/g, ' ');
  const platform = section(read('docs/PLATFORM.md'), '### 2.2 From publish to a paid booking').replace(/\s+/g, ' ');

  // Settled by when the fee record is first written, which is all that is kept.
  assert.match(invites, /A payment whose fee record is first written while the switch is not `credit` gives nothing, also once it is\./);
  assert.match(invites, /a payment whose record could not be written then is settled when the tick writes it, by the switch as it is at that moment/);
  assert.match(invites, /A payment whose fee record was written in the meantime never gives fee credit later\./);
  assert.doesNotMatch(invites, /A payment that arrives while the switch is not|A payment that arrived in the meantime/);
  assert.match(platform, /The repair reads the switch when it writes the record, since no column keeps what the switch said when the event arrived/);

  // The rate reading is described in PLATFORM §2.2, under the rate guard,
  // and nowhere in SPEC.md. So each sentence there that leans on it says
  // where to look, and does not point "above".
  const leaning = invites.split(/(?<=\.) /).filter((sentence) => /rate reading/.test(sentence));
  assert.equal(leaning.length, 2, 'the invited coach, and paused');
  for (const sentence of leaning) assert.ok(sentence.includes('(`docs/PLATFORM.md` §2.2, the rate guard)'), sentence);
  assert.doesNotMatch(invites, /(?:rate reading|standard rate) \(above\)/);
  assert.equal(read('SPEC.md').match(/rate reading/g)?.length, 2, 'SPEC.md says nothing else about it');
  assert.match(platform, /\*\*The rate guard\.\*\* The plan assumes the relay's default is the rate in `PLATFORM_FEE_BPS`\.\s+That is confirmed by a reading: a checkout of \$20 or more asked for without `feeBps`/);
});

test('docs describe refunds as built and name the relay refund route and events', () => {
  const refunds = section(read('SPEC.md'), '### 9.4 Refunds');
  assert.doesNotMatch(refunds, /Not built yet/);
  assert.match(refunds, /recipients\/:seller\/refunds/);
  assert.match(refunds, /Whole payments only/);
  assert.match(refunds, /return our application fee with a refund/);
  assert.match(refunds, /`marketplace\.purchase\.refund_failed`/);
  assert.match(refunds, /`marketplace\.purchase\.disputed`/);
  const readme = read('README.md');
  assert.doesNotMatch(readme, /Refunds are not built/);
  assert.match(readme, /`\/app\/money\/refund`/);
  assert.match(readme, /`\/app\/sessions\/:id\/bookings\/:bookingId\/refund`/);
  assert.match(read('docs/PLATFORM.md'), /recipients\/:seller\/refunds/);
  assert.doesNotMatch(read('docs/PLATFORM.md'), /A\s+later change will call this/);
  for (const doc of ['SPEC.md', 'docs/PLATFORM.md', 'README.md']) {
    const text = read(doc);
    assert.match(text, /`marketplace\.purchase\.refunded`/, `${doc} names the seller refund event`);
    assert.doesNotMatch(text, /`purchase\.refunded`/, `${doc} names the refund event without its marketplace prefix`);
  }
  for (const draft of ['marketplace-terms.md', 'parent-terms.md']) {
    const text = read(`docs/legal/${draft}`);
    assert.doesNotMatch(text, /no refund button/, `${draft} still says there is no refund button`);
    assert.match(text, /refund[^.]*whole payment|whole payment[^.]*refund/i, `${draft} says a refund is the whole payment`);
  }
  assert.match(read('docs/legal/marketplace-terms.md'), /\*\*Refund\*\*/);
});

test('docs use the words the app shows for refunds and disputes', () => {
  const coach = read('src/routes/coach.ts');
  assert.match(coach, /Confirm refund/);
  assert.match(coach, /Card disputes/);
  for (const doc of ['SPEC.md', 'README.md', 'docs/PLATFORM.md']) {
    assert.match(read(doc), /\*\*Refund\*\*/, `${doc} names the Refund action`);
  }
  assert.match(read('docs/legal/parent-terms.md'), /shows the booking as\s+refunded/);
});

test('the README lists the store settings the buy links and store events use', () => {
  const readme = read('README.md');
  for (const name of ['RELAY_BASE_URL', 'RELAY_CONNECT_PRODUCT', 'RELAY_WEBHOOK_SECRET', 'STORE_BASE_URL', 'STORE_WEBHOOK_URL']) {
    assert.match(readme, new RegExp(`^\\| \`${name}\` \\|`, 'm'), `README documents ${name}`);
  }
});

test('docs say a plan is a one-time pack, charged once', () => {
  for (const doc of ['SPEC.md', 'README.md']) {
    assert.match(read(doc), /plan is charged once/, `${doc} says a plan is charged once`);
    assert.match(read(doc), /one-time pack/, `${doc} names the one-time pack`);
  }
  assert.match(read('docs/PLATFORM.md'), /one-time pack,\s+charged once/);
  assert.match(read('docs/legal/parent-terms.md'), /one-time pack/);
  assert.match(read('docs/legal/parent-terms.md'), /charged once/);
  for (const draft of ['marketplace-terms.md', 'parent-terms.md', 'privacy-payments.md']) {
    for (const claim of RETIRED_LEGAL_CLAIMS) {
      assert.doesNotMatch(read(`docs/legal/${draft}`), claim, `${draft} still says ${claim}`);
    }
  }
});

test('docs give the spot hold and the sign-in code rules the app uses', () => {
  const hold = new RegExp(`for ${BOOKING_HOLD_MINUTES} minutes`);
  assert.match(section(read('SPEC.md'), '### 7.2 Athlete books and pays'), hold);
  assert.match(section(read('docs/PLATFORM.md'), '### 2.2 From publish to a paid booking'), hold);
  assert.match(read('README.md'), hold);
  assert.match(read('docs/legal/parent-terms.md'), hold);
  const tries = new RegExp(`after ${OTP_MAX_ATTEMPTS}\\s+wrong tries`);
  for (const doc of ['SPEC.md', 'README.md', 'docs/PLATFORM.md']) {
    assert.match(read(doc), tries, `${doc} says when a code stops working`);
    assert.match(read(doc), /works once/, `${doc} says a code works once`);
  }
});

test('docs use the words the app shows while booking is closed and for payments kept for the coach', () => {
  const closed = /Booking\s+opens\s+soon/;
  const kept = /Payments\s+to\s+resolve/;
  assert.match(read('src/routes/public.ts'), closed, 'the public page still says it');
  assert.match(read('src/routes/coach.ts'), kept, 'the Money screen still says it');
  for (const doc of ['SPEC.md', 'README.md', 'docs/PLATFORM.md', 'docs/legal/marketplace-terms.md', 'docs/legal/parent-terms.md']) {
    assert.match(read(doc), closed, `${doc} says booking opens once the coach can take payments`);
  }
  for (const doc of ['SPEC.md', 'README.md', 'docs/PLATFORM.md', 'docs/legal/marketplace-terms.md']) {
    assert.match(read(doc), kept, `${doc} names the list of payments kept for the coach`);
  }
});

test("docs say a coach's cancel gives every paid booking a credit, drop-ins included", () => {
  for (const doc of ['README.md', 'docs/PLATFORM.md', 'docs/legal/marketplace-terms.md', 'docs/legal/parent-terms.md']) {
    assert.match(read(doc), /becomes\s+one\s+session\s+credit/, `${doc} says a paid drop-in becomes a credit`);
  }
  assert.match(section(read('SPEC.md'), '### 7.4 Coach gets paid'), /drop-in for it gets one session credit/);
});

test("SPEC's domain model and messaging note match how bookings are paid and a coach's cancel reaches parents", () => {
  const model = section(read('SPEC.md'), '## 6. Domain model');
  assert.match(model, /paid by: DropIn \| PackageCredit \| Pack \(one-time\)/);
  assert.doesNotMatch(model, /Subscription|issues credits monthly/);
  const messaging = section(read('SPEC.md'), '## 10. Messaging');
  assert.match(messaging, /who gave an\s+email is emailed instead/, 'the email to parents the text did not reach');
  assert.match(messaging, /"Texted 1 and emailed 1 of 3 parents"/);
  assert.match(read('src/routes/coach.ts'), /Texted \$\{reach\.athletesNotified\}\$\{reach\.athletesEmailed > 0 \? ` and emailed/, 'the summary still says it');
});

test("docs say a package credit a coach's cancel returns keeps its package's expiry", () => {
  // The cancel puts the credit back on the row it came from, expiry and all;
  // only the credit a paid drop-in becomes is new, and it has none.
  assert.match(read('src/domain/cancelSession.ts'), /restoreCredit\(tx, b\.credit_id\)/);
  assert.match(read('src/domain/pricing.ts'), /update credit set remaining = remaining \+ 1 where id = \$1/);
  assert.match(read('src/domain/cancelSession.ts'), /cancelledSessionCreditSource\(sessionId\), 1, null\)/);
  for (const doc of ['docs/legal/marketplace-terms.md', 'docs/legal/parent-terms.md']) {
    assert.match(read(doc), /package credit that comes back\s+keeps that package's\s+expiry/, `${doc} says a returned package credit keeps its expiry`);
  }
  assert.match(section(read('SPEC.md'), '### 7.4 Coach gets paid'), /keeps that credit's expiry/);
  assert.match(read('README.md'), /keeping the expiry it had/);
});

test('docs say an inbound text is acted on only when the relay confirms Twilio sent it', () => {
  for (const doc of ['README.md', 'docs/PLATFORM.md']) {
    assert.match(read(doc), /`x-relay-twilio-verified/, `${doc} names the relay's header`);
  }
});

test('the README screen table names the checkout token route and the payments link', () => {
  const readme = read('README.md');
  assert.match(readme, /`\/c\/:handle\/checkout\/:token`/);
  assert.doesNotMatch(readme, /checkout\/:bookingId/);
  assert.match(readme, /`\/p\/:token`/);
});

test('each legal draft starts with the review banner and marks open questions', () => {
  const drafts = readdirSync(new URL('docs/legal/', root)).filter((f) => f.endsWith('.md')).sort();
  assert.deepEqual(drafts, [...LEGAL_DRAFTS].sort());
  for (const draft of drafts) {
    const text = read(`docs/legal/${draft}`);
    assert.equal(text.split('\n')[0], BANNER, `${draft} opens with the banner`);
    assert.match(text, /\[Attorney: /, `${draft} marks its open questions`);
  }
});

test('the coach terms draft is the version the Money screen asks coaches to accept', () => {
  const heading = read('docs/legal/marketplace-terms.md')
    .split('\n')
    .find((line) => line.startsWith('# '));
  assert.ok(heading, 'marketplace terms draft has a title');
  assert.ok(heading.includes(`(${SELLER_AGREEMENT_VERSION})`), `title names ${SELLER_AGREEMENT_VERSION}: ${heading}`);
});

test('the invite rules draft is the version a coach accepts with the five rules on Payments', () => {
  const heading = read('docs/legal/invite-rules.md')
    .split('\n')
    .find((line) => line.startsWith('# '));
  assert.ok(heading, 'the invite rules draft has a title');
  assert.ok(heading.includes(`(${INVITE_RULES_VERSION})`), `title names ${INVITE_RULES_VERSION}: ${heading}`);
  // The five rules the block shows are the five the draft lists, in order.
  const agreed = section(read('docs/legal/invite-rules.md'), '## 7. What you agree to');
  const listed = [...agreed.matchAll(/^\d\. (.+)$/gm)].map((m) => m[1]);
  assert.equal(listed.length, 5);
  const shown = read('src/routes/coachInvite.ts');
  for (const [i, start] of ['Invite only coaches you know.', 'Tell them your', 'One account per coach.', 'Do not post your link in public.', 'Do not say what anyone will make or save.'].entries()) {
    assert.ok(listed[i].startsWith(start), `rule ${i + 1} of the draft: ${listed[i]}`);
    assert.ok(shown.includes(`'${start}`), `the block shows rule ${i + 1}`);
  }
});

test('the README points to the legal drafts', () => {
  assert.match(read('README.md'), /\[docs\/legal\/\]\(docs\/legal\/\)/);
});

test('the terms and privacy pages do not serve the drafts', async () => {
  await withServer(async (base) => {
    for (const path of ['/terms', '/privacy']) {
      const html = await (await fetch(`${base}${path}`)).text();
      assert.doesNotMatch(html, /DRAFT for attorney review/, `${path} shows a draft banner`);
      assert.doesNotMatch(html, /\[Attorney:/, `${path} shows a review note`);
    }
  });
});
