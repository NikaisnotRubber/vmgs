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
import { querySql, toIsoString } from './db.ts';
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

export const SYNC_RUN_COLUMNS =
  'id, snapshot_id, scheduled_for, started_at, finished_at, status, revision, diagnostics, change_summary';

export type SyncRunDbRow = Omit<SyncRunRow, 'started_at' | 'finished_at' | 'scheduled_for'> & {
  scheduled_for: Date | string | null;
  started_at: Date | string;
  finished_at: Date | string | null;
};

type SyncChangeDbRow = Omit<SyncChangeRecord, 'created_at'> & {
  created_at: Date | string;
};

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
  await db.query(`ANALYZE ${STAGING_TABLE_NAMES.map(table => `pg_temp.${table}`).join(', ')}`);
}

/** 僅於實質證據變更前保留舊 snapshot_grants，避免無異動同步複製暫存表。 */
export async function snapshotPrevGrants(db: PoolClient, snapshotId: string) {
  await db.query(`
    CREATE TEMP TABLE _stg_prev_grants ON COMMIT DROP AS
    SELECT policy_id, policy_name, vm_id, ps_computer_name, target_server_raw,
           rdp_id, group_name, user_key, member_name, is_admin,
           target_match_status, policy_match_status
    FROM snapshot_grants
    WHERE snapshot_id = $1 AND user_key IS NOT NULL
  `, [snapshotId]);
}

function jsonbObject(alias: string, cols: readonly string[]): string {
  return `jsonb_build_object(${cols.map(c => `'${c}', ${alias}.${c}`).join(', ')})`;
}

function colTuple(alias: string, cols: readonly string[]): string {
  return cols.length === 1
    ? `${alias}.${cols[0]}`
    : `(${cols.map(c => `${alias}.${c}`).join(', ')})`;
}

function distinctClause(leftAlias: string, rightAlias: string, cols: readonly string[]): string {
  return `${colTuple(leftAlias, cols)} IS DISTINCT FROM ${colTuple(rightAlias, cols)}`;
}

interface EntityDiffSpec {
  readonly entityType: Exclude<SyncEntityType, 'grant'>;
  readonly cte?: string;
  readonly curFrom: string;
  readonly stgFrom: string;
  readonly joinOn: string;
  readonly presenceCol: string;
  readonly entityKeyExpr: string;
  readonly displayNameExpr: string;
  readonly dataCols: readonly string[];
  readonly compareCols: readonly string[];
  readonly orderBy: string;
}

