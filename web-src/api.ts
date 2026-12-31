/**
 * Hono v5 RPC 客戶端適配層：集中管理工作階段 AbortSignal、401 攔截、本機操作標頭與錯誤轉換。
 */
import { DetailedError, hc, parseResponse } from 'hono/client';
import type { ClientResponse } from 'hono/client';
import type { GuiApiApp } from './types.ts';

export const EXPIRED_SESSION = '登入工作階段已失效，請重新登入';

const PUBLIC_PATHS = new Set(['/api/session', '/api/session/login']);

interface ApiHooks {
  isLocalOperations: () => boolean;
  onUnauthorized: () => void;
}

let hooks: ApiHooks = {
  isLocalOperations: () => false,
  onUnauthorized: () => {},
};

export function configureApiClient(next: ApiHooks): void {
  hooks = next;
}

/** 每個作用域只保留最新請求。取消也會使已到達、尚未套用的回應失效。 */
export function createRequestScope() {
  let controller: AbortController | undefined;
  return {
    get signal() { return controller?.signal; },
    start() {
      controller?.abort();
      controller = new AbortController();
      return controller.signal;
    },
    abort() {
      controller?.abort();
      controller = undefined;
    },
  };
}

export const sessionScope = createRequestScope();

function pathnameOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return new URL(input, window.location.origin).pathname;
  if (input instanceof URL) return input.pathname;
  return new URL(input.url, window.location.origin).pathname;
}

async function sessionFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const path = pathnameOf(input);
  const needsSession = !PUBLIC_PATHS.has(path);
  const abortSignal = needsSession ? sessionScope.signal : undefined;
  if (needsSession && !abortSignal) throw new Error(EXPIRED_SESSION);

  const signal = abortSignal && init?.signal
    ? AbortSignal.any([abortSignal, init.signal])
    : (abortSignal ?? init?.signal);

  const headers = new Headers(init?.headers);
  if (hooks.isLocalOperations()) headers.set('X-SDP-Request', '1');

  const response = await fetch(input, {
    ...init,
    headers,
    credentials: 'same-origin',
    signal,
  });

  signal?.throwIfAborted();
  if (response.status === 401 && needsSession) {
    hooks.onUnauthorized();
    throw new Error(EXPIRED_SESSION);
  }
  return response;
}

/** 具型別安全的 Hono v5 RPC 客戶端，端點路徑與回應型別皆由共享契約推導。 */
export const rpc = hc<GuiApiApp>('/', { fetch: sessionFetch });

function responseError(data: unknown, fallback: string, status?: number): string {
  if (data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' && data.error) {
    return data.error;
  }
  return `${fallback}（HTTP ${status ?? ''}）`;
}

/** 透過 Hono v5 `parseResponse` 解析並驗證 RPC 回應，保留精確推導型別並統一錯誤訊息。 */
export function unwrap<T extends ClientResponse<unknown>>(call: Promise<T>, fallback = '請求失敗') {
  return parseResponse(call).catch(error => {
    if (error instanceof DetailedError) {
      throw new Error(responseError(error.detail?.data, fallback, error.statusCode));
    }
    throw error;
  });
}

export async function readResponseError(response: Pick<Response, 'json' | 'status'>, fallback: string): Promise<string> {
  const data: unknown = await response.json().catch(() => null);
  return responseError(data, fallback, response.status);
}
