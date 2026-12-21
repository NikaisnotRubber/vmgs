import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { createFactory } from 'hono/factory';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { matchedRoutes } from 'hono/route';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import type { QueryClient } from '../db.ts';
import { LOOPBACK_PEERS } from '../schemas.ts';
import { authenticate } from './accounts.ts';
import type { Scope, ServiceAccount } from './accounts.ts';
import { directoryLookups } from './directory.ts';
import { grantLookups, memberships, policyTargets, relations, sdpRequests, snapshotUsers } from './queries.ts';
import {
  directoryLookupsBodySchema,
  formatValibotPath,
  grantLookupsBodySchema,
  membershipsBodySchema,
  policyTargetsBodySchema,
  relationsBodySchema,
  sdpRequestsBodySchema,
  snapshotUsersBodySchema,
} from './schemas.ts';
import type { SnapshotRevision } from './schemas.ts';
import { ArgumentError, normalizeGrantLookups } from './validation.ts';
import type { Normalization } from './validation.ts';

export type IntegrationOptions = Normalization & {
  pool?: Pool;
  accounts: ServiceAccount[];
  allowRemote?: boolean;
  profile?: { domain: string; url: URL };
};

type Env = {
  Bindings: { peer?: string };
  Variables: {
    trace: string;
    account: ServiceAccount;
    resultCount?: number;
  };
};
type Ctx = Context<Env>;
type DatasetRow = { id: string; revision: string; finished_at: Date; status: string; diagnostics: Record<string, unknown> };

const factory = createFactory<Env>();
const { defineHandler, defineMiddleware } = factory;

const REQUIRED_RELATIONS = [
  'snapshots', 'vms', 'users', 'rdp_principals', 'rdp_group_users', 'v_vm_user',
  'policies', 'policy_targets', 'v_policy_status', 'user_policies',
  'snapshot_user_sdp', 'explorer_user', 'v_sdp_request',
] as const;

class ApiError extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: string;
  readonly retryable: boolean;
  constructor(status: ContentfulStatusCode, code: string, message: string, retryable = false) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

function fail(c: Ctx, status: ContentfulStatusCode, code: string, message: string, retryable = false, field: string | null = null) {
  return c.json({ trace_id: c.get('trace'), error: { code, message, retryable, field } }, status);
}

function send(c: Ctx, payload: object) {
  const body = JSON.stringify({ trace_id: c.get('trace'), ...payload });
  const data = payload as { rows?: unknown[]; datasets?: unknown[]; results?: { rows?: unknown[] }[] };
  c.set('resultCount', data.rows?.length ?? data.datasets?.length ?? data.results?.reduce((sum, item) => sum + (item.rows?.length ?? 1), 0));
  if (Buffer.byteLength(body) > 16 * 1024 * 1024) throw new ApiError(422, 'RESULT_LIMIT_EXCEEDED', '請縮小查詢範圍');
  return c.body(body, 200, { 'Content-Type': 'application/json; charset=utf-8' });
}

type StandardSchemaIssueLike = {
  readonly message?: unknown;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>;
};

function firstStandardIssue(cause: unknown): StandardSchemaIssueLike | undefined {
  if (!cause || typeof cause !== 'object' || !('issues' in cause)) return undefined;
  const slots = cause.issues;
  if (!Array.isArray(slots)) return undefined;
  for (const slot of slots) {
    if (slot && typeof slot === 'object' && 'issues' in slot && Array.isArray(slot.issues) && slot.issues.length > 0) {
      const first: unknown = slot.issues[0];
      if (first && typeof first === 'object') return first as StandardSchemaIssueLike;
    }
  }
  return undefined;
}

function errorResponse(c: Ctx, error: Error) {
  if (error instanceof ArgumentError) return fail(c, 400, 'INVALID_ARGUMENT', error.message, false, error.field);
  if (error instanceof HTTPException && error.status === 400) {
    const issue = firstStandardIssue(error.cause);
    if (issue) {
      const message = typeof issue.message === 'string' && issue.message ? issue.message : '無效的參數';
      return fail(c, 400, 'INVALID_ARGUMENT', message, false, formatValibotPath(issue.path));
    }
    return fail(c, 400, 'INVALID_ARGUMENT', '無效的參數', false, 'body');
  }
  if (error instanceof ApiError) return fail(c, error.status, error.code, error.message, error.retryable);
  const code = 'code' in error ? error.code : undefined;
  if (code === '57014') return fail(c, 504, 'QUERY_TIMEOUT', '查詢逾時', true);
  if (code === '42P01' || code === '42703') return fail(c, 409, 'SCHEMA_UPGRADE_REQUIRED', '資料庫需升級');
  if (typeof code === 'string' && (/^08/.test(code) || ['ECONNREFUSED', 'ECONNRESET', '57P01', '53300', '28P01', '42501'].includes(code))) {
    return fail(c, 503, 'DATABASE_UNAVAILABLE', '資料庫暫時無法使用', true);
  }
  return fail(c, 500, 'INTERNAL_ERROR', '服務暫時無法完成請求');
}

