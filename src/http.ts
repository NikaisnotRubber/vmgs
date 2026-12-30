import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { secureHeaders } from 'hono/secure-headers';
import type { Pool } from 'pg';
import { createAdminApp } from './http/admin.ts';
import { createAssetsApp } from './http/assets.ts';
import { createAuthApp } from './http/auth.ts';
import { createHttpHelpers, defineMiddleware, sameOrigin, sessionId } from './http/context.ts';
import type { HttpEnv, HttpOptions } from './http/context.ts';
import { createExplorerApp } from './http/explorer.ts';
import { createIntegrationApp } from './integration/app.ts';
import { InvalidRequest } from './schemas.ts';
import { Conflict } from './sdp.ts';

const isIntegrationPath = (path: string) => path === '/api/v1' || path.startsWith('/api/v1/');

const PUBLIC_API_PATHS: ReadonlySet<string> = new Set([
  '/api/health',
  '/api/session',
  '/api/session/login',
  '/api/session/logout',
]);

// 一般帳號僅允許列出的查閱路由。新增的 GUI API 預設不開放給 users。
const USER_READ_PATHS = new Set([
  '/api/status', '/api/datasets', '/api/sync/changes', '/api/query', '/api/query/values', '/api/query/name-list',
  '/api/summary', '/api/server', '/api/server/inventory', '/api/member', '/api/reports/orphans',
  '/api/reports/no_target', '/api/reports/multi_server_members',
]);

export function createApp(pool: Pool, options: HttpOptions) {
  const helpers = createHttpHelpers(pool, options);
  const { collection, sessions, access, origin, cookie, canOperate } = helpers;

  const base = new Hono<HttpEnv>();

  base.use('*', secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'none'"],
      formAction: ["'self'"],
    },
    referrerPolicy: 'same-origin',
    xContentTypeOptions: 'nosniff',
    crossOriginOpenerPolicy: false,
    crossOriginResourcePolicy: false,
    originAgentCluster: false,
    strictTransportSecurity: false,
    xDnsPrefetchControl: false,
    xDownloadOptions: false,
    xFrameOptions: false,
    xPermittedCrossDomainPolicies: false,
    xXssProtection: false,
  }));

  // 壓縮 JSON 與 CSV 響應；略過已壓縮的 XLSX 匯出。
  const compressor = compress();
  base.use('/api/*', defineMiddleware(async (c, next) => {
    if (!isIntegrationPath(c.req.path)) c.header('Cache-Control', 'no-store');
    if (c.req.path === '/api/export.xlsx') {
      await next();
      return;
    }
    return compressor(c, next);
  }));

  base.route('/api/v1', createIntegrationApp(options.integration ?? { accounts: [], domain: '', dnsSuffix: '' }));

  // GUI 與既有 API 錯誤處理。
  base.onError((error, c) => {
    if (error instanceof InvalidRequest) return c.json({ error: error.message }, 400);
    if (error instanceof Conflict) return c.json({ error: error.message }, 409);
    console.error('HTTP 請求失敗', error instanceof Error ? error.name : 'UnknownError',
      typeof error === 'object' && error && 'code' in error ? error.code : '');
    return c.json({ error: '服務暫時無法完成請求' }, 500);
  });

  base.notFound(c => c.json({ error: '找不到此功能' }, 404));

  // 拒絕 GUI 與舊 API 上非 GET／POST 的 HTTP 方法。
  base.use('*', defineMiddleware(async (c, next) => {
    if (isIntegrationPath(c.req.path)) return next();
    if (c.req.raw.method !== 'GET' && c.req.raw.method !== 'POST') {
      c.header('Allow', 'GET, POST');
      return c.json({ error: '不支援此方法' }, 405);
    }
    const id = sessions ? sessionId(c, cookie) : undefined;
    c.set('sessionId', id);
    c.set('session', sessions?.get(id));
    await next();
  }));

  base.use('/api/*', defineMiddleware(async (c, next) => {
    if (isIntegrationPath(c.req.path)) return next();
    if (collection && c.req.raw.method === 'POST' && !sameOrigin(c.req.raw, origin)) {
      return c.json({ error: '請透過設定的服務網址操作' }, 403);
    }
    const session = c.get('session');
    const isPublic = PUBLIC_API_PATHS.has(c.req.path);
    if (!isPublic && collection && !session) return c.json({ error: '請先登入 AD' }, 401);
    const role = session && (!isPublic || c.req.path === '/api/session')
      ? await access.roleOf(session.credentials.username) : null;
    c.set('role', role);
    if (!isPublic && !canOperate(c) &&
        (c.req.method !== 'GET' || !USER_READ_PATHS.has(c.req.path))) {
      return c.json({ error: '此功能僅限管理員使用' }, 403);
    }
    return next();
  }));

  // 鏈式掛載各領域子應用，保留完整 Hono v5 RPC 型別推導。
  return base
    .route('/', createAssetsApp())
    .route('/', createAuthApp(pool, helpers))
    .route('/', createAdminApp(pool, options, helpers))
    .route('/', createExplorerApp(pool, options, helpers));
}

export type AppType = ReturnType<typeof createApp>;
