import type { PoolClient } from 'pg';
import type {
  EdgeChangeCounts,
  EntityChangeCounts,
  SyncChangeRecord,
  SyncChangesResponse,
  SyncChangeSummary,
  SyncChangeType,
  SyncEntityType,
  SyncRunRow,
} from './api-contract.ts';
import type { QueryClient } from './db.ts';
import { querySql } from './db.ts';
import { sql } from './sql.ts';
import type { SqlFragment } from './sql.ts';

const MAX_DETAILS_PER_ENTITY = 2000;

const STAGING_TABLE_NAMES = [
  '_stg_vms',
  '_stg_users',
  '_stg_rdp_principals',
  '_stg_rdp_group_users',
  '_stg_vm_admin_principals',
  '_stg_vm_admin_group_users',
  '_stg_policies',
  '_stg_policy_targets',
  '_stg_user_policies',
] as const;

export async function dropStagingTables(db: PoolClient) {
  await db.query(`DROP TABLE IF EXISTS ${STAGING_TABLE_NAMES.join(', ')}, _stg_prev_grants`);
}

/** 建立連線私有的 TEMP staging 資料表（零 WAL、零鎖定正式表、異常斷線自動回收）。 */
export async function prepareStagingTables(db: PoolClient) {
  await dropStagingTables(db);
  await db.query(`
    CREATE TEMP TABLE _stg_vms (
      vm_id TEXT PRIMARY KEY,
      hostname TEXT NOT NULL,
      host_key VARCHAR(63) NOT NULL,
      scan_status VARCHAR(16) NOT NULL,
      issues JSONB NOT NULL DEFAULT '[]'::jsonb,
      admin_scan_complete BOOLEAN NOT NULL DEFAULT false
    ) ON COMMIT PRESERVE ROWS;

    CREATE TEMP TABLE _stg_users (
      account_key TEXT PRIMARY KEY,
      username TEXT NOT NULL
    ) ON COMMIT PRESERVE ROWS;

    CREATE TEMP TABLE _stg_rdp_principals (
      vm_id TEXT NOT NULL,
      sid TEXT NOT NULL,
      principal_name TEXT NOT NULL,
      principal_kind VARCHAR(5) NOT NULL,
      user_key TEXT,
      principal_source TEXT,
      PRIMARY KEY (vm_id, sid)
    ) ON COMMIT PRESERVE ROWS;

    CREATE TEMP TABLE _stg_rdp_group_users (
      vm_id TEXT NOT NULL,
      group_sid TEXT NOT NULL,
      user_key TEXT NOT NULL,
      PRIMARY KEY (vm_id, group_sid, user_key)
    ) ON COMMIT PRESERVE ROWS;

    CREATE TEMP TABLE _stg_vm_admin_principals (
      vm_id TEXT NOT NULL,
      sid TEXT NOT NULL,
      principal_name TEXT NOT NULL,
      principal_kind VARCHAR(5) NOT NULL,
      user_key TEXT,
      principal_source TEXT,
      PRIMARY KEY (vm_id, sid)
    ) ON COMMIT PRESERVE ROWS;

    CREATE TEMP TABLE _stg_vm_admin_group_users (
      vm_id TEXT NOT NULL,
      group_sid TEXT NOT NULL,
      user_key TEXT NOT NULL,
      PRIMARY KEY (vm_id, group_sid, user_key)
    ) ON COMMIT PRESERVE ROWS;

    CREATE TEMP TABLE _stg_policies (
      policy_id TEXT PRIMARY KEY,
      policy_name TEXT NOT NULL,
      role_id TEXT NOT NULL,
      role_name TEXT NOT NULL,
      policy_status TEXT NOT NULL
    ) ON COMMIT PRESERVE ROWS;

    CREATE TEMP TABLE _stg_policy_targets (
      policy_id TEXT NOT NULL,
      vm_id TEXT,
      target_end_server_id TEXT,
      target_server_raw TEXT NOT NULL,
      target_server_key TEXT,
      target_match_status VARCHAR(20) NOT NULL
    ) ON COMMIT PRESERVE ROWS;

    CREATE UNIQUE INDEX _idx_stg_policy_targets_nat
      ON _stg_policy_targets (policy_id, COALESCE(target_end_server_id, ''), target_server_raw);

    CREATE TEMP TABLE _stg_user_policies (
      user_key TEXT NOT NULL,
      policy_id TEXT NOT NULL,
      PRIMARY KEY (user_key, policy_id)
    ) ON COMMIT PRESERVE ROWS;
  `);
}

export async function analyzeStagingTables(db: PoolClient) {
  for (const table of STAGING_TABLE_NAMES) {
    await db.query(`ANALYZE pg_temp.${table}`);
  }
}

function sumEntity(counts: EntityChangeCounts): number {
  return counts.added + counts.updated + counts.removed;
}

function sumEdge(counts: EdgeChangeCounts): number {
  return counts.added + counts.removed;
}

async function insertDetailQuery(db: PoolClient, sqlText: string, params: unknown[]): Promise<boolean> {
  const res = await db.query(sqlText, params);
  return (res.rowCount ?? 0) >= MAX_DETAILS_PER_ENTITY;
}

