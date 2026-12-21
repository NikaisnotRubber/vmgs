import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';

export function database(env: NodeJS.ProcessEnv = process.env, readOnly = false) {
  return new Pool({
    host: env.DB_HOST ?? '127.0.0.1',
    port: Number(env.DB_PORT ?? 5432),
    database: env.POSTGRES_DB ?? 'ddp_explorer',
    user: readOnly ? 'ddp_sql_reader' : env.POSTGRES_USER ?? 'ddp_app',
    password: readOnly ? env.DDP_SQL_PASSWORD : env.POSTGRES_PASSWORD,
    options: '-c search_path=ddp,pg_catalog -c statement_timeout=' + (readOnly ? '3000' : '30000'),
    max: readOnly ? 2 : 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

export function integrationDatabase(env: NodeJS.ProcessEnv = process.env) {
  return new Pool({
    host: env.DB_HOST ?? '127.0.0.1', port: Number(env.DB_PORT ?? 5432),
    database: env.POSTGRES_DB ?? 'ddp_explorer', user: 'ddp_integration_reader',
    password: env.DDP_INTEGRATION_DB_PASSWORD,
    options: '-c search_path=ddp,pg_catalog -c statement_timeout=30000 -c default_transaction_read_only=on',
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}

export async function migrate(pool: Pool, sqlPassword?: string, integrationPassword?: string, normalization?: { domain: string; dnsSuffix: string }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(154213, 1)');
    await client.query('CREATE SCHEMA IF NOT EXISTS ddp');
    await client.query('CREATE TABLE IF NOT EXISTS ddp.schema_migrations (version INTEGER PRIMARY KEY)');
    if (!(await client.query('SELECT 1 FROM ddp.schema_migrations WHERE version = 1')).rowCount) {
      await client.query(await readFile(new URL('../db/001_initial.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO ddp.schema_migrations (version) VALUES (1)');
    }
    if (!(await client.query('SELECT 1 FROM ddp.schema_migrations WHERE version = 2')).rowCount) {
      await client.query(await readFile(new URL('../db/002_explorer_users_sdp.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO ddp.schema_migrations (version) VALUES (2)');
    }
    if (!(await client.query('SELECT 1 FROM ddp.schema_migrations WHERE version = 3')).rowCount) {
      await client.query(await readFile(new URL('../db/003_integration_revision.sql', import.meta.url), 'utf8'));
      if (normalization) {
        await client.query(`UPDATE snapshots SET diagnostics=diagnostics || jsonb_build_object('normalization',$1::jsonb)`, [JSON.stringify(normalization)]);
      }
      await client.query('INSERT INTO ddp.schema_migrations (version) VALUES (3)');
    }
    if (!(await client.query('SELECT 1 FROM ddp.schema_migrations WHERE version = 4')).rowCount) {
      await client.query(await readFile(new URL('../db/004_performance_indexes.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO ddp.schema_migrations (version) VALUES (4)');
    }
    if (!(await client.query('SELECT 1 FROM ddp.schema_migrations WHERE version = 5')).rowCount) {
      await client.query(await readFile(new URL('../db/005_ad_group_sync.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO ddp.schema_migrations (version) VALUES (5)');
    }
    if (!(await client.query('SELECT 1 FROM ddp.schema_migrations WHERE version = 6')).rowCount) {
      await client.query(await readFile(new URL('../db/006_loa_dates.sql', import.meta.url), 'utf8'));
      await client.query('INSERT INTO ddp.schema_migrations (version) VALUES (6)');
    }
    if (integrationPassword) {
      await client.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ddp_integration_reader') THEN
          CREATE ROLE ddp_integration_reader NOLOGIN;
        END IF;
      END $$`);
      const ddl = await client.query<{ sql: string }>(`SELECT format('ALTER ROLE ddp_integration_reader LOGIN PASSWORD %L', $1::text) AS sql`, [integrationPassword]);
      await client.query(ddl.rows[0].sql);
      await client.query('GRANT USAGE ON SCHEMA ddp TO ddp_integration_reader');
      await client.query(`GRANT SELECT ON schema_migrations, snapshots, vms, users, rdp_principals, rdp_group_users,
        policies, policy_targets, user_policies, v_vm_user, v_policy_status, snapshot_user_sdp, explorer_user, v_sdp_request
        TO ddp_integration_reader`);
    }
    if (sqlPassword) {
      await client.query(`DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ddp_sql_reader') THEN
            CREATE ROLE ddp_sql_reader NOLOGIN;
          END IF;
        END $$`);
      const ddl = await client.query<{ sql: string }>(`SELECT format('ALTER ROLE ddp_sql_reader LOGIN PASSWORD %L', $1::text) AS sql`, [sqlPassword]);
      await client.query(ddl.rows[0].sql);
      await client.query('GRANT USAGE ON SCHEMA ddp TO ddp_sql_reader');
      await client.query(`GRANT SELECT ON snapshots, vms, users, rdp_principals, rdp_group_users,
        policies, policy_targets, user_policies, v_vm_user, v_policy_status, v_access_grant TO ddp_sql_reader`);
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
