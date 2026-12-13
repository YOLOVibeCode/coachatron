import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDb } from "./helpers/db.js";
import { withServer } from "./helpers/server.js";
import { withRelay } from "./helpers/relay.js";
import { fakeComplete } from "./fakes/llm.js";
import { seedBookedSession, seedCoachWithSession } from "./helpers/fixtures.js";
import { resetComplete, setComplete } from "../src/llm/complete.js";
import {
  clipStartText,
  decodeStartCookie,
  START_TEXT_MAX_BYTES,
} from "../src/lib/startCookie.js";
import {
  APP_BASE_URL,
  platformFeeBps,
  platformFeePercent,
  INVITE_COUNTED_MAX,
  INVITE_CREDIT_BPS,
  INVITE_CREDIT_WAIT_DAYS,
  INVITE_WELCOME_CENTS,
} from "../src/config.js";
import { standardFeeCents } from "../src/domain/feeCredit.js";
import { inviteCreditCents } from "../src/domain/inviteCredit.js";
import { BRING_A_COACH_EXAMPLE_CENTS, landingDollars } from "../src/routes/landing.js";
import { feePicture } from "../src/routes/coachInvite.js";
import { LANDING_CSS } from "../src/lib/html.js";
import { BANNED_WORD } from "./helpers/invite-words.js";
import { postSignedSms } from "./helpers/sms-webhook.js";

const WEEK = {
  coach_timezone: null,
  session_types: [
    {
      key: "group",
      name: "Evening group",
      duration_min: 60,
      capacity: 8,
      price_cents: 3500,
      backup_pay_cents: null,
    },
  ],
  weekly: [
    { type_key: "group", weekday: 2, time_local: "18:00", location: "Field 3" },
  ],
  packages: [],
  plans: [],
};

const WEEK_TEXT = "Tuesdays at 6, an hour, 8 athletes, $35";

function setCookieHeader(res: Response, name: string): string | undefined {
  return (res.headers.getSetCookie?.() ?? []).find((c) =>
    c.startsWith(`${name}=`),
  );
}

function cookieNamed(res: Response, name: string): string | null {
  const header = setCookieHeader(res, name);
  if (!header) return null;
  const match = /^[^=]+=([^;]*)/.exec(header);
  return match ? `${name}=${match[1]}` : null;
}

function joinCookies(...parts: Array<string | null | undefined>): string {
  return parts.filter((p): p is string => Boolean(p)).join("; ");
}

async function smsTo(
  base: string,
  from: string,
  body: string,
): Promise<Response> {
  return postSignedSms(base, { From: from, Body: body });
}

async function signInWithStart(
  base: string,
  relay: { sms: Array<{ to: string; body: string }> },
  digits: string,
  startCookie: string,
  profile: Record<string, string>,
): Promise<Response> {
  const phone = `+1${digits}`;
  await fetch(`${base}/signin/otp`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: startCookie },
    body: JSON.stringify({ contact: `+1${digits}`, sms_consent: "1" }),
    redirect: "manual",
  });
  const code = /code is (\d{6})/.exec(
    relay.sms.filter((m) => m.to === phone).at(-1)!.body,
  )![1];
  const verify = await fetch(`${base}/signin/verify`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: startCookie },
    body: JSON.stringify({ to: phone, code }),
    redirect: "manual",
  });
  const flow = joinCookies(startCookie, cookieNamed(verify, "cx_signin"));
  return fetch(`${base}/signin/profile`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: flow },
    body: JSON.stringify({ name: profile.name, tz: profile.tz, extra: profile.email }),
    redirect: "manual",
  });
}

test("GET / returns 200 with no database, and the box posts to /start", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /Say your week/);
    assert.match(body, /action="\/start"/);
    assert.match(body, /<textarea/);
    assert.match(body, /name="description"/);
    assert.match(body, /property="og:title"/);
    assert.doesNotMatch(body, /keeper|goalie|soccer/i);
    assert.doesNotMatch(body, /sms:/);
    assert.match(body, /href="\/privacy"/);
    assert.match(body, /href="\/terms"/);
    assert.equal((body.match(/Prefer forms\?/g) ?? []).length, 2);
    assert.match(body, /form-alt/);
    assert.match(body, /What clients see, built from your words/);
    assert.match(body, /45 min · Private/);
    assert.match(body, /\$70/);
    assert.match(body, /10-pack/);
    assert.match(body, /\$300/);
    assert.doesNotMatch(body, /60 min · Field 1/);
    assert.match(body, /data-landing-slot/);
    assert.match(body, /landing-book-btn/);
    assert.match(body, /data-book-label="Book Tue 6:00pm"/);
    assert.match(body, /landing-pack/);
    assert.match(body, /2 of 8 spots left/);
    assert.match(body, /\[data-landing-slot\]/);
  });
});