async function capturePreMergeDetails(db: PoolClient, snapshotId: string, runId: string): Promise<boolean> {
  let truncated = false;

  // 1. VM 變更明細
  truncated = (await insertDetailQuery(db, `
    INSERT INTO sync_changes (run_id, entity_type, change_type, entity_key, display_name, before_data, after_data)
    SELECT $2::bigint, 'vm', diff.change_type, diff.entity_key, diff.display_name, diff.before_data, diff.after_data
    FROM (
      SELECT
        CASE
          WHEN cur.vm_id IS NULL THEN 'added'
          WHEN stg.vm_id IS NULL THEN 'removed'
          ELSE 'updated'
        END AS change_type,
        COALESCE(stg.vm_id, cur.vm_id) AS entity_key,
        COALESCE(stg.hostname, cur.hostname) AS display_name,
        CASE WHEN cur.vm_id IS NOT NULL THEN jsonb_build_object(
          'hostname', cur.hostname, 'host_key', cur.host_key, 'scan_status', cur.scan_status,
          'admin_scan_complete', cur.admin_scan_complete, 'issues', cur.issues
        ) END AS before_data,
        CASE WHEN stg.vm_id IS NOT NULL THEN jsonb_build_object(
          'hostname', stg.hostname, 'host_key', stg.host_key, 'scan_status', stg.scan_status,
          'admin_scan_complete', stg.admin_scan_complete, 'issues', stg.issues
        ) END AS after_data
      FROM (SELECT * FROM vms WHERE snapshot_id = $1) cur
      FULL OUTER JOIN _stg_vms stg ON stg.vm_id = cur.vm_id
      WHERE cur.vm_id IS NULL OR stg.vm_id IS NULL
         OR (cur.hostname, cur.host_key, cur.scan_status, cur.issues, cur.admin_scan_complete)
            IS DISTINCT FROM
            (stg.hostname, stg.host_key, stg.scan_status, stg.issues, stg.admin_scan_complete)
      ORDER BY COALESCE(stg.hostname, cur.hostname), COALESCE(stg.vm_id, cur.vm_id)
      LIMIT $3
    ) diff
  `, [snapshotId, runId, MAX_DETAILS_PER_ENTITY])) || truncated;

  // 2. Policy 變更明細
  truncated = (await insertDetailQuery(db, `
    INSERT INTO sync_changes (run_id, entity_type, change_type, entity_key, display_name, before_data, after_data)
    SELECT $2::bigint, 'policy', diff.change_type, diff.entity_key, diff.display_name, diff.before_data, diff.after_data
    FROM (
      SELECT
        CASE
          WHEN cur.policy_id IS NULL THEN 'added'
          WHEN stg.policy_id IS NULL THEN 'removed'
          ELSE 'updated'
        END AS change_type,
        COALESCE(stg.policy_id, cur.policy_id) AS entity_key,
        COALESCE(stg.policy_name, cur.policy_name) AS display_name,
        CASE WHEN cur.policy_id IS NOT NULL THEN jsonb_build_object(
          'policy_name', cur.policy_name, 'role_id', cur.role_id, 'role_name', cur.role_name, 'policy_status', cur.policy_status
        ) END AS before_data,
        CASE WHEN stg.policy_id IS NOT NULL THEN jsonb_build_object(
          'policy_name', stg.policy_name, 'role_id', stg.role_id, 'role_name', stg.role_name, 'policy_status', stg.policy_status
        ) END AS after_data
      FROM (SELECT * FROM policies WHERE snapshot_id = $1) cur
      FULL OUTER JOIN _stg_policies stg ON stg.policy_id = cur.policy_id
      WHERE cur.policy_id IS NULL OR stg.policy_id IS NULL
         OR (cur.policy_name, cur.role_id, cur.role_name, cur.policy_status)
            IS DISTINCT FROM
            (stg.policy_name, stg.role_id, stg.role_name, stg.policy_status)
      ORDER BY COALESCE(stg.policy_name, cur.policy_name), COALESCE(stg.policy_id, cur.policy_id)
      LIMIT $3
    ) diff
  `, [snapshotId, runId, MAX_DETAILS_PER_ENTITY])) || truncated;

  // 3. Policy Target 變更明細
  truncated = (await insertDetailQuery(db, `
    INSERT INTO sync_changes (run_id, entity_type, change_type, entity_key, display_name, before_data, after_data)
    SELECT $2::bigint, 'policy_target', diff.change_type, diff.entity_key, diff.display_name, diff.before_data, diff.after_data
    FROM (
      SELECT
        CASE
          WHEN cur.policy_id IS NULL THEN 'added'
          WHEN stg.policy_id IS NULL THEN 'removed'
          ELSE 'updated'
        END AS change_type,
        COALESCE(stg.policy_id, cur.policy_id) || '::' ||
          COALESCE(stg.target_end_server_id, cur.target_end_server_id, '') || '::' ||
          COALESCE(stg.target_server_raw, cur.target_server_raw) AS entity_key,
        COALESCE(stg.policy_name, cur.policy_name, COALESCE(stg.policy_id, cur.policy_id)) || ' -> ' ||
          COALESCE(stg.target_server_raw, cur.target_server_raw) AS display_name,
        CASE WHEN cur.policy_id IS NOT NULL THEN jsonb_build_object(
          'policy_id', cur.policy_id, 'policy_name', cur.policy_name, 'target_server_raw', cur.target_server_raw,
          'vm_id', cur.vm_id, 'target_match_status', cur.target_match_status
        ) END AS before_data,
        CASE WHEN stg.policy_id IS NOT NULL THEN jsonb_build_object(
          'policy_id', stg.policy_id, 'policy_name', stg.policy_name, 'target_server_raw', stg.target_server_raw,
          'vm_id', stg.vm_id, 'target_match_status', stg.target_match_status
        ) END AS after_data
      FROM (
        SELECT t.policy_id, p.policy_name, t.vm_id, t.target_end_server_id, t.target_server_raw,
               t.target_server_key, t.target_match_status
        FROM policy_targets t
        LEFT JOIN policies p ON (p.snapshot_id, p.policy_id) = (t.snapshot_id, t.policy_id)
        WHERE t.snapshot_id = $1
      ) cur
      FULL OUTER JOIN (
        SELECT t.policy_id, p.policy_name, t.vm_id, t.target_end_server_id, t.target_server_raw,
               t.target_server_key, t.target_match_status
        FROM _stg_policy_targets t
        LEFT JOIN _stg_policies p ON p.policy_id = t.policy_id
      ) stg
        ON stg.policy_id = cur.policy_id
       AND COALESCE(stg.target_end_server_id, '') = COALESCE(cur.target_end_server_id, '')
       AND stg.target_server_raw = cur.target_server_raw
      WHERE cur.policy_id IS NULL OR stg.policy_id IS NULL
         OR (cur.vm_id, cur.target_server_key, cur.target_match_status)
            IS DISTINCT FROM
            (stg.vm_id, stg.target_server_key, stg.target_match_status)
      ORDER BY COALESCE(stg.policy_id, cur.policy_id), COALESCE(stg.target_server_raw, cur.target_server_raw)
      LIMIT $3
    ) diff
  `, [snapshotId, runId, MAX_DETAILS_PER_ENTITY])) || truncated;

  // 4. RDP Principal（含群組展開人數變動）變更明細
  truncated = (await insertDetailQuery(db, `
    WITH stg_counts AS (
      SELECT vm_id, group_sid AS sid, count(*)::int AS cnt
      FROM _stg_rdp_group_users
      GROUP BY vm_id, group_sid
    ),
    cur_p AS (
      SELECT p.vm_id, v.hostname, p.sid, p.principal_name, p.principal_kind, p.user_key, p.principal_source, p.member_count
      FROM rdp_principals p
      LEFT JOIN vms v ON (v.snapshot_id, v.vm_id) = (p.snapshot_id, p.vm_id)
      WHERE p.snapshot_id = $1
    ),
    stg_p AS (
      SELECT p.vm_id, v.hostname, p.sid, p.principal_name, p.principal_kind, p.user_key, p.principal_source,
             CASE WHEN p.principal_kind = 'USER' THEN 1 ELSE COALESCE(c.cnt, 0) END AS member_count
      FROM _stg_rdp_principals p
      LEFT JOIN _stg_vms v ON v.vm_id = p.vm_id
      LEFT JOIN stg_counts c ON (c.vm_id, c.sid) = (p.vm_id, p.sid)
    )
    INSERT INTO sync_changes (run_id, entity_type, change_type, entity_key, display_name, before_data, after_data)
    SELECT $2::bigint, 'rdp_principal', diff.change_type, diff.entity_key, diff.display_name, diff.before_data, diff.after_data
    FROM (
      SELECT
        CASE
          WHEN cur.sid IS NULL THEN 'added'
          WHEN stg.sid IS NULL THEN 'removed'
          ELSE 'updated'
        END AS change_type,
        COALESCE(stg.vm_id, cur.vm_id) || '::' || COALESCE(stg.sid, cur.sid) AS entity_key,
        COALESCE(stg.hostname, cur.hostname, COALESCE(stg.vm_id, cur.vm_id)) || ' · ' ||
          COALESCE(stg.principal_name, cur.principal_name) AS display_name,
        CASE WHEN cur.sid IS NOT NULL THEN jsonb_build_object(
          'vm_id', cur.vm_id, 'hostname', cur.hostname, 'sid', cur.sid,
          'principal_name', cur.principal_name, 'principal_kind', cur.principal_kind,
          'principal_source', cur.principal_source, 'member_count', cur.member_count
        ) END AS before_data,
        CASE WHEN stg.sid IS NOT NULL THEN jsonb_build_object(
          'vm_id', stg.vm_id, 'hostname', stg.hostname, 'sid', stg.sid,
          'principal_name', stg.principal_name, 'principal_kind', stg.principal_kind,
          'principal_source', stg.principal_source, 'member_count', stg.member_count
        ) END AS after_data
      FROM cur_p cur
      FULL OUTER JOIN stg_p stg ON (stg.vm_id, stg.sid) = (cur.vm_id, cur.sid)
      WHERE cur.sid IS NULL OR stg.sid IS NULL
         OR (cur.principal_name, cur.principal_kind, cur.user_key, cur.principal_source, cur.member_count)
            IS DISTINCT FROM
            (stg.principal_name, stg.principal_kind, stg.user_key, stg.principal_source, stg.member_count)
      ORDER BY COALESCE(stg.hostname, cur.hostname, ''), COALESCE(stg.principal_name, cur.principal_name)
      LIMIT $3
    ) diff
  `, [snapshotId, runId, MAX_DETAILS_PER_ENTITY])) || truncated;

  // 5. 使用者帳號變更明細
  truncated = (await insertDetailQuery(db, `
    INSERT INTO sync_changes (run_id, entity_type, change_type, entity_key, display_name, before_data, after_data)
    SELECT $2::bigint, 'user', diff.change_type, diff.entity_key, diff.display_name, diff.before_data, diff.after_data
    FROM (
      SELECT
        CASE
          WHEN cur.account_key IS NULL THEN 'added'
          WHEN stg.account_key IS NULL THEN 'removed'
          ELSE 'updated'
        END AS change_type,
        COALESCE(stg.account_key, cur.account_key) AS entity_key,
        COALESCE(stg.username, cur.username) AS display_name,
        CASE WHEN cur.account_key IS NOT NULL THEN jsonb_build_object(
          'account_key', cur.account_key, 'username', cur.username
        ) END AS before_data,
        CASE WHEN stg.account_key IS NOT NULL THEN jsonb_build_object(
          'account_key', stg.account_key, 'username', stg.username
        ) END AS after_data
      FROM (SELECT account_key, username FROM users WHERE snapshot_id = $1) cur
      FULL OUTER JOIN _stg_users stg ON stg.account_key = cur.account_key
      WHERE cur.account_key IS NULL OR stg.account_key IS NULL
         OR cur.username IS DISTINCT FROM stg.username
      ORDER BY COALESCE(stg.account_key, cur.account_key)
      LIMIT $3
    ) diff
  `, [snapshotId, runId, MAX_DETAILS_PER_ENTITY])) || truncated;

  return truncated;
}

