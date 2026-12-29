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
    options: '-c search_path=ddp,pg_catalog -c statement_timeout=' + (readOnly ? '3000' : '30000'),
    max: readOnly ? 2 : 10,
  });
}

export function integrationDatabase(env: NodeJS.ProcessEnv = process.env) {
  return new Pool({
    ...basePoolConfig(env),
    user: 'ddp_integration_reader',
    password: env.DDP_INTEGRATION_DB_PASSWORD,
    options: '-c search_path=ddp,pg_catalog -c statement_timeout=30000 -c default_transaction_read_only=on',
    max: 10,
  });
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
] as const;

const INTEGRATION_READER_RELATIONS = `schema_migrations, snapshots, vms, users, rdp_principals, rdp_group_users,
  vm_admin_principals, vm_admin_group_users, v_vm_admin, vm_role_assignments,
  policies, policy_targets, user_policies, v_vm_user, v_policy_status, snapshot_user_sdp, explorer_user, v_sdp_request`;

const SQL_READER_RELATIONS = `snapshots, vms, users, rdp_principals, rdp_group_users,
  vm_admin_principals, vm_admin_group_users, v_vm_admin, vm_role_assignments,
  policies, policy_targets, user_policies, v_vm_user, v_policy_status, v_access_grant`;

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
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(154213, 1)');
    await client.query('CREATE SCHEMA IF NOT EXISTS ddp');
    await client.query('CREATE TABLE IF NOT EXISTS ddp.schema_migrations (version INTEGER PRIMARY KEY)');
    for (const migration of MIGRATIONS) {
      if ((await client.query('SELECT 1 FROM ddp.schema_migrations WHERE version = $1', [migration.version])).rowCount) continue;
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
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function insertUsers(client: PoolClient, snapshot: string, accounts: { accountKey: string; username: string }[]) {
  if (!accounts.length) return;
  await client.query(`INSERT INTO users (snapshot_id, account_key, username)
    SELECT $1, "accountKey", username FROM jsonb_to_recordset($2) AS u("accountKey" text, username text)
    ON CONFLICT DO NOTHING`, [snapshot, JSON.stringify(accounts)]);
}
