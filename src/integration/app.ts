import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { defineHandler, defineMiddleware } from 'hono/handler';
import { bodyLimit } from 'hono/body-limit';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import { authenticate } from './accounts.ts';
import type { Scope, ServiceAccount } from './accounts.ts';
import { directoryInput, directoryLookups } from './directory.ts';
import { grantLookups, memberships, policyTargets, relations, sdpRequests, snapshotUsers } from './queries.ts';
import { ArgumentError, grantInput, revision } from './validation.ts';
import type { Normalization } from './validation.ts';

export type IntegrationOptions = Normalization & {
  pool?: Pool;
  accounts: ServiceAccount[];
  allowRemote?: boolean;
  profile?: { domain: string; url: URL };
};

type Env = { Bindings: { peer?: string }; Variables: { trace: string; account: ServiceAccount; resultCount?: number } };
type Ctx = Context<Env>;
type QueryClient = { query<T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<T>> };
type DatasetRow = { id: string; revision: string; finished_at: Date; status: string; diagnostics: Record<string, unknown> };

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
  if (Buffer.byteLength(body) > 16 * 1024 * 1024) throw new ApiError(422,'RESULT_LIMIT_EXCEEDED','請縮小查詢範圍');
  return c.body(body, 200, { 'Content-Type': 'application/json; charset=utf-8' });
}

function errorResponse(c: Ctx, error: Error) {
  if (error instanceof ArgumentError) return fail(c,400,'INVALID_ARGUMENT',error.message,false,error.field);
  if (error instanceof ApiError) return fail(c,error.status,error.code,error.message,error.retryable);
  const code = 'code' in error ? error.code : undefined;
  if (code === '57014') return fail(c,504,'QUERY_TIMEOUT','查詢逾時',true);
  if (code === '42P01' || code === '42703') return fail(c,409,'SCHEMA_UPGRADE_REQUIRED','資料庫需升級');
  if (typeof code === 'string' && (/^08/.test(code) || ['ECONNREFUSED','ECONNRESET','57P01','53300','28P01','42501'].includes(code))) {
    return fail(c,503,'DATABASE_UNAVAILABLE','資料庫暫時無法使用',true);
  }
  return fail(c,500,'INTERNAL_ERROR','服務暫時無法完成請求');
}

function requireScopes(c: Ctx, scopes: Scope[], any = false) {
  const account = c.get('account');
  if (!(any ? scopes.some(scope => account.scopes.has(scope)) : scopes.every(scope => account.scopes.has(scope)))) {
    throw new ApiError(403,'FORBIDDEN','服務帳號未獲授權');
  }
}

function dataset(row: DatasetRow) {
  return { name: 'snapshot-' + row.id, revision: row.revision, imported_at: row.finished_at, status: row.status };
}

function reader(options: IntegrationOptions) {
  if (!options.pool) throw new ApiError(503,'DATABASE_UNAVAILABLE','資料庫暫時無法使用',true);
  return options.pool;
}

async function transaction<T>(pool: Pool, work: (db: QueryClient) => Promise<T>) {
  let db: PoolClient;
  try { db = await pool.connect(); }
  catch { throw new ApiError(503,'DATABASE_UNAVAILABLE','資料庫暫時無法使用',true); }
  const deadline = Date.now() + 30_000;
  // 每次 SQL 使用剩餘時間，批次總耗時受同一 deadline 限制。
  const query = db.query.bind(db);
  let destroy = false;
  try {
    await query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const bounded: QueryClient = { async query<T extends QueryResultRow>(text: string, values?: unknown[]) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new ApiError(504,'QUERY_TIMEOUT','查詢逾時',true);
      await query("SELECT set_config('statement_timeout',$1,true)", [String(remaining)]);
      return db.query<T>(text, values);
    } };
    const result = await work(bounded);
    if (Date.now() >= deadline) throw new ApiError(504,'QUERY_TIMEOUT','查詢逾時',true);
    await query('COMMIT');
    return result;
  } catch (error) {
    try { await query('ROLLBACK'); } catch { destroy = true; }
    throw error;
  } finally {
    db.release(destroy);
  }
}

async function body(c: Ctx): Promise<Record<string, unknown>> {
  const type = c.req.header('content-type');
  if (!type || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/i.test(type.trim())) {
    throw new ApiError(415,'UNSUPPORTED_MEDIA_TYPE','請使用 UTF-8 JSON');
  }
  try {
    const value: unknown = await c.req.json();
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* JSON 格式錯誤使用統一回應。 */ }
  throw new ArgumentError('body');
}