const PRE_MERGE_DIFF_SPECS: readonly EntityDiffSpec[] = [
  {
    entityType: 'vm',
    curFrom: '(SELECT * FROM vms WHERE snapshot_id = $1) cur',
    stgFrom: '_stg_vms stg',
    joinOn: 'stg.vm_id = cur.vm_id',
    presenceCol: 'vm_id',
    entityKeyExpr: 'COALESCE(stg.vm_id, cur.vm_id)',
    displayNameExpr: 'COALESCE(stg.hostname, cur.hostname)',
    dataCols: ['hostname', 'host_key', 'scan_status', 'admin_scan_complete', 'issues'],
    compareCols: ['hostname', 'host_key', 'scan_status', 'issues', 'admin_scan_complete'],
    orderBy: 'COALESCE(stg.hostname, cur.hostname), COALESCE(stg.vm_id, cur.vm_id)',
  },
  {
    entityType: 'policy',
    curFrom: '(SELECT * FROM policies WHERE snapshot_id = $1) cur',
    stgFrom: '_stg_policies stg',
    joinOn: 'stg.policy_id = cur.policy_id',
    presenceCol: 'policy_id',
    entityKeyExpr: 'COALESCE(stg.policy_id, cur.policy_id)',
    displayNameExpr: 'COALESCE(stg.policy_name, cur.policy_name)',
    dataCols: ['policy_name', 'role_id', 'role_name', 'policy_status'],
    compareCols: ['policy_name', 'role_id', 'role_name', 'policy_status'],
    orderBy: 'COALESCE(stg.policy_name, cur.policy_name), COALESCE(stg.policy_id, cur.policy_id)',
  },
  {
    entityType: 'policy_target',
    curFrom: `(
      SELECT t.policy_id, p.policy_name, t.vm_id, t.target_end_server_id, t.target_server_raw,
             t.target_server_key, t.target_match_status
      FROM policy_targets t
      LEFT JOIN policies p ON (p.snapshot_id, p.policy_id) = (t.snapshot_id, t.policy_id)
      WHERE t.snapshot_id = $1
    ) cur`,
    stgFrom: `(
      SELECT t.policy_id, p.policy_name, t.vm_id, t.target_end_server_id, t.target_server_raw,
             t.target_server_key, t.target_match_status
      FROM _stg_policy_targets t
      LEFT JOIN _stg_policies p ON p.policy_id = t.policy_id
    ) stg`,
    joinOn: `stg.policy_id = cur.policy_id
      AND COALESCE(stg.target_end_server_id, '') = COALESCE(cur.target_end_server_id, '')
      AND stg.target_server_raw = cur.target_server_raw`,
    presenceCol: 'policy_id',
    entityKeyExpr: `COALESCE(stg.policy_id, cur.policy_id) || '::' ||
      COALESCE(stg.target_end_server_id, cur.target_end_server_id, '') || '::' ||
      COALESCE(stg.target_server_raw, cur.target_server_raw)`,
    displayNameExpr: `COALESCE(stg.policy_name, cur.policy_name, COALESCE(stg.policy_id, cur.policy_id)) || ' -> ' ||
      COALESCE(stg.target_server_raw, cur.target_server_raw)`,
    dataCols: ['policy_id', 'policy_name', 'target_server_raw', 'vm_id', 'target_match_status'],
    compareCols: ['vm_id', 'target_server_key', 'target_match_status'],
    orderBy: 'COALESCE(stg.policy_id, cur.policy_id), COALESCE(stg.target_server_raw, cur.target_server_raw)',
  },
  {
    entityType: 'rdp_principal',
    cte: `WITH stg_counts AS (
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
    )`,
    curFrom: 'cur_p cur',
    stgFrom: 'stg_p stg',
    joinOn: '(stg.vm_id, stg.sid) = (cur.vm_id, cur.sid)',
    presenceCol: 'sid',
    entityKeyExpr: `COALESCE(stg.vm_id, cur.vm_id) || '::' || COALESCE(stg.sid, cur.sid)`,
    displayNameExpr: `COALESCE(stg.hostname, cur.hostname, COALESCE(stg.vm_id, cur.vm_id)) || ' · ' ||
      COALESCE(stg.principal_name, cur.principal_name)`,
    dataCols: ['vm_id', 'hostname', 'sid', 'principal_name', 'principal_kind', 'principal_source', 'member_count'],
    compareCols: ['principal_name', 'principal_kind', 'user_key', 'principal_source', 'member_count'],
    orderBy: `COALESCE(stg.hostname, cur.hostname, ''), COALESCE(stg.principal_name, cur.principal_name)`,
  },
  {
    entityType: 'user',
    curFrom: '(SELECT account_key, username FROM users WHERE snapshot_id = $1) cur',
    stgFrom: '_stg_users stg',
    joinOn: 'stg.account_key = cur.account_key',
    presenceCol: 'account_key',
    entityKeyExpr: 'COALESCE(stg.account_key, cur.account_key)',
    displayNameExpr: 'COALESCE(stg.username, cur.username)',
    dataCols: ['account_key', 'username'],
    compareCols: ['username'],
    orderBy: 'COALESCE(stg.account_key, cur.account_key)',
  },
];

