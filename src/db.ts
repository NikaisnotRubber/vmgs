import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { compileSql } from './sql.ts';
import type { SqlFragment } from './sql.ts';

export type QueryClient = {
  query<T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<T>>;
};

export function querySql<T extends QueryResultRow = Record<string, unknown>>(db: QueryClient, statement: SqlFragment) {
  const { text, values } = compileSql(statement);
  return db.query<T>(text, values);
}

function basePoolConfig(env: NodeJS.ProcessEnv) {
  return {
    host: env.DB_HOST ?? '127.0.0.1',
    port: Number(env.DB_PORT ?? 5432),
    database: env.POSTGRES_DB ?? 'ddp_explorer',
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  };
}

export function database(env: NodeJS.ProcessEnv = process.env, readOnly = false) {
  return new Pool({
    ...basePoolConfig(env),
    user: readOnly ? 'ddp_sql_reader' : env.POSTGRES_USER ?? 'ddp_app',
    password: readOnly ? env.DDP_SQL_PASSWORD : env.POSTGRES_PASSWORD,
    options: '-c search_path=ddp,pg_catalog -c idle_in_transaction_session_timeout=30000 -c statement_timeout=' + (readOnly ? '3000' : '30000'),
    max: readOnly ? 2 : 10,
  });
}

export function integrationDatabase(env: NodeJS.ProcessEnv = process.env) {
  return new Pool({
    ...basePoolConfig(env),
    user: 'ddp_integration_reader',
    password: env.DDP_INTEGRATION_DB_PASSWORD,
    options: '-c search_path=ddp,pg_catalog -c idle_in_transaction_session_timeout=30000 -c statement_timeout=30000 -c default_transaction_read_only=on',
    max: 10,
  });
}

export interface TransactionOptions {
  readonly readOnly?: boolean;
  readonly repeatableRead?: boolean;
  readonly advisoryXactLock?: readonly [number, number];
}

/** 共用交易包裝器：確保 ROLLBACK 失敗不覆蓋原始錯誤，且受損連線會以 release(true) 銷毀。 */
export async function withTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
  options?: TransactionOptions,
): Promise<T> {
  const client = await pool.connect();
  let destroy = false;
  try {
    return await withClientTransaction(client, work, options, () => { destroy = true; });
  } finally {
    client.release(destroy);
  }
}

/** 在既有連線上執行一次交易。連線與會話鎖的生命週期由呼叫端管理。 */
export async function withClientTransaction<T>(
  client: PoolClient,
  work: (client: PoolClient) => Promise<T>,
  options?: TransactionOptions,
  onRollbackFailure?: () => void,
): Promise<T> {
  try {
    const begin = options?.repeatableRead
      ? (options.readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN ISOLATION LEVEL REPEATABLE READ')
      : (options?.readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
    await client.query(begin);
    if (options?.advisoryXactLock) {
      await client.query('SELECT pg_advisory_xact_lock($1, $2)', [options.advisoryXactLock[0], options.advisoryXactLock[1]]);
    }
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { onRollbackFailure?.(); }
    throw error;
  }
}

/** 共用非阻塞會話級 advisory lock 包裝器：釋放鎖失敗時銷毀連線，防止鎖殘留於連線池。 */
export async function withAdvisoryLock<T>(
  pool: Pool,
  lockKey: readonly [number, number],
  work: (client: PoolClient) => Promise<T>,
  onBusy: () => T,
): Promise<T> {
  const client = await pool.connect();
  let acquired = false;
  let destroy = false;
  try {
    const lock = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1, $2) AS locked',
      [lockKey[0], lockKey[1]],
    );
    acquired = Boolean(lock.rows[0]?.locked);
    if (!acquired) return onBusy();
    return await work(client);
  } catch (error) {
    destroy = true;
    throw error;
  } finally {
    if (acquired && !destroy) {
      await client.query('SELECT pg_advisory_unlock($1, $2)', [lockKey[0], lockKey[1]]).catch(() => {
        destroy = true;
      });
    }
    client.release(destroy);
  }
}

export const ADVISORY_LOCKS = {
  MIGRATE: [154213, 1],
  SNAPSHOT: [154213, 2],
  SDP_EDIT: [154213, 3],
  LOA_REINSTATE: [154213, 4],
  LOA_DEACTIVATE: [154213, 5],
} as const;

export const LIVE_SNAPSHOT_ID_SQL =
  "SELECT id FROM snapshots WHERE status IN ('SUCCESS', 'PARTIAL') ORDER BY is_live DESC, id DESC LIMIT 1";

