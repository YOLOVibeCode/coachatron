/** Error and request tracing via Sentry. `SENTRY_DSN` unset: nothing is
 * sent, so dev, tests, and a deploy without the variable stay quiet.
 * Events never carry a name, phone, email, cookie, or query string. */

import * as Sentry from '@sentry/node';

const TICK_MONITOR = 'coachatron-tick';

type Scrubbable = {
  request?: {
    url?: string;
    query_string?: unknown;
    cookies?: unknown;
    data?: unknown;
    headers?: Record<string, unknown>;
  };
  user?: {
    email?: unknown;
    ip_address?: unknown;
    username?: unknown;
  } | null;
};

/** Drop anything a request can carry that identifies a person. */
export function scrubEvent<T extends Scrubbable>(event: T): T {
  const request = event.request;
  if (request) {
    delete request.cookies;
    delete request.data;
    delete request.query_string;
    if (request.headers) {
      delete request.headers.cookie;
      delete request.headers.authorization;
      delete request.headers.Authorization;
    }
    if (request.url) {
      try {
        const url = new URL(request.url);
        url.search = '';
        request.url = url.toString();
      } catch {
        const q = request.url.indexOf('?');
        if (q !== -1) request.url = request.url.slice(0, q);
      }
    }
  }
  if (event.user) {
    delete event.user.email;
    delete event.user.ip_address;
    delete event.user.username;
  }
  return event;
}

export function sentryEnabled(): boolean {
  return (process.env.SENTRY_DSN ?? '').trim() !== '';
}

/** Call once, before the app takes requests. */
export function initSentry(): void {
  const dsn = (process.env.SENTRY_DSN ?? '').trim();
  if (!dsn) return;
  const environment = (process.env.APP_ENV ?? process.env.RAILWAY_ENVIRONMENT_NAME ?? 'dev').trim() || 'dev';
  const production = environment.toLowerCase() === 'production';
  Sentry.init({
    dsn,
    environment,
    release: process.env.RAILWAY_GIT_COMMIT_SHA,
    sendDefaultPii: false,
    tracesSampleRate: production ? 0.2 : 1,
    beforeSend(event) {
      scrubEvent(event);
      return event;
    },
    beforeSendTransaction(event) {
      scrubEvent(event);
      return event;
    },
  });
}

/** A 500 or a rejection. A call with no DSN does nothing. */
export function captureException(err: unknown): void {
  if (!sentryEnabled()) return;
  Sentry.captureException(err);
}

/** One check-in per minute-tick, so a stuck scheduler shows up in Sentry. */
export async function runWatchedTick(work: () => Promise<unknown>): Promise<void> {
  if (!sentryEnabled()) {
    await work();
    return;
  }
  const checkInId = Sentry.captureCheckIn(
    { monitorSlug: TICK_MONITOR, status: 'in_progress' },
    {
      schedule: { type: 'interval', value: 1, unit: 'minute' },
      checkinMargin: 2,
      maxRuntime: 2,
      timezone: 'UTC',
    },
  );
  try {
    await work();
    Sentry.captureCheckIn({ checkInId, monitorSlug: TICK_MONITOR, status: 'ok' });
  } catch (err) {
    captureException(err);
    Sentry.captureCheckIn({ checkInId, monitorSlug: TICK_MONITOR, status: 'error' });
    throw err;
  }
}

export function setupSentryErrorHandler(app: Parameters<typeof Sentry.setupExpressErrorHandler>[0]): void {
  if (!sentryEnabled()) return;
  Sentry.setupExpressErrorHandler(app);
}
