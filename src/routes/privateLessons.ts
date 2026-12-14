import { Router } from 'express';
import { BOOKING_HOLD_MINUTES, platformFeePercent } from '../config.js';
import { coachInvitesOn } from '../domain/invites.js';
import { html, landingPage, platformFeeCapWords, raw } from '../lib/html.js';
import { PRIVATE_LESSONS_DESCRIPTION, PRIVATE_LESSONS_PATH, PRIVATE_LESSONS_TITLE } from '../lib/seo.js';
import { inviteRequestMailto } from './landing.js';

/** Public page for people searching for a private lesson scheduling app.
 * Every feature it names is in the product today: plain-words setup with a
 * Publish step (src/domain/setup.ts), booking and paying on the coach's link
 * with no app or account, group sizes, session packs (Pricing screen),
 * reminder texts (src/jobs/tick.ts), the waitlist and its hold
 * (src/domain/waitlist.ts), moving a booking (src/domain/moveBooking.ts),
 * the coach's cancel choice (src/domain/cancelRefund.ts), the calendar feed
 * (src/domain/calendarFeed.ts) and saved locations (src/domain/locations.ts).
 * The fee comes from the same rate and cap the checkout charges. */
export const privateLessonsRouter = Router();

function renderPrivateLessons(): string {
  const fee = platformFeePercent();
  const inviteNote = coachInvitesOn()
    ? html`<p class="invite-note">Coachatron is invite-only while we test. <a href="${inviteRequestMailto()}">Ask us for an invite</a>.</p>`
    : raw('');
  return landingPage(
    PRIVATE_LESSONS_TITLE,
    PRIVATE_LESSONS_DESCRIPTION,
    html`<header class="site-header">
      <div class="site-header-inner">
        <a class="site-brand" href="/">Coachatron</a>
        <nav class="site-nav" aria-label="On this page">
          <a href="#set-up">Set up</a>
          <a href="#booking">Booking</a>
          <a href="#fewer-texts">Fewer texts</a>
          <a href="#cost">Cost</a>
        </nav>
        <div class="site-header-actions">
          <a class="header-cta" href="/#week">Set it up</a>
          <a class="btn-outline" href="/signin">Sign in</a>
        </div>
      </div>
    </header>
    <div class="wrap story">
      <div class="hero story-hero">
        <div>
          <div class="kicker">For coaches, trainers and teachers</div>
          <h1><span class="headline-line">Private lesson scheduling</span><span class="headline-line">without the back-and-forth.</span></h1>
          <p class="lede">Clients pick a time and pay on one link. You set it up by saying your week in plain words, from your phone.</p>
          <p class="story-cta-row"><a class="action story-action" href="/#week">Set it up</a></p>
        </div>
      </div>

      <section class="story-block" id="set-up">
        <h2>Set it up by saying your week</h2>
        <p>Type it or say it: what you teach, how long a lesson is, how many can join, the price, and your days and times. We show what we understood and ask about anything missing. We never guess a price, and nothing goes live until you tap Publish.</p>
        <p>Teach in more than one place? Save your locations once and pick one for each weekly time.</p>
      </section>

      <section class="story-block" id="booking">
        <h2>Clients book and pay on your link</h2>
        <p>Share one link. Clients pick a time and pay. They do not need an app or an account.</p>
        <p>One-on-one or a small group: you choose how many can join each session. You can also sell a pack of sessions, such as ten lessons, and clients book them one at a time.</p>
        <p>Your schedule can show in Apple, Google or Outlook calendar from one private link you add once.</p>
      </section>

      <section class="story-block" id="fewer-texts">
        <h2>Fewer texts to send</h2>
        <p>Clients who agreed to texts get a reminder within a day of their session.</p>
        <p>When a session is full, people can wait for a spot. If one opens, it is offered to them in the order they joined, by text or email, and held for ${BOOKING_HOLD_MINUTES} minutes.</p>
        <p>A parent can move a booking to another session of the same kind that has room, until your cancellation window closes. You choose what a cancel in time gives back: a session credit, or the payment back to the card.</p>
      </section>

      <section class="story-block" id="cost">
        <h2>What it costs</h2>
        <p>Free to start. We only take ${fee} when a client pays you${platformFeeCapWords()}. Money goes straight to your own account. We never hold it. Card processing is extra, on top.</p>
      </section>

      <section class="landing-close" aria-label="Get started">
        <p class="closing-cta"><a href="/#week">Ready? Tell us your week.</a></p>
        ${inviteNote}
        <a class="action" href="/#week" data-umami-event="signup-click">Set it up</a>
      </section>
      <footer class="colophon">
        <p>Already set up? <a href="/signin">Sign in</a></p>
        <p>Back to <a href="/">how Coachatron works</a></p>
      </footer>
    </div>`,
    { canonicalPath: PRIVATE_LESSONS_PATH },
  );
}

privateLessonsRouter.get(PRIVATE_LESSONS_PATH, (_req, res) => {
  res.status(200).send(renderPrivateLessons());
});