async function capturePreMergeDetails(db: PoolClient, snapshotId: string, runId: string): Promise<boolean> {
  let truncated = false;
  for (const spec of PRE_MERGE_DIFF_SPECS) {
    const res = await db.query(`
      ${spec.cte ?? ''}
      INSERT INTO sync_changes (run_id, entity_type, change_type, entity_key, display_name, before_data, after_data)
      SELECT $2::bigint, '${spec.entityType}', diff.change_type, diff.entity_key, diff.display_name, diff.before_data, diff.after_data
      FROM (
        SELECT
          CASE
            WHEN cur.${spec.presenceCol} IS NULL THEN 'added'
            WHEN stg.${spec.presenceCol} IS NULL THEN 'removed'
            ELSE 'updated'
          END AS change_type,
          ${spec.entityKeyExpr} AS entity_key,
          ${spec.displayNameExpr} AS display_name,
          CASE WHEN cur.${spec.presenceCol} IS NOT NULL THEN ${jsonbObject('cur', spec.dataCols)} END AS before_data,
          CASE WHEN stg.${spec.presenceCol} IS NOT NULL THEN ${jsonbObject('stg', spec.dataCols)} END AS after_data
        FROM ${spec.curFrom}
        FULL OUTER JOIN ${spec.stgFrom} ON ${spec.joinOn}
        WHERE cur.${spec.presenceCol} IS NULL OR stg.${spec.presenceCol} IS NULL
           OR ${distinctClause('cur', 'stg', spec.compareCols)}
        ORDER BY ${spec.orderBy}
        LIMIT $3
      ) diff
    `, [snapshotId, runId, MAX_DETAILS_PER_ENTITY]);
    if ((res.rowCount ?? 0) >= MAX_DETAILS_PER_ENTITY) truncated = true;
  }
  return truncated;
}

interface UpsertSpec {
  readonly table: string;
  readonly stgTable: string;
  readonly keyCols: readonly string[];
  readonly insertCols: readonly string[];
  readonly updateCols: readonly string[];
}

async function upsertEntity(
  db: PoolClient,
  snapshotId: string,
  spec: UpsertSpec,
): Promise<{ added: number; updated: number }> {
  const allCols = spec.insertCols.join(', ');
  const conflictCols = ['snapshot_id', ...spec.keyCols].join(', ');
  const setClauses = spec.updateCols.map(c => `${c} = EXCLUDED.${c}`).join(', ');
  const { rows } = await db.query<{ added: number; updated: number }>(`
    WITH upserted AS (
      INSERT INTO ${spec.table} (snapshot_id, ${allCols})
      SELECT $1, ${allCols} FROM ${spec.stgTable}
      ON CONFLICT (${conflictCols}) DO UPDATE
        SET ${setClauses}
      WHERE ${distinctClause(spec.table, 'EXCLUDED', spec.updateCols)}
      RETURNING (xmax = 0) AS inserted
    )
    SELECT count(*) FILTER (WHERE inserted)::int AS added,
           count(*) FILTER (WHERE NOT inserted)::int AS updated
    FROM upserted
  `, [snapshotId]);
  return rows[0] ?? { added: 0, updated: 0 };
}

async function deleteMissing(
  db: PoolClient,
  snapshotId: string,
  isInitial: boolean,
  table: string,
  stgTable: string,
  matchCols: readonly string[] | string,
): Promise<number> {
  if (isInitial) return 0;
  const condition = typeof matchCols === 'string'
    ? matchCols
    : matchCols.map(c => `s.${c} = t.${c}`).join(' AND ');
  const res = await db.query(`
    DELETE FROM ${table} t
    WHERE t.snapshot_id = $1
      AND NOT EXISTS (SELECT 1 FROM ${stgTable} s WHERE ${condition})
  `, [snapshotId]);
  return res.rowCount ?? 0;
}

async function deleteKindChanged(
  db: PoolClient,
  snapshotId: string,
  isInitial: boolean,
  table: string,
  stgTable: string,
): Promise<number> {
  if (isInitial) return 0;
  const res = await db.query(`
    DELETE FROM ${table} p
    WHERE p.snapshot_id = $1
      AND EXISTS (
        SELECT 1 FROM ${stgTable} s
        WHERE s.vm_id = p.vm_id AND s.sid = p.sid AND s.principal_kind <> p.principal_kind
      )
  `, [snapshotId]);
  return res.rowCount ?? 0;
}

