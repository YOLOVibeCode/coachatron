import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coachatronEmail, signInCodeEmailContent } from '../src/lib/emailTemplate.js';
import { signInCodeEmail } from '../src/domain/outbound.js';
import { APP_BASE_URL, SUPPORT_EMAIL } from '../src/config.js';

test('sign-in code email uses the branded template', () => {
  const sent = signInCodeEmail('123456');
  assert.match(sent.subject, /^Your Coachatron code: 123456$/);
  assert.match(sent.html, /COACHATRON/);
  assert.match(sent.html, /123456/);
  assert.match(sent.html, /10 minutes/);
  assert.match(sent.html, /didn.*t ask for this code/);
  assert.match(sent.html, new RegExp(escapeRegExp(`${APP_BASE_URL}/privacy`)));
  assert.match(sent.html, new RegExp(escapeRegExp(`mailto:${SUPPORT_EMAIL}`)));
  assert.doesNotMatch(sent.text, /https?:\/\//);
  assert.match(sent.text, /123456/);
});

test('coachatronEmail includes optional CTA buttons', () => {
  const { html, text } = coachatronEmail({
    title: 'Test',
    paragraphs: ['Hello.'],
    ctas: [{ href: 'https://coachatron.test/book', label: 'Open' }],
  });
  assert.match(html, /Open/);
  assert.match(html, /https:\/\/coachatron\.test\/book/);
  assert.match(text, /Open: https:\/\/coachatron\.test\/book/);
});

test('signInCodeEmailContent matches signInCodeEmail body', () => {
  const a = signInCodeEmailContent('999999');
  const b = signInCodeEmail('999999');
  assert.equal(a.html, b.html);
  assert.equal(a.text, b.text);
});

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}