test("landing header, hero, sections, voice control, and footer sign-in", async () => {
  await withServer(async (base) => {
    const body = await (await fetch(`${base}/`)).text();
    assert.match(body, /class="site-header"/);
    assert.match(body, /position:\s*sticky/);
    assert.match(body, /site-header[\s\S]*btn-outline[\s\S]*href="\/signin">Sign in</);
    assert.match(body, /href="#how-it-works">How it works</);
    assert.match(body, /href="#pricing">Pricing</);
    assert.match(body, /href="#questions">Questions</);
    assert.match(body, /href="\/make-it-pay">Make it pay</);
    assert.match(body, /Looking for ideas\?[\s\S]*href="\/make-it-pay"/);
    assert.match(body, /id="how-it-works"/);
    assert.match(body, /id="pricing"/);
    assert.match(body, /id="questions"/);
    assert.match(body, /<h2>Questions<\/h2>/);
    assert.match(body, /For coaches and trainers/);
    assert.match(body, /headline-line">Say your week\.<\/span>/);
    assert.match(body, /headline-line">Start taking bookings\.<\/span>/);
    assert.match(body, /give you a link clients can book and pay on, in about five minutes, right from your phone/);
    assert.match(body, /Tell us about your week/);
    assert.match(body, /Include your days, times, prices, and how many can join/);
    assert.match(body, /id="week-voice"/);
    assert.match(body, /aria-label="Talk instead of typing"/);
    assert.match(body, /SpeechRecognition/);
    assert.match(body, /Voice isn't available here, but you can type it in instead/);
    assert.match(body, /Listening… tap when you're done/);
    assert.match(body, /Got it! Feel free to edit anything below/);
    assert.match(body, /We only take .+ when a client pays you/);
    assert.match(body, /Already set up\? <a href="\/signin">Sign in<\/a>/);
    assert.doesNotMatch(body, /Tap the mic on your keyboard/);
    assert.doesNotMatch(body, /href="#faq"/);
    assert.match(body, /class="landing-close"/);
    assert.match(body, /Ready\? Tell us your week/);
    assert.match(body, /landing-close[\s\S]*href="#week">Set it up</);
    assert.match(body, /id="week-cta"/);
    assert.match(body, /id="landing-mobile-cta"/);
    assert.match(body, /IntersectionObserver/);
    assert.match(body, /visualViewport/);
    assert.match(body, /landing-mobile-cta[\s\S]*min-height:\s*54px/);
    assert.match(body, /mailto:support@coachatron\.com">Contact</);
  });
});

test("with COACH_INVITES set the landing shows the invite-only note and request mailto", async () => {
  const prev = process.env.COACH_INVITES;
  process.env.COACH_INVITES = "email:coach@example.com";
  try {
    await withServer(async (base) => {
      const body = await (await fetch(`${base}/`)).text();
      assert.match(body, /Coachatron is invite-only while we test/);
      assert.match(body, /Ask us for one/);
      assert.match(body, /mailto:support@coachatron\.com\?subject=Coachatron%20invite%20request/);
      assert.match(body, /Invite-only while we test/);
    });
  } finally {
    if (prev === undefined) delete process.env.COACH_INVITES;
    else process.env.COACH_INVITES = prev;
  }
});

test("the text line is hidden until COACHATRON_SMS_NUMBER is set", async () => {
  const prev = process.env.COACHATRON_SMS_NUMBER;
  process.env.COACHATRON_SMS_NUMBER = "+15551230000";
  try {
    await withServer(async (base) => {
      const body = await (await fetch(`${base}/`)).text();
      assert.match(body, /sms:\+15551230000/);
      assert.match(body, /\(555\) 123-0000/);
      assert.match(body, /Or just text it/);
      assert.match(body, /set it up with you/);
      assert.match(body, /sms-card/);
      assert.match(body, /sms-number/);
      assert.match(body, /href="\/sms"/);
      assert.match(body, /href="\/terms#sms"/);
      assert.match(body, /Message frequency varies/);
      assert.match(body, /Copy number/);
      assert.match(body, /landing-sms-number/);
      assert.doesNotMatch(body, /Or text it to/);
    });
  } finally {
    if (prev === undefined) delete process.env.COACHATRON_SMS_NUMBER;
    else process.env.COACHATRON_SMS_NUMBER = prev;
  }
});

test("oversized landing text is clipped to 2400 UTF-8 bytes", () => {
  const huge = "é".repeat(2000);
  const clipped = clipStartText(huge);
  assert.ok(Buffer.byteLength(clipped, "utf8") <= START_TEXT_MAX_BYTES);
  assert.ok(clipped.length < huge.length);
});

test("typed journey: landing box, phone, draft, Publish, live link", async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    setComplete(fakeComplete(WEEK));
    try {
      await withServer(async (base) => {
        const startRes = await fetch(`${base}/start`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: WEEK_TEXT }),
          redirect: "manual",
        });
        assert.equal(startRes.status, 303);
        assert.equal(startRes.headers.get("location"), "/signin");
        const startCookie = cookieNamed(startRes, "cx_start");
        assert.ok(startCookie);

        const signin = await (await fetch(`${base}/signin`, { headers: { cookie: startCookie! } })).text();
        assert.match(signin, /Saved\. We/);

        const verify = await signInWithStart(
          base,
          relay,
          "5552220001",
          startCookie!,
          {
            name: "Alex Coach",
            email: "alex@example.com",
            tz: "America/Chicago",
          },
        );
        assert.equal(verify.status, 303);
        assert.equal(verify.headers.get("location"), "/app/schedule?setup=1");
        const session = cookieNamed(verify, "cx_session");
        assert.ok(session);
        const cleared = setCookieHeader(verify, "cx_start");
        assert.ok(cleared);
        assert.match(cleared, /Max-Age=0/);

        const setup = await (
          await fetch(`${base}/app/schedule?setup=1`, {
            headers: { cookie: session! },
          })
        ).text();
        assert.match(setup, /Edit schedule/);
        assert.match(setup, /Evening group/);
        assert.match(setup, />Publish</);

        const draftId = String(
          (await db.query<{ id: number }>("select id from setup_draft")).rows[0]
            .id,
        );
        const published = await fetch(`${base}/app/setup/publish`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie: session! },
          body: JSON.stringify({ id: draftId }),
          redirect: "manual",
        });
        assert.equal(
          published.headers.get("location"),
          "/app/schedule?published=1",
        );

        const live = await (
          await fetch(`${base}/app/schedule?published=1`, {
            headers: { cookie: session! },
          })
        ).text();
        assert.match(live, /You're live/);
        const handle = (
          await db.query<{ handle: string }>("select handle from coach")
        ).rows[0].handle;
        const publicPage = await (await fetch(`${base}/c/${handle}`)).text();
        assert.match(publicPage, /Evening group/);
      });
    } finally {
      resetComplete();
    }
  });
});