function datasetSummary(row: DatasetRow) {
  return { name: 'snapshot-' + row.id, revision: row.revision, imported_at: row.finished_at, status: row.status };
}

function reader(options: IntegrationOptions) {
  if (!options.pool) throw new ApiError(503, 'DATABASE_UNAVAILABLE', '資料庫暫時無法使用', true);
  return options.pool;
}

async function transaction<T>(pool: Pool, work: (db: QueryClient) => Promise<T>) {
  let db: PoolClient;
  try { db = await pool.connect(); }
  catch { throw new ApiError(503, 'DATABASE_UNAVAILABLE', '資料庫暫時無法使用', true); }
  const deadline = Date.now() + 30_000;
  let lastTimeoutUpdate = Date.now();
  const query = db.query.bind(db);
  let destroy = false;
  try {
    await query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    // 開啟交易時設定一次 statement_timeout；僅在經過超過 1 秒後才更新剩餘時間，避免每條 SQL 額外往返。
    await query("SET LOCAL statement_timeout = '30000'");
    const bounded: QueryClient = {
      async query<T extends QueryResultRow>(text: string, values?: unknown[]) {
        const now = Date.now();
        const remaining = deadline - now;
        if (remaining <= 0) throw new ApiError(504, 'QUERY_TIMEOUT', '查詢逾時', true);
        if (now - lastTimeoutUpdate >= 1_000) {
          await query("SELECT set_config('statement_timeout',$1,true)", [String(remaining)]);
          lastTimeoutUpdate = now;
        }
        return db.query<T>(text, values);
      },
    };
    const result = await work(bounded);
    if (Date.now() >= deadline) throw new ApiError(504, 'QUERY_TIMEOUT', '查詢逾時', true);
    await query('COMMIT');
    return result;
  } catch (error) {
    try { await query('ROLLBACK'); } catch { destroy = true; }
    throw error;
  } finally {
    db.release(destroy);
  }
}

const requireScopes = (scopes: Scope[], any = false) =>
  defineMiddleware(async (c, next) => {
    const account = c.get('account');
    if (!(any ? scopes.some(scope => account.scopes.has(scope)) : scopes.every(scope => account.scopes.has(scope)))) {
      throw new ApiError(403, 'FORBIDDEN', '服務帳號未獲授權');
    }
    await next();
  });

const requireDatasetAccess = defineMiddleware(async (c, next) => {
  const name = c.req.param('dataset') ?? '';
  if (!c.get('account').datasets.has(name)) throw new ApiError(403, 'FORBIDDEN', '資料集未獲授權');
  await next();
});

const requireUtf8Json = defineMiddleware(async (c, next) => {
  const type = c.req.header('content-type');
  if (!type || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/i.test(type.trim())) {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', '請使用 UTF-8 JSON');
  }
  await next();
});

const ROUTE_METHODS = new Map<string, string>([
  ['/health', 'GET'],
  ['/datasets', 'GET'],
  ['/directory/lookups', 'POST'],
  ...['grant-lookups', 'relations/search', 'rdp-memberships/search', 'policy-targets/search', 'snapshot-users/lookups', 'sdp-requests/search']
    .map(path => ['/datasets/:dataset/' + path, 'POST'] as const),
]);

