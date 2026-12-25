/** Server-rendered HTML helper. No templating engine dependency: a tagged
 * template that escapes interpolated values by default, plus a `raw()`
 * escape hatch for pre-built markup. */

import { platformFeeCapCents, platformFeePercent, SMS_BRAND, SMS_PURPOSE, SUPPORT_EMAIL } from '../config.js';
import { canonicalUrl } from './siteHost.js';
import { formatCoachDollars } from './time.js';
import { counterScriptTag } from './visitorCounter.js';

export function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export class SafeHtml {
  constructor(public readonly value: string) {}
}

export function raw(value: string): SafeHtml {
  return new SafeHtml(value);
}

export function html(strings: TemplateStringsArray, ...values: unknown[]): SafeHtml {
  let out = strings[0];
  values.forEach((value, i) => {
    if (Array.isArray(value)) {
      out += value.map((v) => (v instanceof SafeHtml ? v.value : escapeHtml(v))).join('');
    } else if (value instanceof SafeHtml) {
      out += value.value;
    } else {
      out += escapeHtml(value);
    }
    out += strings[i + 1];
  });
  return new SafeHtml(out);
}

/** The fee picture (`feePicture`, src/routes/coachInvite.ts): Coachatron's
 * fee on one example payment as two bars drawn to scale, the part no longer
 * paid as a dashed outline. The same in the app and on the landing page, and
 * placed after each sheet's own rules so it wins a tie with them. */
const FEE_PICTURE_CSS = `
  .fee-picture {
    margin: 14px 0;
    padding: 12px 14px;
    background: var(--screen);
    border: 1px solid var(--line);
    border-left: 3px solid var(--teal);
    border-radius: 10px;
    font-family: ui-sans-serif, system-ui, sans-serif;
  }
  .fee-picture figcaption { margin: 0 0 10px; font-weight: 700; font-size: 0.95rem; color: var(--ink); }
  .fee-picture .fee-picture-who { margin: 0; font-size: 0.85rem; color: var(--muted); }
  .fee-picture-row { display: flex; align-items: center; gap: 12px; margin: 4px 0 12px; }
  .fee-picture-row:last-child { margin-bottom: 0; }
  .fee-picture-bar { flex: 1; display: flex; height: 18px; }
  .fee-picture-fee { background: var(--clay); border-radius: 9px 0 0 9px; }
  .fee-picture-fee:only-child { border-radius: 9px; }
  .fee-picture-off { border: 2px dashed var(--teal); border-left: 0; border-radius: 0 9px 9px 0; }
  .fee-picture .fee-picture-figure {
    margin: 0;
    min-width: 3.5rem;
    text-align: right;
    font-weight: 700;
    font-size: 1.05rem;
    line-height: 1.2;
    color: var(--ink);
  }
  .fee-picture-off-label { display: block; font-size: 0.8rem; color: var(--teal); }
`;

/** Postcard design tokens, copied verbatim from design/index.html. Do not
 * invent new colors — see ROADMAP.md "Design tokens". */
