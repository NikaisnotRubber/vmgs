import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PassThrough, Readable } from 'node:stream';
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { defineMiddleware } from 'hono/handler';
import { stream } from 'hono/streaming';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import ExcelJS from 'exceljs';
import type { Pool } from 'pg';
import { createIntegrationApp } from './integration/app.ts';
import type { IntegrationOptions } from './integration/app.ts';
import { columns, InvalidRequest, memberDetail, memberNames, openGrantExport, queryGrants, queryUsers, queryValues, report, searchFilters, serverDetail, summary } from './search.ts';
import { directoryProfile } from './profile.ts';
import { Conflict, editRequest, listRequests, updateUserStatus } from './sdp.ts';
import type { AdGroupSyncResult } from './ad-group.ts';
import { rpcPasswordMaxBytes } from './rpc.ts';
import { DEFAULT_SCHEDULE_CRONS, DEFAULT_SCHEDULE_TIMEZONE } from './schedule.ts';
import { sessionTtlSeconds } from './session.ts';
import type { Credentials, Session, Sessions } from './session.ts';
import type { CollectionState, SnapshotResult } from './snapshot.ts';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['dist/app.js', 'text/javascript']],
]);

type CachedAsset = { body: Uint8Array<ArrayBuffer>; type: string; etag: string };

type Options = {
  operatorToken?: string;
  integration?: IntegrationOptions;
  sqlReader?: Pool;
  profile?: { domain: string; url: URL };
  publicOrigin?: string;
  domain?: string;
  dnsSuffix?: string;
  schedule?: { crons: readonly string[]; timezone: string };
  isCollecting: () => boolean;
  collectionProgress?: () => CollectionState | null;
  collection?: {
    sessions: Sessions;
    verify: (credentials: Credentials) => Promise<void>;
    start: (credentials: Credentials) => Promise<SnapshotResult> | null;
  };
  adGroups?: {
    removeUser: (credentials: Credentials, userKey: string) => Promise<AdGroupSyncResult>;
    addUser?: (credentials: Credentials, userKey: string, groups: readonly string[]) => Promise<AdGroupSyncResult>;
    defaultGroups?: readonly string[];
    onScheduleAssigned?: () => void;
  };
};

type HttpEnv = {
  Bindings: { peer?: string };
  Variables: {
    sessionId?: string;
    session?: Session;
  };
};
type HttpContext = Context<HttpEnv>;

type ManualRun = { sessionId: string; result: SnapshotResult | { status: 'RUNNING' | 'FAILED' } };

function httpsOrigin(value?: string) {
  if (!value) return;
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('DDP_PUBLIC_ORIGIN 必須是完整 HTTPS 來源');
  }
  return url.origin;
}

function sameOrigin(req: Request, publicOrigin?: string) {
  if (publicOrigin) return req.headers.get('origin') === publicOrigin;
  const host = req.headers.get('host');
  return Boolean(host && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host) &&
    req.headers.get('origin') === 'http://' + host.toLowerCase());
}

function localRequest(req: Request, peer?: string, requireHeader = true) {
  const host = req.headers.get('host')?.toLowerCase();
  return Boolean(peer && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer) && host &&
    /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(host) &&
    (!req.headers.get('origin') || req.headers.get('origin') === 'http://' + host || req.headers.get('origin') === 'https://' + host) &&
    (!requireHeader || req.headers.get('x-sdp-request') === '1'));
}

function sessionId(req: Request, name: string) {
  for (const cookie of req.headers.get('cookie')?.split(';') ?? []) {
    const pair = cookie.trimStart();
    if (pair.startsWith(name + '=')) {
      const id = pair.slice(name.length + 1);
      return /^[a-z0-9_-]{43}$/i.test(id) ? id : undefined;
    }
  }
}