export interface MergeResult {
  summary: SyncChangeSummary;
  totalEvidenceChanges: number;
  detailsTruncated: boolean;
}

/**
 * 於單一交易內將 _stg_* 暫存資料以集合式 diff + upsert + delete 合併至唯一即時快照。
 * 未變更列不觸碰，大幅減少 WAL、死列膨脹與觸發器開銷。
 */
export async function mergeStagedIntoLive(
  db: PoolClient,
  snapshotId: string,
  runId: string,
  isInitial: boolean,
): Promise<MergeResult> {
  await db.query('SET CONSTRAINTS uk_vms_snapshot_host DEFERRED');

  let detailsTruncated = false;
  if (!isInitial) {
    // 保留合併前的有效授權集合供後續比對 grant 變更明細。
    await db.query(`
      CREATE TEMP TABLE _stg_prev_grants ON COMMIT DROP AS
      SELECT policy_id, policy_name, vm_id, ps_computer_name, target_server_raw,
             rdp_id, group_name, user_key, member_name, is_admin,
             target_match_status, policy_match_status
      FROM snapshot_grants
      WHERE snapshot_id = $1 AND user_key IS NOT NULL
    `, [snapshotId]);
    detailsTruncated = await capturePreMergeDetails(db, snapshotId, runId);
  }

  // 預先統計存活 policy_targets 的實質更新數（避免步驟 3 暫時解除 VM FK 干擾計數）。
  const preUpdatedTargets = isInitial ? 0 : (await db.query<{ cnt: number }>(`
    SELECT count(*)::int AS cnt
    FROM policy_targets t
    JOIN _stg_policy_targets s
      ON t.policy_id = s.policy_id
     AND COALESCE(t.target_end_server_id, '') = COALESCE(s.target_end_server_id, '')
     AND t.target_server_raw = s.target_server_raw
    WHERE t.snapshot_id = $1
      AND (t.vm_id, t.target_server_key, t.target_match_status)
          IS DISTINCT FROM
          (s.vm_id, s.target_server_key, s.target_match_status)
  `, [snapshotId])).rows[0]?.cnt ?? 0;

  // 1. Upsert users（先確保新帳號就位供所有子表 FK 參照）
  const usersUpsert = (await db.query<{ added: number; updated: number }>(`
    WITH upserted AS (
      INSERT INTO users (snapshot_id, account_key, username)
      SELECT $1, account_key, username FROM _stg_users
      ON CONFLICT (snapshot_id, account_key) DO UPDATE
        SET username = EXCLUDED.username
      WHERE users.username IS DISTINCT FROM EXCLUDED.username
      RETURNING (xmax = 0) AS inserted
    )
    SELECT count(*) FILTER (WHERE inserted)::int AS added,
           count(*) FILTER (WHERE NOT inserted)::int AS updated
    FROM upserted
  `, [snapshotId])).rows[0] ?? { added: 0, updated: 0 };

  // 2. 刪除已移除的葉節點關聯（rdp_group_users、vm_admin_group_users、user_policies）
  const rdpGroupRemoved = isInitial ? 0 : ((await db.query(`
    DELETE FROM rdp_group_users g
    WHERE g.snapshot_id = $1
      AND NOT EXISTS (
        SELECT 1 FROM _stg_rdp_group_users s
        WHERE s.vm_id = g.vm_id AND s.group_sid = g.group_sid AND s.user_key = g.user_key
      )
  `, [snapshotId])).rowCount ?? 0);

  const adminGroupRemoved = isInitial ? 0 : ((await db.query(`
    DELETE FROM vm_admin_group_users g
    WHERE g.snapshot_id = $1
      AND NOT EXISTS (
        SELECT 1 FROM _stg_vm_admin_group_users s
        WHERE s.vm_id = g.vm_id AND s.group_sid = g.group_sid AND s.user_key = g.user_key
      )
  `, [snapshotId])).rowCount ?? 0);

  const userPoliciesRemoved = isInitial ? 0 : ((await db.query(`
    DELETE FROM user_policies up
    WHERE up.snapshot_id = $1
      AND NOT EXISTS (
        SELECT 1 FROM _stg_user_policies s
        WHERE s.user_key = up.user_key AND s.policy_id = up.policy_id
      )
  `, [snapshotId])).rowCount ?? 0);

  // 3. 刪除已移除的 policy_targets，並將指向即將移除 VM 的存活目標先設為 orphan 釋放 FK
  const targetsRemoved = isInitial ? 0 : ((await db.query(`
    DELETE FROM policy_targets t
    WHERE t.snapshot_id = $1
      AND NOT EXISTS (
        SELECT 1 FROM _stg_policy_targets s
        WHERE s.policy_id = t.policy_id
          AND COALESCE(s.target_end_server_id, '') = COALESCE(t.target_end_server_id, '')
          AND s.target_server_raw = t.target_server_raw
      )
  `, [snapshotId])).rowCount ?? 0);

  if (!isInitial) {
    await db.query(`
      UPDATE policy_targets t
      SET vm_id = NULL, target_match_status = 'orphan'
      WHERE t.snapshot_id = $1
        AND t.vm_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM _stg_vms sv WHERE sv.vm_id = t.vm_id)
    `, [snapshotId]);
  }

  // 4. 刪除已移除（或 principal_kind 變更須重建）的 rdp_principals 與 vm_admin_principals
  const rdpPrincipalsRemoved = isInitial ? 0 : ((await db.query(`
    DELETE FROM rdp_principals p
    WHERE p.snapshot_id = $1
      AND NOT EXISTS (SELECT 1 FROM _stg_rdp_principals s WHERE s.vm_id = p.vm_id AND s.sid = p.sid)
  `, [snapshotId])).rowCount ?? 0);

  const rdpPrincipalsKindChanged = isInitial ? 0 : ((await db.query(`
    DELETE FROM rdp_principals p
    WHERE p.snapshot_id = $1
      AND EXISTS (
        SELECT 1 FROM _stg_rdp_principals s
        WHERE s.vm_id = p.vm_id AND s.sid = p.sid AND s.principal_kind <> p.principal_kind
      )
  `, [snapshotId])).rowCount ?? 0);

  const adminPrincipalsRemoved = isInitial ? 0 : ((await db.query(`
    DELETE FROM vm_admin_principals p
    WHERE p.snapshot_id = $1
      AND NOT EXISTS (SELECT 1 FROM _stg_vm_admin_principals s WHERE s.vm_id = p.vm_id AND s.sid = p.sid)
  `, [snapshotId])).rowCount ?? 0);

  const adminPrincipalsKindChanged = isInitial ? 0 : ((await db.query(`
    DELETE FROM vm_admin_principals p
    WHERE p.snapshot_id = $1
      AND EXISTS (
        SELECT 1 FROM _stg_vm_admin_principals s
        WHERE s.vm_id = p.vm_id AND s.sid = p.sid AND s.principal_kind <> p.principal_kind
      )
  `, [snapshotId])).rowCount ?? 0);

  // 5. 刪除已移除的 policies 與 vms
  const policiesRemoved = isInitial ? 0 : ((await db.query(`
    DELETE FROM policies p
    WHERE p.snapshot_id = $1
      AND NOT EXISTS (SELECT 1 FROM _stg_policies s WHERE s.policy_id = p.policy_id)
  `, [snapshotId])).rowCount ?? 0);

  const vmsRemoved = isInitial ? 0 : ((await db.query(`
    DELETE FROM vms v
    WHERE v.snapshot_id = $1
      AND NOT EXISTS (SELECT 1 FROM _stg_vms s WHERE s.vm_id = v.vm_id)
  `, [snapshotId])).rowCount ?? 0);

  // 6. Upsert vms 與 policies（僅更新有實質差異的列）
  const vmsUpsert = (await db.query<{ added: number; updated: number }>(`
    WITH upserted AS (
      INSERT INTO vms (snapshot_id, vm_id, hostname, host_key, scan_status, issues, admin_scan_complete)
      SELECT $1, vm_id, hostname, host_key, scan_status, issues, admin_scan_complete FROM _stg_vms
      ON CONFLICT (snapshot_id, vm_id) DO UPDATE
        SET hostname = EXCLUDED.hostname,
            host_key = EXCLUDED.host_key,
            scan_status = EXCLUDED.scan_status,
            issues = EXCLUDED.issues,
            admin_scan_complete = EXCLUDED.admin_scan_complete
      WHERE (vms.hostname, vms.host_key, vms.scan_status, vms.issues, vms.admin_scan_complete)
         IS DISTINCT FROM
            (EXCLUDED.hostname, EXCLUDED.host_key, EXCLUDED.scan_status, EXCLUDED.issues, EXCLUDED.admin_scan_complete)
      RETURNING (xmax = 0) AS inserted
    )
    SELECT count(*) FILTER (WHERE inserted)::int AS added,
           count(*) FILTER (WHERE NOT inserted)::int AS updated
    FROM upserted
  `, [snapshotId])).rows[0] ?? { added: 0, updated: 0 };

  const policiesUpsert = (await db.query<{ added: number; updated: number }>(`
    WITH upserted AS (
      INSERT INTO policies (snapshot_id, policy_id, policy_name, role_id, role_name, policy_status)
      SELECT $1, policy_id, policy_name, role_id, role_name, policy_status FROM _stg_policies
      ON CONFLICT (snapshot_id, policy_id) DO UPDATE
        SET policy_name = EXCLUDED.policy_name,
            role_id = EXCLUDED.role_id,
            role_name = EXCLUDED.role_name,
            policy_status = EXCLUDED.policy_status
      WHERE (policies.policy_name, policies.role_id, policies.role_name, policies.policy_status)
         IS DISTINCT FROM
            (EXCLUDED.policy_name, EXCLUDED.role_id, EXCLUDED.role_name, EXCLUDED.policy_status)
      RETURNING (xmax = 0) AS inserted
    )
    SELECT count(*) FILTER (WHERE inserted)::int AS added,
           count(*) FILTER (WHERE NOT inserted)::int AS updated
    FROM upserted
  `, [snapshotId])).rows[0] ?? { added: 0, updated: 0 };

  // 7. Upsert policy_targets（先更新有變更的存活目標，再補入新目標）
  if (!isInitial) {
    await db.query(`
      UPDATE policy_targets t
      SET vm_id = s.vm_id,
          target_server_key = s.target_server_key,
          target_match_status = s.target_match_status
      FROM _stg_policy_targets s
      WHERE t.snapshot_id = $1
        AND t.policy_id = s.policy_id
        AND COALESCE(t.target_end_server_id, '') = COALESCE(s.target_end_server_id, '')
        AND t.target_server_raw = s.target_server_raw
        AND (t.vm_id, t.target_server_key, t.target_match_status)
            IS DISTINCT FROM
            (s.vm_id, s.target_server_key, s.target_match_status)
    `, [snapshotId]);
  }

  const targetsAdded = (await db.query(`
    INSERT INTO policy_targets (snapshot_id, policy_id, vm_id, target_end_server_id, target_server_raw, target_server_key, target_match_status)
    SELECT $1, s.policy_id, s.vm_id, s.target_end_server_id, s.target_server_raw, s.target_server_key, s.target_match_status
    FROM _stg_policy_targets s
    WHERE NOT EXISTS (
      SELECT 1 FROM policy_targets t
      WHERE t.snapshot_id = $1
        AND t.policy_id = s.policy_id
        AND COALESCE(t.target_end_server_id, '') = COALESCE(s.target_end_server_id, '')
        AND t.target_server_raw = s.target_server_raw
    )
  `, [snapshotId])).rowCount ?? 0;

  // 8. Upsert rdp_principals 與 vm_admin_principals
  const rdpPrincipalsUpsert = (await db.query<{ added: number; updated: number }>(`
    WITH upserted AS (
      INSERT INTO rdp_principals (snapshot_id, vm_id, sid, principal_name, principal_kind, user_key, principal_source)
      SELECT $1, vm_id, sid, principal_name, principal_kind, user_key, principal_source FROM _stg_rdp_principals
      ON CONFLICT (snapshot_id, vm_id, sid) DO UPDATE
        SET principal_name = EXCLUDED.principal_name,
            user_key = EXCLUDED.user_key,
            principal_source = EXCLUDED.principal_source
      WHERE (rdp_principals.principal_name, rdp_principals.user_key, rdp_principals.principal_source)
         IS DISTINCT FROM
            (EXCLUDED.principal_name, EXCLUDED.user_key, EXCLUDED.principal_source)
      RETURNING (xmax = 0) AS inserted
    )
    SELECT count(*) FILTER (WHERE inserted)::int AS added,
           count(*) FILTER (WHERE NOT inserted)::int AS updated
    FROM upserted
  `, [snapshotId])).rows[0] ?? { added: 0, updated: 0 };

  const adminPrincipalsUpsert = (await db.query<{ added: number; updated: number }>(`
    WITH upserted AS (
      INSERT INTO vm_admin_principals (snapshot_id, vm_id, sid, principal_name, principal_kind, user_key, principal_source)
      SELECT $1, vm_id, sid, principal_name, principal_kind, user_key, principal_source FROM _stg_vm_admin_principals
      ON CONFLICT (snapshot_id, vm_id, sid) DO UPDATE
        SET principal_name = EXCLUDED.principal_name,
            user_key = EXCLUDED.user_key,
            principal_source = EXCLUDED.principal_source
      WHERE (vm_admin_principals.principal_name, vm_admin_principals.user_key, vm_admin_principals.principal_source)
         IS DISTINCT FROM
            (EXCLUDED.principal_name, EXCLUDED.user_key, EXCLUDED.principal_source)
      RETURNING (xmax = 0) AS inserted
    )
    SELECT count(*) FILTER (WHERE inserted)::int AS added,
           count(*) FILTER (WHERE NOT inserted)::int AS updated
    FROM upserted
  `, [snapshotId])).rows[0] ?? { added: 0, updated: 0 };

  // 9. 插入新增的葉節點關聯（僅寫入差異列，rdp_principals.member_count 觸發器僅針對差異量增量更新）
  const rdpGroupAdded = (await db.query(`
    INSERT INTO rdp_group_users (snapshot_id, vm_id, group_sid, user_key)
    SELECT $1, s.vm_id, s.group_sid, s.user_key
    FROM _stg_rdp_group_users s
    WHERE NOT EXISTS (
      SELECT 1 FROM rdp_group_users g
      WHERE g.snapshot_id = $1 AND g.vm_id = s.vm_id AND g.group_sid = s.group_sid AND g.user_key = s.user_key
    )
    ON CONFLICT DO NOTHING
  `, [snapshotId])).rowCount ?? 0;

  const adminGroupAdded = (await db.query(`
    INSERT INTO vm_admin_group_users (snapshot_id, vm_id, group_sid, user_key)
    SELECT $1, s.vm_id, s.group_sid, s.user_key
    FROM _stg_vm_admin_group_users s
    WHERE NOT EXISTS (
      SELECT 1 FROM vm_admin_group_users g
      WHERE g.snapshot_id = $1 AND g.vm_id = s.vm_id AND g.group_sid = s.group_sid AND g.user_key = s.user_key
    )
    ON CONFLICT DO NOTHING
  `, [snapshotId])).rowCount ?? 0;

  const userPoliciesAdded = (await db.query(`
    INSERT INTO user_policies (snapshot_id, user_key, policy_id)
    SELECT $1, s.user_key, s.policy_id
    FROM _stg_user_policies s
    WHERE NOT EXISTS (
      SELECT 1 FROM user_policies up
      WHERE up.snapshot_id = $1 AND up.user_key = s.user_key AND up.policy_id = s.policy_id
    )
    ON CONFLICT DO NOTHING
  `, [snapshotId])).rowCount ?? 0;

  // 10. 清除不再存在的 users（全部子表參照均已移除）
  const usersRemoved = isInitial ? 0 : ((await db.query(`
    DELETE FROM users u
    WHERE u.snapshot_id = $1
      AND NOT EXISTS (SELECT 1 FROM _stg_users s WHERE s.account_key = u.account_key)
  `, [snapshotId])).rowCount ?? 0);

  const vmsCounts: EntityChangeCounts = { added: vmsUpsert.added, updated: vmsUpsert.updated, removed: vmsRemoved };
  const usersCounts: EntityChangeCounts = { added: usersUpsert.added, updated: usersUpsert.updated, removed: usersRemoved };
  const rdpPrincipalsCounts: EntityChangeCounts = {
    added: Math.max(0, rdpPrincipalsUpsert.added - rdpPrincipalsKindChanged),
    updated: rdpPrincipalsUpsert.updated + rdpPrincipalsKindChanged,
    removed: rdpPrincipalsRemoved,
  };
  const rdpGroupCounts: EdgeChangeCounts = { added: rdpGroupAdded, removed: rdpGroupRemoved };
  const adminPrincipalsCounts: EntityChangeCounts = {
    added: Math.max(0, adminPrincipalsUpsert.added - adminPrincipalsKindChanged),
    updated: adminPrincipalsUpsert.updated + adminPrincipalsKindChanged,
    removed: adminPrincipalsRemoved,
  };
  const adminGroupCounts: EdgeChangeCounts = { added: adminGroupAdded, removed: adminGroupRemoved };
  const policiesCounts: EntityChangeCounts = { added: policiesUpsert.added, updated: policiesUpsert.updated, removed: policiesRemoved };
  const targetsCounts: EntityChangeCounts = { added: targetsAdded, updated: preUpdatedTargets, removed: targetsRemoved };
  const userPoliciesCounts: EdgeChangeCounts = { added: userPoliciesAdded, removed: userPoliciesRemoved };

  const totalEvidenceChanges =
    sumEntity(vmsCounts) +
    sumEntity(usersCounts) +
    sumEntity(rdpPrincipalsCounts) +
    sumEdge(rdpGroupCounts) +
    sumEntity(adminPrincipalsCounts) +
    sumEdge(adminGroupCounts) +
    sumEntity(policiesCounts) +
    sumEntity(targetsCounts) +
    sumEdge(userPoliciesCounts);

  const summary: SyncChangeSummary = {
    ...(isInitial ? { initial_sync: true } : {}),
    ...(detailsTruncated ? { details_truncated: true } : {}),
    total_changes: totalEvidenceChanges,
    vms: vmsCounts,
    users: usersCounts,
    rdp_principals: rdpPrincipalsCounts,
    rdp_group_users: rdpGroupCounts,
    vm_admin_principals: adminPrincipalsCounts,
    vm_admin_group_users: adminGroupCounts,
    policies: policiesCounts,
    policy_targets: targetsCounts,
    user_policies: userPoliciesCounts,
    grants: { added: 0, updated: 0, removed: 0 },
  };

  return { summary, totalEvidenceChanges, detailsTruncated };
}

