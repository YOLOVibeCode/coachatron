import { APP_BASE_URL, SUPPORT_EMAIL } from '../config.js';
import { OTP_TTL_MINUTES } from '../domain/auth.js';
import { escapeHtml } from './html.js';

const COLORS = {
  page: '#f6e7d8',
  screen: '#fffaf4',
  ink: '#2c211c',
  muted: '#6d5348',
  teal: '#0e6b64',
  tealInk: '#f6fffd',
  line: '#eddccb',
  darkScreen: '#2c211c',
  darkInk: '#fffaf4',
  darkMuted: '#cbb8a8',
};

export interface CoachatronEmailCta {
  href: string;
  label: string;
}

export interface CoachatronEmailOptions {
  title: string;
  paragraphs: string[];
  ctas?: CoachatronEmailCta[];
  /** Large monospace sign-in or verification code. */
  code?: string;
}

function footerText(): string {
  return [
    '',
    'Coachatron is operated by Noctusoft, Inc.',
    `Privacy: ${APP_BASE_URL}/privacy`,
    `Terms: ${APP_BASE_URL}/terms`,
    `Text messages: ${APP_BASE_URL}/sms`,
    `Contact: ${SUPPORT_EMAIL}`,
  ].join('\n');
}

function footerLinksHtml(): string {
  const link = (href: string, label: string) =>
    `<a href="${escapeHtml(href)}" style="color:${COLORS.teal};text-decoration:underline">${escapeHtml(label)}</a>`;
  return [
    'Coachatron is operated by Noctusoft, Inc.',
    `${link(`${APP_BASE_URL}/privacy`, 'Privacy')} · ${link(`${APP_BASE_URL}/terms`, 'Terms')} · ${link(`${APP_BASE_URL}/sms`, 'Text messages')} · ${link(`mailto:${SUPPORT_EMAIL}`, 'Contact')}`,
  ].join('<br>');
}

/** Branded HTML + plain text for every Coachatron outbound email. */
export function coachatronEmail(opts: CoachatronEmailOptions): { text: string; html: string } {
  const textParas = [...opts.paragraphs];
  if (opts.code) {
    textParas.splice(1, 0, opts.code);
  }
  let text = `${opts.title}\n\n${textParas.join('\n\n')}`;
  if (opts.ctas?.length) {
    text += `\n\n${opts.ctas.map((c) => `${c.label}: ${c.href}`).join('\n')}`;
  }
  text += footerText();

  const paraHtml = opts.paragraphs
    .map(
      (p) =>
        `<p style="margin:0 0 16px;font-family:Georgia,'Iowan Old Style',Palatino,serif;font-size:16px;line-height:1.45;color:${COLORS.ink}">${escapeHtml(p)}</p>`,
    )
    .join('');
  const codeHtml = opts.code
    ? `<p style="margin:0 0 20px;font-family:ui-monospace,'SFMono-Regular',Menlo,Consolas,monospace;font-size:32px;font-weight:700;letter-spacing:6px;color:${COLORS.ink}">${escapeHtml(opts.code)}</p>`
    : '';
  const ctaHtml =
    opts.ctas
      ?.map(
        (c) =>
          `<p style="margin:0 0 12px"><a href="${escapeHtml(c.href)}" style="display:inline-block;padding:12px 18px;background:${COLORS.teal};color:${COLORS.tealInk};font-family:ui-sans-serif,system-ui,sans-serif;font-size:16px;font-weight:600;text-decoration:none;border-radius:10px">${escapeHtml(c.label)}</a></p>`,
      )
      .join('') ?? '';

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<style>
@media (prefers-color-scheme: dark) {
  .cx-wrap { background: ${COLORS.darkScreen} !important; }
  .cx-card { background: #3d302a !important; border-color: #5a4a42 !important; }
  .cx-title, .cx-body p, .cx-code { color: ${COLORS.darkInk} !important; }
  .cx-muted { color: ${COLORS.darkMuted} !important; }
}
</style>
</head>
<body style="margin:0;padding:0;background:${COLORS.page}">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="cx-wrap" style="background:${COLORS.page}">
<tr><td align="center" style="padding:24px 16px">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:480px">
<tr><td class="cx-muted" style="padding:0 0 12px;font-family:ui-sans-serif,system-ui,sans-serif;font-size:13px;font-weight:600;letter-spacing:0.04em;color:${COLORS.teal}">COACHATRON</td></tr>
<tr><td class="cx-card" style="background:${COLORS.screen};border:1px solid ${COLORS.line};border-radius:14px;padding:24px 20px">
<p class="cx-title" style="margin:0 0 16px;font-family:Georgia,'Iowan Old Style',Palatino,serif;font-size:22px;font-weight:700;color:${COLORS.ink}">${escapeHtml(opts.title)}</p>
<div class="cx-body">${paraHtml}${codeHtml}${ctaHtml}</div>
</td></tr>
<tr><td class="cx-muted" style="padding:20px 4px 0;font-family:ui-sans-serif,system-ui,sans-serif;font-size:13px;line-height:1.5;color:${COLORS.muted}">${footerLinksHtml()}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

  return { text, html };
}

export function signInCodeEmailContent(code: string): { text: string; html: string } {
  const { html } = coachatronEmail({
    title: 'Your sign-in code',
    paragraphs: [
      'Use this code to sign in to Coachatron.',
      `It expires in ${OTP_TTL_MINUTES} minutes.`,
      "If you didn't ask for this code, you can ignore this email.",
    ],
    code,
  });
  const text = `Your Coachatron sign-in code is ${code}. It expires in ${OTP_TTL_MINUTES} minutes. If you didn't ask for it, ignore this email.\n\nCoachatron`;
  return { text, html };
}