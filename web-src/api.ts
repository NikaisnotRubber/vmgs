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
let sessionController: AbortController | null = null;

export function configureApiClient(next: ApiHooks): void {
  hooks = next;
}

export function startSessionScope(): AbortSignal {
  sessionController?.abort();
  sessionController = new AbortController();
  return sessionController.signal;
}

export function abortSessionScope(): void {
  sessionController?.abort();
  sessionController = null;
}

export function getSessionSignal(): AbortSignal | undefined {
  return sessionController?.signal;
}

function pathnameOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return new URL(input, window.location.origin).pathname;
  if (input instanceof URL) return input.pathname;
  return new URL(input.url, window.location.origin).pathname;
}

const sessionFetch: typeof fetch = async (input, init) => {
  const path = pathnameOf(input);
  const needsSession = !PUBLIC_PATHS.has(path);
  const abortSignal = needsSession ? sessionController?.signal : undefined;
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

  abortSignal?.throwIfAborted();
  if (response.status === 401 && needsSession) {
    hooks.onUnauthorized();
    throw new Error(EXPIRED_SESSION);
  }
  return response;
};

/** 具型別安全的 Hono v5 RPC 客戶端，端點路徑與回應型別皆由共享契約推導。 */
export const rpc = hc<GuiApiApp>('/', { fetch: sessionFetch });

function extractDetailError(error: DetailedError, fallback: string): string {
  const data = (error.detail as { data?: unknown } | undefined)?.data;
  if (data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' && data.error) {
    return data.error;
  }
  return `${fallback}（HTTP ${error.statusCode ?? ''}）`;
}

/** 透過 Hono v5 `parseResponse` 解析並驗證 RPC 回應，保留精確推導型別並統一錯誤訊息。 */
export function unwrap<T extends ClientResponse<any>>(call: Promise<T>, fallback = '請求失敗') {
  return parseResponse(call).catch(error => {
    if (error instanceof DetailedError) {
      throw new Error(extractDetailError(error, fallback));
    }
    throw error;
  });
}

/** 讀取非 JSON 錯誤回應（供 CSV／XLSX 串流下載使用）。 */
export async function readResponseError(response: Response, fallback: string): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: unknown };
    if (typeof payload?.error === 'string' && payload.error) return payload.error;
  } catch { /* 非 JSON 代理錯誤頁面退回狀態碼提示。 */ }
  return `${fallback}（HTTP ${response.status}）`;
}