export const POSTCARD_TOKENS_CSS = `
  :root {
    --page: #f6e7d8;
    --ink: #2c211c;
    --muted: #6d5348;
    --teal: #0e6b64;
    --teal-ink: #f6fffd;
    --clay: #c46a45;
    --clay-line: #a85634;
    --screen: #fffaf4;
    --screen-ink: #2c211c;
    --screen-muted: #7a655b;
    --card: #fff;
    --line: #eddccb;
    --good: #0e6b64;
    --alert: #b64024;
    --touch-min: 44px;
    --shell-max: 100%;
    --page-pad: max(12px, env(safe-area-inset-left, 0px));
  }
  * { box-sizing: border-box; }
  html {
    overflow-x: hidden;
    scroll-padding-bottom: calc(var(--touch-min) + env(safe-area-inset-bottom, 0px));
  }
  html, body { margin: 0; background: var(--page); color: var(--ink); }
  body {
    font-family: "Iowan Old Style", Palatino, Georgia, serif;
    line-height: 1.4;
    padding: 0;
    padding-left: var(--page-pad);
    padding-right: var(--page-pad);
    padding-bottom: env(safe-area-inset-bottom, 0px);
  }
  .phone {
    width: 100%;
    max-width: var(--shell-max);
    margin: 0 auto;
    background: transparent;
    border: 0;
    border-radius: 0;
    padding: 0;
  }
  .screen {
    background: var(--screen);
    color: var(--screen-ink);
    border-radius: 0;
    padding: 20px 16px;
    min-height: 100dvh;
    min-height: 100svh;
    display: flex;
    flex-direction: column;
    max-width: 100%;
  }
  .screen-main {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    -webkit-overflow-scrolling: touch;
    padding-bottom: 12px;
  }
  .banner-warn {
    background: color-mix(in srgb, var(--alert) 12%, var(--card));
    border: 1px solid var(--alert);
    border-radius: 12px;
    padding: 10px 12px;
    margin: 10px 0;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.95rem;
    font-weight: 600;
    color: var(--screen-ink);
  }
  .payments-banner {
    background: var(--warn-bg, #fff8e6);
    border: 1px solid var(--warn-line, #e8c96a);
    border-radius: 14px;
    padding: 12px 14px;
    margin-bottom: 10px;
  }
  .payments-banner p { margin: 0 0 8px; }
  .payments-banner p strong { font-weight: 600; }
  .payments-banner p.muted { font-weight: 400; }
  .share-disabled {
    opacity: 0.45;
    pointer-events: none;
    cursor: not-allowed;
  }
  .schedule-day-heading {
    font-size: 0.95rem;
    font-weight: 600;
    margin: 16px 0 6px;
    color: var(--screen-muted);
  }
  .schedule-day-heading:first-child { margin-top: 0; }
  .session-card { padding: 12px 14px; }
  .session-card-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .session-card-main { min-width: 0; flex: 1 1 auto; }
  .session-card-aside {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .session-card .session-when {
    display: block;
    font-size: 0.85rem;
    color: var(--screen-muted);
    margin-bottom: 4px;
  }
  .session-card .session-price {
    margin: 4px 0 0;
    font-size: 0.85rem;
    color: var(--screen-muted);
  }
  .spots-pill {
    display: inline-block;
    padding: 4px 10px;
    border-radius: 999px;
    background: var(--line);
    font-size: 0.8rem;
    color: var(--screen-muted);
    font-family: ui-sans-serif, system-ui, sans-serif;
    white-space: nowrap;
  }
  .session-chevron {
    font-size: 1.25rem;
    line-height: 1;
    color: var(--screen-muted);
  }
  .schedule-card-title {
    font-size: 1.1rem;
    margin: 0 0 8px;
    font-weight: 600;
  }
  .page-link-url {
    margin: 0 0 10px;
    font-size: 0.95rem;
    color: var(--screen-muted);
    font-family: ui-sans-serif, system-ui, sans-serif;
    word-break: break-all;
  }
  .page-link-copy-src {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
  }
  .email-signin-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px 12px;
  }
  .email-signin-row p.muted { margin: 0; flex: 1 1 12rem; }
  .email-signin-row form { margin: 0; flex: 0 0 auto; }
  .calendar-feed-actions .btn-row { margin-top: 10px; }
  .calendar-feed-actions .btn-row .ghost { flex: 1 1 auto; text-align: center; }
  .calendar-private-note { margin: 10px 0 0; font-size: 0.85rem; }
  .calendar-new-link { margin-top: 6px; display: inline-block; }
  .schedule-edit-wrap {
    flex-shrink: 0;
    position: sticky;
    bottom: 0;
    margin: 12px -16px -20px;
    padding: 8px 16px calc(8px + env(safe-area-inset-bottom, 0px));
    background: var(--screen);
    border-top: 1px solid var(--line);
  }
  .schedule-edit > summary {
    list-style: none;
    cursor: pointer;
    display: block;
    width: 100%;
    margin-top: 0;
    text-align: center;
  }
  .schedule-edit > summary::-webkit-details-marker { display: none; }
  .schedule-edit[open] > summary { margin-bottom: 10px; }
  .schedule-edit-panel {
    margin-top: 10px;
    padding: 12px 14px;
    border: 1px solid var(--line);
    border-radius: 14px;
    background: var(--card);
  }
  .schedule-edit-panel form { margin: 0; }
  .schedule-edit-panel label { margin-top: 0; }
  .schedule-edit-panel button { margin-top: 10px; }
  .schedule-edit-panel .muted { margin-top: 10px; margin-bottom: 0; }
  .setup-warnings { margin: 8px 0 0; padding-left: 1.2rem; font-family: ui-sans-serif, system-ui, sans-serif; font-size: 0.9rem; }
  .setup-field-error { margin-top: 8px; margin-bottom: 0; }
  .screen .muted a { color: var(--teal); font-weight: 600; }
  .setup-week-field { position: relative; margin-top: 4px; }
  .setup-week-field textarea { padding-right: 3.25rem; min-height: 9rem; }
  .setup-voice {
    position: absolute;
    top: 10px;
    right: 10px;
    z-index: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
    margin: 0;
    padding: 0;
    border-radius: 50%;
    border: 1px solid var(--line);
    background: var(--card);
    color: var(--teal);
    cursor: pointer;
    line-height: 1;
  }
  .setup-voice-glyph { font-size: 1.25rem; }
  .setup-voice[hidden] { display: none; }
  .setup-voice[aria-pressed="true"] {
    background: #c62828;
    border-color: #b71c1c;
    color: #fff;
  }
  .voice-status {
    margin: 8px 0 0;
    min-height: 1.25em;
    color: var(--screen-muted);
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.9rem;
  }
  .action.disabled, button:disabled.ghost { opacity: 0.45; pointer-events: none; cursor: default; }
  h1 { font-size: 1.5rem; margin: 0 0 6px; }
  h2 { font-size: 1.1rem; margin: 18px 0 8px; font-weight: 600; }
  .muted, p.muted { color: var(--screen-muted); font-family: ui-sans-serif, system-ui, sans-serif; font-size: 0.95rem; }
  label { display: block; font-family: ui-sans-serif, system-ui, sans-serif; font-size: 0.85rem; color: var(--screen-muted); margin: 14px 0 4px; }
  input, select, textarea {
    width: 100%;
    max-width: 100%;
    min-height: var(--touch-min);
    padding: 10px 12px;
    border-radius: 10px;
    border: 1px solid var(--line);
    font: inherit;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 16px;
  }
  input:focus-visible, select:focus-visible, textarea:focus-visible {
    outline: 2px solid var(--teal);
    outline-offset: 2px;
  }
  button, .action {
    display: inline-block;
    margin-top: 18px;
    width: 100%;
    max-width: 100%;
    min-height: var(--touch-min);
    text-align: center;
    background: var(--teal);
    color: var(--teal-ink);
    border: 0;
    border-radius: 14px;
    padding: 12px 16px;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 1rem;
    font-weight: 600;
    cursor: pointer;
    text-decoration: none;
    line-height: 1.2;
  }
  .card {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 14px;
    padding: 12px 14px;
    margin-bottom: 10px;
    max-width: 100%;
  }
  .card strong { font-size: 1rem; }
  .meta {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    margin-top: 6px;
    color: var(--screen-muted);
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.9rem;
  }
  .row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    padding: 10px 0;
    border-bottom: 1px solid var(--line);
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.95rem;
  }
  .row:last-child { border-bottom: 0; }
  .pair {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
    margin: 12px 0;
  }
  .stat {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 14px;
    padding: 10px 12px;
    font-family: ui-sans-serif, system-ui, sans-serif;
  }
  .stat b { display: block; font-size: 1.1rem; margin-top: 2px; }
  .stat span { color: var(--screen-muted); font-size: 0.8rem; }
  .money-figure {
    font-family: "Iowan Old Style", Palatino, Georgia, serif;
    font-size: clamp(2rem, 8vw, 2.75rem);
    letter-spacing: -0.03em;
    line-height: 1;
    margin: 8px 0 4px;
  }
  .stack { display: flex; flex-direction: column; gap: 8px; }
  .roster-list { list-style: none; margin: 0; padding: 0; }
  .roster-priority-form {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    margin-top: 8px;
  }
  .roster-priority-form input[type="number"] {
    width: 4.5rem;
    min-height: var(--touch-min);
    flex: 0 0 auto;
  }
  .roster-priority-form button {
    width: auto;
    flex: 1 1 auto;
    min-width: min(100%, 10rem);
    margin-top: 0;
  }
  .error { color: var(--alert); font-family: ui-sans-serif, system-ui, sans-serif; font-size: 0.9rem; margin-top: 8px; }
  .ask-reply p { margin: 0 0 8px; font-family: ui-sans-serif, system-ui, sans-serif; }
  .btn-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: stretch; }
  .btn-row button, .btn-row .action { margin-top: 8px; flex: 1; }
  .btn-row details.type-edit { flex: 1; min-width: 0; }
  .btn-row details.type-edit summary { margin-top: 8px; }
  details.type-create > summary,
  details.type-edit > summary.action {
    list-style: none;
    cursor: pointer;
  }
  details.type-create > summary::-webkit-details-marker,
  details.type-edit > summary::-webkit-details-marker { display: none; }
  details.type-create { margin-top: 12px; }
  details.type-create > summary {
    display: block;
    width: 100%;
    text-align: center;
    background: transparent;
    color: var(--teal);
    border: 1px solid var(--teal);
    border-radius: 14px;
    padding: 12px 16px;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 1rem;
    font-weight: 600;
  }
  details.type-create[open] > summary { margin-bottom: 8px; }
  details.type-optional { margin: 12px 0; }
  details.type-optional > summary {
    list-style: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.95rem;
    font-weight: 600;
    color: var(--teal);
    cursor: pointer;
  }
  details.type-optional > summary::-webkit-details-marker { display: none; }
  details.type-optional > summary::after {
    content: '▾';
    font-size: 0.85rem;
    font-weight: 700;
    flex-shrink: 0;
  }
  details.type-optional[open] > summary::after { content: '▴'; }
  .screen-back {
    display: inline-block;
    margin: 0 0 12px;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.95rem;
    font-weight: 600;
    color: var(--teal);
    text-decoration: none;
  }
  .weekly-type-name { margin: 0 0 4px; }
  .weekly-type-name strong { font-size: 1.05rem; }
  .weekly-policy-note { margin: 0 0 12px; font-size: 0.85rem; }
  .weekday-picker {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin: 12px 0;
  }
  .weekday-pick {
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.9rem;
    font-weight: 600;
    line-height: 1;
    min-width: var(--touch-min);
    min-height: var(--touch-min);
    padding: 0 12px;
    border-radius: 999px;
    border: 1px solid var(--teal);
    background: transparent;
    color: var(--teal);
    cursor: pointer;
  }
  .weekday-pick--on {
    background: var(--teal);
    color: #fff;
    border-color: var(--teal);
  }
  .weekly-no-days { margin: 8px 0 12px; }
  .weekday-day-panel {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    margin: 10px 0;
    padding: 0;
  }
  .weekday-day-panel[hidden] { display: none; }
  .weekday-day-label {
    flex: 0 0 2.6rem;
    font-weight: 600;
    font-size: 0.95rem;
    line-height: var(--touch-min);
    color: var(--screen-ink);
  }
  .weekday-times {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .weekday-times-chips {
    display: contents;
  }
  .weekday-saved-chip,
  .weekday-draft-chip {
    list-style: none;
  }
  .weekday-add-time {
    width: auto;
    margin: 0;
    padding: 8px 14px;
    font-size: 0.85rem;
    min-height: auto;
  }
  .weekday-draft-chip { position: relative; padding-right: 0; }
  .weekday-draft-chip:not(.weekday-draft-chip--set) {
    border-style: dashed;
    min-width: 7rem;
  }
  .weekday-draft-chip .weekday-time-input {
    width: 6.5rem;
    margin: 0;
    padding: 4px 8px;
    font-size: 0.85rem;
    border: 0;
    background: transparent;
  }
  .weekday-draft-chip--set .weekday-time-input {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    border: 0;
  }
  .weekday-draft-chip--set .weekday-draft-label {
    padding: 0 4px 0 12px;
  }
  .weekday-draft-remove {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: var(--touch-min);
    min-height: var(--touch-min);
    border: 0;
    background: transparent;
    color: var(--teal);
    font-size: 1.2rem;
    cursor: pointer;
    padding: 0;
  }
  .weekly-chips { list-style: none; display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; padding: 0; }
  .weekly-chip {
    display: inline-flex;
    align-items: center;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 999px;
    padding-left: 12px;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.9rem;
  }
  .weekly-chip a, .weekday-saved-remove {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: var(--touch-min);
    min-height: var(--touch-min);
    color: var(--teal);
    text-decoration: none;
    font-size: 1.2rem;
  }
  .type-card-actions { margin-top: 10px; align-items: center; }
  .type-card-actions > .action.ghost,
  .type-card-actions details.type-edit { flex: 1 1 calc(50% - 4px); max-width: calc(50% - 4px); }
  .type-card-actions details.type-edit > summary.action { display: block; text-align: center; width: 100%; box-sizing: border-box; }
  .card:has(details.type-edit[open]) > .type-summary { display: none; }
  .card:has(details.type-edit[open]) .type-weekly-standalone { display: none; }
  .card:has(details.type-edit[open]) .type-card-actions > details.type-edit {
    flex: 1 1 100%;
    max-width: 100%;
  }
  .type-edit-heading {
    margin: 0 0 12px;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 1.05rem;
    font-weight: 600;
    line-height: 1.3;
  }
  .type-form-row {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 8px 10px;
    margin: 8px 0 0;
  }
  .type-form-field label { margin-top: 0; }
  .type-form-field .type-spots-hint { margin: 4px 0 0; font-size: 0.85rem; }
  .type-form-field .setup-field-error { margin-bottom: 0; }
  @media (max-width: 479px) {
    .type-form-row { grid-template-columns: 1fr; }
  }
  .type-weekly-panel {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px 12px;
    margin: 14px 0;
    padding: 12px 14px;
    border: 1px solid var(--line);
    border-radius: 14px;
    background: var(--screen);
  }
  .type-weekly-panel-main { flex: 1; min-width: min(100%, 12rem); }
  .type-weekly-panel-label { margin: 0 0 4px; font-size: 0.85rem; }
  .type-weekly-panel-lines {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.95rem;
  }
  .type-weekly-panel-lines strong { font-weight: 600; }
  .type-weekly-panel-empty { margin: 0; font-size: 0.9rem; }
  .type-weekly-panel-link {
    flex: 0 0 auto;
    width: auto;
    margin: 0;
    text-align: center;
  }
  .btn-row.type-form-footer {
    align-items: center;
    margin-top: 12px;
  }
  .btn-row.type-form-footer button,
  .btn-row.type-form-footer .action.ghost {
    flex: 0 0 auto;
    width: auto;
    margin-top: 8px;
  }
  .btn-row.type-form-footer .text-link--hover {
    margin-top: 8px;
    margin-left: auto;
    text-decoration: none;
    font-weight: 600;
  }
  .btn-row.type-form-footer .text-link--hover:hover { text-decoration: underline; }
  .type-card-footer { display: flex; justify-content: flex-end; margin-top: 12px; }
  .type-delete-trigger {
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.9rem;
    font-weight: 600;
    color: var(--alert);
    background: transparent;
    border: 0;
    padding: 6px 0;
    cursor: pointer;
  }
  details.type-delete { text-align: right; }
  details.type-delete > summary.type-delete-trigger { list-style: none; }
  details.type-delete > summary::-webkit-details-marker { display: none; }
  .type-delete-confirm { text-align: left; margin-top: 8px; }
  .card:has(details.type-edit[open]) .type-card-footer { display: none; }
  .card:has(details.type-edit[open]) details.type-edit > summary { display: none; }
  form.pricing-offer-form { width: 100%; box-sizing: border-box; }
  form.pricing-offer-form .pricing-form-actions { margin-top: 16px; }
  form.pricing-offer-form .pricing-per-session,
  form.pricing-offer-form .pricing-pack-save { margin: 4px 0 0; font-size: 0.85rem; }
  details.type-create[open] + .pack-card,
  details.type-create[open] + p.muted { margin-top: 20px; }
  .pack-card-actions { margin-top: 10px; }
  .pack-card-actions > details { flex: 1 1 calc(50% - 4px); min-width: 0; }
  .pack-card-actions > details > summary.action {
    display: block;
    width: 100%;
    box-sizing: border-box;
    margin-top: 8px;
    text-align: center;
    list-style: none;
    cursor: pointer;
  }
  .pack-card-actions > details > summary::-webkit-details-marker { display: none; }
  .pack-card-actions > details > summary.pack-delete-trigger { color: var(--alert); border-color: var(--alert); }
  .pack-card-actions > details[open] { flex-basis: 100%; }
  .pack-card-actions > details[open] > summary,
  .pack-card-actions:has(> details[open]) > details:not([open]) { display: none; }
  .pack-card:has(details.pack-edit[open]) > .pack-summary { display: none; }
  .pack-card .type-delete-confirm { margin-top: 8px; }
  .pack-card .type-delete-confirm > p { margin-top: 0; }
  .card.policy .row > span:last-child { text-align: right; }
  .pricing-price-field {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
  }
  .pricing-price-field .pricing-price-prefix {
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 1rem;
    font-weight: 600;
    color: var(--screen-ink);
    flex-shrink: 0;
  }
  .pricing-price-field input { flex: 1; min-width: 0; margin: 0; }
  .weekly-chip-readonly { padding-right: 12px; cursor: default; }
  .payments-banner { margin-bottom: 12px; }
  .payments-banner p { margin: 0 0 8px; }
  .payments-banner-lead { font-weight: 400; color: var(--screen-ink); }
  .payments-banner .action { margin-top: 8px; }
  .account-saved { color: var(--good); margin: 0 0 12px; }
  .account-contact-block { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--hairline); }
  .account-contact-block form { margin-top: 8px; }
  a.text-link { color: var(--teal); text-decoration: underline; }
  .money-card-hero-label { margin: 0 0 4px; font-size: 0.85rem; }
  .coach-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 8px;
    flex-wrap: wrap;
  }
  .coach-header .coach-nav { margin-bottom: 0; flex: 1 1 auto; min-width: 0; }
  .coach-account {
    flex: 0 0 auto;
    font-size: 0.9rem;
    position: relative;
  }
  .coach-account > summary {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-weight: 600;
    color: var(--teal);
    cursor: pointer;
    list-style: none;
    border: 1px solid var(--teal);
    border-radius: 999px;
    padding: 6px 12px 6px 6px;
    background: var(--card);
  }
  .coach-account > summary::-webkit-details-marker { display: none; }
  .coach-account-avatar {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    border-radius: 999px;
    background: var(--teal);
    color: var(--teal-ink);
    font-size: 0.75rem;
    font-weight: 700;
    flex-shrink: 0;
  }
  .coach-account-panel {
    position: absolute;
    right: 0;
    top: calc(100% + 6px);
    z-index: 2;
    min-width: 12rem;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 12px;
    box-shadow: 0 8px 24px rgba(44, 33, 28, 0.12);
    padding: 10px 12px;
    font-family: ui-sans-serif, system-ui, sans-serif;
  }
  .coach-account-email { margin: 0 0 8px; font-size: 0.85rem; color: var(--screen-muted); word-break: break-word; }
  .coach-account-panel a { display: block; color: var(--teal); text-decoration: none; font-weight: 600; padding: 6px 0; }
  .coach-account-panel form { margin: 0; }
  .coach-pack-pill {
    display: inline-block;
    font-size: 0.8rem;
    font-weight: 600;
    padding: 2px 10px;
    border-radius: 999px;
    border: 1px solid var(--line);
    background: var(--page);
    color: var(--muted);
    margin-top: 6px;
  }
  .coach-pack-save {
    display: inline-block;
    font-size: 0.8rem;
    font-weight: 600;
    padding: 2px 10px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--teal) 12%, var(--card));
    color: var(--teal);
    border: 1px solid color-mix(in srgb, var(--teal) 35%, var(--line));
    margin-top: 6px;
    margin-right: 6px;
  }
  .coach-account-panel button.ghost {
    width: 100%;
    text-align: left;
    border: 0;
    padding: 6px 0;
    margin: 0;
    background: transparent;
    color: var(--teal);
    font-weight: 600;
  }
  .download-custom[hidden] { display: none; }
  .download-range-span { margin: 4px 0 0; font-size: 0.85rem; }
  .download-custom-pair {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px 12px;
    margin-top: 8px;
  }
  .download-custom-field label { margin-top: 0; }
  .download-rows { display: flex; flex-direction: column; gap: 12px; margin-top: 12px; }
  .download-row {
    display: flex;
    flex-direction: column;
    gap: 8px;
    align-items: stretch;
  }
  .download-row h3 { margin: 0; font-size: 1rem; font-weight: 600; }
  .download-row-text .muted { margin: 2px 0 0; font-size: 0.85rem; }
  .download-row button.ghost { width: 100%; margin-top: 0; }
  #download_feedback { min-height: 1.4em; margin-top: 8px; }
  .download-refund-note {
    margin-top: 8px;
    padding-top: 0;
    font-size: 0.85rem;
    border-top: 0;
  }
  .payments-summary-pair { margin-top: 12px; }
  .payment-list {
    border-top: 1px solid var(--line);
    font-family: ui-sans-serif, system-ui, sans-serif;
  }
  .payment-list-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 10px 0;
    border-bottom: 1px solid var(--line);
  }
  .payment-list-row:last-child { border-bottom: 0; }
  .payment-list-main { flex: 1; min-width: 0; }
  .payment-list-name { margin: 0 0 2px; }
  .payment-list-main .muted { margin: 0; font-size: 0.85rem; }
  .payment-list-note { margin-top: 4px !important; font-size: 0.8rem !important; }
  .payment-refund-btn {
    flex-shrink: 0;
    width: auto;
    margin-top: 0;
    padding: 6px 12px;
    font-size: 0.85rem;
    text-align: center;
  }
  .payment-status {
    flex-shrink: 0;
    font-size: 0.85rem;
    color: var(--screen-muted);
    font-family: ui-sans-serif, system-ui, sans-serif;
  }
  details.download-payments { margin: 18px 0 10px; }
  details.download-payments > summary {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    cursor: pointer;
    padding: 10px 0;
    list-style: none;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-weight: 600;
  }
  details.download-payments > summary::-webkit-details-marker { display: none; }
  details.download-payments > summary .download-toggle-hint {
    font-weight: 400;
    font-size: 0.9rem;
    color: var(--teal);
  }
  details.download-payments[open] > summary .download-toggle-show { display: none; }
  details.download-payments:not([open]) > summary .download-toggle-hide { display: none; }
  details.download-payments .download-panel { padding-bottom: 4px; }
  details.download-payments .download-rows { gap: 8px; margin-top: 8px; }
  h2 .week-dates { font-weight: 400; font-size: 0.85rem; }
  .page-link-compact { margin-bottom: 10px; }
  .page-link-share-note { margin-top: 6px; font-size: 0.85rem; }
  button[disabled], .action[aria-disabled="true"] {
    opacity: 0.55;
    cursor: not-allowed;
    pointer-events: none;
  }
  .page-link label { margin-top: 0; }
  details.invite-coach { margin: 18px 0 10px; }
  details.invite-coach > summary { cursor: pointer; padding: 10px 0; }
  details.invite-coach > summary h2 { display: inline; margin: 0; }
  .invite-rules { margin: 8px 0 0; padding-left: 1.2rem; }
${FEE_PICTURE_CSS}
  .invite-notice a { color: var(--teal); }
  button.ghost { background: transparent; color: var(--teal); border: 1px solid var(--teal); }
  a.card { display: block; color: inherit; text-decoration: none; }
  textarea { min-height: 9rem; resize: vertical; line-height: 1.4; }
  .setup-type { padding: 8px 0; border-bottom: 1px solid var(--line); }
  .setup-type:last-of-type { border-bottom: 0; }
  .setup-questions { margin: 8px 0 0; padding-left: 1.2rem; font-family: ui-sans-serif, system-ui, sans-serif; }
  a.action.ghost, .action.ghost { background: transparent; color: var(--teal); border: 1px solid var(--teal); }
  button.danger, .action.danger { background: var(--alert); border-color: var(--alert); }
  .action.danger-outline { background: transparent; color: var(--alert); border: 1px solid var(--alert); }
  .check-row {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: var(--touch-min);
    font-size: 0.95rem;
    color: var(--screen-ink);
    cursor: pointer;
  }
  .check-row input[type="checkbox"] {
    width: 20px;
    height: 20px;
    min-height: 0;
    flex-shrink: 0;
    margin: 0;
    padding: 0;
    accent-color: var(--teal);
  }
  .coach-nav {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 14px;
    margin: 0 0 14px;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.9rem;
  }
  .coach-nav a { color: var(--screen-muted); text-decoration: none; padding: 6px 0; white-space: nowrap; }
  .coach-nav a[aria-current="page"] { color: var(--teal); font-weight: 600; }
  @media (max-width: 767px) {
    .coach-header .coach-nav { flex-basis: 100%; }
    .coach-nav { flex-wrap: nowrap; justify-content: space-between; gap: 0 8px; font-size: 0.8rem; }
    .coach-nav a { padding: 8px 0; }
  }
  @media (max-width: 374px) {
    .coach-nav { gap: 0 6px; font-size: 0.75rem; }
  }
  @media (max-width: 359px) {
    .coach-nav { gap: 0 4px; font-size: 0.7rem; }
  }
  .sms-consent {
    display: flex;
    gap: 10px;
    align-items: flex-start;
    margin: 12px 0;
    font-size: 0.95rem;
    line-height: 1.4;
    color: var(--screen-muted);
    font-family: ui-sans-serif, system-ui, sans-serif;
    cursor: pointer;
  }
  /* The whole label is the touch target, so the box itself stays
     checkbox-sized and sits on the first line of the text. */
  .sms-consent input[type="checkbox"] {
    width: 20px;
    height: 20px;
    min-width: 0;
    min-height: 0;
    padding: 0;
    flex: none;
    margin: 1px 0 0;
    accent-color: var(--teal);
  }
  .sms-consent-text { flex: 1; min-width: 0; }
  .sms-consent a { color: var(--teal); }
  @media (min-width: 768px) {
    :root { --shell-max: min(640px, 100%); }
    body {
      padding-top: 24px;
      padding-bottom: 24px;
    }
    .screen {
      border-radius: 18px;
      padding: 28px 24px;
      min-height: auto;
    }
    .schedule-edit-wrap {
      margin: 16px -24px -28px;
      padding: 12px 24px calc(12px + env(safe-area-inset-bottom, 0px));
      border-radius: 0 0 18px 18px;
    }
    .card { padding: 14px 16px; border-radius: 16px; }
    .download-row {
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
    }
    .download-row button.ghost { width: auto; flex-shrink: 0; }
  }
  @media (min-width: 1024px) {
    :root { --shell-max: min(720px, 100%); }
    .screen { padding: 32px 28px; }
    .schedule-edit-wrap {
      margin: 16px -28px -32px;
      padding: 12px 28px calc(12px + env(safe-area-inset-bottom, 0px));
    }
  }
`;

