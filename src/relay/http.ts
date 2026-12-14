export interface RelayFetchOptions {
  /** Send `X-App-Env: dev` for relay email capture in non-production. */
  appEnv?: boolean;
}

/** How long a text or email send waits for the relay. A hung relay used to
 * hang the inbound webhook and the tick. */
export const RELAY_SEND_TIMEOUT_MS = 8_000;

function relayBaseUrl(): string {
  return (process.env.RELAY_BASE_URL ?? 'http://localhost:4000').replace(/\/$/, '');
}

function relayApiKey(): string {
  return process.env.RELAY_API_KEY ?? '';
}

function relayAppEnv(): string {
  return process.env.RELAY_APP_ENV ?? '';
}

export async function relayFetch(
  path: string,
  init: RequestInit = {},
  options: RelayFetchOptions = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has('content-type') && init.body) {
    headers.set('content-type', 'application/json');
  }
  const apiKey = relayApiKey();
  if (apiKey) {
    headers.set('x-api-key', apiKey);
  }
  const appEnv = relayAppEnv();
  if (options.appEnv && appEnv) {
    headers.set('x-app-env', appEnv);
  }
  const url = `${relayBaseUrl()}${path.startsWith('/') ? path : `/${path}`}`;
  return fetch(url, { ...init, headers });
}

/** A relay answer that was not a success, with its HTTP status (429 when
 * the relay's own limits refused the request). */
export class RelayHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'RelayHttpError';
    this.status = status;
  }
}
