import { createHash, timingSafeEqual } from 'node:crypto';
import { getCookie, setCookie } from 'hono/cookie';
import { createFactory } from 'hono/factory';
import type { Context } from 'hono';
import type { Pool } from 'pg';
import type * as v from 'valibot';
import { createAccess } from '../access.ts';
import type { AccessRole, AdGroupSyncResult } from '../api-contract.ts';
import type { IntegrationOptions } from '../integration/app.ts';
import {
  credentialsSchema,
  dataSourceSchema,
  InvalidRequest,
  LOCALHOST_HOST_PATTERN,
  lookupKeySchema,
  LOOPBACK_PEERS,
  parseOrThrow,
  readLimitedUtf8,
  snapshotIdSchema,
  sqlConsoleBodySchema,
} from '../schemas.ts';
import { sessionTtlSeconds } from '../session.ts';
import type { Credentials, Session, Sessions } from '../session.ts';
import type { CollectionState, SnapshotResult } from '../snapshot.ts';
import type { ZenteraUserDirectoryEntry } from '../zentera.ts';

export type HttpOptions = {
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

export type HttpEnv = {
  Bindings: { peer?: string };
  Variables: {
    role: AccessRole | null;
    sessionId?: string;
    session?: Session;
  };
};

type HttpContext = Context<HttpEnv>;

const factory = createFactory<HttpEnv>();
export const { defineHandler, defineMiddleware } = factory;

type GetContext = {
  params: URLSearchParams;
  source: 'snapshot' | 'all' | 'sdp';
  local: boolean;
  snapshot: string;
};

function httpsOrigin(value?: string) {
  if (!value) return;
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('DDP_PUBLIC_ORIGIN 必須是完整 HTTPS 來源');
  }
  return url.origin;
}

export function sameOrigin(req: Request, publicOrigin?: string) {
  if (publicOrigin) return req.headers.get('origin') === publicOrigin;
  const host = req.headers.get('host');
  return Boolean(host && LOCALHOST_HOST_PATTERN.test(host) &&
    req.headers.get('origin') === 'http://' + host.toLowerCase());
}

export function localRequest(req: Request, peer?: string, requireHeader = true) {
  const host = req.headers.get('host')?.toLowerCase();
  return Boolean(peer && LOOPBACK_PEERS.has(peer) && host &&
    LOCALHOST_HOST_PATTERN.test(host) &&
    (!req.headers.get('origin') || req.headers.get('origin') === 'http://' + host || req.headers.get('origin') === 'https://' + host) &&
    (!requireHeader || req.headers.get('x-sdp-request') === '1'));
}

export function sessionId(c: HttpContext, name: string) {
  const id = getCookie(c, name);
  return id && /^[a-z0-9_-]{43}$/i.test(id) ? id : undefined;
}

export function setSessionCookie(c: HttpContext, name: string, secure: boolean, id?: string) {
  setCookie(c, name, id ?? '', {
    path: '/',
    httpOnly: true,
    sameSite: 'Strict',
    maxAge: id ? sessionTtlSeconds : 0,
    secure,
  });
}

function bearer(req: Request, expectedDigest: Buffer | null) {
  const supplied = req.headers.get('authorization');
  if (!expectedDigest || !supplied?.startsWith('Bearer ')) return false;
  const suppliedDigest = createHash('sha256').update(supplied.slice(7)).digest();
  return timingSafeEqual(suppliedDigest, expectedDigest);
}

async function readJsonBody(
  req: Request,
  limit: number,
  malformed: string,
  tooLong: string,
  invalidJson: string,
): Promise<unknown> {
  if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new InvalidRequest(malformed);
  }
  const declaredLength = Number(req.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > limit) {
    throw new InvalidRequest(tooLong);
  }
  const data = await readLimitedUtf8(req.body, limit);
  if (data === null) throw new InvalidRequest(tooLong);
  try {
    return JSON.parse(data);
  } catch {
    throw new InvalidRequest(invalidJson);
  }
}

export async function readCredentials(req: Request): Promise<Credentials> {
  const invalid = '請輸入有效的 AD 短帳號與密碼';
  const raw = await readJsonBody(req, 4_096, '登入資料格式須為 JSON', '登入資料過長', invalid);
  return parseOrThrow(credentialsSchema, raw, invalid);
}

