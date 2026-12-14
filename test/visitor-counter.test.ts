import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withServer } from './helpers/server.js';
import { PRIVATE_LESSONS_PATH } from '../src/lib/seo.js';
import {
  COUNTED_PATHS,
  COUNTER_DOMAINS,
  COUNTER_SCRIPT_SRC,
  COUNTER_WEBSITE_ID,
  counterScriptTag,
} from '../src/lib/visitorCounter.js';

const TAG = 'src="https://pulse.noctusoft.com/p"';

test('counter settings: Noctusoft counter, Coachatron site id, production domain only', () => {
  assert.equal(COUNTER_SCRIPT_SRC, 'https://pulse.noctusoft.com/p');
  assert.equal(COUNTER_WEBSITE_ID, '8e997306-7a1a-49e7-809d-a3b059356444');
  assert.equal(COUNTER_DOMAINS, 'coachatron.com');
  assert.ok(COUNTED_PATHS.includes(PRIVATE_LESSONS_PATH), 'private lessons path in step with seo.ts');
});

test('counterScriptTag: counted pages get the tag, every other page gets nothing', () => {
  const tag = counterScriptTag('/');
  assert.match(tag, /<script defer src="https:\/\/pulse\.noctusoft\.com\/p"/);
  assert.match(tag, /data-website-id="8e997306-7a1a-49e7-809d-a3b059356444"/);
  assert.match(tag, /data-domains="coachatron\.com"/);
  for (const p of ['/make-it-pay', '/private-lesson-scheduling', '/privacy', '/terms', '/sms']) {
    assert.notEqual(counterScriptTag(p), '', p);
  }
  for (const p of [undefined, '/c/some-coach', '/app', '/signin', '/booking/x']) {
    assert.equal(counterScriptTag(p), '', String(p));
  }
});

test('the public pages load the counter once; sign-in and the coach screen do not', async () => {
  await withServer(async (base) => {
    for (const p of ['/', '/make-it-pay', '/private-lesson-scheduling', '/privacy', '/terms', '/sms']) {
      const body = await (await fetch(`${base}${p}`)).text();
      assert.equal(body.split(TAG).length - 1, 1, `${p} loads the counter once`);
    }
    for (const p of ['/signin', '/app']) {
      const res = await fetch(`${base}${p}`, { redirect: 'manual' });
      const body = await res.text();
      assert.ok(!body.includes(TAG), `${p} has no counter (status ${res.status})`);
    }
  });
});

test('sign-up buttons send a signup-click event', async () => {
  await withServer(async (base) => {
    for (const p of ['/', '/make-it-pay', '/private-lesson-scheduling']) {
      const body = await (await fetch(`${base}${p}`)).text();
      assert.match(body, /data-umami-event="signup-click"/, p);
    }
  });
});

test('the privacy policy says what the counter does', async () => {
  await withServer(async (base) => {
    const body = await (await fetch(`${base}/privacy`)).text();
    assert.match(body, /<h2>Page visits<\/h2>/);
    assert.match(body, /Umami, an open-source counter we run on our own server\. It sets no cookies/);
  });
});