test("the start cookie survives a model error and prefills the setup box", async () => {
  await withRelay(async (relay) => {
    await freshDb();
    setComplete(fakeComplete(new Error("timeout")));
    // No day or time in it, so the text alone cannot make a draft either.
    const said = "I coach keepers and the kids love it";
    try {
      await withServer(async (base) => {
        const startRes = await fetch(`${base}/start`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: said }),
          redirect: "manual",
        });
        const startCookie = cookieNamed(startRes, "cx_start")!;
        const verify = await signInWithStart(
          base,
          relay,
          "5552220002",
          startCookie,
          {
            name: "Blair Coach",
            tz: "America/Chicago",
          },
        );
        assert.equal(
          verify.headers.get("location"),
          "/app/schedule?setup=1&e=read",
        );
        const refreshed = cookieNamed(verify, "cx_start");
        assert.ok(refreshed, "failed setup keeps the week in cx_start");

        const session = cookieNamed(verify, "cx_session")!;
        const page = await (
          await fetch(`${base}/app/schedule?setup=1&e=read`, {
            headers: { cookie: joinCookies(session, refreshed ?? startCookie) },
          })
        ).text();
        assert.match(page, /couldn&#39;t read that/);
        assert.ok(page.includes(`>${said}<`));

        const edited = `${said}. Sessions are an hour, $35.`;
        const retry = await fetch(`${base}/app/setup`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: joinCookies(session, refreshed ?? startCookie),
          },
          body: JSON.stringify({ text: edited }),
          redirect: "manual",
        });
        assert.equal(retry.headers.get("location"), "/app/schedule?setup=1&e=read");
        const afterEdit = cookieNamed(retry, "cx_start");
        assert.ok(afterEdit, "a failed retry refreshes cx_start from the box");
        const page2 = await (
          await fetch(`${base}/app/schedule?setup=1&e=read`, {
            headers: { cookie: joinCookies(session, afterEdit!) },
          })
        ).text();
        assert.ok(page2.includes(`>${edited}<`), "the edited week stays in the box");
      });
    } finally {
      resetComplete();
    }
  });
});