async function insertMissingEdges(
  db: PoolClient,
  snapshotId: string,
  table: string,
  stgTable: string,
  cols: readonly string[],
): Promise<number> {
  const colList = cols.join(', ');
  const stgCols = cols.map(c => `s.${c}`).join(', ');
  const match = cols.map(c => `g.${c} = s.${c}`).join(' AND ');
  const res = await db.query(`
    INSERT INTO ${table} (snapshot_id, ${colList})
    SELECT $1, ${stgCols}
    FROM ${stgTable} s
    WHERE NOT EXISTS (SELECT 1 FROM ${table} g WHERE g.snapshot_id = $1 AND ${match})
    ON CONFLICT DO NOTHING
  `, [snapshotId]);
  return res.rowCount ?? 0;
}

const TARGET_NATURAL_MATCH =
  "s.policy_id = t.policy_id AND COALESCE(s.target_end_server_id, '') = COALESCE(t.target_end_server_id, '') AND s.target_server_raw = t.target_server_raw";

function sumEntity(counts: EntityChangeCounts): number {
  return counts.added + counts.updated + counts.removed;
}

function sumEdge(counts: EdgeChangeCounts): number {
  return counts.added + counts.removed;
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

  const detailsTruncated = isInitial ? false : await capturePreMergeDetails(db, snapshotId, runId);

  // 預先統計存活 policy_targets 的實質更新數（避免步驟 3 暫時解除 VM FK 干擾計數）。
  const preUpdatedTargets = isInitial ? 0 : (await db.query<{ cnt: number }>(`
    SELECT count(*)::int AS cnt
    FROM policy_targets t
    JOIN _stg_policy_targets s ON ${TARGET_NATURAL_MATCH}
    WHERE t.snapshot_id = $1
      AND ${distinctClause('t', 's', ['vm_id', 'target_server_key', 'target_match_status'])}
  `, [snapshotId])).rows[0]?.cnt ?? 0;

  // 1. Upsert users（先確保新帳號就位供所有子表 FK 參照）
  const usersUpsert = await upsertEntity(db, snapshotId, {
    table: 'users',
    stgTable: '_stg_users',
    keyCols: ['account_key'],
    insertCols: ['account_key', 'username'],
    updateCols: ['username'],
  });

  // 2. 刪除已移除的葉節點關聯
  const rdpGroupRemoved = await deleteMissing(db, snapshotId, isInitial, 'rdp_group_users', '_stg_rdp_group_users', ['vm_id', 'group_sid', 'user_key']);
  const adminGroupRemoved = await deleteMissing(db, snapshotId, isInitial, 'vm_admin_group_users', '_stg_vm_admin_group_users', ['vm_id', 'group_sid', 'user_key']);
  const userPoliciesRemoved = await deleteMissing(db, snapshotId, isInitial, 'user_policies', '_stg_user_policies', ['user_key', 'policy_id']);

  // 3. 刪除已移除的 policy_targets，並將指向即將移除 VM 的存活目標先設為 orphan 釋放 FK
  const targetsRemoved = await deleteMissing(db, snapshotId, isInitial, 'policy_targets', '_stg_policy_targets', TARGET_NATURAL_MATCH);
  if (!isInitial) {
    await db.query(`
      UPDATE policy_targets t
      SET vm_id = NULL, target_match_status = 'orphan'
      WHERE t.snapshot_id = $1
        AND t.vm_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM _stg_vms sv WHERE sv.vm_id = t.vm_id)
    `, [snapshotId]);
  }

  // 4. 刪除已移除或 principal_kind 變更須重建的 principals
  const rdpPrincipalsRemoved = await deleteMissing(db, snapshotId, isInitial, 'rdp_principals', '_stg_rdp_principals', ['vm_id', 'sid']);
  const rdpPrincipalsKindChanged = await deleteKindChanged(db, snapshotId, isInitial, 'rdp_principals', '_stg_rdp_principals');
  const adminPrincipalsRemoved = await deleteMissing(db, snapshotId, isInitial, 'vm_admin_principals', '_stg_vm_admin_principals', ['vm_id', 'sid']);
  const adminPrincipalsKindChanged = await deleteKindChanged(db, snapshotId, isInitial, 'vm_admin_principals', '_stg_vm_admin_principals');

  // 5. 刪除已移除的 policies 與 vms
  const policiesRemoved = await deleteMissing(db, snapshotId, isInitial, 'policies', '_stg_policies', ['policy_id']);
  const vmsRemoved = await deleteMissing(db, snapshotId, isInitial, 'vms', '_stg_vms', ['vm_id']);

  // 6. Upsert vms 與 policies（僅更新有實質差異的列）
  const vmsUpsert = await upsertEntity(db, snapshotId, {
    table: 'vms',
    stgTable: '_stg_vms',
    keyCols: ['vm_id'],
    insertCols: ['vm_id', 'hostname', 'host_key', 'scan_status', 'issues', 'admin_scan_complete'],
    updateCols: ['hostname', 'host_key', 'scan_status', 'issues', 'admin_scan_complete'],
  });
  const policiesUpsert = await upsertEntity(db, snapshotId, {
    table: 'policies',
    stgTable: '_stg_policies',
    keyCols: ['policy_id'],
    insertCols: ['policy_id', 'policy_name', 'role_id', 'role_name', 'policy_status'],
    updateCols: ['policy_name', 'role_id', 'role_name', 'policy_status'],
  });

  // 7. Upsert policy_targets（先更新有變更的存活目標，再補入新目標）
  if (!isInitial) {
    await db.query(`
      UPDATE policy_targets t
      SET vm_id = s.vm_id,
          target_server_key = s.target_server_key,
          target_match_status = s.target_match_status
      FROM _stg_policy_targets s
      WHERE t.snapshot_id = $1
        AND ${TARGET_NATURAL_MATCH}
        AND ${distinctClause('t', 's', ['vm_id', 'target_server_key', 'target_match_status'])}
    `, [snapshotId]);
  }
  const targetsAdded = (await db.query(`
    INSERT INTO policy_targets (snapshot_id, policy_id, vm_id, target_end_server_id, target_server_raw, target_server_key, target_match_status)
    SELECT $1, s.policy_id, s.vm_id, s.target_end_server_id, s.target_server_raw, s.target_server_key, s.target_match_status
    FROM _stg_policy_targets s
    WHERE NOT EXISTS (
      SELECT 1 FROM policy_targets t
      WHERE t.snapshot_id = $1 AND ${TARGET_NATURAL_MATCH}
    )
  `, [snapshotId])).rowCount ?? 0;

  // 8. Upsert rdp_principals 與 vm_admin_principals
  const principalCols = ['vm_id', 'sid', 'principal_name', 'principal_kind', 'user_key', 'principal_source'] as const;
  const principalUpdateCols = ['principal_name', 'user_key', 'principal_source'] as const;
  const rdpPrincipalsUpsert = await upsertEntity(db, snapshotId, {
    table: 'rdp_principals',
    stgTable: '_stg_rdp_principals',
    keyCols: ['vm_id', 'sid'],
    insertCols: principalCols,
    updateCols: principalUpdateCols,
  });
  const adminPrincipalsUpsert = await upsertEntity(db, snapshotId, {
    table: 'vm_admin_principals',
    stgTable: '_stg_vm_admin_principals',
    keyCols: ['vm_id', 'sid'],
    insertCols: principalCols,
    updateCols: principalUpdateCols,
  });

  // 9. 插入新增的葉節點關聯（僅寫入差異列，member_count 觸發器僅針對差異量增量更新）
  const rdpGroupAdded = await insertMissingEdges(db, snapshotId, 'rdp_group_users', '_stg_rdp_group_users', ['vm_id', 'group_sid', 'user_key']);
  const adminGroupAdded = await insertMissingEdges(db, snapshotId, 'vm_admin_group_users', '_stg_vm_admin_group_users', ['vm_id', 'group_sid', 'user_key']);
  const userPoliciesAdded = await insertMissingEdges(db, snapshotId, 'user_policies', '_stg_user_policies', ['user_key', 'policy_id']);

  // 10. 清除不再存在的 users（全部子表參照均已移除）
  const usersRemoved = await deleteMissing(db, snapshotId, isInitial, 'users', '_stg_users', ['account_key']);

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

const GRANT_DATA_COLS = [
  'policy_name', 'ps_computer_name', 'group_name', 'member_name', 'user_key',
  'is_admin', 'target_match_status', 'policy_match_status',
] as const;
const GRANT_COMPARE_COLS = [
  'policy_name', 'ps_computer_name', 'group_name', 'member_name',
  'is_admin', 'target_match_status', 'policy_match_status',
] as const;

/** 於 materialize_snapshot_grants 完成後單次掃描比對有效授權交集（Policy ∩ VM ∩ Windows RDP）並寫入 sync_changes。 */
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
    return { ...summary, grants: { added, updated: 0, removed: 0 } };
  }

  const row = (await db.query<{ added: number; updated: number; removed: number; inserted_count: number }>(`
    WITH cur_g AS (
      SELECT policy_id, policy_name, vm_id, ps_computer_name, target_server_raw,
             rdp_id, group_name, user_key, member_name, is_admin,
             target_match_status, policy_match_status
      FROM snapshot_grants
      WHERE snapshot_id = $1 AND user_key IS NOT NULL
    ),
    diff AS (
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
        CASE WHEN prev.user_key IS NOT NULL THEN ${jsonbObject('prev', GRANT_DATA_COLS)} END AS before_data,
        CASE WHEN cur.user_key IS NOT NULL THEN ${jsonbObject('cur', GRANT_DATA_COLS)} END AS after_data,
        COALESCE(cur.user_key, prev.user_key) AS sort_user,
        COALESCE(cur.ps_computer_name, prev.ps_computer_name, '') AS sort_host,
        COALESCE(cur.policy_name, prev.policy_name) AS sort_policy
      FROM _stg_prev_grants prev
      FULL OUTER JOIN cur_g cur
        ON cur.policy_id = prev.policy_id
       AND COALESCE(cur.vm_id, '') = COALESCE(prev.vm_id, '')
       AND COALESCE(cur.rdp_id, '') = COALESCE(prev.rdp_id, '')
       AND cur.user_key = prev.user_key
      WHERE prev.user_key IS NULL OR cur.user_key IS NULL
         OR ${distinctClause('prev', 'cur', GRANT_COMPARE_COLS)}
    ),
    inserted AS (
      INSERT INTO sync_changes (run_id, entity_type, change_type, entity_key, display_name, before_data, after_data)
      SELECT $2::bigint, 'grant', change_type, entity_key, display_name, before_data, after_data
      FROM diff
      ORDER BY sort_user, sort_host, sort_policy
      LIMIT $3
      RETURNING 1
    )
    SELECT
      count(*) FILTER (WHERE change_type = 'added')::int AS added,
      count(*) FILTER (WHERE change_type = 'updated')::int AS updated,
      count(*) FILTER (WHERE change_type = 'removed')::int AS removed,
      (SELECT count(*)::int FROM inserted) AS inserted_count
    FROM diff
  `, [snapshotId, runId, MAX_DETAILS_PER_ENTITY])).rows[0] ?? { added: 0, updated: 0, removed: 0, inserted_count: 0 };

  const truncated = Boolean(summary.details_truncated) || row.inserted_count >= MAX_DETAILS_PER_ENTITY;
  return {
    ...summary,
    ...(truncated ? { details_truncated: true } : {}),
    grants: { added: row.added, updated: row.updated, removed: row.removed },
  };
}

export function serializeSyncRun(row: SyncRunDbRow): SyncRunRow {
  return {
    ...row,
    scheduled_for: toIsoString(row.scheduled_for),
    started_at: toIsoString(row.started_at) ?? '',
    finished_at: toIsoString(row.finished_at),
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
    ? await db.query<SyncRunDbRow>(`SELECT ${SYNC_RUN_COLUMNS} FROM sync_runs WHERE id = $1`, [query.runId])
    : await db.query<SyncRunDbRow>(`SELECT ${SYNC_RUN_COLUMNS} FROM sync_runs WHERE status IN ('SUCCESS', 'PARTIAL') ORDER BY id DESC LIMIT 1`);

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
      created_at: toIsoString(row.created_at) ?? '',
    })),
    total,
    page: query.page,
    page_size: query.pageSize,
    page_count: Math.max(1, Math.ceil(total / query.pageSize)),
  };
}