/** 於 materialize_snapshot_grants 完成後比對有效授權交集（Policy ∩ VM ∩ Windows RDP）的增刪改並寫入 sync_changes。 */
export async function recordGrantChanges(
  db: PoolClient,
  snapshotId: string,
  runId: string,
  isInitial: boolean,
  summary: SyncChangeSummary,
): Promise<SyncChangeSummary> {
  if (isInitial) {
    const added = (await db.query<{ cnt: number }>(
      'SELECT count(*)::int AS cnt FROM snapshot_grants WHERE snapshot_id = $1 AND user_key IS NOT NULL',
      [snapshotId],
    )).rows[0]?.cnt ?? 0;
    return {
      ...summary,
      grants: { added, updated: 0, removed: 0 },
    };
  }

  const counts = (await db.query<{ added: number; updated: number; removed: number }>(`
    WITH cur_g AS (
      SELECT policy_id, policy_name, vm_id, ps_computer_name, target_server_raw,
             rdp_id, group_name, user_key, member_name, is_admin,
             target_match_status, policy_match_status
      FROM snapshot_grants
      WHERE snapshot_id = $1 AND user_key IS NOT NULL
    )
    SELECT
      count(*) FILTER (WHERE prev.user_key IS NULL)::int AS added,
      count(*) FILTER (WHERE cur.user_key IS NULL)::int AS removed,
      count(*) FILTER (
        WHERE prev.user_key IS NOT NULL AND cur.user_key IS NOT NULL
          AND (prev.policy_name, prev.ps_computer_name, prev.group_name, prev.member_name,
               prev.is_admin, prev.target_match_status, prev.policy_match_status)
              IS DISTINCT FROM
              (cur.policy_name, cur.ps_computer_name, cur.group_name, cur.member_name,
               cur.is_admin, cur.target_match_status, cur.policy_match_status)
      )::int AS updated
    FROM _stg_prev_grants prev
    FULL OUTER JOIN cur_g cur
      ON cur.policy_id = prev.policy_id
     AND COALESCE(cur.vm_id, '') = COALESCE(prev.vm_id, '')
     AND COALESCE(cur.rdp_id, '') = COALESCE(prev.rdp_id, '')
     AND cur.user_key = prev.user_key
  `, [snapshotId])).rows[0] ?? { added: 0, updated: 0, removed: 0 };

  const grantChanges = counts.added + counts.updated + counts.removed;
  let truncated = Boolean(summary.details_truncated);
  if (grantChanges > 0) {
    truncated = (await insertDetailQuery(db, `
      WITH cur_g AS (
        SELECT policy_id, policy_name, vm_id, ps_computer_name, target_server_raw,
               rdp_id, group_name, user_key, member_name, is_admin,
               target_match_status, policy_match_status
        FROM snapshot_grants
        WHERE snapshot_id = $1 AND user_key IS NOT NULL
      )
      INSERT INTO sync_changes (run_id, entity_type, change_type, entity_key, display_name, before_data, after_data)
      SELECT $2::bigint, 'grant', diff.change_type, diff.entity_key, diff.display_name, diff.before_data, diff.after_data
      FROM (
        SELECT
          CASE
            WHEN prev.user_key IS NULL THEN 'added'
            WHEN cur.user_key IS NULL THEN 'removed'
            ELSE 'updated'
          END AS change_type,
          COALESCE(cur.policy_id, prev.policy_id) || '::' ||
            COALESCE(cur.vm_id, prev.vm_id, '') || '::' ||
            COALESCE(cur.rdp_id, prev.rdp_id, '') || '::' ||
            COALESCE(cur.user_key, prev.user_key) AS entity_key,
          COALESCE(cur.member_name, prev.member_name, COALESCE(cur.user_key, prev.user_key)) || ' @ ' ||
            COALESCE(cur.ps_computer_name, prev.ps_computer_name, cur.target_server_raw, prev.target_server_raw, '') ||
            ' (' || COALESCE(cur.policy_name, prev.policy_name) || ')' AS display_name,
          CASE WHEN prev.user_key IS NOT NULL THEN jsonb_build_object(
            'policy_name', prev.policy_name, 'ps_computer_name', prev.ps_computer_name,
            'group_name', prev.group_name, 'member_name', prev.member_name, 'user_key', prev.user_key,
            'is_admin', prev.is_admin, 'target_match_status', prev.target_match_status,
            'policy_match_status', prev.policy_match_status
          ) END AS before_data,
          CASE WHEN cur.user_key IS NOT NULL THEN jsonb_build_object(
            'policy_name', cur.policy_name, 'ps_computer_name', cur.ps_computer_name,
            'group_name', cur.group_name, 'member_name', cur.member_name, 'user_key', cur.user_key,
            'is_admin', cur.is_admin, 'target_match_status', cur.target_match_status,
            'policy_match_status', cur.policy_match_status
          ) END AS after_data
        FROM _stg_prev_grants prev
        FULL OUTER JOIN cur_g cur
          ON cur.policy_id = prev.policy_id
         AND COALESCE(cur.vm_id, '') = COALESCE(prev.vm_id, '')
         AND COALESCE(cur.rdp_id, '') = COALESCE(prev.rdp_id, '')
         AND cur.user_key = prev.user_key
        WHERE prev.user_key IS NULL OR cur.user_key IS NULL
           OR (prev.policy_name, prev.ps_computer_name, prev.group_name, prev.member_name,
               prev.is_admin, prev.target_match_status, prev.policy_match_status)
              IS DISTINCT FROM
              (cur.policy_name, cur.ps_computer_name, cur.group_name, cur.member_name,
               cur.is_admin, cur.target_match_status, cur.policy_match_status)
        ORDER BY COALESCE(cur.user_key, prev.user_key), COALESCE(cur.ps_computer_name, prev.ps_computer_name, ''),
                 COALESCE(cur.policy_name, prev.policy_name)
        LIMIT $3
      ) diff
    `, [snapshotId, runId, MAX_DETAILS_PER_ENTITY])) || truncated;
  }

  return {
    ...summary,
    ...(truncated ? { details_truncated: true } : {}),
    grants: counts,
  };
}

