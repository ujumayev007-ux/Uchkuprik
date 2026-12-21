import { t } from '../i18n';
import { reportFailure, reportOk } from './serverState';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

type ReauthHandler = () => Promise<boolean>;
let reauthHandler: ReauthHandler | null = null;

/** Registered by the ReauthDialog; resolves true once the user re-authenticated. */
export function setReauthHandler(handler: ReauthHandler | null) {
  reauthHandler = handler;
}

type Options = {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  // A request that gets no answer in this time fails clearly instead of hanging.
  timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 25_000;
// The last connection problem, for the diagnostics screen and the status indicator.
export const connectionLog = {
  lastOkAt: null as string | null,
  lastError: null as { at: string; path: string; message: string } | null,
  failures: 0,
};

async function send(path: string, options: Options): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  const outer = options.signal;
  const forward = () => controller.abort();
  if (outer) {
    if (outer.aborted) controller.abort();
    else outer.addEventListener('abort', forward, { once: true });
  }
  try {
    return await sendWith(path, options, controller.signal);
  } catch (error) {
    // Our own timer, not the caller: the server did not answer in time.
    if (controller.signal.aborted && !outer?.aborted)
      throw new ApiError(0, 'TIMEOUT', t.common.errorTimeout);
    throw error;
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', forward);
  }
}

function sendWith(
  path: string,
  options: Options,
  signal: AbortSignal,
): Promise<Response> {
  return fetch(`/api${path}`, {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: {
      Accept: 'application/json',
      // Offline rules allow orders only from the Cashier panel (server verifies it).
      ...(window.location.pathname.startsWith('/kassa')
        ? { 'X-Panel': 'cashier' }
        : {}),
      ...(options.body === undefined
        ? {}
        : { 'Content-Type': 'application/json' }),
      ...options.headers,
    },
    ...(options.body === undefined
      ? {}
      : { body: JSON.stringify(options.body) }),
    signal,
  });
}

const noteFailure = (path: string, message: string) => {
  connectionLog.failures += 1;
  connectionLog.lastError = { at: new Date().toISOString(), path, message };
};

export async function api<T = unknown>(
  path: string,
  options: Options = {},
): Promise<T> {
  let response: Response;
  try {
    response = await send(path, options);
  } catch (error) {
    if (error instanceof ApiError) {
      reportFailure();
      noteFailure(path, error.message);
      throw error;
    }
    if (error instanceof DOMException && error.name === 'AbortError')
      throw error;
    reportFailure();
    noteFailure(path, t.common.errorOffline);
    throw new ApiError(0, 'NETWORK', t.common.errorOffline);
  }
  // A gateway error, or an HTML page where our JSON should be (a host that is still
  // waking up), means the server is not ready: never treat it as an answer. A JSON
  // answer, even a 503 from our own rules, is always real.
  const isJson = (response.headers.get('content-type') ?? '').includes('json');
  if (
    !isJson &&
    response.status !== 204 &&
    (response.ok || [502, 503, 504].includes(response.status))
  ) {
    reportFailure();
    noteFailure(path, t.common.errorOffline);
    throw new ApiError(0, 'NETWORK', t.common.errorOffline);
  }
  reportOk();
  connectionLog.lastOkAt = new Date().toISOString();
  if (response.status === 204) return undefined as T;
  const payload = (await response.json().catch(() => null)) as {
    code?: string;
    message?: string;
    details?: unknown;
  } | null;
  if (response.ok) return payload as T;
  const error = new ApiError(
    response.status,
    payload?.code ?? 'UNKNOWN',
    payload?.message ?? t.common.errorTitle,
    payload?.details,
  );
  // Privileged operations need a fresh password check; ask once, then retry.
  if (
    error.code === 'REAUTH_REQUIRED' &&
    reauthHandler &&
    (await reauthHandler())
  )
    return api<T>(path, options);
  throw error;
}

export const post = <T = unknown>(path: string, body?: unknown) =>
  api<T>(path, { method: 'POST', body: body ?? {} });
export const patch = <T = unknown>(path: string, body: unknown) =>
  api<T>(path, { method: 'PATCH', body });
export const del = <T = unknown>(path: string) =>
  api<T>(path, { method: 'DELETE' });

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  return t.common.errorTitle;
}

/** Uploads a photo as evidence; the server checks the real image type and size. */
export async function uploadEvidence(
  file: File,
  path = '/api/operations/evidence',
): Promise<string> {
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    });
  } catch {
    throw new ApiError(0, 'NETWORK', t.common.errorOffline);
  }
  const payload = (await response.json().catch(() => null)) as {
    id?: string;
    code?: string;
    message?: string;
  } | null;
  if (!response.ok || !payload?.id)
    throw new ApiError(
      response.status,
      payload?.code ?? 'UNKNOWN',
      payload?.message ?? t.common.errorTitle,
    );
  return payload.id;
}
