import { Router } from 'express';
import { platformFeePercent } from '../config.js';
import { html, landingPage, platformFeeCapWords } from '../lib/html.js';

/** Public positioning page: why a person might teach what they love, and
 * how Coachatron is one tool for taking bookings and getting paid. SPEC §12
 * ("several landing pages"). No niche word in the URL. */
export const makeItPayRouter = Router();

const TITLE = 'Find what you love. Make it pay.';
const DESCRIPTION =
  'AI will take a lot of jobs. What still pays is showing up for people near you. Coachatron is one way to take bookings and get paid for that.';

function renderMakeItPay(): string {
  const fee = platformFeePercent();
  return landingPage(
    `${TITLE} — Coachatron`,
    DESCRIPTION,
    html`<header class="site-header">
      <div class="site-header-inner">
        <a class="site-brand" href="/">Coachatron</a>
        <nav class="site-nav" aria-label="On this page">
          <a href="#the-squeeze">The squeeze</a>
          <a href="#ways">Ways it looks</a>
          <a href="#the-tool">The tool</a>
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
          <div class="kicker">Coachatron</div>
          <h1><span class="headline-line">Find what you love.</span><span class="headline-line">Make it pay.</span></h1>
          <p class="lede">AI is going to take a lot of jobs. What still pays is something another person wants from you — in your neighborhood, this week.</p>
          <p class="story-cta-row"><a class="action story-action" href="#ways">See how it looks</a></p>
        </div>
      </div>

      <section class="story-block" id="the-squeeze">
        <h2>The squeeze</h2>
        <p>Models and machines will do more of the driving, the desk work, the routine jobs. When that happens, those jobs pay less. Capitalism prices people by how easy they are to replace. That is not a slogan. It is the math.</p>
        <p>So the question is not only “will AI take my job?” It is “what do I know how to do that another person still wants from a human?”</p>
      </section>

      <section class="story-block" id="the-turn">
        <h2>What still pays</h2>
        <p>Skill that shows up in person is harder to replace: the neighbor who can teach soccer after school, the teen who can teach skateboarding, the adult who can run a small group on the weekends. People still pay for that.</p>
        <p>The gap is usually not talent. It is a place to book, and a way to get paid without chasing Venmo.</p>
      </section>

      <section class="story-block" id="ways">
        <h2>Ways it looks</h2>
        <p class="story-way">
          <strong>You love soccer.</strong>
          Put out a weekday after school. Charge each kid a couple of dollars. Ten kids is twenty dollars for an hour of something you already enjoy — and the kids on your block get better.
        </p>
        <p class="story-way">
          <strong>Your kid loves skateboarding.</strong>
          Have them reach out to local kids. Three evenings a week, two dollars a session. Enough kids and it is real money, plus a reason to practice.
        </p>
        <p class="story-way">
          <strong>You have something else.</strong>
          Music, math, swimming, cooking, languages. Same shape: a time, a place, a small price, a link parents can book and pay on.
        </p>
      </section>

      <section class="story-block" id="the-tool">
        <h2>One tool for that</h2>
        <p>Coachatron is built for this. Say your week in plain words. Get a link. Clients pick a time and pay. Free to start. We only take ${fee} when a client pays you${platformFeeCapWords()}. Money goes straight to your own account — we never hold it.</p>
        <p>You stay the person who teaches. The product handles the booking and the money.</p>
      </section>

      <section class="landing-close" aria-label="Get started">
        <p class="closing-cta"><a href="/#week">Ready? Tell us your week.</a></p>
        <a class="action" href="/#week" data-umami-event="signup-click">Set it up</a>
      </section>
      <footer class="colophon">
        <p>Already set up? <a href="/signin">Sign in</a></p>
        <p>Back to <a href="/">how Coachatron works</a></p>
      </footer>
    </div>`,
    { canonicalPath: '/make-it-pay' },
  );
}

makeItPayRouter.get('/make-it-pay', (_req, res) => {
  res.status(200).send(renderMakeItPay());
});