export type CoachNavKey = 'schedule' | 'types' | 'pricing' | 'roster' | 'payments';

const COACH_NAV: Array<[CoachNavKey, string, string]> = [
  ['schedule', '/app/schedule', 'Schedule'],
  ['types', '/app/session-types', 'Session types'],
  ['roster', '/app/roster', 'Roster'],
  ['pricing', '/app/pricing', 'Pricing'],
  ['payments', '/app/payments', 'Payments'],
];

/** Plain links across the coach screens. Muted text, not buttons, so each
 * screen keeps its one teal action. */
export function coachNav(active?: CoachNavKey): SafeHtml {
  return html`<nav class="coach-nav" aria-label="Coach">
    ${COACH_NAV.map(([key, href, label]) =>
      key === active ? html`<a href="${href}" aria-current="page">${label}</a>` : html`<a href="${href}">${label}</a>`,
    )}
  </nav>`;
}

export type CoachAccountInfo = { name: string; email: string; phone: string | null };

/** First two initials from the coach display name for the account pill. */
export function coachInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase();
}

function coachAccountContactLine(coach: CoachAccountInfo): string {
  const email = coach.email.trim();
  if (email) return email;
  if (coach.phone) return coach.phone;
  return '';
}

/** Sign out and account details on coach screens. */
export function coachAccountMenu(coach: CoachAccountInfo): SafeHtml {
  const contact = coachAccountContactLine(coach);
  return html`<details class="coach-account">
    <summary>
      <span class="coach-account-avatar" aria-hidden="true">${coachInitials(coach.name)}</span>
      Account ▾
    </summary>
    <div class="coach-account-panel">
      ${contact ? html`<p class="coach-account-email">${contact}</p>` : raw('')}
      <a href="/app/account">Account details</a>
      <form method="post" action="/signout">
        <button type="submit" class="ghost">Sign out</button>
      </form>
    </div>
  </details>`;
}