export function createIntegrationApp(options: IntegrationOptions) {
  const app = new Hono<Env>();
  const active = new Map<string, number>();

  app.onError((error, c) => errorResponse(c, error));

  app.use('*', defineMiddleware(async (c, next) => {
    const trace = randomUUID();
    c.set('trace', trace);
    c.header('X-Request-Id', trace);
    c.header('Cache-Control', 'no-store');
    const path = new URL(c.req.url).pathname.replace(/^\/api\/v1(?=\/|$)/, '');
    const normalizedRoute = path.replace(/^\/datasets\/[^/]+\//, '/datasets/:dataset/');
    const method = ROUTE_METHODS.get(normalizedRoute);
    const account = authenticate(c.req.header('authorization') ?? null, options.accounts);
    if (!account) {
      c.header('WWW-Authenticate', 'Bearer');
      return fail(c, 401, 'UNAUTHENTICATED', '需要有效的服務權杖');
    }
    if (!options.allowRemote && !LOOPBACK_PEERS.has(c.env?.peer ?? '')) {
      return fail(c, 403, 'FORBIDDEN', '服務帳號入口未開放遠端查詢');
    }
    if (!method) return fail(c, 404, 'ENDPOINT_NOT_FOUND', '找不到端點');
    if (c.req.raw.method !== method) {
      c.header('Allow', method);
      return fail(c, 405, 'METHOD_NOT_ALLOWED', '不支援此方法');
    }
    c.set('account', account);
    const count = active.get(account.id) ?? 0;
    if (count >= 4) {
      c.header('Retry-After', '1');
      return fail(c, 429, 'RATE_LIMITED', '並行請求已達上限', true);
    }
    active.set(account.id, count + 1);
    const start = Date.now();
    try {
      await next();
    } finally {
      const remaining = (active.get(account.id) ?? 1) - 1;
      if (remaining) active.set(account.id, remaining);
      else active.delete(account.id);
      const specific = matchedRoutes(c).find(r => r.path !== '*' && r.path !== '/*' && !r.path.endsWith('/*'))?.path;
      const matched = specific?.replace(/^\/api\/v1(?=\/|$)/, '') || normalizedRoute;
      const datasetName = c.req.param('dataset') ?? '';
      console.info('v1', JSON.stringify({
        trace_id: trace,
        service: account.id,
        endpoint: matched,
        dataset: /^snapshot-[1-9]\d{0,18}$/.test(datasetName) ? datasetName : undefined,
        rows: c.get('resultCount'),
        status: c.res.status,
        duration_ms: Date.now() - start,
      }));
    }
  }));

  const enforceBodyLimit = bodyLimit({
    maxSize: 2 * 1024 * 1024,
    onError: c => fail(c, 413, 'REQUEST_TOO_LARGE', '請求本文超過 2 MiB'),
  });

  const datasetGuards = (scopes: Scope[]) => [
    requireScopes(scopes),
    requireDatasetAccess,
    enforceBodyLimit,
    requireUtf8Json,
  ] as const;

  function runDataset<TInput extends { snapshot_revision: SnapshotRevision }>(
    c: Ctx,
    json: TInput,
    run: (db: QueryClient, snapshot: string, input: TInput, normalization: Normalization) => Promise<object>,
    observed = false,
  ) {
    const expected = json.snapshot_revision;
    const name = c.req.param('dataset') ?? '';
    return transaction(reader(options), async db => {
      const { rows } = await db.query<DatasetRow>(
        `SELECT id,revision,finished_at,status,diagnostics FROM snapshots
         WHERE id=$1 AND status IN ('SUCCESS','PARTIAL')`,
        [name.slice(9)],
      );
      const row = rows[0];
      if (!row) throw new ApiError(404, 'DATASET_NOT_FOUND', '找不到已發布資料集');
      if (row.revision !== expected) throw new ApiError(409, 'SNAPSHOT_CHANGED', '資料集版本已變更');
      const stored = row.diagnostics.normalization;
      const normalization = stored && typeof stored === 'object' && 'domain' in stored && typeof stored.domain === 'string' &&
        'dnsSuffix' in stored && typeof stored.dnsSuffix === 'string' ? { domain: stored.domain, dnsSuffix: stored.dnsSuffix } : options;
      const { rows: clock } = observed ? await db.query<{ observed_at: Date }>('SELECT transaction_timestamp() AS observed_at') : { rows: [] };
      const output = await run(db, row.id, json, normalization);
      return send(c, { dataset: datasetSummary(row), ...(observed ? { observed_at: clock[0].observed_at } : {}), ...output });
    });
  }

  const routes = app
    .get('/health', defineHandler(async c => {
      await transaction(reader(options), async db => {
        // 以單次中繼資料查詢核對 migration 版本、revision 欄位及 13 個資料表／view 的 SELECT 權限。
        const { rows } = await db.query<{
          has_v3: boolean;
          has_revision: boolean;
          missing_count: number;
          denied_count: number;
        }>(`SELECT
          EXISTS (SELECT 1 FROM schema_migrations WHERE version >= 3) AS has_v3,
          EXISTS (
            SELECT 1 FROM pg_attribute a
            JOIN pg_class c ON c.oid = a.attrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'ddp' AND c.relname = 'snapshots' AND a.attname = 'revision' AND NOT a.attisdropped
          ) AS has_revision,
          (SELECT count(*)::int FROM unnest($1::text[]) AS req(name)
            LEFT JOIN (
              SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'ddp'
            ) existing ON existing.relname = req.name
            WHERE existing.relname IS NULL
          ) AS missing_count,
          (SELECT count(*)::int FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'ddp' AND c.relname = ANY($1::text[])
              AND NOT has_table_privilege(current_user, c.oid, 'SELECT')
          ) AS denied_count`, [REQUIRED_RELATIONS]);
        const check = rows[0];
        if (!check?.has_v3 || !check.has_revision || check.missing_count > 0) {
          throw new ApiError(409, 'SCHEMA_UPGRADE_REQUIRED', '資料庫需升級');
        }
        if (check.denied_count > 0) {
          throw new ApiError(503, 'DATABASE_UNAVAILABLE', '資料庫暫時無法使用', true);
        }
      });
      return { trace_id: c.get('trace'), status: 'ok', api_version: 'v1', database: 'ready' };
    }))
    .get('/datasets', requireScopes(['snapshot:read', 'sdp:read'], true), async c => {
      const account = c.get('account');
      const ids = [...account.datasets].map(name => name.slice(9));
      const { rows } = await transaction(reader(options), db => db.query<DatasetRow>(
        `SELECT id,revision,finished_at,status,diagnostics FROM snapshots
         WHERE status IN ('SUCCESS','PARTIAL') AND id=ANY($1::bigint[])
         ORDER BY finished_at DESC, 'snapshot-' || id ASC`,
        [ids],
      ));
      const visible = account.scopes.has('snapshot:read');
      return send(c, {
        datasets: rows.map(row => {
          const d = row.diagnostics;
          return {
            ...datasetSummary(row),
            snapshot_type: visible ? (d.principalSourceRecorded ? 'policy_scan' : 'unknown') : null,
            collection_method: visible && d.principalSourceRecorded ? 'zentera_rpc' : null,
            policy_membership_mode: visible ? 'enforced' : null,
            coverage: visible ? {
              inventory_scope: d.scannedScope ?? null,
              candidate_vm_count: d.candidateVms ?? null,
              failed_vm_count: d.failedVms ?? null,
              incomplete_vm_count: d.incompleteVms ?? null,
              rejected_vm_count: d.rejectedVms ?? null,
            } : null,
          };
        }),
      });
    })
    .post('/directory/lookups', defineHandler({ json: directoryLookupsBodySchema })(
      requireScopes(['directory:read']),
      enforceBodyLimit,
      requireUtf8Json,
      async (c, { json }) => send(c, await directoryLookups(json.lookups, options.profile)),
    ))
    .post('/datasets/:dataset/grant-lookups', defineHandler({ json: grantLookupsBodySchema })(
      ...datasetGuards(['snapshot:read']),
      (c, { json }) => runDataset(c, json, (db, id, input, normalization) =>
        grantLookups(db, id, normalizeGrantLookups(input, normalization)),
      ),
    ))
    .post('/datasets/:dataset/relations/search', defineHandler({ json: relationsBodySchema })(
      ...datasetGuards(['snapshot:read']),
      (c, { json }) => runDataset(c, json, (db, id, input, normalization) =>
        relations(db, id, input, normalization),
      ),
    ))
    .post('/datasets/:dataset/rdp-memberships/search', defineHandler({ json: membershipsBodySchema })(
      ...datasetGuards(['snapshot:read']),
      (c, { json }) => runDataset(c, json, (db, id, input, normalization) =>
        memberships(db, id, input, normalization),
      ),
    ))
    .post('/datasets/:dataset/policy-targets/search', defineHandler({ json: policyTargetsBodySchema })(
      ...datasetGuards(['snapshot:read']),
      (c, { json }) => runDataset(c, json, (db, id, input, normalization) =>
        policyTargets(db, id, input, normalization),
      ),
    ))
    .post('/datasets/:dataset/snapshot-users/lookups', defineHandler({ json: snapshotUsersBodySchema })(
      ...datasetGuards(['snapshot:read', 'people:read']),
      (c, { json }) => runDataset(c, json, (db, id, input, normalization) =>
        snapshotUsers(db, id, input, normalization), true,
      ),
    ))
    .post('/datasets/:dataset/sdp-requests/search', defineHandler({ json: sdpRequestsBodySchema })(
      ...datasetGuards(['sdp:read']),
      (c, { json }) => runDataset(c, json, async (db, id, input, normalization) => {
        const output = await sdpRequests(db, id, input, normalization);
        if (output.total > 2000) throw new ApiError(422, 'RESULT_LIMIT_EXCEEDED', '申請結果超過 2000 筆');
        return output;
      }, true),
    ));

  routes.all('*', c => fail(c, 404, 'ENDPOINT_NOT_FOUND', '找不到端點'));
  return routes;
}

export type IntegrationAppType = ReturnType<typeof createIntegrationApp>;