/** 未物化快照的 Policy ∩ VM ∩ Windows RDP 交集來源片段（$1 為 snapshot_id）。 */
export const UNMATERIALIZED_GRANTS_FROM_SQL = `FROM policy_targets t
JOIN user_policies up ON (up.snapshot_id, up.policy_id) = (t.snapshot_id, t.policy_id)
WHERE t.snapshot_id=$1 AND t.vm_id IS NOT NULL
  AND (
    EXISTS (SELECT 1 FROM rdp_principals rp WHERE rp.snapshot_id=$1 AND rp.vm_id=t.vm_id AND rp.user_key=up.user_key)
    OR EXISTS (SELECT 1 FROM rdp_group_users g WHERE g.snapshot_id=$1 AND g.vm_id=t.vm_id AND g.user_key=up.user_key)
  )`;

export async function isGrantsMaterialized(db: QueryClient, snapshotId: string): Promise<boolean> {
  const res = await db.query<{ grants_materialized: boolean }>(
    'SELECT grants_materialized FROM snapshots WHERE id=$1',
    [snapshotId],
  );
  return Boolean(res.rows[0]?.grants_materialized);
}

export function toIsoString(value: Date | string | null): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : value;
}

const MIGRATIONS = [
  { version: 1, file: '../db/001_initial.sql' },
  { version: 2, file: '../db/002_explorer_users_sdp.sql' },
  { version: 3, file: '../db/003_integration_revision.sql' },
  { version: 4, file: '../db/004_performance_indexes.sql' },
  { version: 5, file: '../db/005_ad_group_sync.sql' },
  { version: 6, file: '../db/006_loa_dates.sql' },
  { version: 7, file: '../db/007_vm_roles_and_admins.sql' },
  { version: 8, file: '../db/008_access_roles.sql' },
  { version: 9, file: '../db/009_admin_scan_coverage.sql' },
  { version: 10, file: '../db/010_vm_job_limits.sql' },
  { version: 11, file: '../db/011_performance_and_stats.sql' },
  { version: 12, file: '../db/012_snapshot_grants_read_model.sql' },
  { version: 13, file: '../db/013_single_snapshot_incremental_sync.sql' },
] as const;

const INTEGRATION_READER_RELATIONS = `schema_migrations, snapshots, vms, users, rdp_principals, rdp_group_users,
  vm_admin_principals, vm_admin_group_users, v_vm_admin, vm_role_assignments,
  policies, policy_targets, user_policies, v_vm_user, v_policy_status,
  snapshot_grants, snapshot_summary, sync_runs, sync_changes, snapshot_user_sdp, explorer_user, v_sdp_request`;

const SQL_READER_RELATIONS = `snapshots, vms, users, rdp_principals, rdp_group_users,
  vm_admin_principals, vm_admin_group_users, v_vm_admin, vm_role_assignments,
  policies, policy_targets, user_policies, v_vm_user, v_policy_status,
  snapshot_grants, snapshot_summary, sync_runs, sync_changes, v_access_grant`;

async function provisionReadOnlyRole(
  client: PoolClient,
  role: 'ddp_integration_reader' | 'ddp_sql_reader',
  password: string,
  relations: string,
) {
  await client.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
      CREATE ROLE ${role} NOLOGIN;
    END IF;
  END $$`);
  const ddl = await client.query<{ sql: string }>(`SELECT format('ALTER ROLE ${role} LOGIN PASSWORD %L', $1::text) AS sql`, [password]);
  await client.query(ddl.rows[0].sql);
  await client.query(`GRANT USAGE ON SCHEMA ddp TO ${role}`);
  await client.query(`GRANT SELECT ON ${relations} TO ${role}`);
}

export async function migrate(pool: Pool, sqlPassword?: string, integrationPassword?: string, normalization?: { domain: string; dnsSuffix: string }) {
  await withTransaction(pool, async client => {
    await client.query('CREATE SCHEMA IF NOT EXISTS ddp');
    await client.query('CREATE TABLE IF NOT EXISTS ddp.schema_migrations (version INTEGER PRIMARY KEY)');
    const applied = new Set(
      (await client.query<{ version: number }>('SELECT version FROM ddp.schema_migrations')).rows.map(r => r.version),
    );
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      await client.query(await readFile(new URL(migration.file, import.meta.url), 'utf8'));
      if (migration.version === 3 && normalization) {
        await client.query(`UPDATE snapshots SET diagnostics=diagnostics || jsonb_build_object('normalization',$1::jsonb)`, [JSON.stringify(normalization)]);
      }
      await client.query('INSERT INTO ddp.schema_migrations (version) VALUES ($1)', [migration.version]);
    }
    if (integrationPassword) {
      await provisionReadOnlyRole(client, 'ddp_integration_reader', integrationPassword, INTEGRATION_READER_RELATIONS);
    }
    if (sqlPassword) {
      await provisionReadOnlyRole(client, 'ddp_sql_reader', sqlPassword, SQL_READER_RELATIONS);
    }
  }, { advisoryXactLock: ADVISORY_LOCKS.MIGRATE });
}