export async function readSql(req: Request) {
  const invalid = '請輸入一段 SELECT 或 WITH 查詢';
  const raw = await readJsonBody(req, 16_000, '查詢格式須為 JSON', 'SQL 查詢過長', invalid);
  return parseOrThrow(sqlConsoleBodySchema, raw, invalid);
}

export async function selectedSnapshot(pool: Pool, current: string | null) {
  return (await pool.query<{ id: string }>(`SELECT id FROM snapshots
    WHERE status IN ('SUCCESS', 'PARTIAL') AND ($1::bigint IS NULL OR id=$1)
    ORDER BY is_live DESC, id DESC LIMIT 1`, [current])).rows[0]?.id;
}

export function requireLookupKey(params: URLSearchParams) {
  return parseOrThrow(lookupKeySchema, params.get('key'), '請輸入有效的主機名稱或使用者帳號');
}

type JsonInput<S extends v.GenericSchema> = { in: { json: v.InferInput<S> }; out: { json: v.InferOutput<S> } };

/** 保留有大小上限的 JSON 讀取，並把驗證過的輸入型別交給 Hono RPC。 */
export function jsonInput<S extends v.GenericSchema<unknown, object>>(schema: S, invalidMessage = '無效的操作資料') {
  return defineMiddleware<JsonInput<S>>(async (c, next) => {
    const raw = await readJsonBody(c.req.raw, 64_000, '操作資料須為 JSON', '操作資料過長', invalidMessage);
    c.req.addValidatedData('json', parseOrThrow(schema, raw, invalidMessage));
    await next();
  });
}

export function createHttpHelpers(pool: Pool, options: HttpOptions) {
  const collection = options.collection;
  const sessions = collection?.sessions;
  const operatorDigest = options.operatorToken
    ? createHash('sha256').update(options.operatorToken).digest()
    : null;
  const domain = options.domain || options.profile?.domain || '';
  const access = createAccess(pool, domain, options.systemAdmin);
  const origin = collection ? httpsOrigin(options.publicOrigin) : undefined;
  const secure = Boolean(origin);
  const cookie = secure ? '__Host-ddp_session' : 'ddp_session';

  function sessionStatus(session: Session | undefined, role: AccessRole | null) {
    const owner = session && role !== 'users' ? sessions?.schedule() : undefined;
    return {
      role,
      required: Boolean(sessions),
      username: session?.credentials.username ?? null,
      scheduleOwner: owner?.credentials.username ?? null,
      ownsSchedule: Boolean(owner && owner.id === session?.id),
    };
  }

  function canOperate(c: HttpContext) {
    const role = c.get('role');
    return !collection || role === 'system_admin' || role === 'administrator';
  }

  const requireOperator = defineMiddleware(async (c, next) => {
    if (operatorDigest && c.get('session') && !c.req.raw.headers.has('authorization')) return next();
    if (!bearer(c.req.raw, operatorDigest)) return c.json({ error: '操作權杖無效' }, 403);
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

  // 採集模式由全站中介層驗證管理員，純查詢模式維持僅限本機 loopback。
  const requireStatusEdit = defineMiddleware(async (c, next) => {
    if (!collection) return requireLocalPost(c, next);
    await next();
  });

  const withSnapshotPost = <S extends v.GenericSchema<unknown, { dataset: string }>, R extends Response>(
    schema: S,
    handler: (c: HttpContext, snapshot: string, body: v.InferOutput<S>) => Promise<R>,
    invalidMessage?: string,
  ) => [
    jsonInput(schema, invalidMessage),
    async (c: Context<HttpEnv, string, JsonInput<S>>) => {
      const body = c.req.valid('json');
      const snapshot = await selectedSnapshot(pool, body.dataset);
      if (!snapshot) return c.json({ error: '目前無法查詢所選快照' }, 404);
      return handler(c, snapshot, body);
    },
  ] as const;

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
    const id = params.get('dataset');
    const snapshot = await selectedSnapshot(pool, id === null ? null : parseOrThrow(snapshotIdSchema, id, '無效的快照 ID'));
    if (!snapshot) return c.json({ error: '目前無法查詢所選快照' }, 404);
    return handler(c, { params, source, local, snapshot });
  };

  return {
    collection,
    sessions,
    domain,
    access,
    origin,
    secure,
    cookie,
    sessionStatus,
    canOperate,
    requireOperator,
    requireLocalPost,
    requireSystemAdmin,
    requireStatusEdit,
    withSnapshotGet,
    withSnapshotPost,
  };
}

export type HttpHelpers = ReturnType<typeof createHttpHelpers>;