/** Top bar: main nav and account menu. */
export function coachHeader(active: CoachNavKey, coach: CoachAccountInfo): SafeHtml {
  return html`<div class="coach-header">${coachNav(active)}${coachAccountMenu(coach)}</div>`;
}

export const SESSION_CREDITS_EXPLANATION =
  'Session credits are sessions clients paid for but have not used yet.';

/** ", never more than $79 a month" while a monthly cap is set
 * (platformFeeCapCents), else nothing. */
export function platformFeeCapWords(): string {
  const cap = platformFeeCapCents();
  return cap === null ? '' : `, never more than ${formatCoachDollars(cap)} a month`;
}

/** What Coachatron keeps, at the rate it takes now (platformFeeBps), and
 * the monthly cap when one is set. */
export function platformFeeDisclosure(): string {
  return `Coachatron keeps ${platformFeePercent()} of each payment${platformFeeCapWords()}, plus the card company's processing fee from your account.`;
}

/** The same line for a week in which Coachatron took less than that from a
 * payment (SPEC.md §9.6): the rate is then the most it keeps, not what it
 * kept from each. */
export function platformFeeDisclosureLowered(): string {
  return `Coachatron keeps up to ${platformFeePercent()} of each payment${platformFeeCapWords()}, plus the card company's processing fee from your account.`;
}