export function createIntegrationApp(options: IntegrationOptions) {
  const app = new Hono<Env>();
  const active = new Map<string, number>();
  const paths = new Map<string, string>([
    ['/health','GET'], ['/datasets','GET'], ['/directory/lookups','POST'],
    ...['grant-lookups','relations/search','rdp-memberships/search','policy-targets/search','snapshot-users/lookups','sdp-requests/search']
      .map(path => ['/datasets/:dataset/' + path,'POST'] as const),
  ]);
  app.onError((error,c) => errorResponse(c,error));
  app.use('*', defineMiddleware<Env>(async (c,next) => {
    const trace = randomUUID();
    c.set('trace',trace);
    c.header('X-Request-Id',trace);
    c.header('Cache-Control','no-store');
    const path = new URL(c.req.url).pathname.replace(/^\/api\/v1(?=\/|$)/,'');
    const route = path.replace(/^\/datasets\/[^/]+\//,'/datasets/:dataset/');
    const method = paths.get(route);
    const account = authenticate(c.req.header('authorization') ?? null, options.accounts);
    if (!account) {
      c.header('WWW-Authenticate','Bearer');
      return fail(c,401,'UNAUTHENTICATED','需要有效的服務權杖');
    }
    if (!options.allowRemote && !['127.0.0.1','::1','::ffff:127.0.0.1'].includes(c.env?.peer ?? '')) {
      return fail(c,403,'FORBIDDEN','服務帳號入口未開放遠端查詢');
    }
    if (!method) return fail(c,404,'ENDPOINT_NOT_FOUND','找不到端點');
    if (c.req.raw.method !== method) {
      c.header('Allow',method);
      return fail(c,405,'METHOD_NOT_ALLOWED','不支援此方法');
    }
    c.set('account',account);
    const count = active.get(account.id) ?? 0;
    if (count >= 4) {
      c.header('Retry-After','1');
      return fail(c,429,'RATE_LIMITED','並行請求已達上限',true);
    }
    active.set(account.id,count + 1);
    const start = Date.now();
    try { await next(); }
    finally {
      const remaining = (active.get(account.id) ?? 1) - 1;
      if (remaining) active.set(account.id,remaining);
      else active.delete(account.id);
      const datasetName = route.includes(':dataset') ? path.split('/')[2] : '';
      console.info('v1', JSON.stringify({ trace_id: trace, service: account.id, endpoint: route, dataset: /^snapshot-[1-9]\d{0,18}$/.test(datasetName) ? datasetName : undefined, rows: c.get('resultCount'), status: c.res.status, duration_ms: Date.now() - start }));
    }
  }));
  // 先核對 scope 與可見資料集，再讀取本文或查詢資料庫。
  app.use('*', defineMiddleware<Env>(async (c,next) => {
    const path = new URL(c.req.url).pathname;
    if (path.endsWith('/directory/lookups')) requireScopes(c,['directory:read']);
    else if (path.endsWith('/datasets')) requireScopes(c,['snapshot:read','sdp:read'],true);
    else if (path.includes('/datasets/')) {
      requireScopes(c,path.endsWith('/sdp-requests/search') ? ['sdp:read'] :
        path.endsWith('/snapshot-users/lookups') ? ['snapshot:read','people:read'] : ['snapshot:read']);
      const name = path.match(/\/datasets\/([^/]+)\//)?.[1] ?? '';
      if (!c.get('account').datasets.has(name)) throw new ApiError(403,'FORBIDDEN','資料集未獲授權');
    }
    await next();
  }));
  app.use('*', bodyLimit({ maxSize: 2 * 1024 * 1024, onError: c => fail(c,413,'REQUEST_TOO_LARGE','請求本文超過 2 MiB') }));

  app.get('/health', defineHandler<Env>(async c => {
    await transaction(reader(options), async db => {
      const { rows } = await db.query('SELECT version FROM schema_migrations WHERE version=3');
      if (!rows.length) throw new ApiError(409,'SCHEMA_UPGRADE_REQUIRED','資料庫需升級');
      await db.query(`SELECT s.revision FROM snapshots s LIMIT 1`);
      for (const table of ['vms','users','rdp_principals','v_vm_user','policies','policy_targets','v_policy_status','user_policies','snapshot_user_sdp','explorer_user','v_sdp_request']) {
        await db.query('SELECT 1 FROM ' + table + ' LIMIT 0');
      }
    });
    return { trace_id: c.get('trace'), status: 'ok', api_version: 'v1', database: 'ready' };
  }));
  app.get('/datasets', async c => {
    const account = c.get('account');
    const ids = [...account.datasets].map(name => name.slice(9));
    const { rows } = await transaction(reader(options), db => db.query<DatasetRow>(`SELECT id,revision,finished_at,status,diagnostics FROM snapshots
      WHERE status IN ('SUCCESS','PARTIAL') AND id=ANY($1::bigint[]) ORDER BY finished_at DESC, 'snapshot-' || id ASC`,[ids]));
    const visible = account.scopes.has('snapshot:read');
    return send(c,{ datasets: rows.map(row => {
      const d = row.diagnostics;
      return { ...dataset(row), snapshot_type: visible ? (d.principalSourceRecorded ? 'policy_scan' : 'unknown') : null,
        collection_method: visible && d.principalSourceRecorded ? 'zentera_rpc' : null, policy_membership_mode: visible ? 'enforced' : null,
        coverage: visible ? { inventory_scope: d.scannedScope ?? null, candidate_vm_count: d.candidateVms ?? null,
          failed_vm_count: d.failedVms ?? null, incomplete_vm_count: d.incompleteVms ?? null, rejected_vm_count: d.rejectedVms ?? null } : null };
    }) });
  });
  app.post('/directory/lookups', async c => send(c,await directoryLookups(directoryInput(await body(c)),options.profile)));

  const query = (run: (db: QueryClient, snapshot: string, input: Record<string, unknown>, normalization: Normalization) => Promise<object>, observed = false) =>
    async (c: Ctx) => {
      const input = await body(c);
      const expected = revision(input.snapshot_revision);
      const name = c.req.param('dataset')!;
      return transaction(reader(options),async db => {
        const { rows } = await db.query<DatasetRow>(`SELECT id,revision,finished_at,status,diagnostics FROM snapshots
          WHERE id=$1 AND status IN ('SUCCESS','PARTIAL')`,[name.slice(9)]);
        const row = rows[0];
        if (!row) throw new ApiError(404,'DATASET_NOT_FOUND','找不到已發布資料集');
        if (row.revision !== expected) throw new ApiError(409,'SNAPSHOT_CHANGED','資料集版本已變更');
        const stored = row.diagnostics.normalization;
        const normalization = stored && typeof stored === 'object' && 'domain' in stored && typeof stored.domain === 'string' &&
          'dnsSuffix' in stored && typeof stored.dnsSuffix === 'string' ? { domain: stored.domain, dnsSuffix: stored.dnsSuffix } : options;
        const { rows: clock } = observed ? await db.query<{ observed_at: Date }>('SELECT transaction_timestamp() AS observed_at') : { rows: [] };
        const output = await run(db,row.id,input,normalization);
        return send(c,{ dataset: dataset(row), ...(observed ? { observed_at: clock[0].observed_at } : {}), ...output });
      });
    };
  app.post('/datasets/:dataset/grant-lookups',query((db,id,input,normalization) => grantLookups(db,id,grantInput(input,normalization))));
  app.post('/datasets/:dataset/relations/search',query((db,id,input,normalization) => relations(db,id,input,normalization)));
  app.post('/datasets/:dataset/rdp-memberships/search',query((db,id,input,normalization) => memberships(db,id,input,normalization)));
  app.post('/datasets/:dataset/policy-targets/search',query((db,id,input,normalization) => policyTargets(db,id,input,normalization)));
  app.post('/datasets/:dataset/snapshot-users/lookups',query((db,id,input,normalization) => snapshotUsers(db,id,input,normalization),true));
  app.post('/datasets/:dataset/sdp-requests/search',query(async (db,id,input,normalization) => {
    const output = await sdpRequests(db,id,input,normalization);
    if (output.total > 2000) throw new ApiError(422,'RESULT_LIMIT_EXCEEDED','申請結果超過 2000 筆');
    return output;
  },true));
  app.all('*',c => fail(c,404,'ENDPOINT_NOT_FOUND','找不到端點'));
  return app;
}