function setSessionCookie(c: HttpContext, name: string, secure: boolean, id?: string) {
  const maxAge = id ? sessionTtlSeconds : 0;
  c.header('Set-Cookie', `${name}=${id ?? ''}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);
}

function json(c: HttpContext, code: ContentfulStatusCode, body: unknown) {
  return c.json(body, code);
}

function bearer(req: Request, token?: string) {
  const supplied = req.headers.get('authorization');
  if (!token || !supplied?.startsWith('Bearer ')) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(supplied.slice(7)), digest(token));
}

async function readBody(req: Request, limit: number, malformed: string, tooLong: string) {
  if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new InvalidRequest(malformed);
  }
  let data = '';
  const decoder = new TextDecoder();
  const reader = req.body?.getReader();
  if (!reader) return data;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      data += decoder.decode(value, { stream: true });
      if (data.length > limit) {
        await reader.cancel();
        throw new InvalidRequest(tooLong);
      }
    }
    data += decoder.decode();
    if (data.length > limit) throw new InvalidRequest(tooLong);
  } finally {
    reader.releaseLock();
  }
  return data;
}

async function readCredentials(req: Request): Promise<Credentials> {
  const data = await readBody(req, 4_096, '登入資料格式須為 JSON', '登入資料過長');
  try {
    const parsed: unknown = JSON.parse(data);
    if (parsed && typeof parsed === 'object' && 'username' in parsed && 'password' in parsed) {
      const { username, password } = parsed;
      if (typeof username === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(username) &&
          typeof password === 'string' && password && Buffer.byteLength(password) <= rpcPasswordMaxBytes && !/[\r\n\0]/.test(password)) {
        return { username, password };
      }
    }
  } catch { /* 無效 JSON 與無效欄位採用同一個回應。 */ }
  throw new InvalidRequest('請輸入有效的 AD 短帳號與密碼');
}

async function readSql(req: Request) {
  const data = await readBody(req, 16_000, '查詢格式須為 JSON', 'SQL 查詢過長');
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed !== 'object' || parsed === null || !('sql' in parsed) || typeof parsed.sql !== 'string' ||
        !/^\s*(SELECT|WITH)\b/i.test(parsed.sql)) throw new Error();
    const limit = 'limit' in parsed ? parsed.limit : 500;
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 5000) throw new InvalidRequest('最大列數須為 1 至 5000');
    return { sql: parsed.sql.trim().replace(/;$/, ''), limit };
  } catch (error) {
    if (error instanceof InvalidRequest) throw error;
    throw new InvalidRequest('請輸入一段 SELECT 或 WITH 查詢');
  }
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const data = await readBody(req, 64_000, '操作資料須為 JSON', '操作資料過長');
  try {
    const body: unknown = JSON.parse(data);
    if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch { /* 同一錯誤回應。 */ }
  throw new InvalidRequest('無效的操作資料');
}

async function selectedSnapshot(pool: Pool, current: unknown) {
  if (current != null && (typeof current !== 'string' || !/^\d{1,19}$/.test(current) || BigInt(current) > 9223372036854775807n)) {
    throw new InvalidRequest('無效的快照 ID');
  }
  return (await pool.query<{ id: string }>(`SELECT id FROM snapshots
    WHERE status IN ('SUCCESS', 'PARTIAL') AND ($1::bigint IS NULL OR id=$1)
    ORDER BY id DESC LIMIT 1`, [current ?? null])).rows[0]?.id;
}

async function runSql(pool: Pool, { sql, limit }: Awaited<ReturnType<typeof readSql>>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN READ ONLY');
    const result = await db.query({
      text: 'SELECT * FROM (\n' + sql + '\n) AS result LIMIT $1',
      values: [limit + 1],
      rowMode: 'array',
    });
    const rows = result.rows.slice(0, limit);
    return { columns: result.fields.map(field => field.name), rows, truncated: result.rows.length > limit, row_count: rows.length, limit };
  } catch {
    throw new InvalidRequest('唯讀查詢失敗，請檢查 SQL 語法、資料表權限或查詢時間');
  } finally {
    db.release(true);
  }
}

function csv(value: unknown) {
  const text = value instanceof Date ? value.toISOString() : String(value ?? '');
  const safe = /^\s*[=+@-]|^[\t\r\n]/.test(text) ? "'" + text : text;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function createApp(pool: Pool, options: Options) {
  const collection = options.collection;
  const sessions = collection?.sessions;
  const origin = collection ? httpsOrigin(options.publicOrigin) : undefined;
  const secure = Boolean(origin);
  const cookie = secure ? '__Host-ddp_session' : 'ddp_session';
  const manualRuns = new Map<string, ManualRun>();
  const attemptsByAccount = new Map<string, number>();
  const assetCache = new Map<string, CachedAsset>();
  let attempts = 0;
  let windowEnds = 0;
  let pendingLogins = 0;

  function sessionStatus(session?: Session) {
    const owner = session ? sessions?.schedule() : undefined;
    return {
      required: Boolean(sessions), username: session?.credentials.username ?? null,
      scheduleOwner: owner?.credentials.username ?? null, ownsSchedule: Boolean(owner && owner.id === session?.id),
    };
  }

  async function loadAsset(pathname: string): Promise<CachedAsset | null> {
    const cached = assetCache.get(pathname);
    if (cached) return cached;
    const entry = assets.get(pathname);
    if (!entry) return null;
    const [file, type] = entry;
    const raw = await readFile(new URL('../web/' + file, import.meta.url));
    const body = new Uint8Array(new ArrayBuffer(raw.byteLength));
    body.set(raw);
    const etag = '"' + createHash('sha256').update(body).digest('base64url').slice(0, 16) + '"';
    const item: CachedAsset = { body, type, etag };
    assetCache.set(pathname, item);
    return item;
  }

  const app = new Hono<HttpEnv>();

  app.use('*', defineMiddleware<HttpEnv>(async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'same-origin');
    c.header('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    await next();
  }));

  // 壓縮 JSON 與 CSV 響應；略過已壓縮的 XLSX 匯出。
  const compressor = compress();
  app.use('/api/*', defineMiddleware<HttpEnv>(async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (c.req.path === '/api/export.xlsx') {
      await next();
      return;
    }
    return compressor(c, next);
  }));

  app.route('/api/v1', createIntegrationApp(options.integration ?? { accounts: [], domain: '', dnsSuffix: '' }));

  // GUI 與既有 API 錯誤處理。
  app.onError((error, c) => {
    if (error instanceof InvalidRequest) return json(c, 400, { error: error.message });
    if (error instanceof Conflict) return json(c, 409, { error: error.message });
    console.error('HTTP 請求失敗', error instanceof Error ? error.name : 'UnknownError',
      typeof error === 'object' && error && 'code' in error ? error.code : '');
    return json(c, 500, { error: '服務暫時無法完成請求' });
  });

  // 拒絕 GUI 與舊 API 上非 GET／POST 的 HTTP 方法。
  app.use('*', defineMiddleware<HttpEnv>(async (c, next) => {
    if (c.req.path.startsWith('/api/v1')) return next();
    if (!['GET', 'POST'].includes(c.req.raw.method)) return json(c, 405, { error: '不支援此方法' });
    const id = sessions ? sessionId(c.req.raw, cookie) : undefined;
    c.set('sessionId', id);
    c.set('session', sessions?.get(id));
    await next();
  }));

  // 靜態前端資源：啟動後快取於記憶體，透過 ETag 支援 304。
  for (const pathname of assets.keys()) {
    app.get(pathname, async c => {
      const asset = await loadAsset(pathname);
      if (!asset) return json(c, 404, { error: '找不到此功能' });
      c.header('Cache-Control', 'no-cache');
      c.header('ETag', asset.etag);
      if (c.req.header('if-none-match') === asset.etag) return c.body(null, 304);
      c.header('Content-Type', asset.type + '; charset=utf-8');
      return c.body(asset.body);
    });
  }

  // 公開狀態與健康檢查端點。
  app.get('/api/session', c => json(c, 200, sessionStatus(c.get('session'))));
  app.get('/api/health', async c => {
    await pool.query('SELECT 1');
    return json(c, 200, { ok: true });
  });

  // 採集模式下的同源檢查（套用於所有非 v1 的 POST /api/*）。
  const requireSameOrigin = defineMiddleware<HttpEnv>(async (c, next) => {
    if (collection && !sameOrigin(c.req.raw, origin)) {
      return json(c, 403, { error: '請透過設定的服務網址操作' });
    }
    await next();
  });

  const requireSession = defineMiddleware<HttpEnv>(async (c, next) => {
    if (collection && !c.get('session')) return json(c, 401, { error: '請先登入 AD' });
    await next();
  });

  const requireOperator = defineMiddleware<HttpEnv>(async (c, next) => {
    if (!bearer(c.req.raw, options.operatorToken)) return json(c, 403, { error: '操作權杖無效' });
    await next();
  });

  const requireLocalPost = defineMiddleware<HttpEnv>(async (c, next) => {
    if (!localRequest(c.req.raw, c.env?.peer) || !c.req.header('origin')) {
      return json(c, 403, { error: '請透過本機服務網址操作' });
    }
    await next();
  });

  // 採集模式下已通過同源與 AD 工作階段驗證即可修改帳號狀態；純查詢模式維持僅限本機 loopback。
  const requireStatusEdit = defineMiddleware<HttpEnv>(async (c, next) => {
    if (collection) {
      if (!c.get('session')) return json(c, 401, { error: '請先登入 AD' });
      await next();
      return;
    }
    if (!localRequest(c.req.raw, c.env?.peer) || !c.req.header('origin')) {
      return json(c, 403, { error: '請透過本機服務網址操作' });
    }
    await next();
  });

  // 登入與登出端點（僅於啟用採集時存在）。
  app.post('/api/session/login', requireSameOrigin, async c => {
    if (!collection) return json(c, 404, { error: '找不到此功能' });
    const credentials = await readCredentials(c.req.raw);
    const account = credentials.username.toLowerCase();
    const now = Date.now();
    if (now >= windowEnds) {
      windowEnds = now + 60_000;
      attempts = 0;
      attemptsByAccount.clear();
    }
    const accountAttempts = attemptsByAccount.get(account) ?? 0;
    if (attempts >= 60 || accountAttempts >= 5 || pendingLogins >= 4) {
      return json(c, 429, { error: '登入嘗試過於頻繁，請稍後再試' });
    }
    attempts++;
    attemptsByAccount.set(account, accountAttempts + 1);
    pendingLogins++;
    try {
      await collection.verify(credentials);
    } catch {
      return json(c, 401, { error: '無法驗證 AD 登入，請確認帳密或聯絡管理員' });
    } finally {
      pendingLogins--;
    }
    const authenticated = collection.sessions.create(credentials, c.get('sessionId'));
    if (!authenticated) return json(c, 503, { error: '工作階段已達上限，請稍後再試' });
    setSessionCookie(c, cookie, secure, authenticated.id);
    return json(c, 200, sessionStatus(authenticated));
  });

  app.post('/api/session/logout', requireSameOrigin, c => {
    if (!collection) return json(c, 404, { error: '找不到此功能' });
    collection.sessions.remove(c.get('sessionId'));
    setSessionCookie(c, cookie, secure);
    return json(c, 200, { ok: true });
  });

  // 其餘所有 /api/* 端點均須驗證工作階段（採集模式下）及 POST 同源檢查。
  app.use('/api/*', defineMiddleware<HttpEnv>(async (c, next) => {
    if (c.req.path.startsWith('/api/v1') || c.req.path === '/api/health' || c.req.path.startsWith('/api/session/login') || c.req.path.startsWith('/api/session/logout') || c.req.path === '/api/session') {
      return next();
    }
    if (c.req.raw.method === 'POST' && collection && !sameOrigin(c.req.raw, origin)) {
      return json(c, 403, { error: '請透過設定的服務網址操作' });
    }
    return requireSession(c, next);
  }));

  // 排程授權、手動採集與唯讀 SQL。
  app.post('/api/session/schedule', requireOperator, c => {
    const session = c.get('session');
    if (!collection || !session) return json(c, 404, { error: '找不到此功能' });
    if (!collection.sessions.assignSchedule(session.id)) return json(c, 409, { error: '排程已由其他工作階段授權' });
    options.adGroups?.onScheduleAssigned?.();
    return json(c, 200, sessionStatus(session));
  });

  app.post('/api/snapshot/collect', requireOperator, c => {
    const session = c.get('session');
    if (!collection || !session) return json(c, 404, { error: '找不到此功能' });
    const run = collection.start(session.credentials);
    if (!run) return json(c, 409, { error: '正在採集快照' });
    const jobId = randomUUID();
    const job: ManualRun = { sessionId: session.id, result: { status: 'RUNNING' } };
    manualRuns.set(jobId, job);
    if (manualRuns.size > 25) {
      const oldest = manualRuns.keys().next().value;
      if (oldest) manualRuns.delete(oldest);
    }
    void run.then(result => { job.result = result; }).catch(() => {
      console.error('無法儲存手動採集快照');
      job.result = { status: 'FAILED' };
    });
    return json(c, 202, { accepted: true, jobId });
  });

  app.get('/api/snapshot/collect/:jobId', c => {
    const job = manualRuns.get(c.req.param('jobId'));
    return job && job.sessionId === c.get('session')?.id
      ? json(c, 200, job.result)
      : json(c, 404, { error: '找不到這次手動採集，請查看採集紀錄' });
  });

  app.post('/api/sql', requireOperator, async c => {
    if (!options.sqlReader) return json(c, 404, { error: '找不到此功能' });
    return json(c, 200, await runSql(options.sqlReader, await readSql(c.req.raw)));
  });

  // 本機專用 POST 操作（帳號狀態、人員補全、SDP 編輯）。
  async function resolvePostDataset(c: HttpContext) {
    const body = await readJson(c.req.raw);
    if (typeof body.dataset !== 'string') throw new InvalidRequest('請指定快照');
    const snapshot = await selectedSnapshot(pool, body.dataset);
    return { body, snapshot };
  }

  app.post('/api/snapshot/user-status', requireStatusEdit, async c => {
    const { body, snapshot } = await resolvePostDataset(c);
    if (!snapshot) return json(c, 404, { error: '目前無法查詢所選快照' });
    const session = c.get('session');
    const adGroups = options.adGroups;
    const onDeactivate = adGroups && session
      ? (userKey: string) => adGroups.removeUser(session.credentials, userKey)
      : async (userKey: string): Promise<AdGroupSyncResult> => ({
        action: 'remove',
        status: 'skipped',
        account: userKey,
        changedGroups: [],
        unchangedGroups: [],
        missingGroups: [],
        failedGroups: [],
        userNotFound: false,
        message: '目前未啟用 AD 連線，已儲存狀態並略過 AD 群組移除',
      });
    const onActivate = adGroups?.addUser && session
      ? (userKey: string, groups: readonly string[]) => adGroups.addUser!(session.credentials, userKey, groups)
      : async (userKey: string): Promise<AdGroupSyncResult> => ({
        action: 'add',
        status: 'skipped',
        account: userKey,
        changedGroups: [],
        unchangedGroups: [],
        missingGroups: [],
        failedGroups: [],
        userNotFound: false,
        message: '目前未啟用 AD 連線，已儲存狀態並略過 AD 群組恢復',
      });
    return json(c, 200, await updateUserStatus(
      pool, snapshot, body.account, body.status, body.expected_status, body.loa_end_date,
      {
        loaStartDate: body.loa_start_date,
        onDeactivate,
        onActivate,
        defaultGroups: adGroups?.defaultGroups,
      },
    ));
  });

  app.post('/api/sdp/requests/edit', requireLocalPost, async c => {
    const { body, snapshot } = await resolvePostDataset(c);
    if (!snapshot) return json(c, 404, { error: '目前無法查詢所選快照' });
    return json(c, 200, await editRequest(
      pool, snapshot,
      body.edit as Parameters<typeof editRequest>[2],
      body.fields as Parameters<typeof editRequest>[3],
      options.domain || options.profile?.domain || '',
      options.dnsSuffix || '',
    ));
  });

  const handleDirectoryBatch = (source: 'snapshot' | 'sdp') => async (c: HttpContext) => {
    const { body, snapshot } = await resolvePostDataset(c);
    if (!snapshot) return json(c, 404, { error: '目前無法查詢所選快照' });
    const accounts: unknown = body.accounts;
    if (!Array.isArray(accounts) || accounts.length > 100 || accounts.some(account => typeof account !== 'string' || account.length > 256 || account.includes('\0'))) {
      throw new InvalidRequest('無效的人員查詢帳號');
    }
    const profiles: (readonly [string, Awaited<ReturnType<typeof directoryProfile>>])[] = [];
    const unique = [...new Set<string>(accounts)];
    for (let offset = 0; offset < unique.length; offset += 4) {
      profiles.push(...await Promise.all(unique.slice(offset, offset + 4).map(async account => [
        account,
        options.profile ? await directoryProfile(pool, snapshot, account, options.profile.domain, options.profile.url, source) : null,
      ] as const)));
    }
    return json(c, 200, { users: Object.fromEntries(profiles), ttlSeconds: 300 });
  };
  app.post('/api/snapshot/users', requireLocalPost, handleDirectoryBatch('snapshot'));
  app.post('/api/sdp/users', requireLocalPost, handleDirectoryBatch('sdp'));

  // 資料集清單與採集狀態。
  app.get('/api/datasets', async c => {
    const { rows } = await pool.query(`SELECT id, scheduled_for, started_at, finished_at, status, diagnostics
      FROM snapshots WHERE status IN ('SUCCESS', 'PARTIAL') ORDER BY id DESC LIMIT 500`);
    return json(c, 200, { datasets: rows });
  });

  app.get('/api/status', async c => {
    if (c.req.query('progress') === '1') {
      return json(c, 200, { progress: options.collectionProgress?.() ?? null, now: Date.now() });
    }
    const { rows } = await pool.query(`SELECT id, scheduled_for, started_at, finished_at, status, diagnostics
      FROM snapshots ORDER BY id DESC LIMIT 25`);
    return json(c, 200, {
      runs: rows, collecting: options.isCollecting(), scheduleEnabled: Boolean(collection),
      scheduleReady: Boolean(sessions?.schedule()), manualEnabled: Boolean(collection && options.operatorToken),
      scheduleCrons: [...(options.schedule?.crons ?? DEFAULT_SCHEDULE_CRONS)],
      scheduleTimezone: options.schedule?.timezone ?? DEFAULT_SCHEDULE_TIMEZONE,
      sqlEnabled: Boolean(options.sqlReader && options.operatorToken), profileEnabled: Boolean(options.profile),
      localOperations: localRequest(c.req.raw, c.env?.peer, false),
      canEditStatus: Boolean(collection ? c.get('session') : localRequest(c.req.raw, c.env?.peer, false)),
    });
  });

  // 共用快照 GET 查詢解析輔助。
  async function resolveGetContext(c: HttpContext, requireLocalPath = false) {
    const params = new URL(c.req.url).searchParams;
    const source = params.get('source') || 'snapshot';
    if (!['snapshot', 'all', 'sdp'].includes(source)) throw new InvalidRequest('無效的資料來源');
    const local = localRequest(c.req.raw, c.env?.peer);
    if ((source !== 'snapshot' || requireLocalPath) && !local) {
      return { denied: json(c, 403, { error: '請透過本機服務網址操作' }) } as const;
    }
    const snapshot = await selectedSnapshot(pool, params.get('dataset'));
    if (!snapshot) return { denied: json(c, 404, { error: '目前無法查詢所選快照' }) } as const;
    return { params, source, local, snapshot } as const;
  }

  app.get('/api/query', async c => {
    const ctx = await resolveGetContext(c);
    if ('denied' in ctx) return ctx.denied;
    const filters = searchFilters(ctx.params);
    return json(c, 200, await (ctx.params.get('view') === 'users'
      ? queryUsers(pool, ctx.snapshot, filters, ctx.local)
      : queryGrants(pool, ctx.snapshot, filters)));
  });

  app.get('/api/query/values', async c => {
    const ctx = await resolveGetContext(c);
    if ('denied' in ctx) return ctx.denied;
    return json(c, 200, await queryValues(pool, ctx.snapshot, ctx.params));
  });

  app.get('/api/query/name-list', async c => {
    const ctx = await resolveGetContext(c);
    if ('denied' in ctx) return ctx.denied;
    return json(c, 200, await memberNames(pool, ctx.snapshot, ctx.params.get('vm_id') || '', ctx.params.get('rdp_id') || ''));
  });

  app.get('/api/summary', async c => {
    const ctx = await resolveGetContext(c);
    if ('denied' in ctx) return ctx.denied;
    return json(c, 200, await summary(pool, ctx.snapshot, ctx.source !== 'snapshot'));
  });

  app.get('/api/sdp/requests', async c => {
    const ctx = await resolveGetContext(c, true);
    if ('denied' in ctx) return ctx.denied;
    return json(c, 200, await listRequests(pool, ctx.snapshot));
  });

  for (const name of ['orphans', 'no_target', 'multi_server_members'] as const) {
    app.get('/api/reports/' + name, async c => {
      const ctx = await resolveGetContext(c);
      if ('denied' in ctx) return ctx.denied;
      return json(c, 200, { rows: await report(pool, ctx.snapshot, name) });
    });
  }

  // CSV 串流匯出：透過 PostgreSQL cursor 分批讀取並於客戶端中斷時立即釋放連線。
  app.get('/api/export.csv', async c => {
    const ctx = await resolveGetContext(c);
    if ('denied' in ctx) return ctx.denied;
    const filters = searchFilters(ctx.params);
    const exporter = await openGrantExport(pool, ctx.snapshot, filters);
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', 'attachment; filename="access_grant.csv"');
    return stream(c, async s => {
      s.onAbort(() => { void exporter.close(); });
      try {
        await s.write('\ufeff' + columns.map(csv).join(',') + '\r\n');
        for (;;) {
          const batch = await exporter.nextBatch(2000);
          if (!batch.length) break;
          await s.write(batch.map(row => columns.map(key => csv(row[key])).join(',')).join('\r\n') + '\r\n');
        }
      } finally {
        await exporter.close();
      }
    });
  });

  app.get('/api/export.xlsx', async c => {
    const ctx = await resolveGetContext(c);
    if ('denied' in ctx) return ctx.denied;
    const filters = searchFilters(ctx.params);
    const exporter = await openGrantExport(pool, ctx.snapshot, filters);
    c.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    c.header('Content-Disposition', 'attachment; filename="access_grant.xlsx"');
    const pass = new PassThrough();
    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: pass });
    const sheet = workbook.addWorksheet('access_grant');
    sheet.columns = columns.map(key => ({ header: key, width: Math.max(18, key.length + 2) }));
    void (async () => {
      try {
        for (;;) {
          const batch = await exporter.nextBatch(2000);
          if (!batch.length) break;
          for (const row of batch) sheet.addRow(columns.map(key => row[key] ?? '')).commit();
        }
        await workbook.commit();
      } catch (error) {
        pass.destroy(error instanceof Error ? error : new Error('匯出失敗'));
      } finally {
        await exporter.close();
      }
    })();
    return c.body(Readable.toWeb(pass) as unknown as ReadableStream<Uint8Array>);
  });

  const requireLookupKey = (params: URLSearchParams) => {
    const key = params.get('key')?.trim();
    if (!key || key.length > 256 || key.includes('\0')) throw new InvalidRequest('請輸入有效的主機名稱或使用者帳號');
    return key;
  };

  app.get('/api/server', async c => {
    const ctx = await resolveGetContext(c);
    if ('denied' in ctx) return ctx.denied;
    return json(c, 200, await serverDetail(pool, ctx.snapshot, requireLookupKey(ctx.params)));
  });

  app.get('/api/member', async c => {
    const ctx = await resolveGetContext(c);
    if ('denied' in ctx) return ctx.denied;
    return json(c, 200, await memberDetail(pool, ctx.snapshot, requireLookupKey(ctx.params)));
  });

  app.get('/api/member-profile', async c => {
    const ctx = await resolveGetContext(c);
    if ('denied' in ctx) return ctx.denied;
    const key = requireLookupKey(ctx.params);
    const profile = options.profile ? await directoryProfile(pool, ctx.snapshot, key, options.profile.domain, options.profile.url) : null;
    // 舊反查 API 維持既有欄位契約，新增的人員欄位由本機專用 API 提供。
    if (!profile) return json(c, 200, { profile: null });
    const { firstName: _firstName, lastName: _lastName, ...legacyProfile } = profile;
    return json(c, 200, { profile: legacyProfile });
  });

  app.all('*', c => json(c, 404, { error: '找不到此功能' }));
  return app;
}