export function smsConsentCheckbox(): SafeHtml {
  return html`<label class="sms-consent">
    <input type="checkbox" name="sms_consent" value="1" />
    <span class="sms-consent-text">Text me booking confirmations, reminders, and session updates from Coachatron. Message frequency varies. Message and data rates may apply. Reply STOP to opt out, HELP for help. Consent is not a condition of purchase. See our <a href="/terms#sms">SMS Terms</a> and <a href="/privacy">Privacy Policy</a>.</span>
  </label>`;
}

/** Enables submit on forms that require the consent box first (schedule “Turn on texts”). */
export const SMS_CONSENT_GATED_SUBMIT_SCRIPT =
  "document.querySelectorAll('form.sms-consent-gated').forEach(function(f){var c=f.querySelector('input[name=sms_consent]');var b=f.querySelector('button[type=submit]');if(!c||!b)return;function sync(){b.disabled=!c.checked;}sync();c.addEventListener('change',sync);});";

/** Short disclosure beside the landing-page text option (approved program copy). */
export function landingSmsDisclosure(): SafeHtml {
  return html`<p class="sms-disclosure">
    ${SMS_BRAND} sends SMS for ${SMS_PURPOSE}. Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help.
    <a href="/terms#sms">SMS Terms</a>
    <span aria-hidden="true"> · </span>
    <a href="/sms">Text messages</a>
    <span aria-hidden="true"> · </span>
    <a href="/privacy">Privacy</a>.
  </p>`;
}

/** Shown by a phone field that sends a code the person asks for. That one
 * text needs no box; the box is only for the texts that keep coming. */
export function oneTimeCodeNote(): SafeHtml {
  return html`<p class="muted sms-once">No password. We send a one-time code. Include a country code on phone numbers (for example +1). We text codes only to US and Canadian mobile numbers.</p>`;
}

const SIGNIN_PAGE_CSS = `
  .signin-top { margin: 0 0 16px; font-size: 0.95rem; }
  .signin-top a { color: var(--teal); }
  .signin-actions { margin-top: 20px; display: flex; flex-direction: column; gap: 12px; align-items: stretch; }
  .signin-actions form { margin: 0; }
  .signin-actions .text-link {
    background: none;
    border: none;
    padding: 0;
    font: inherit;
    color: var(--teal);
    text-decoration: underline;
    cursor: pointer;
    text-align: left;
    min-height: var(--touch-min);
  }
  .signin-actions .text-link:disabled { opacity: 0.5; cursor: not-allowed; text-decoration: none; }
  .signin-actions a.text-link { display: inline-block; line-height: var(--touch-min); }
  .signin-sent { color: var(--good); font-size: 0.95rem; margin: 8px 0 0; }
  #contact-hint { min-height: 1.4em; }
`;

export type SignInChromeOptions = { backHref?: string };

/** Coach sign-in substeps: home links in the header and below the card. */
export function signInPage(title: string, main: SafeHtml, chrome: SignInChromeOptions = {}): string {
  const back = chrome.backHref;
  const body = html`<header class="signin-top">
      <a href="/">Back to home</a>
    </header>
    <div class="signin-card">${main}</div>
    ${back ? html`<p class="signin-back"><a class="text-link" href="${back}">Back</a></p>` : raw('')}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINK}
<title>${escapeHtml(title)} — Coachatron</title>
<style>${POSTCARD_TOKENS_CSS}
  ${SIGNIN_PAGE_CSS}
  .site-footer { margin-top: 24px; font-size: 0.9rem; }
  .site-footer a { color: var(--teal); }
  .sms-once { font-size: 0.95rem; }
  .operator { font-size: 0.9rem; color: var(--screen-muted); }
</style>
</head>
<body>
<div class="phone"><div class="screen">${body.value}${siteFooter().value}</div></div>
</body>
</html>`;
}

// Put inside single-quoted script strings: no apostrophes or backslashes.
export const CONTACT_HINT_EMAIL = 'We will email a code to this address.';
export const CONTACT_HINT_EMAIL_INCOMPLETE = 'Finish the email address, like you@example.com.';
export const CONTACT_HINT_PHONE = 'We will text a code to this phone number.';
export const CONTACT_HINT_COUNTRY_CODE = 'Start with your country code, like +1 for the US and Canada.';
export const CONTACT_HINT_NEITHER = 'Enter an email address, or a phone number with its country code, like +1 555 555 0100.';