type SyncRunDbRow = Omit<SyncRunRow, 'started_at' | 'finished_at' | 'scheduled_for'> & {
  scheduled_for: Date | string | null;
  started_at: Date | string;
  finished_at: Date | string | null;
};

type SyncChangeDbRow = Omit<SyncChangeRecord, 'created_at'> & {
  created_at: Date | string;
};

function toIso(value: Date | string | null): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : value;
}

export function serializeSyncRun(row: SyncRunDbRow): SyncRunRow {
  return {
    ...row,
    scheduled_for: toIso(row.scheduled_for),
    started_at: toIso(row.started_at) ?? '',
    finished_at: toIso(row.finished_at),
    change_summary: row.change_summary && typeof row.change_summary === 'object'
      ? { ...row.change_summary, total_changes: row.change_summary.total_changes ?? 0 }
      : { total_changes: 0 },
  };
}

export interface SyncChangesQuery {
  runId?: string;
  entityType?: SyncEntityType;
  changeType?: SyncChangeType;
  page: number;
  pageSize: number;
}

/** 查詢指定同步紀錄（預設最近一次已發布同步）之結構化變更明細，支援實體／變更類型篩選與分頁。 */
export async function querySyncChanges(db: QueryClient, query: SyncChangesQuery): Promise<SyncChangesResponse> {
  const runResult = query.runId
    ? await db.query<SyncRunDbRow>(
      `SELECT id, snapshot_id, scheduled_for, started_at, finished_at, status, revision, diagnostics, change_summary
       FROM sync_runs WHERE id = $1`,
      [query.runId],
    )
    : await db.query<SyncRunDbRow>(
      `SELECT id, snapshot_id, scheduled_for, started_at, finished_at, status, revision, diagnostics, change_summary
       FROM sync_runs WHERE status IN ('SUCCESS', 'PARTIAL') ORDER BY id DESC LIMIT 1`,
    );

  const runRow = runResult.rows[0];
  if (!runRow) {
    return { run: null, rows: [], total: 0, page: query.page, page_size: query.pageSize, page_count: 1 };
  }

  const clauses: SqlFragment[] = [sql`run_id = ${runRow.id}`];
  if (query.entityType) clauses.push(sql`entity_type = ${query.entityType}`);
  if (query.changeType) clauses.push(sql`change_type = ${query.changeType}`);
  const whereSql = sql.join(clauses, ' AND ');
  const offset = (query.page - 1) * query.pageSize;

  const [countRes, rowsRes] = await Promise.all([
    querySql<{ total: number }>(db, sql`SELECT count(*)::int AS total FROM sync_changes WHERE ${whereSql}`),
    querySql<SyncChangeDbRow>(db, sql`
      SELECT id, run_id, entity_type, change_type, entity_key, display_name, before_data, after_data, created_at
      FROM sync_changes
      WHERE ${whereSql}
      ORDER BY id ASC
      LIMIT ${query.pageSize} OFFSET ${offset}
    `),
  ]);

  const total = countRes.rows[0]?.total ?? 0;
  return {
    run: serializeSyncRun(runRow),
    rows: rowsRes.rows.map(row => ({
      ...row,
      created_at: toIso(row.created_at) ?? '',
    })),
    total,
    page: query.page,
    page_size: query.pageSize,
    page_count: Math.max(1, Math.ceil(total / query.pageSize)),
  };
}