test("POST /start clips oversized text in the cookie", async () => {
  await withServer(async (base) => {
    const huge = "a".repeat(4000);
    const startRes = await fetch(`${base}/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: huge }),
      redirect: "manual",
    });
    const raw = cookieNamed(startRes, "cx_start");
    assert.ok(raw);
    const value = decodeURIComponent(raw!.slice("cx_start=".length));
    const decoded = decodeStartCookie(value);
    assert.equal(decoded.length, START_TEXT_MAX_BYTES);
  });
});

test("empty landing text goes to sign-in with no cookie", async () => {
  await withServer(async (base) => {
    const startRes = await fetch(`${base}/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "   " }),
      redirect: "manual",
    });
    assert.equal(startRes.headers.get("location"), "/signin");
    const cookie = setCookieHeader(startRes, "cx_start");
    assert.ok(cookie);
    assert.match(cookie, /Max-Age=0/);
  });
});

test(
  "a stranger texts their week, taps the link, and gets a draft; a parent still gets the booking link",
  async () => {
    await withRelay(async (relay) => {
      const db = await freshDb();
      const booked = await seedCoachWithSession(db);
      await seedBookedSession(
        db,
        booked.sessionId,
        "Sam Reyes",
        "+15559991111",
      );
      const llm = fakeComplete(WEEK);
      setComplete(llm);
      try {
        await withServer(async (base) => {
          const stranger = "+15559990000";
          const first = await smsTo(base, stranger, WEEK_TEXT);
          assert.match(await first.text(), /<Response><\/Response>/);
          assert.equal(
            llm.calls.length,
            0,
            "the model is not called for an unknown number",
          );

          const toThem = relay.sms.filter((m) => m.to === stranger);
          assert.equal(toThem.length, 1);
          const token = /\/start\/([a-f0-9]+)/.exec(toThem[0].body)?.[1];
          assert.ok(token, toThem[0].body);

          const second = await smsTo(base, stranger, WEEK_TEXT);
          assert.match(await second.text(), /<Response><\/Response>/);
          assert.equal(relay.sms.filter((m) => m.to === stranger).length, 1);

          const parent = await smsTo(base, "+15559991111", "when is tuesday");
          assert.match(await parent.text(), /<Response><\/Response>/);
          const toParent = relay.sms.filter((m) => m.to === "+15559991111");
          assert.equal(toParent.length, 1);
          assert.match(
            toParent[0].body,
            new RegExp(APP_BASE_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
          );
          assert.doesNotMatch(toParent[0].body, /\/start\//);
          assert.equal(llm.calls.length, 0);

          const form = await fetch(`${base}/start/${token}`);
          assert.equal(form.status, 200);
          assert.match(await form.text(), /Your name/);

          const named = await fetch(`${base}/start/${token}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              name: "Casey Coach",
              tz: "America/Chicago",
            }),
            redirect: "manual",
          });
          assert.equal(named.status, 303);
          assert.equal(named.headers.get("location"), "/app/schedule?setup=1");
          assert.equal(llm.calls.length, 1);
          const session = cookieNamed(named, "cx_session");
          assert.ok(session);

          const setup = await (
            await fetch(`${base}/app/schedule?setup=1`, {
              headers: { cookie: session! },
            })
          ).text();
          assert.match(setup, /Evening group/);
          assert.equal(
            (
              await db.query("select id from coach where phone = $1", [
                stranger,
              ])
            ).rows.length,
            1,
          );
          assert.equal(
            (await db.query("select id from setup_draft")).rows.length,
            1,
          );

          const reuse = await fetch(`${base}/start/${token}`);
          assert.equal(reuse.status, 410);
          const reusePost = await fetch(`${base}/start/${token}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "Casey Coach" }),
            redirect: "manual",
          });
          assert.equal(reusePost.status, 410);
        });
      } finally {
        resetComplete();
      }
    });
  },
);

