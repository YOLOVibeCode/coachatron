/** Ops alerts to Slack. Credentials come from Railway reference variables
 * (`SLACK_ALERT_TOKEN`, `SLACK_ALERT_CHANNEL`) pointing at the slack-cards
 * bot. Unset: do nothing. Tests inject a fetch. Never send a name, phone,
 * email, or token. Each kind fires at most once per ten minutes. */

export type AlertKind =
  | 'server_error'
  | 'unhandled_rejection'
  | 'webhook_401'
  | 'webhook_5xx'
  | 'payment_attention'
  | 'refund_failed'
  | 'dispute'
  | 'checkout_502'
  /** A coach's invite link let a sign-up in while sign-up was invite-only
   * (SPEC.md §9.6). It carries the inviting coach's id and how many the
   * link has let in, and nothing about either coach. */
  | 'invite_admitted';

export type AlertFields = Record<string, string | number>;

const COOLDOWN_MS = 10 * 60 * 1000;
const BANNED = /phone|email|name|token|secret|key|contact|athlete|user/i;

const lastSent = new Map<AlertKind, number>();
let nowMs = () => Date.now();
let fetchFn: typeof fetch = fetch;
let pending: Promise<void> = Promise.resolve();

export function setAlertFetch(fn: typeof fetch | null): void {
  fetchFn = fn ?? fetch;
}

export function setAlertNow(fn: (() => number) | null): void {
  nowMs = fn ?? Date.now;
}

export function resetAlerts(): void {
  lastSent.clear();
  pending = Promise.resolve();
}

export function alertsSettled(): Promise<void> {
  return pending;
}

function scrub(fields: AlertFields): AlertFields {
  const out: AlertFields = {};
  for (const [key, value] of Object.entries(fields)) {
    if (BANNED.test(key)) continue;
    if (typeof value === 'string' && BANNED.test(value)) continue;
    out[key] = value;
  }
  return out;
}

function line(kind: AlertKind, fields: AlertFields): string {
  const bits = Object.entries(fields).map(([k, v]) => `${k}=${v}`);
  return [`Coachatron ${kind}`, ...bits].join(' · ');
}

async function deliver(kind: AlertKind, fields: AlertFields): Promise<void> {
  const token = (process.env.SLACK_ALERT_TOKEN ?? '').trim();
  const channel = (process.env.SLACK_ALERT_CHANNEL ?? '').trim();
  if (!token || !channel) return;
  const t = nowMs();
  const last = lastSent.get(kind) ?? 0;
  if (t - last < COOLDOWN_MS) return;
  lastSent.set(kind, t);
  try {
    const res = await fetchFn('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ channel, text: line(kind, scrub(fields)) }),
    });
    if (!res.ok) console.error(`alert: slack HTTP ${res.status}`);
  } catch {
    console.error('alert: slack failed');
  }
}

/** Fire-and-forget. Safe to call from a request path: it never throws. */
export function postAlert(kind: AlertKind, fields: AlertFields = {}): void {
  pending = pending.then(
    () => deliver(kind, fields),
    () => deliver(kind, fields),
  );
}
