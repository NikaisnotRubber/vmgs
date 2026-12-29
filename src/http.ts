import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PassThrough, Readable } from 'node:stream';
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { getCookie, setCookie } from 'hono/cookie';
import { createFactory } from 'hono/factory';
import { stream } from 'hono/streaming';
import type { Context } from 'hono';
import ExcelJS from 'exceljs';
import type { Pool } from 'pg';
import * as v from 'valibot';
import { createAccess } from './access.ts';
import { jobLimits, saveJobLimit, serverInventory } from './inventory.ts';
import type { AccessRole } from './api-contract.ts';
import { createIntegrationApp } from './integration/app.ts';
import type { IntegrationOptions } from './integration/app.ts';
import {
  accessMemberSchema,
  credentialsSchema,
  dataSourceSchema,
  directoryAccountsSchema,
  InvalidRequest,
  jobLimitSchema,
  LOCALHOST_HOST_PATTERN,
  lookupKeySchema,
  LOOPBACK_PEERS,
  parseOrThrow,
  serverRoleUpdateSchema,
  snapshotIdSchema,
  sqlConsoleBodySchema,
} from './schemas.ts';
import { EXPORT_HEADERS, memberDetail, memberNames, openGrantExport, parsePolicyRole, queryGrants, queryUsers, queryValues, report, searchFilters, serverDetail, summary, updateServerRole } from './search.ts';
import type { Grant } from './search.ts';
import { directoryProfile, lookupDirectory } from './profile.ts';
import type { Profile } from './profile.ts';
import { Conflict, editRequest, listRequests, updateUserStatus } from './sdp.ts';
import { syncResult } from './ad-group.ts';
import type { AdGroupSyncResult } from './ad-group.ts';
import { DEFAULT_SCHEDULE_CRONS, DEFAULT_SCHEDULE_TIMEZONE } from './schedule.ts';
import { sessionTtlSeconds } from './session.ts';
import type { Credentials, Session, Sessions } from './session.ts';
import type { CollectionState, SnapshotResult } from './snapshot.ts';
import type { ZenteraUserDirectoryEntry } from './zentera.ts';

const PUBLIC_API_PATHS: ReadonlySet<string> = new Set([
  '/api/health',
  '/api/session',
  '/api/session/login',
  '/api/session/logout',
]);

// 一般帳號僅允許列出的查閱路由。新增的 GUI API 預設不開放給 users。
const USER_READ_PATHS = new Set([
  '/api/status', '/api/datasets', '/api/query', '/api/query/values', '/api/query/name-list',
  '/api/summary', '/api/server', '/api/server/inventory', '/api/member', '/api/reports/orphans',
  '/api/reports/no_target', '/api/reports/multi_server_members',
]);

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['dist/app.js', 'text/javascript']],
]);

type CachedAsset = { body: Uint8Array<ArrayBuffer>; type: string; etag: string };

type Options = {
  systemAdmin?: string;
  operatorToken?: string;
  integration?: IntegrationOptions;
  sqlReader?: Pool;
  profile?: { domain: string; url: URL };
  zenteraUsers?: () => Promise<ReadonlyMap<string, ZenteraUserDirectoryEntry>>;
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
    role: AccessRole | null;
    sessionId?: string;
    session?: Session;
  };
};
type HttpContext = Context<HttpEnv>;

const factory = createFactory<HttpEnv>();
const { defineHandler, defineMiddleware } = factory;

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
  return Boolean(host && LOCALHOST_HOST_PATTERN.test(host) &&
    req.headers.get('origin') === 'http://' + host.toLowerCase());
}

function localRequest(req: Request, peer?: string, requireHeader = true) {
  const host = req.headers.get('host')?.toLowerCase();
  return Boolean(peer && LOOPBACK_PEERS.has(peer) && host &&
    LOCALHOST_HOST_PATTERN.test(host) &&
    (!req.headers.get('origin') || req.headers.get('origin') === 'http://' + host || req.headers.get('origin') === 'https://' + host) &&
    (!requireHeader || req.headers.get('x-sdp-request') === '1'));
}

function sessionId(c: HttpContext, name: string) {
  const id = getCookie(c, name);
  return id && /^[a-z0-9_-]{43}$/i.test(id) ? id : undefined;
}

