import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb } from './helpers/db.js';
import { withServer } from './helpers/server.js';
import { withRelay } from './helpers/relay.js';
import { createCoach } from '../src/domain/auth.js';
import { cookieJar, postVerify, sessionCookie } from './helpers/signin.js';
import { POSTCARD_TOKENS_CSS, smsConsentCheckbox, VERIFY_CODE_SCRIPT } from '../src/lib/html.js';
import { safeReturnPath } from '../src/domain/signinFlow.js';

function post(base: string, path: string, body: Record<string, string>, cookie = ''): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams(body),
    redirect: 'manual',
  });
}

const texted = (body: string) => /code is (\d{6})/.exec(body)![1];
const emailed = (subject: string) => /(\d{6})/.exec(subject)![1];

test('a phone coach who asked for several codes signs in with the latest one', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    await createCoach(db, { phone: '+15557001001', email: '', name: 'Pat', tz: 'America/Chicago' });
    await withServer(async (base) => {
      await post(base, '/signin/otp', { contact: '+1 555 700 1001' });
      await post(base, '/signin/otp', { contact: '+15557001001' });
      const resent = await post(base, '/signin/otp', { contact: '+15557001001', resend: '1' });
      assert.match(resent.headers.get('location') ?? '', /sent=1/);
      assert.equal(relay.sms.length, 3);
      const verify = await postVerify(base, '+15557001001', texted(relay.sms[2].body));
      assert.equal(verify.status, 303);
      assert.equal(verify.headers.get('location'), '/app/schedule', 'a returning coach goes to bookings');
      assert.ok(sessionCookie(verify));
    });
  });
});

test('an email coach signs in with the emailed code, and a new email goes on to the next step', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    await createCoach(db, { phone: null, email: 'pat@example.com', name: 'Pat', tz: 'America/Chicago' });
    await withServer(async (base) => {
      await post(base, '/signin/otp', { contact: 'Pat@Example.com' });
      const returning = await postVerify(base, 'pat@example.com', emailed(relay.emails[0].subject));
      assert.equal(returning.headers.get('location'), '/app/schedule');

      await post(base, '/signin/otp', { contact: 'new@example.com' });
      const fresh = await postVerify(base, 'new@example.com', emailed(relay.emails[1].subject));
      assert.equal(fresh.headers.get('location'), '/signin/profile');
    });
  });
});

test('the same code sent twice signs in once and the second submit carries on instead of failing', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    await createCoach(db, { phone: '+15557002002', email: '', name: 'Pat', tz: 'America/Chicago' });
    await withServer(async (base) => {
      // An earlier code a newer one ended: before, this made the repeat read "expired".
      await post(base, '/signin/otp', { contact: '+15557002002' });
      await post(base, '/signin/otp', { contact: '+15557002002' });
      const code = texted(relay.sms[1].body);
      const first = await postVerify(base, '+15557002002', code);
      assert.equal(first.headers.get('location'), '/app/schedule');

      const again = await postVerify(base, '+15557002002', code, cookieJar(first));
      assert.equal(again.status, 303);
      assert.equal(again.headers.get('location'), '/app/schedule');

      const elsewhere = await postVerify(base, '+15557002002', code);
      assert.equal(elsewhere.status, 401);
      const page = await elsewhere.text();
      assert.match(page, /That code was already used/);
      assert.doesNotMatch(page, /expired/);
      assert.doesNotMatch(page, /didn.{1,6}t work/);

      await post(base, '/signin/otp', { contact: 'new@example.com' });
      const emailCode = emailed(relay.emails[0].subject);
      const started = await postVerify(base, 'new@example.com', emailCode);
      assert.equal(started.headers.get('location'), '/signin/profile');
      const repeat = await postVerify(base, 'new@example.com', emailCode, cookieJar(started));
      assert.equal(repeat.headers.get('location'), '/signin/profile');
    });
  });
});

test('"expired" only for a code past its time, "didn\'t work" only for wrong digits', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    await withServer(async (base) => {
      await post(base, '/signin/otp', { contact: 'pat@example.com' });
      const code = emailed(relay.emails[0].subject);
      const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
      const bad = await postVerify(base, 'pat@example.com', wrong);
      assert.equal(bad.status, 401);
      assert.match(await bad.text(), /That code didn.{1,6}t work/);

      await db.query("update otp_code set expires_at = now() - interval '11 minutes' where email = 'pat@example.com'");
      const late = await postVerify(base, 'pat@example.com', code);
      assert.equal(late.status, 401);
      assert.match(await late.text(), /That code has expired/);
    });
  });
});