export const CONTACT_HINT_SCRIPT = raw(`<script>
(function(){
  var input=document.getElementById('contact');
  var hint=document.getElementById('contact-hint');
  var consent=document.getElementById('contact-sms-consent');
  if(!input||!hint)return;
  function show(phone){if(consent)consent.hidden=!phone;}
  function up(){
    var v=input.value.trim();
    if(!v){hint.textContent='';show(false);return;}
    if(v.indexOf('@')!==-1){
      hint.textContent=/^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(v)?'${CONTACT_HINT_EMAIL}':'${CONTACT_HINT_EMAIL_INCOMPLETE}';
      show(false);
      return;
    }
    if(/^[\\d\\s()+.-]+$/.test(v)&&/\\d/.test(v)){
      hint.textContent=v.charAt(0)==='+'?'${CONTACT_HINT_PHONE}':'${CONTACT_HINT_COUNTRY_CODE}';
      show(true);
      return;
    }
    hint.textContent='${CONTACT_HINT_NEITHER}';
    show(false);
  }
  input.addEventListener('input',up);
  up();
})();
</script>`);

export const VERIFY_CODE_SCRIPT = raw(`<script>
(function(){
  var input=document.getElementById('code');
  var form=input&&input.closest('form');
  if(!input||!form)return;
  var sent=false;
  function digits(v){return v.replace(/\\D/g,'').slice(0,6);}
  // One submission per page: a second (autofill, then Enter or Continue)
  // would find the code already used and replace the signed-in page.
  form.addEventListener('submit',function(e){
    if(sent){e.preventDefault();return;}
    sent=true;
    var b=form.querySelector('button[type=submit]');
    if(b)b.disabled=true;
  });
  function onInput(){
    var v=digits(input.value);
    if(input.value!==v)input.value=v;
    if(v.length===6&&!sent)form.requestSubmit();
  }
  input.addEventListener('input',onInput);
  window.addEventListener('pageshow',function(e){
    if(!e.persisted)return;
    sent=false;
    var b=form.querySelector('button[type=submit]');
    if(b)b.disabled=false;
  });
})();
</script>`);

/** Who runs Coachatron, in the footer and at the top of the legal pages, so
 * a reviewer can tie the site to the business behind it. */
export function operatorLine(): SafeHtml {
  return html`<p class="operator">Coachatron is operated by <a href="https://noctusoft.com">Noctusoft, Inc.</a></p>`;
}

export function siteFooter(coachMessage?: { handle: string; name: string }): SafeHtml {
  const message =
    coachMessage === undefined
      ? raw('')
      : html`<a href="/c/${coachMessage.handle}/message">Message ${coachMessage.name}</a>
    <span aria-hidden="true"> · </span>`;
  return html`<footer class="site-footer">
    ${operatorLine()}
    ${message}
    <a href="/privacy">Privacy</a>
    <span aria-hidden="true"> · </span>
    <a href="/terms">Terms</a>
    <span aria-hidden="true"> · </span>
    <a href="/sms">Text messages</a>
    <span aria-hidden="true"> · </span>
    <a href="mailto:${SUPPORT_EMAIL}">Contact</a>
  </footer>`;
}

/** In every page's head: the tab icon, served by src/routes/site.ts. */
const FAVICON_LINK = '<link rel="icon" href="/favicon.svg" type="image/svg+xml">';

/** What a page's head may carry beyond its title. */
export interface PageHead {
  /** The public page's own path, with no query: the landing page, the
   * legal and texting pages, a coach's page. Search engines are pointed at
   * APP_BASE_URL plus this path, so www, a Railway name or a query string
   * is not indexed as a page of its own. Never set on a coach's screen or
   * on a page a private link opens. */
  canonicalPath?: string;
  /** Adds a Message link in the footer on a coach's public pages. */
  coachMessage?: { handle: string; name: string };
  /** schema.org data for search engines, written as one JSON-LD block in
   * the head (landing pages only). */
  jsonLd?: unknown;
}

/** A JSON-LD block, safe inside <script>: "<" is written as \u003c, so no
 * value can close the tag. */
export function jsonLdScript(data: unknown): string {
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;
}

/** The <link rel="canonical"> line, or nothing when the page names no path
 * or APP_BASE_URL is unset. */
function canonicalLink(head: PageHead): string {
  const href = head.canonicalPath === undefined ? null : canonicalUrl(head.canonicalPath);
  return href ? `\n<link rel="canonical" href="${escapeHtml(href)}">` : '';
}

export function page(title: string, body: SafeHtml, head: PageHead = {}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINK}${canonicalLink(head)}${counterScriptTag(head.canonicalPath)}
<title>${escapeHtml(title)} — Coachatron</title>
<style>${POSTCARD_TOKENS_CSS}
  .site-footer { margin-top: 24px; font-size: 0.9rem; }
  .site-footer a { color: var(--teal); }
  .sms-once { font-size: 0.95rem; }
  .operator { font-size: 0.9rem; color: var(--screen-muted); }
  .public-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 8px; flex-wrap: wrap; }
  .public-top-main { flex: 1; min-width: 0; }
  .public-top h1 { margin: 0; }
  .public-bio { margin: 6px 0 0; font-size: 1rem; color: var(--screen-ink); }
  .public-top-actions { display: flex; flex-direction: column; align-items: flex-end; gap: 8px; flex-shrink: 0; }
  .public-top-actions .action.ghost { padding: 8px 12px; font-size: 0.9rem; white-space: nowrap; }
  .public-top .my-bookings { font-size: 0.95rem; font-weight: 600; color: var(--teal); text-decoration: none; }
  .public-inline-link { color: var(--teal); font-weight: 600; text-decoration: none; }
  .public-inline-link:hover { text-decoration: underline; }
  .good-to-know {
    background: var(--screen);
    border: 1px solid var(--line);
    border-radius: 14px;
    padding: 12px 14px;
    margin-top: 14px;
  }
  .good-to-know-title { margin: 0 0 8px; font-size: 1rem; font-weight: 600; color: var(--screen-ink); }
  .good-to-know-line { margin: 0; }
  .good-to-know-line + .good-to-know-line { margin-top: 4px; }
  .booking-closed-banner { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 12px 14px; margin-bottom: 14px; }
  .pack-card { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 12px 14px; margin-bottom: 10px; }
  .pack-card .save { color: var(--teal); font-weight: 600; display: block; margin-top: 6px; }
  .pack-card .pack-compare { margin: 4px 0 0; font-size: 0.85rem; }
  /* One row of filters on a phone; four of them go two by two below 390px
     rather than one per line (the global .action is full width). */
  .public-filters { gap: 6px; }
  .public-filters .action { margin-top: 0; width: auto; flex: 1 1 auto; min-width: 0; white-space: nowrap; font-size: 0.85rem; padding: 8px; }
  @media (max-width: 389px) { .public-filters--four .action { flex-basis: calc(50% - 3px); } }
  .public-filters .action.ghost { background: transparent; color: var(--teal); border: 1px solid var(--teal); }
  .public-filters .action.ghost.on { background: var(--teal); color: var(--teal-ink); border-color: var(--teal); }
  a.action.pack-book, button.action.pack-book { width: auto; margin-top: 0; flex-shrink: 0; padding: 10px 16px; }