test("the landing page still has no sport-specific words when the SMS number is set", async () => {
  const prev = process.env.COACHATRON_SMS_NUMBER;
  process.env.COACHATRON_SMS_NUMBER = "5551230000";
  try {
    await withServer(async (base) => {
      const body = await (await fetch(`${base}/`)).text();
      assert.doesNotMatch(body, /keeper|goalie|soccer/i);
    });
  } finally {
    if (prev === undefined) delete process.env.COACHATRON_SMS_NUMBER;
    else process.env.COACHATRON_SMS_NUMBER = prev;
  }
});

// ---- "Bring a coach": only while an invite can lower a fee ----

/** Runs `fn` with COACH_INVITE_LINKS set to `value` (undefined unsets it). */
async function withInviteLinks(value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const prev = process.env.COACH_INVITE_LINKS;
  if (value === undefined) delete process.env.COACH_INVITE_LINKS;
  else process.env.COACH_INVITE_LINKS = value;
  try {
    await fn();
  } finally {
    if (prev === undefined) delete process.env.COACH_INVITE_LINKS;
    else process.env.COACH_INVITE_LINKS = prev;
  }
}

function bringACoachSection(body: string): string {
  const m = body.match(/<section class="price" id="bring-a-coach">[\s\S]*?<\/section>/);
  assert.ok(m, "the Bring a coach section is on the page");
  return m[0];
}

function bringACoachFaq(body: string): string {
  const m = body.match(/<dt>Do I get paid for inviting coaches\?<\/dt>\s*<dd>[\s\S]*?<\/dd>/);
  assert.ok(m, "the FAQ answer is on the page");
  return m[0];
}

const visibleText = (fragment: string) => fragment.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

for (const value of [undefined, "on"]) {
  test(`the landing page says nothing about a lower fee with COACH_INVITE_LINKS ${value ?? "unset"}`, async () => {
    await withInviteLinks(value, async () => {
      await withServer(async (base) => {
        const body = await (await fetch(`${base}/`)).text();
        assert.doesNotMatch(body, /id="bring-a-coach"/);
        assert.doesNotMatch(body, /Bring a coach you know/);
        assert.doesNotMatch(body, /Do I get paid for inviting coaches\?/);
        assert.doesNotMatch(body, /fee goes down/i);
      });
    });
  });
}