test('an older code after a resend says to use the latest, and never uses up the new one', async () => {
  await withRelay(async (relay) => {
    await freshDb();
    await withServer(async (base) => {
      await post(base, '/signin/otp', { contact: 'pat@example.com' });
      await post(base, '/signin/otp', { contact: 'pat@example.com', resend: '1' });
      const [old, latest] = relay.emails.map((m) => emailed(m.subject));
      for (let i = 0; i < 6; i += 1) {
        const res = await postVerify(base, 'pat@example.com', old);
        assert.equal(res.status, 401);
        assert.match(await res.text(), /replaced by a newer one\. Use the latest code/);
      }
      const ok = await postVerify(base, 'pat@example.com', latest);
      assert.equal(ok.headers.get('location'), '/signin/profile');

      const page = await (await fetch(`${base}/signin/verify?to=pat%40example.com&sent=1`)).text();
      assert.match(page, /Use the latest one: older codes stop working/);
    });
  });
});

test('the code form submits once, even when autofill and Enter both fire', () => {
  const script = VERIFY_CODE_SCRIPT.value;
  assert.match(script, /if\(sent\)\{e\.preventDefault\(\);return;\}/);
  assert.match(script, /v\.length===6&&!sent/);
});

test('entry step: one field for both, live hints, a country code for phones, no password', async () => {
  await withRelay(async (relay) => {
    await freshDb();
    await withServer(async (base) => {
      const entry = await (await fetch(`${base}/signin`)).text();
      assert.match(entry, /<h1>Sign in or sign up<\/h1>/);
      assert.match(entry, /<label for="contact">Email or phone<\/label>/);
      assert.equal((entry.match(/name="contact"/g) ?? []).length, 1);
      assert.match(entry, /No password/);
      assert.match(entry, /We will email a code to this address\./);
      assert.match(entry, /We will text a code to this phone number\./);
      assert.match(entry, /Start with your country code, like \+1/);

      const bare = await post(base, '/signin/otp', { contact: '555 700 3003' });
      assert.equal(bare.status, 422);
      assert.match(await bare.text(), /Add your country code to the phone number, like \+1 555 555 0100\./);
      assert.equal(relay.sms.length, 0);

      const unclear = await post(base, '/signin/otp', { contact: 'not sure' });
      assert.equal(unclear.status, 422);
      assert.match(await unclear.text(), /phone number with its country code/);
    });
  });
});

test('entry step: the texts box shows only for a phone and is checkbox-sized beside one block of text', async () => {
  await withRelay(async () => {
    await freshDb();
    await withServer(async (base) => {
      const entry = await (await fetch(`${base}/signin`)).text();
      assert.match(entry, /<div id="contact-sms-consent">/);
      assert.match(entry, /consent\.hidden=!phone/);
      const emailError = await (await post(base, '/signin/otp', { contact: 'pat@' })).text();
      assert.match(emailError, /<div id="contact-sms-consent" hidden>/);
    });
  });
  assert.match(smsConsentCheckbox().value, /<input type="checkbox" name="sms_consent" value="1" \/>\s*<span class="sms-consent-text">Text me[^<]*<a /);
  const rule = /\.sms-consent input\[type="checkbox"\] \{([^}]*)\}/.exec(POSTCARD_TOKENS_CSS)![1];
  assert.match(rule, /width: 20px/);
  assert.match(rule, /min-height: 0/);
  assert.doesNotMatch(rule, /touch-min/);
});

test('a new coach lands on the setup step after the profile', async () => {
  await withRelay(async (relay) => {
    await freshDb();
    await withServer(async (base) => {
      await post(base, '/signin/otp', { contact: 'new@example.com' });
      const verify = await postVerify(base, 'new@example.com', emailed(relay.emails[0].subject));
      const done = await post(base, '/signin/profile', { name: 'Dana', tz: 'America/Chicago', skip: '1' }, cookieJar(verify));
      assert.equal(done.status, 303);
      assert.equal(done.headers.get('location'), '/app/schedule?setup=1');
    });
  });
});

test('signing in from an app page returns there, with its query', async () => {
  await withRelay(async (relay) => {
    const db = await freshDb();
    await createCoach(db, { phone: null, email: 'pat@example.com', name: 'Pat', tz: 'America/Chicago' });
    await withServer(async (base) => {
      const bounced = await fetch(`${base}/app/schedule?setup=1`, { redirect: 'manual' });
      assert.equal(bounced.headers.get('location'), '/signin');
      const returnCookie = cookieJar(bounced);
      assert.match(returnCookie, /cx_return=/);

      const posted = await post(base, '/app/setup', { text: 'hi' });
      assert.equal(posted.headers.get('location'), '/signin');
      assert.doesNotMatch(cookieJar(posted), /cx_return=/, 'a form post is not a page to return to');

      await post(base, '/signin/otp', { contact: 'pat@example.com' }, returnCookie);
      const verify = await postVerify(base, 'pat@example.com', emailed(relay.emails[0].subject), returnCookie);
      assert.equal(verify.headers.get('location'), '/app/schedule?setup=1');
    });
  });
  assert.equal(safeReturnPath('/app/sessions/12?x=1'), '/app/sessions/12?x=1');
  assert.equal(safeReturnPath('/app/sessions/12?next=<script>'), '/app/sessions/12');
  assert.equal(safeReturnPath('//evil.example/app/x'), null);
  assert.equal(safeReturnPath('/'), null);
});