</style>
</head>
<body>
<div class="phone"><div class="screen">${body.value}${siteFooter(head.coachMessage).value}</div></div>
</body>
</html>`;
}

/** Marketing page at `/`. Same Postcard tokens as the app, but no phone-shell
 * wrapper — the healthcheck stays a static 200 with no database. */
export const LANDING_CSS = `
  :root {
    --page: #f6e7d8;
    --ink: #2c211c;
    --muted: #6d5348;
    --teal: #0e6b64;
    --teal-ink: #f6fffd;
    --clay: #c46a45;
    --clay-line: #a85634;
    --screen: #fffaf4;
    --screen-ink: #2c211c;
    --screen-muted: #7a655b;
    --card: #fff;
    --line: #eddccb;
    --good: #0e6b64;
    --touch-min: 44px;
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  html, body { margin: 0; }
  body {
    background: var(--page);
    color: var(--ink);
    font-family: "Iowan Old Style", Palatino, Georgia, serif;
    line-height: 1.4;
  }
  .site-header {
    position: sticky;
    top: 0;
    z-index: 20;
    background: var(--page);
    border-bottom: 1px solid var(--line);
    padding: 10px 16px;
  }
  .site-header-inner {
    max-width: 1100px;
    margin: 0 auto;
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  .site-brand {
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 1rem;
    font-weight: 700;
    color: var(--ink);
    text-decoration: none;
    margin-right: auto;
  }
  .site-nav {
    display: none;
    align-items: center;
    gap: 18px;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.95rem;
  }
  .site-nav a {
    color: var(--muted);
    text-decoration: none;
    font-weight: 600;
  }
  .site-nav a:hover { color: var(--teal); }
  .site-header-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-left: auto;
  }
  .site-header .header-cta,
  .site-header .btn-outline {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    margin: 0;
    width: auto;
    min-height: var(--touch-min);
    padding: 10px 16px;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.95rem;
    font-weight: 700;
    border-radius: 999px;
    text-decoration: none;
    line-height: 1.2;
    white-space: nowrap;
  }
  .site-header .header-cta {
    display: none;
    background: var(--teal);
    color: var(--teal-ink);
    border: 0;
  }
  .site-header .btn-outline {
    background: transparent;
    color: var(--teal);
    border: 2px solid var(--teal);
  }
  .wrap { max-width: 1100px; margin: 0 auto; padding: 20px 20px 64px; }
  .kicker {
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 12px;
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: var(--teal);
  }
  h1 {
    font-weight: 500;
    font-size: clamp(2rem, 4.5vw, 3.25rem);
    line-height: 1.05;
    letter-spacing: -0.03em;
    margin: 8px 0 10px;
    max-width: none;
  }
  .headline-line { display: block; }
  .lede {
    max-width: 36rem;
    font-size: 1.1rem;
    margin: 0 0 16px;
  }
  .hero {
    display: grid;
    gap: 24px;
    align-items: start;
  }
  #how-it-works, #pricing, #questions { scroll-margin-top: 72px; }
  .box label {
    display: block;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.85rem;
    color: var(--muted);
    margin-bottom: 6px;
  }
  .week-field { margin-bottom: 0; }
  .week-input-row {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 10px;
  }
  .week-input-row textarea {
    width: 100%;
    flex: 1;
    min-width: 0;
    margin: 0;
  }
  .week-voice {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    align-self: flex-start;
    width: 56px;
    min-width: 56px;
    height: 56px;
    min-height: 56px;
    margin: 0;
    padding: 0 10px;
    border-radius: 14px;
    border: 1px solid var(--line);
    background: var(--card);
    color: var(--teal);
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.9rem;
    font-weight: 600;
    line-height: 1.2;
    cursor: pointer;
  }
  .week-voice-text { display: none; }
  .week-voice-glyph { font-size: 1.35rem; line-height: 1; }
  .field-hint {
    margin: 8px 0 0;
    color: var(--muted);
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.9rem;
  }
  .invite-note {
    margin: 12px 0 0;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.9rem;
    color: var(--muted);
  }
  .invite-note a { color: var(--teal); font-weight: 600; }
  .invite-note-compact { margin-top: 8px; font-size: 0.85rem; }
  .invite-start input[type="tel"] {
    width: 100%;
    min-height: var(--touch-min);
    padding: 12px 14px;
    border-radius: 14px;
    border: 1px solid var(--line);
    background: var(--card);
    color: var(--ink);
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 16px;
  }
  .invite-start p { margin: 0 0 8px; font-family: ui-sans-serif, system-ui, sans-serif; }
  .invite-start .error { margin: 8px 0 0; color: var(--clay-line); font-weight: 600; }
  .invite-start .field-hint a, .invite-start a { color: var(--teal); }
  .invite-start-title { font-size: 1.1rem; }
  .invite-about { margin: 16px 0 0; }
  .invite-about h2 { font-size: 1rem; margin: 0 0 6px; }
  .invite-about .invite-notice { margin: 0; font-size: 0.9rem; }
  .closing-cta {
    margin: 0 0 8px;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 1.15rem;
    font-weight: 600;
  }
  .closing-cta a { color: var(--teal); text-decoration: none; }
  .sms-card-detail {
    margin: 6px 0 0;
    font-size: 0.95rem;
    color: var(--muted);
    font-weight: 400;
  }
  .week-voice[hidden] { display: none; }
  .voice-status {
    margin: 8px 0 0;
    min-height: 1.25em;
    color: var(--muted);
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.9rem;
  }
  textarea {
    width: 100%;
    min-height: 7rem;
    padding: 12px 14px;
    border-radius: 14px;
    border: 1px solid var(--line);
    background: var(--card);
    color: var(--ink);
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 16px;
    line-height: 1.4;
    resize: vertical;
  }
  button, .action {
    display: inline-block;
    margin-top: 12px;
    width: 100%;
    min-height: var(--touch-min);
    text-align: center;
    background: var(--teal);
    color: var(--teal-ink);
    border: 0;
    border-radius: 999px;
    padding: 12px 16px;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 1rem;
    font-weight: 700;
    cursor: pointer;
    text-decoration: none;
    line-height: 1.2;
  }
  .hint, .fine, .faq p, .faq dd, .price p, footer a, .form-alt, .sms-card, .preview-label {
    font-family: ui-sans-serif, system-ui, sans-serif;
  }
  .hint { margin: 8px 0 0; color: var(--muted); font-size: 0.9rem; }
  .form-alt {
    margin: 14px 0 0;
    font-size: 1rem;
    text-align: center;
  }
  .form-alt a {
    display: inline-block;
    min-height: var(--touch-min);
    line-height: var(--touch-min);
    color: var(--teal);
    font-weight: 600;
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  .sms-card {
    margin-top: 16px;
    padding: 14px 16px;
    border: 1px solid var(--line);
    border-radius: 18px;
    background: var(--card);
  }
  .sms-card strong {
    display: block;
    font-size: 1.05rem;
    margin-bottom: 10px;
  }
  .sms-number {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: var(--touch-min);
    width: 100%;
    border-radius: 999px;
    background: var(--teal);
    color: var(--teal-ink);
    font-size: 1.1rem;
    font-weight: 700;
    text-decoration: none;
  }
  .sms-number:hover { filter: brightness(1.05); }
  .sms-copy {
    display: none;
    margin-top: 10px;
    width: 100%;
    min-height: var(--touch-min);
    border: 1px solid var(--line);
    border-radius: 999px;
    background: transparent;
    color: var(--ink);
    font: inherit;
    font-size: 0.95rem;
    font-weight: 600;
    cursor: pointer;
  }
  .sms-disclosure {
    margin: 12px 0 0;
    font-size: 0.78rem;
    line-height: 1.35;
    color: var(--muted);
  }
  .sms-disclosure a { color: var(--teal); }
  .sms-number-digits {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0,0,0,0);
    border: 0;
  }
  .preview-label {
    margin: 0 0 12px;
    font-size: 0.9rem;
    color: var(--muted);
    text-align: center;
  }
  .landing-slots {
    display: flex;
    flex-direction: column;
    gap: 10px;
    max-height: 11.5rem;
    overflow: hidden;
  }
  button.landing-slot {
    display: block;
    width: 100%;
    text-align: left;
    cursor: pointer;
    font: inherit;
    color: inherit;
  }
  button.landing-slot.on {
    border-color: var(--teal);
    box-shadow: inset 0 0 0 1px var(--teal);
  }
  .landing-pack { margin-top: 4px; }
  .landing-book { pointer-events: none; }
  .steps, .faq, .price { margin-top: 36px; max-width: 36rem; }
  .steps h2, .faq h2, .price h2 {
    font-weight: 500;
    font-size: 1.6rem;
    letter-spacing: -0.03em;
    margin: 0 0 12px;
  }
  .price-lede {
    font-weight: 600;
    color: var(--ink);
    margin: 0 0 8px;
    font-size: 1.05rem;
  }
  .steps ol { margin: 0; padding: 0; list-style: none; counter-reset: step; }
  .steps li {
    counter-increment: step;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 18px;
    padding: 14px 16px 14px 52px;
    margin-bottom: 10px;
    position: relative;
  }
  .steps li::before {
    content: counter(step);
    position: absolute;
    left: 14px;
    top: 14px;
    width: 26px;
    height: 26px;
    border-radius: 999px;
    background: var(--teal);
    color: var(--teal-ink);
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 13px;
    font-weight: 700;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .steps strong { display: block; font-size: 1.05rem; }
  .steps span {
    display: block;
    margin-top: 4px;
    color: var(--muted);
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.95rem;
  }
  .faq dl { margin: 0; }
  .faq dt {
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-weight: 700;
    font-size: 1rem;
    margin: 12px 0 4px;
  }
  .faq dt:first-child { margin-top: 0; }
  .faq dd {
    margin: 0 0 8px;
    padding: 0 0 12px;
    border-bottom: 1px solid var(--line);
    color: var(--muted);
    font-size: 0.95rem;
  }
  .faq dd:last-child { border-bottom: 0; margin-bottom: 0; padding-bottom: 0; }
  .price p { color: var(--muted); margin: 0; }
  #bring-a-coach p + p { margin-top: 12px; }
  #bring-a-coach .bring-example {
    background: var(--screen);
    border: 1px solid var(--line);
    border-left: 3px solid var(--teal);
    border-radius: 10px;
    padding: 12px 14px;
    color: var(--ink);
  }
  #bring-a-coach .fine { font-size: 0.9rem; }
${FEE_PICTURE_CSS}
  .landing-close {
    margin-top: 36px;
    max-width: 36rem;
    text-align: center;
  }
  .landing-close p {
    margin: 0 0 12px;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 1.1rem;
    font-weight: 600;
    color: var(--ink);
  }
  .landing-close .action { margin-top: 0; }
  .landing-mobile-cta {
    display: none;
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 25;
    padding: 10px 16px calc(10px + env(safe-area-inset-bottom, 0px));
    background: var(--page);
    border-top: 1px solid var(--line);
    box-shadow: 0 -4px 16px rgba(44, 33, 28, 0.08);
  }
  .landing-mobile-cta.is-visible { display: block; }
  .landing-mobile-cta a {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    min-height: 54px;
    margin: 0;
    background: var(--teal);
    color: var(--teal-ink);
    border-radius: 999px;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 1rem;
    font-weight: 700;
    text-decoration: none;
    line-height: 1.2;
  }
  body.landing-mobile-cta-on {
    padding-bottom: calc(74px + env(safe-area-inset-bottom, 0px));
  }
  .stage {
    display: flex;
    flex-direction: column;
    align-items: center;
    margin-top: 28px;
  }
  .phone {
    width: min(320px, 100%);
    height: 660px;
    background: var(--clay);
    border: 1px solid var(--clay-line);
    border-radius: 40px;
    padding: 10px;
  }
  .screen {
    height: 100%;
    background: var(--screen);
    color: var(--screen-ink);
    border-radius: 32px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    font-family: ui-sans-serif, system-ui, sans-serif;
  }
  .status {
    display: flex;
    justify-content: space-between;
    padding: 14px 18px 0;
    font-size: 12px;
    font-weight: 650;
  }
  .body {
    padding: 6px 16px 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    flex: 1;
    min-height: 0;
  }
  .eyebrow {
    font-size: 10px;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--screen-muted);
    margin: 6px 0 0;
  }
  .screen h2 {
    font-family: "Iowan Old Style", Palatino, Georgia, serif;
    font-weight: 500;
    font-size: 30px;
    line-height: 1;
    letter-spacing: -0.03em;
    margin: 0;
  }
  .sub { margin: 0; color: var(--screen-muted); font-size: 13px; }
  .card {
    border: 1px solid var(--line);
    border-radius: 18px;
    padding: 12px;
    background: var(--card);
  }
  .card strong { display: block; font-size: 15px; }
  .meta {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    margin-top: 6px;
    color: var(--screen-muted);
    font-size: 13px;
  }
  .spots { color: var(--good); font-weight: 700; }
  .btn {
    margin-top: auto;
    border: 0;
    background: var(--teal);
    color: var(--teal-ink);
    border-radius: 999px;
    padding: 14px 12px;
    font: inherit;
    font-size: 16px;
    font-weight: 700;
    text-align: center;
  }
  footer.colophon {
    margin-top: 48px;
    padding-top: 16px;
    border-top: 1px solid #e4d0bc;
    font-size: 0.95rem;
    color: var(--muted);
  }
  footer.colophon p { margin: 0 0 8px; }
  footer.colophon a { color: var(--teal); }
  .story-hero { grid-template-columns: 1fr; max-width: 40rem; }
  .story-hero .lede { margin-bottom: 20px; }
  .story-cta-row { margin: 0 0 8px; }
  .story-action {
    display: inline-flex;
    width: auto;
    min-width: min(100%, 16rem);
    margin-top: 0;
  }
  .story-block {
    margin-top: 40px;
    max-width: 38rem;
    animation: story-in 0.7s ease both;
  }
  .story-block:nth-of-type(1) { animation-delay: 0.05s; }
  .story-block:nth-of-type(2) { animation-delay: 0.12s; }
  .story-block:nth-of-type(3) { animation-delay: 0.18s; }
  .story-block:nth-of-type(4) { animation-delay: 0.24s; }
  .story-block h2 {
    font-family: "Iowan Old Style", Palatino, Georgia, serif;
    font-weight: 500;
    font-size: clamp(1.6rem, 4vw, 2.1rem);
    letter-spacing: -0.02em;
    margin: 0 0 12px;
  }
  .story-block p {
    margin: 0 0 14px;
    font-size: 1.08rem;
    color: var(--ink);
  }
  .story-way {
    padding: 16px 0;
    border-top: 1px solid var(--line);
  }
  .story-way:last-of-type { border-bottom: 1px solid var(--line); }
  .story-way strong {
    display: block;
    font-family: ui-sans-serif, system-ui, sans-serif;
    font-size: 0.95rem;
    font-weight: 700;
    color: var(--teal);
    margin-bottom: 6px;
  }
  @keyframes story-in {
    from { opacity: 0; transform: translateY(10px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @media (prefers-reduced-motion: reduce) {
    .story-block { animation: none; }
  }
  @media (min-width: 900px) {
    .landing-mobile-cta { display: none !important; }
    body.landing-mobile-cta-on { padding-bottom: 0; }
    .site-nav { display: flex; }
    .site-header .header-cta { display: inline-flex; }
    .site-header-actions { margin-left: 0; }
    .site-brand { margin-right: 0; }
    .site-header-inner { flex-wrap: nowrap; gap: 24px; }
    .wrap { padding: 28px 28px 80px; }
    .hero { grid-template-columns: 1fr 320px; gap: 40px; align-items: start; }
    .stage { margin-top: 0; justify-content: center; }
    .preview-label { text-align: left; }
    .sms-copy { display: block; }
    .landing-slots { max-height: none; overflow: visible; }
    .week-input-row {
      flex-direction: row;
      align-items: stretch;
    }
    .week-voice {
      width: auto;
      min-width: 52px;
      max-width: 11rem;
      height: auto;
      min-height: var(--touch-min);
      align-self: stretch;
      flex-direction: column;
      gap: 4px;
      padding: 8px 6px;
    }
    .week-voice-text {
      display: block;
      font-size: 0.72rem;
      text-align: center;
    }
  }
`;

export function landingPage(title: string, description: string, body: SafeHtml, head: PageHead = {}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${FAVICON_LINK}${canonicalLink(head)}${counterScriptTag(head.canonicalPath)}
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Coachatron">${head.jsonLd === undefined ? '' : `\n${jsonLdScript(head.jsonLd)}`}
<style>${LANDING_CSS}
  .site-footer { padding: 0 20px 32px; text-align: center; font-size: 0.9rem; }
  .site-footer a { color: var(--teal); }
</style>
</head>
<body>
${body.value}
${siteFooter().value}
</body>
</html>`;
}