function setSessionCookie(c: HttpContext, name: string, secure: boolean, id?: string) {
  setCookie(c, name, id ?? '', {
    path: '/',
    httpOnly: true,
    sameSite: 'Strict',
    maxAge: id ? sessionTtlSeconds : 0,
    secure,
  });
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
    const parsed = v.safeParse(credentialsSchema, JSON.parse(data));
    if (parsed.success) return parsed.output;
  } catch { /* 無效 JSON 與無效欄位採用同一個回應。 */ }
  throw new InvalidRequest('請輸入有效的 AD 短帳號與密碼');
}

async function readSql(req: Request) {
  const data = await readBody(req, 16_000, '查詢格式須為 JSON', 'SQL 查詢過長');
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    throw new InvalidRequest('請輸入一段 SELECT 或 WITH 查詢');
  }
  return parseOrThrow(sqlConsoleBodySchema, raw, '請輸入一段 SELECT 或 WITH 查詢');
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
  if (current != null) parseOrThrow(snapshotIdSchema, current, '無效的快照 ID');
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

function formatChineseName(firstName: string | undefined, lastName: string | undefined): string {
  const last = (lastName ?? '').trim();
  const first = (firstName ?? '').trim();
  return last || first ? `${last}${first}` : '';
}

// 同一匯出的所有批次共用補全時限。共用的 zCenter 請求可以繼續，但本次匯出不再等待。
export function createExportBatchFormatter(
  options: Pick<Options, 'profile' | 'zenteraUsers'>, request: AbortSignal, budgetMs = 20_000,
) {
  const signal = AbortSignal.any([request, AbortSignal.timeout(budgetMs)]);
  const profileCache = new Map<string, Profile | null>();
  const profileDomain = options.profile?.domain.toLowerCase() ?? '';
  let zenteraMap: ReadonlyMap<string, ZenteraUserDirectoryEntry> | undefined;

  return async (batch: Grant[]): Promise<string[][]> => {
    if (!zenteraMap) {
      const empty = new Map<string, ZenteraUserDirectoryEntry>();
      zenteraMap = empty;
      if (options.zenteraUsers && !signal.aborted) {
        const { promise, resolve } = Promise.withResolvers<typeof empty>();
        const stop = () => resolve(empty);
        signal.addEventListener('abort', stop, { once: true });
        try {
          zenteraMap = await Promise.race([options.zenteraUsers().catch(() => empty), promise]);
        } finally {
          signal.removeEventListener('abort', stop);
        }
      }
    }
    const directory = zenteraMap;

    if (options.profile && !signal.aborted) {
      const missing = new Set<string>();
      for (const row of batch) {
        const account = typeof row.member_name === 'string' ? row.member_name.trim() : '';
        const userKey = typeof row.user_key === 'string' ? row.user_key.toLowerCase() : '';
        if (!account || userKey.startsWith('local:')) continue;
        if (userKey.includes('\\') && profileDomain && !userKey.startsWith(profileDomain + '\\')) continue;
        const cacheKey = account.toLowerCase();
        if (!profileCache.has(cacheKey)) missing.add(account);
      }
      const pending = [...missing];
      for (let offset = 0; offset < pending.length && !signal.aborted; offset += 4) {
        const chunk = pending.slice(offset, offset + 4);
        const results = await Promise.all(chunk.map(async account => {
          const result = await lookupDirectory(account, options.profile!.domain, options.profile!.url, signal);
          return [account.toLowerCase(), result.status === 'ok' ? result.data : null] as const;
        }));
        for (const [key, data] of results) profileCache.set(key, data);
      }
    }

    return batch.map(row => {
      const account = typeof row.member_name === 'string' ? row.member_name : '';
      const userKey = typeof row.user_key === 'string' ? row.user_key.toLowerCase() : '';
      const zentera = (userKey ? directory.get(userKey) : undefined) ?? (account ? directory.get(account.toLowerCase()) : undefined);
      const profile = account ? profileCache.get(account.toLowerCase()) ?? null : null;
      const chineseName = formatChineseName(zentera?.firstName, zentera?.lastName)
        || formatChineseName(profile?.firstName, profile?.lastName);
      const bu = profile?.bu ?? '';
      const policyName = typeof row.policy_name === 'string' ? row.policy_name : '';
      const role = parsePolicyRole(policyName);
      return [
        account,
        chineseName,
        bu,
        role,
        typeof row.group_name === 'string' ? row.group_name : '',
        policyName,
        typeof row.ps_computer_name === 'string' ? row.ps_computer_name : '',
        typeof row.from_role === 'string' ? row.from_role : '',
        typeof row.target_server_raw === 'string' ? row.target_server_raw : '',
        row.is_leader === true ? 'V' : '',
        row.is_deputy === true ? 'V' : '',
        row.is_admin == null ? '未知' : row.is_admin === true ? 'V' : '',
      ];
    });
  };
}