test("with COACH_INVITE_LINKS=credit the landing page shows Bring a coach, after Pricing, with no database", async () => {
  await withInviteLinks("credit", async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}/`);
      assert.equal(res.status, 200);
      const body = await res.text();
      const section = visibleText(bringACoachSection(body));
      assert.match(
        section,
        /^Bring a coach you know Your fee goes down while they coach here\. Our fee on a \$100 payment A client pays the coach you invited \$15 A week later, a client pays you \$11\.25 \$3\.75 off Once clients can pay you/,
        "the fee picture comes right under the lede",
      );
      assert.match(section, /25% of our fee comes off our fee on your own client payments, a week later\. Their fee stays the same\./);
      assert.match(section, /a coach you invited is paid \$1,000 in a month\. We keep \$150 of it as our 15%, and \$37\.50 comes off your fees\./);
      assert.match(section, /The coach you invite gets \$10 off our fee on their first client payments\./);
      assert.match(section, /Nothing is paid out, and a sign-up alone changes nothing\./);
      assert.match(section, /Coaches they invite do not count for you\. Up to 25 coaches count\./);
      assert.match(section, /A refunded payment stops counting\./);
      assert.match(section, /will say so on your Payments screen first\./);
      assert.match(
        visibleText(bringACoachFaq(body)),
        /No\. Nothing is paid out\. Your fee goes down while coaches you invited are paid here\./,
      );
      assert.ok(body.indexOf('id="pricing"') < body.indexOf('id="bring-a-coach"'), "after Pricing");
      assert.ok(body.indexOf('id="bring-a-coach"') < body.indexOf('class="landing-close"'), "before the close");
      assert.doesNotMatch(body, /keeper|goalie|soccer/i);
    });
  });
});

test("with a monthly cap, Bring a coach says once that what comes off still lowers a capped fee, and without one says nothing of it", async () => {
  const prev = process.env.PLATFORM_FEE_CAP_CENTS;
  try {
    await withInviteLinks("credit", async () => {
      await withServer(async (base) => {
        const section = async () => visibleText(bringACoachSection(await (await fetch(`${base}/`)).text()));
        process.env.PLATFORM_FEE_CAP_CENTS = "7900";
        const capped = await section();
        assert.match(capped, /Their fee stays the same\. If you reach \$79 a month, what comes off still lowers what you pay\. /);
        assert.equal(capped.split("If you reach").length, 2, "once");
        delete process.env.PLATFORM_FEE_CAP_CENTS;
        const uncapped = await section();
        assert.doesNotMatch(uncapped, /If you reach|\$79/);
        assert.match(uncapped, /Their fee stays the same\. /);
      });
    });
  } finally {
    if (prev === undefined) delete process.env.PLATFORM_FEE_CAP_CENTS;
    else process.env.PLATFORM_FEE_CAP_CENTS = prev;
  }
});

test("the Bring a coach figures are the ones the fee arithmetic gives", async () => {
  const fee = standardFeeCents(BRING_A_COACH_EXAMPLE_CENTS);
  const off = inviteCreditCents(fee);
  const dollars = landingDollars;
  assert.equal(dollars(BRING_A_COACH_EXAMPLE_CENTS), "$1,000");
  assert.equal(dollars(fee), "$150");
  assert.equal(dollars(off), "$37.50");
  assert.equal(dollars(INVITE_WELCOME_CENTS), "$10");
  assert.equal(INVITE_CREDIT_BPS, 2500);
  assert.equal(platformFeeBps(), 1500);
  assert.equal(INVITE_CREDIT_WAIT_DAYS, 7);
  assert.equal(INVITE_COUNTED_MAX, 25);
  await withInviteLinks("credit", async () => {
    await withServer(async (base) => {
      const section = visibleText(bringACoachSection(await (await fetch(`${base}/`)).text()));
      assert.ok(section.includes(`paid ${dollars(BRING_A_COACH_EXAMPLE_CENTS)} in a month`));
      assert.ok(section.includes(`We keep ${dollars(fee)} of it as our ${platformFeePercent()}`));
      assert.ok(section.includes(`and ${dollars(off)} comes off your fees`));
      assert.ok(section.includes(`gets ${dollars(INVITE_WELCOME_CENTS)} off our fee`));
      assert.ok(section.includes(`${INVITE_CREDIT_BPS / 100}% of our fee`));
      assert.ok(section.includes(`Up to ${INVITE_COUNTED_MAX} coaches count`));
    });
  });
});

test("the fee picture on the landing page is the one Payments shows, in the page's own words", async () => {
  await withInviteLinks("credit", async () => {
    await withServer(async (base) => {
      const section = bringACoachSection(await (await fetch(`${base}/`)).text());
      const picture = section.match(/<figure class="fee-picture">[\s\S]*?<\/figure>/);
      assert.ok(picture, "the section holds the fee picture");
      assert.equal(picture[0], feePicture("Our fee").value);
      // The same bars and figures as on Payments: only the name of the fee differs.
      assert.equal(picture[0].replace("Our fee", "X"), feePicture("Coachatron's fee").value.replace("Coachatron&#39;s fee", "X"));
      assert.match(LANDING_CSS, /\.fee-picture-off \{/, "the landing page carries the picture's styles");
    });
  });
});

test("the Bring a coach section and its FAQ answer use none of the invite program's banned words", async () => {
  await withInviteLinks("credit", async () => {
    await withServer(async (base) => {
      const body = await (await fetch(`${base}/`)).text();
      for (const [label, fragment] of [
        ["section", bringACoachSection(body)],
        ["faq", bringACoachFaq(body)],
      ] as const) {
        assert.doesNotMatch(visibleText(fragment), BANNED_WORD, label);
      }
    });
  });
});