export function createApp(pool: Pool, options: Options) {
  const collection = options.collection;
  const sessions = collection?.sessions;
  const access = createAccess(pool, options.domain ?? options.profile?.domain ?? '', options.systemAdmin);
  const origin = collection ? httpsOrigin(options.publicOrigin) : undefined;
  const secure = Boolean(origin);
  const cookie = secure ? '__Host-ddp_session' : 'ddp_session';
  const manualRuns = new Map<string, ManualRun>();
  const attemptsByAccount = new Map<string, number>();
  const assetCache = new Map<string, CachedAsset>();
  let attempts = 0;
  let windowEnds = 0;
  let pendingLogins = 0;

  function sessionStatus(session: Session | undefined, role: AccessRole | null) {
    const owner = session && role !== 'users' ? sessions?.schedule() : undefined;
    return {
      role, required: Boolean(sessions), username: session?.credentials.username ?? null,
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

  const base = new Hono<HttpEnv>();

  base.use('*', defineMiddleware(async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'same-origin');
    c.header('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    await next();
  }));

  // 壓縮 JSON 與 CSV 響應；略過已壓縮的 XLSX 匯出。
  const compressor = compress();
  base.use('/api/*', defineMiddleware(async (c, next) => {
    c.header('Cache-Control', 'no-store');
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
    if (c.req.path.startsWith('/api/v1')) return next();
    if (!['GET', 'POST'].includes(c.req.raw.method)) return c.json({ error: '不支援此方法' }, 405);
    const id = sessions ? sessionId(c, cookie) : undefined;
    c.set('sessionId', id);
    c.set('session', sessions?.get(id));
    await next();
  }));

  // 靜態前端資源：啟動後快取於記憶體，透過 ETag 支援 304。
  for (const pathname of assets.keys()) {
    base.get(pathname, async c => {
      const asset = await loadAsset(pathname);
      if (!asset) return c.json({ error: '找不到此功能' }, 404);
      c.header('Cache-Control', 'no-cache');
      c.header('ETag', asset.etag);
      if (c.req.header('if-none-match') === asset.etag) return c.body(null, 304);
      c.header('Content-Type', asset.type + '; charset=utf-8');
      return c.body(asset.body);
    });
  }

  function canOperate(c: HttpContext) {
    const role = c.get('role');
    return !collection || role === 'system_admin' || role === 'administrator';
  }

  const requireOperator = defineMiddleware(async (c, next) => {
    if (options.operatorToken && c.get('session') && !c.req.raw.headers.has('authorization')) return next();
    if (!bearer(c.req.raw, options.operatorToken)) return c.json({ error: '操作權杖無效' }, 403);
    await next();
  });

  const requireLocalPost = defineMiddleware(async (c, next) => {
    if (!localRequest(c.req.raw, c.env?.peer) || !c.req.header('origin')) {
      return c.json({ error: '請透過本機服務網址操作' }, 403);
    }
    await next();
  });

  const requireSystemAdmin = defineMiddleware(async (c, next) => {
    if (!collection || c.get('role') !== 'system_admin') return c.json({ error: '僅限 System admin 操作' }, 403);
    await next();
  });

  // 採集模式由下方全站中介層驗證管理員，純查詢模式維持僅限本機 loopback。
  const requireStatusEdit = defineMiddleware(async (c, next) => {
    if (!collection) return requireLocalPost(c, next);
    await next();
  });

  base.use('/api/*', defineMiddleware(async (c, next) => {
    if (c.req.path.startsWith('/api/v1')) return next();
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

  // 共用快照 POST／GET 解析輔助（保留回傳型別供 Hono RPC 推導）。
  const withSnapshotPost = <R extends Response>(
    handler: (c: HttpContext, snapshot: string, body: Record<string, unknown>) => Promise<R>,
  ) => async (c: HttpContext) => {
    const body = await readJson(c.req.raw);
    if (typeof body.dataset !== 'string') throw new InvalidRequest('請指定快照');
    const snapshot = await selectedSnapshot(pool, body.dataset);
    if (!snapshot) return c.json({ error: '目前無法查詢所選快照' }, 404);
    return handler(c, snapshot, body);
  };

  type GetContext = { params: URLSearchParams; source: 'snapshot' | 'all' | 'sdp'; local: boolean; snapshot: string };
  const withSnapshotGet = <R extends Response>(
    handler: (c: HttpContext, ctx: GetContext) => Promise<R>,
    requireLocalPath = false,
  ) => async (c: HttpContext) => {
    const params = new URL(c.req.url).searchParams;
    const source = parseOrThrow(dataSourceSchema, params.get('source') || 'snapshot', '無效的資料來源');
    const local = canOperate(c) && localRequest(c.req.raw, c.env?.peer);
    if (source !== 'snapshot' && !canOperate(c)) return c.json({ error: '一般帳號僅可查閱快照' }, 403);
    if ((source !== 'snapshot' || requireLocalPath) && !local) {
      return c.json({ error: '請透過本機服務網址操作' }, 403);
    }
    const snapshot = await selectedSnapshot(pool, params.get('dataset'));
    if (!snapshot) return c.json({ error: '目前無法查詢所選快照' }, 404);
    return handler(c, { params, source, local, snapshot });
  };

  const handleDirectoryBatch = (source: 'snapshot' | 'sdp') => withSnapshotPost(async (c, snapshot, body) => {
    const accounts = parseOrThrow(directoryAccountsSchema, body.accounts, '無效的人員查詢帳號');
    const profiles: (readonly [string, Awaited<ReturnType<typeof directoryProfile>>])[] = [];
    const unique = [...new Set(accounts)];
    const signal = c.req.raw.signal;
    for (let offset = 0; offset < unique.length; offset += 4) {
      if (signal.aborted) break;
      profiles.push(...await Promise.all(unique.slice(offset, offset + 4).map(async account => [
        account,
        options.profile ? await directoryProfile(pool, snapshot, account, options.profile.domain, options.profile.url, source, signal) : null,
      ] as const)));
    }
    return c.json({ users: Object.fromEntries(profiles), ttlSeconds: 300 }, 200);
  });

  const requireLookupKey = (params: URLSearchParams) =>
    parseOrThrow(lookupKeySchema, params.get('key'), '請輸入有效的主機名稱或使用者帳號');

  // 保留有大小上限的 JSON 讀取，並把驗證過的輸入型別交給 Hono RPC。
  const jsonInput = <S extends v.GenericSchema<unknown, object>>(schema: S) =>
    defineMiddleware<{ in: { json: v.InferInput<S> }; out: { json: v.InferOutput<S> } }>(async (c, next) => {
      c.req.addValidatedData('json', parseOrThrow(schema, await readJson(c.req.raw), '無效的操作資料'));
      await next();
    });

  const inventorySchema = v.object({ dataset: snapshotIdSchema, focus: v.optional(lookupKeySchema) });
  type InventoryQuery = { query: v.InferOutput<typeof inventorySchema> };
  const inventoryQuery = defineMiddleware<{ in: InventoryQuery; out: InventoryQuery }>(async (c, next) => {
    c.req.addValidatedData('query', parseOrThrow(inventorySchema, c.req.query(), '無效的盤點條件'));
    await next();
  });

  type PrefixQuery = { query: { prefix: string } };
  const candidateQuery = defineMiddleware<{ in: PrefixQuery; out: PrefixQuery }>(async (c, next) => {
    const prefixes = c.req.queries('prefix');
    if (prefixes?.length !== 1) throw new InvalidRequest('請提供一個帳號前綴');
    c.req.addValidatedData('query', { prefix: prefixes[0].trim() });
    await next();
  });

  // 鏈式註冊 GUI API 路由，保留完整 Hono v5 RPC 型別推導。
  const app = base
    .get('/api/session', defineHandler(c => c.json(sessionStatus(c.get('session'), c.get('role')), 200)))
    .get('/api/health', defineHandler(async c => {
      await pool.query('SELECT 1');
      return c.json({ ok: true as const }, 200);
    }))
    .post('/api/session/login', defineHandler(async c => {
      if (!collection) return c.json({ error: '找不到此功能' }, 404);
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
        return c.json({ error: '登入嘗試過於頻繁，請稍後再試' }, 429);
      }
      attempts++;
      attemptsByAccount.set(account, accountAttempts + 1);
      pendingLogins++;
      try {
        await collection.verify(credentials);
      } catch {
        return c.json({ error: '無法驗證 AD 登入，請確認帳密或聯絡管理員' }, 401);
      } finally {
        pendingLogins--;
      }
      const role = await access.roleOf(credentials.username);
      const authenticated = collection.sessions.create(credentials, c.get('sessionId'));
      if (!authenticated) return c.json({ error: '工作階段已達上限，請稍後再試' }, 503);
      setSessionCookie(c, cookie, secure, authenticated.id);
      return c.json(sessionStatus(authenticated, role), 200);
    }))
    .post('/api/session/logout', defineHandler(c => {
      if (!collection) return c.json({ error: '找不到此功能' }, 404);
      collection.sessions.remove(c.get('sessionId'));
      setSessionCookie(c, cookie, secure);
      return c.json({ ok: true as const }, 200);
    }))
    .get('/api/job-limits', requireSystemAdmin, async c => c.json(await jobLimits(pool), 200))
    .post('/api/job-limits', requireSystemAdmin, jsonInput(jobLimitSchema), async c =>
      c.json(await saveJobLimit(pool, c.req.valid('json')), 200))
    .get('/api/access', requireSystemAdmin, async c => c.json(await access.overview(), 200))
    .get('/api/access/candidates', requireSystemAdmin, candidateQuery, async c =>
      c.json(await access.candidates(c.req.valid('query').prefix), 200))
    .post('/api/access', requireSystemAdmin, jsonInput(accessMemberSchema), async c => {
      const member = await access.assign(c.get('session')!.credentials.username, c.req.valid('json'));
      sessions!.revokeAccount(member.username);
      return c.json(member, 200);
    })
    .post('/api/session/schedule', defineHandler(requireOperator, c => {
      const session = c.get('session');
      if (!collection || !session) return c.json({ error: '找不到此功能' }, 404);
      if (!collection.sessions.assignSchedule(session.id)) return c.json({ error: '排程已由其他工作階段授權' }, 409);
      options.adGroups?.onScheduleAssigned?.();
      return c.json(sessionStatus(session, c.get('role')), 200);
    }))
    .post('/api/snapshot/collect', defineHandler(requireOperator, c => {
      const session = c.get('session');
      if (!collection || !session) return c.json({ error: '找不到此功能' }, 404);
      const run = collection.start(session.credentials);
      if (!run) return c.json({ error: '正在採集快照' }, 409);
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
      return c.json({ accepted: true as const, jobId }, 202);
    }))
    .get('/api/snapshot/collect/:jobId', c => {
      const job = manualRuns.get(c.req.param('jobId'));
      return job && job.sessionId === c.get('session')?.id
        ? c.json(job.result, 200)
        : c.json({ error: '找不到這次手動採集，請查看採集紀錄' }, 404);
    })
    .post('/api/sql', defineHandler(requireOperator, async c => {
      if (!options.sqlReader) return c.json({ error: '找不到此功能' }, 404);
      return c.json(await runSql(options.sqlReader, await readSql(c.req.raw)), 200);
    }))
    .post('/api/snapshot/user-status', requireStatusEdit, withSnapshotPost(async (c, snapshot, body) => {
      const session = c.get('session');
      const adGroups = options.adGroups;
      const onDeactivate = adGroups && session
        ? (userKey: string) => adGroups.removeUser(session.credentials, userKey)
        : async (userKey: string): Promise<AdGroupSyncResult> =>
          syncResult('remove', 'skipped', userKey, '目前未啟用 AD 連線，已儲存狀態並略過 AD 群組移除');
      const onActivate = adGroups?.addUser && session
        ? (userKey: string, groups: readonly string[]) => adGroups.addUser!(session.credentials, userKey, groups)
        : async (userKey: string): Promise<AdGroupSyncResult> =>
          syncResult('add', 'skipped', userKey, '目前未啟用 AD 連線，已儲存狀態並略過 AD 群組恢復');
      return c.json(await updateUserStatus(
        pool, snapshot, body.account, body.status, body.expected_status, body.loa_end_date,
        {
          loaStartDate: body.loa_start_date,
          onDeactivate,
          onActivate,
          defaultGroups: adGroups?.defaultGroups,
        },
      ), 200);
    }))
    .post('/api/sdp/requests/edit', requireLocalPost, withSnapshotPost(async (c, snapshot, body) =>
      c.json(await editRequest(
        pool, snapshot,
        body.edit,
        body.fields,
        options.domain || options.profile?.domain || '',
        options.dnsSuffix || '',
      ), 200),
    ))
    .post('/api/snapshot/users', requireLocalPost, handleDirectoryBatch('snapshot'))
    .post('/api/sdp/users', requireLocalPost, handleDirectoryBatch('sdp'))
    .get('/api/datasets', defineHandler(async c => {
      const { rows } = await pool.query(`SELECT id, scheduled_for, started_at, finished_at, status, diagnostics
        FROM snapshots WHERE status IN ('SUCCESS', 'PARTIAL') ORDER BY id DESC LIMIT 500`);
      return c.json({ datasets: rows }, 200);
    }))
    .get('/api/status', defineHandler(async c => {
      if (c.req.query('progress') === '1') {
        return c.json({ progress: options.collectionProgress?.() ?? null, now: Date.now() }, 200);
      }
      const { rows } = await pool.query(`SELECT id, scheduled_for, started_at, finished_at, status, diagnostics
        FROM snapshots ORDER BY id DESC LIMIT 25`);
      const canManage = canOperate(c);
      const local = canManage && localRequest(c.req.raw, c.env?.peer, false);
      return c.json({
        runs: rows, collecting: options.isCollecting(), scheduleEnabled: Boolean(canManage && collection && options.operatorToken),
        scheduleReady: Boolean(canManage && sessions?.schedule()), manualEnabled: Boolean(canManage && collection && options.operatorToken),
        scheduleCrons: [...(options.schedule?.crons ?? DEFAULT_SCHEDULE_CRONS)],
        scheduleTimezone: options.schedule?.timezone ?? DEFAULT_SCHEDULE_TIMEZONE,
        sqlEnabled: Boolean(canManage && options.sqlReader && options.operatorToken), profileEnabled: Boolean(local && options.profile),
        localOperations: local,
        canEditStatus: collection ? canManage : local,
      }, 200);
    }))
    .get('/api/query', withSnapshotGet(async (c, ctx) => {
      const filters = searchFilters(ctx.params);
      return c.json(await (ctx.params.get('view') === 'users'
        ? queryUsers(pool, ctx.snapshot, filters, ctx.local, canOperate(c))
        : queryGrants(pool, ctx.snapshot, filters)), 200);
    }))
    .get('/api/query/values', withSnapshotGet(async (c, ctx) =>
      c.json(await queryValues(pool, ctx.snapshot, ctx.params), 200),
    ))
    .get('/api/query/name-list', withSnapshotGet(async (c, ctx) =>
      c.json(await memberNames(pool, ctx.snapshot, ctx.params.get('vm_id') || '', ctx.params.get('rdp_id') || ''), 200),
    ))
    .get('/api/summary', withSnapshotGet(async (c, ctx) =>
      c.json(await summary(pool, ctx.snapshot, ctx.source !== 'snapshot'), 200),
    ))
    .get('/api/sdp/requests', withSnapshotGet(async (c, ctx) =>
      c.json(await listRequests(pool, ctx.snapshot), 200),
    true))
    .get('/api/reports/orphans', withSnapshotGet(async (c, ctx) =>
      c.json({ rows: await report(pool, ctx.snapshot, 'orphans') }, 200),
    ))
    .get('/api/reports/no_target', withSnapshotGet(async (c, ctx) =>
      c.json({ rows: await report(pool, ctx.snapshot, 'no_target') }, 200),
    ))
    .get('/api/reports/multi_server_members', withSnapshotGet(async (c, ctx) =>
      c.json({ rows: await report(pool, ctx.snapshot, 'multi_server_members') }, 200),
    ))
    // CSV 串流匯出：透過 PostgreSQL cursor 分批讀取並於客戶端中斷時立即釋放連線。
    .get('/api/export.csv', withSnapshotGet(async (c, ctx) => {
      const filters = searchFilters(ctx.params);
      const exporter = await openGrantExport(pool, ctx.snapshot, filters);
      const formatBatch = createExportBatchFormatter(ctx.local ? options : {}, c.req.raw.signal);
      c.header('Content-Type', 'text/csv; charset=utf-8');
      c.header('Content-Disposition', 'attachment; filename="access_grant.csv"');
      return stream(c, async s => {
        s.onAbort(() => { void exporter.close(); });
        try {
          await s.write('\ufeff' + EXPORT_HEADERS.map(csv).join(',') + '\r\n');
          for (;;) {
            const batch = await exporter.nextBatch();
            if (!batch.length) break;
            const formatted = await formatBatch(batch);
            await s.write(formatted.map(row => row.map(csv).join(',')).join('\r\n') + '\r\n');
          }
        } finally {
          await exporter.close();
        }
      });
    }))
    .get('/api/export.xlsx', withSnapshotGet(async (c, ctx) => {
      const filters = searchFilters(ctx.params);
      const exporter = await openGrantExport(pool, ctx.snapshot, filters);
      const formatBatch = createExportBatchFormatter(ctx.local ? options : {}, c.req.raw.signal);
      c.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      c.header('Content-Disposition', 'attachment; filename="access_grant.xlsx"');
      const pass = new PassThrough();
      const signal = c.req.raw.signal;
      const onDisconnect = () => {
        pass.destroy();
        void exporter.close();
      };
      pass.once('close', () => { void exporter.close(); });
      signal.addEventListener('abort', onDisconnect, { once: true });
      const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: pass });
      const sheet = workbook.addWorksheet('access_grant');
      sheet.columns = EXPORT_HEADERS.map(header => ({ header, width: Math.max(18, header.length + 4) }));
      void (async () => {
        try {
          for (;;) {
            if (pass.destroyed || signal.aborted) break;
            const batch = await exporter.nextBatch();
            if (!batch.length || pass.destroyed || signal.aborted) break;
            const formatted = await formatBatch(batch);
            for (const row of formatted) sheet.addRow(row).commit();
          }
          if (!pass.destroyed && !signal.aborted) await workbook.commit();
        } catch (error) {
          if (!pass.destroyed) pass.destroy(error instanceof Error ? error : new Error('匯出失敗'));
        } finally {
          signal.removeEventListener('abort', onDisconnect);
          await exporter.close();
        }
      })();
      return c.body(Readable.toWeb(pass) as unknown as ReadableStream<Uint8Array>);
    }))
    .get('/api/server/inventory', inventoryQuery, async c => {
      const query = c.req.valid('query');
      if ((c.req.query('source') ?? 'snapshot') !== 'snapshot') return c.json({ error: '盤點僅支援快照' }, 403);
      const snapshot = await selectedSnapshot(pool, query.dataset);
      if (!snapshot) return c.json({ error: '目前無法查詢所選快照' }, 404);
      return c.json(await serverInventory(pool, snapshot, query.focus?.toLowerCase() ?? null), 200);
    })
    .get('/api/server', withSnapshotGet(async (c, ctx) =>
      c.json(await serverDetail(pool, ctx.snapshot, requireLookupKey(ctx.params)), 200),
    ))
    .post('/api/server/roles', requireStatusEdit, jsonInput(serverRoleUpdateSchema), async c => {
      const body = c.req.valid('json');
      const snapshot = await selectedSnapshot(pool, body.dataset);
      if (!snapshot) return c.json({ error: '目前無法查詢所選快照' }, 404);
      return c.json(await updateServerRole(pool, snapshot, body, options.domain || options.profile?.domain || ''), 200);
    })
    .get('/api/member', withSnapshotGet(async (c, ctx) =>
      c.json(await memberDetail(pool, ctx.snapshot, requireLookupKey(ctx.params)), 200),
    ))
    .get('/api/member-profile', withSnapshotGet(async (c, ctx) => {
      const key = requireLookupKey(ctx.params);
      const profile = options.profile ? await directoryProfile(pool, ctx.snapshot, key, options.profile.domain, options.profile.url, 'snapshot', c.req.raw.signal) : null;
      // 舊反查 API 維持既有欄位契約，新增的人員欄位由本機專用 API 提供。
      if (!profile) return c.json({ profile: null }, 200);
      const { firstName: _firstName, lastName: _lastName, ...legacyProfile } = profile;
      return c.json({ profile: legacyProfile }, 200);
    }));

  return app;
}

export type AppType = ReturnType<typeof createApp>;
