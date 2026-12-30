import type { Pool, PoolClient } from 'pg';
import type { SyncChangeSummary } from './api-contract.ts';
import { captureSnapshotUsers } from './sdp.ts';
import { refreshSnapshotSummary } from './search.ts';
import {
  analyzeStagingTables,
  dropStagingTables,
  mergeStagedIntoLive,
  prepareStagingTables,
  recordGrantChanges,
} from './sync-merge.ts';
import type { Group, Principal, ServerScan } from './rpc.ts';
import type { Account, Policy, VM, ZenteraUser, readInventory } from './zentera.ts';

type Windows = {
  scan(vm: VM): Promise<ServerScan>;
  expand(scan: ServerScan, group: Group): Promise<{ users: Account[]; issues: string[] }>;
};
type Sources = {
  discover(): Promise<ReturnType<typeof readInventory>>;
  withWindows<T>(work: (windows: Windows) => Promise<T>): Promise<T>;
  loadPolicies(report: (processed: number, total: number) => void): Promise<{ policies: Policy[]; users: ZenteraUser[] }>;
};
type Published = { status: 'SUCCESS' | 'PARTIAL'; diagnostics: Record<string, unknown> };
export type SnapshotResult =
  | { status: 'BUSY' | 'EXISTS' }
  | { id: string; runId: string; status: 'SUCCESS' | 'PARTIAL' | 'FAILED'; changeSummary?: SyncChangeSummary };
export type CollectionPhase = 'PREPARE' | 'INVENTORY' | 'DOMAIN' | 'SCAN' | 'SAVE_RDP' | 'GROUPS' | 'POLICIES' | 'PUBLISH';
export type CollectionProgress = (phase: CollectionPhase, counts?: {
  processed: number; total: number; problems: number;
}) => void;
export type CollectionState = {
  phase: CollectionPhase;
  counts?: Parameters<CollectionProgress>[1];
  status: 'RUNNING' | SnapshotResult['status'];
  snapshotId?: string;
  startedAt: number;
  phaseStartedAt: number;
  updatedAt: number;
};

async function withShortTx<T>(db: PoolClient, work: () => Promise<T>): Promise<T> {
  await db.query('BEGIN');
  try {
    const result = await work();
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try { await db.query('ROLLBACK'); } catch { /* 外層負責釋放或標記連線失效。 */ }
    throw error;
  }
}

/**
 * 單一即時快照＋增量更新同步管線：
 * 1. 於連線私有的 TEMP staging 表（_stg_*）完成網路採集（零 WAL、零鎖定正式表）。
 * 2. 於單一原子交易內以集合式 diff + upsert + delete 僅更新異動資料至唯一 is_live 快照，並寫入 sync_runs／sync_changes 變更紀錄。
 * 3. 若任何階段（含 ANALYZE）失敗，交易完整回滾、既有即時快照維持原狀，僅於 sync_runs 紀錄 FAILED。
 */
export async function runSnapshot(pool: Pool, scheduledFor: string | null,
  collect: (db: PoolClient, id: string) => Promise<Published>): Promise<SnapshotResult> {
  const db = await pool.connect();
  let locked = false;
  let destroy = false;
  try {
    const lock = await db.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(154213, 2) AS locked');
    if (!lock.rows[0].locked) return { status: 'BUSY' };
    locked = true;

    const existingLive = await db.query<{ id: string }>(
      `SELECT id FROM snapshots WHERE status IN ('SUCCESS', 'PARTIAL') ORDER BY is_live DESC, id DESC LIMIT 1`,
    );
    const initialLiveId = existingLive.rows[0]?.id ?? null;

    const createdRun = await db.query<{ id: string; started_at: Date }>(
      `INSERT INTO sync_runs (snapshot_id, scheduled_for, status)
       VALUES ($1, $2, 'RUNNING')
       ON CONFLICT (scheduled_for) DO NOTHING
       RETURNING id, started_at`,
      [initialLiveId, scheduledFor],
    );
    if (!createdRun.rows.length) return { status: 'EXISTS' };
    const { id: runId, started_at: runStartedAt } = createdRun.rows[0];

    let committedLiveId = initialLiveId;
    let finalSummary: SyncChangeSummary | undefined;
    let result: { status: 'SUCCESS' | 'PARTIAL' | 'FAILED'; diagnostics: Record<string, unknown> };
    try {
      await prepareStagingTables(db);
      result = await collect(db, committedLiveId ?? runId);
      await analyzeStagingTables(db);

      let shouldAnalyzeGrants = false;
      let txLiveId = committedLiveId;
      await withShortTx(db, async () => {
        const lockedLive = await db.query<{ id: string; status: string; revision: string; grants_materialized: boolean }>(
          `SELECT id, status, revision, grants_materialized
           FROM snapshots
           WHERE status IN ('SUCCESS', 'PARTIAL')
           ORDER BY is_live DESC, id DESC
           LIMIT 1
           FOR UPDATE`,
        );

        let isInitial = false;
        let prevStatus: string | null = null;
        let prevRevision: string | null = null;
        let wasMaterialized = false;

        if (lockedLive.rows.length) {
          txLiveId = lockedLive.rows[0].id;
          prevStatus = lockedLive.rows[0].status;
          prevRevision = lockedLive.rows[0].revision;
          wasMaterialized = Boolean(lockedLive.rows[0].grants_materialized);
        } else {
          isInitial = true;
          const inserted = await db.query<{ id: string; revision: string }>(
            `INSERT INTO snapshots (scheduled_for, started_at, status, is_live)
             VALUES ($1, $2, 'RUNNING', true)
             RETURNING id, revision`,
            [scheduledFor, runStartedAt],
          );
          txLiveId = inserted.rows[0].id;
          prevRevision = inserted.rows[0].revision;
        }

        const merged = await mergeStagedIntoLive(db, txLiveId, runId, isInitial);

        if (isInitial || merged.totalEvidenceChanges > 0 || !wasMaterialized) {
          // 發布前更新規劃器統計：若受鎖阻塞則於交易內拋錯並完整回滾，上一份即時快照維持不受影響。
          await stage('快照查詢統計更新失敗', () => db.query(`ANALYZE
            ddp.vms, ddp.users, ddp.rdp_principals, ddp.rdp_group_users,
            ddp.policies, ddp.policy_targets, ddp.user_policies,
            ddp.vm_admin_principals, ddp.vm_admin_group_users`));
          await db.query('SELECT ddp.materialize_snapshot_grants($1)', [txLiveId]);
          await refreshSnapshotSummary(db, txLiveId);
          shouldAnalyzeGrants = true;
        }

        finalSummary = (isInitial || merged.totalEvidenceChanges > 0)
          ? await recordGrantChanges(db, txLiveId, runId, isInitial, merged.summary)
          : merged.summary;

        await captureSnapshotUsers(db, txLiveId);
        if (result.status === 'SUCCESS') {
          await db.query(
            `DELETE FROM explorer_user e
             WHERE e.status = 'Active'
               AND e.removed_ad_groups = '{}'::text[]
               AND NOT EXISTS (
                 SELECT 1 FROM users u WHERE u.snapshot_id=$1 AND u.account_key=e.user_key
               )
               AND NOT EXISTS (
                 SELECT 1 FROM vm_role_assignments r WHERE r.user_key=e.user_key
               )`,
            [txLiveId],
          );
        }

        const rotateRevision = isInitial || merged.totalEvidenceChanges > 0 || prevStatus !== result.status;
        const updatedSnap = await db.query<{ revision: string }>(
          `UPDATE snapshots
           SET status = $2,
               diagnostics = $3,
               scheduled_for = COALESCE($4, scheduled_for),
               started_at = $5,
               finished_at = clock_timestamp(),
               is_live = true,
               last_sync_run_id = $6,
               revision = CASE WHEN $7 THEN gen_random_uuid() ELSE revision END
           WHERE id = $1
           RETURNING revision`,
          [txLiveId, result.status, result.diagnostics, scheduledFor, runStartedAt, runId, rotateRevision],
        );
        const revision = updatedSnap.rows[0]?.revision ?? prevRevision;

        await db.query(
          `UPDATE sync_runs
           SET snapshot_id = $2,
               status = $3,
               revision = $4,
               diagnostics = $5,
               change_summary = $6,
               finished_at = clock_timestamp()
           WHERE id = $1`,
          [runId, txLiveId, result.status, revision, result.diagnostics, finalSummary],
        );
      });
      committedLiveId = txLiveId;

      if (shouldAnalyzeGrants) {
        await db.query('ANALYZE ddp.snapshot_grants').catch(() => {});
      }
    } catch (error) {
      result = { status: 'FAILED', diagnostics: {
        error: error instanceof CollectionError ? error.message : '採集失敗，請檢查 zCenter、RPC 與 PostgreSQL 設定',
      } };
      console.error('快照採集失敗', error instanceof Error ? error.name : 'UnknownError',
        typeof error === 'object' && error && 'code' in error ? error.code : '');
      // 單一即時快照完全不受影響，僅於 sync_runs 紀錄失敗結果。
      await withShortTx(db, async () => {
        await db.query(
          `UPDATE sync_runs
           SET status = $2,
               diagnostics = $3,
               finished_at = clock_timestamp()
           WHERE id = $1`,
          [runId, result.status, result.diagnostics],
        );
      });
    } finally {
      await dropStagingTables(db).catch(() => { destroy = true; });
    }
    return {
      id: committedLiveId ?? runId,
      runId,
      status: result.status,
      ...(finalSummary ? { changeSummary: finalSummary } : {}),
    };
  } catch (error) {
    destroy = true;
    throw error;
  } finally {
    if (locked && !destroy) {
      try { await db.query('SELECT pg_advisory_unlock(154213, 2)'); } catch { destroy = true; }
    }
    db.release(destroy);
  }
}

class CollectionError extends Error {}

async function stage<T>(label: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof CollectionError) throw error;
    throw new CollectionError(label, { cause: error });
  }
}

async function insertStagedUsers(db: PoolClient, accounts: { accountKey: string; username: string }[]) {
  if (!accounts.length) return;
  await db.query(`INSERT INTO _stg_users (account_key, username)
    SELECT "accountKey", username FROM jsonb_to_recordset($1) AS u("accountKey" text, username text)
    ON CONFLICT (account_key) DO UPDATE SET username = EXCLUDED.username`, [JSON.stringify(accounts)]);
}

async function updateStagedVM(db: PoolClient, vm: VM, issues: string[], adminComplete = false, status = issues.length ? 'PARTIAL' : 'SCANNED') {
  await db.query('UPDATE _stg_vms SET scan_status=$2, issues=$3, admin_scan_complete=$4 WHERE vm_id=$1',
    [vm.vmId, status, JSON.stringify(issues.slice(0, 100)), adminComplete]);
}

export function classifyPrincipalSource(
  principal: Principal,
  scan: Pick<ServerScan, 'adSid' | 'localSid'>,
): 'ActiveDirectory' | 'Local' | null {
  if (scan.adSid && principal.sid.startsWith(scan.adSid + '-')) return 'ActiveDirectory';
  if (
    principal.sid.startsWith('S-1-5-32-') ||
    (scan.localSid && principal.sid.startsWith(scan.localSid + '-')) ||
    (principal.kind === 'USER' && principal.user.accountKey.startsWith('local:'))
  ) {
    return 'Local';
  }
  return null;
}

async function saveStagedPrincipals(db: PoolClient, vm: VM, scan: ServerScan) {
  const adminPrincipals = scan.adminPrincipals ?? [];
  const directUsers = [...scan.principals, ...adminPrincipals].flatMap(p => p.kind === 'USER' ? [p.user] : []);
  await insertStagedUsers(db, [...new Map(directUsers.map(u => [u.accountKey, u])).values()]);
  await db.query(`INSERT INTO _stg_rdp_principals (vm_id, sid, principal_name, principal_kind, user_key, principal_source)
    SELECT $1, sid, name, kind, user_key, source FROM jsonb_to_recordset($2) AS r(sid text, name text, kind text, user_key text, source text)
    ON CONFLICT (vm_id, sid) DO UPDATE SET
      principal_name = EXCLUDED.principal_name,
      principal_kind = EXCLUDED.principal_kind,
      user_key = EXCLUDED.user_key,
      principal_source = EXCLUDED.principal_source`,
  [vm.vmId, JSON.stringify(scan.principals.map(p => ({
    sid: p.sid, name: p.name, kind: p.kind, user_key: p.kind === 'USER' ? p.user.accountKey : null,
    source: classifyPrincipalSource(p, scan),
  })))]);
  if (adminPrincipals.length) {
    await db.query(`INSERT INTO _stg_vm_admin_principals (vm_id, sid, principal_name, principal_kind, user_key, principal_source)
      SELECT $1, sid, name, kind, user_key, source FROM jsonb_to_recordset($2) AS r(sid text, name text, kind text, user_key text, source text)
      ON CONFLICT (vm_id, sid) DO UPDATE SET
        principal_name = EXCLUDED.principal_name,
        principal_kind = EXCLUDED.principal_kind,
        user_key = EXCLUDED.user_key,
        principal_source = EXCLUDED.principal_source`,
    [vm.vmId, JSON.stringify(adminPrincipals.map(p => ({
      sid: p.sid, name: p.name, kind: p.kind, user_key: p.kind === 'USER' ? p.user.accountKey : null,
      source: classifyPrincipalSource(p, scan),
    })))]);
  }
}

type GroupMember = Account & { groupSid: string };

async function saveStagedGroupMembers(db: PoolClient, vm: VM, members: GroupMember[]) {
  if (!members.length) return;
  await insertStagedUsers(db, [...new Map(members.map(member => [member.accountKey, member])).values()]);
  await db.query(`INSERT INTO _stg_rdp_group_users (vm_id, group_sid, user_key)
    SELECT $1, "groupSid", "accountKey" FROM jsonb_to_recordset($2) AS r("groupSid" text, "accountKey" text)
    ON CONFLICT DO NOTHING`, [vm.vmId, JSON.stringify(members)]);
}

async function saveStagedAdminGroupMembers(db: PoolClient, vm: VM, members: GroupMember[]) {
  if (!members.length) return;
  await insertStagedUsers(db, [...new Map(members.map(member => [member.accountKey, member])).values()]);
  await db.query(`INSERT INTO _stg_vm_admin_group_users (vm_id, group_sid, user_key)
    SELECT $1, "groupSid", "accountKey" FROM jsonb_to_recordset($2) AS r("groupSid" text, "accountKey" text)
    ON CONFLICT DO NOTHING`, [vm.vmId, JSON.stringify(members)]);
}

async function saveStagedPolicies(db: PoolClient, vms: VM[], policies: Policy[], users: ZenteraUser[]) {
  const byId = new Map(vms.map(vm => [vm.vmId, vm]));
  const byHost = new Map(vms.map(vm => [vm.hostKey, vm]));
  await insertStagedUsers(db, users);
  for (let offset = 0; offset < policies.length; offset += 250) {
    const batch = policies.slice(offset, offset + 250);
    const records = batch.map(({ policyId, name, roleId, roleName, status }) => ({ policyId, name, roleId, roleName, status }));
    await db.query(`INSERT INTO _stg_policies (policy_id, policy_name, role_id, role_name, policy_status)
      SELECT "policyId", name, "roleId", "roleName", status
      FROM jsonb_to_recordset($1) AS p("policyId" text, name text, "roleId" text, "roleName" text, status text)
      ON CONFLICT (policy_id) DO UPDATE SET
        policy_name = EXCLUDED.policy_name,
        role_id = EXCLUDED.role_id,
        role_name = EXCLUDED.role_name,
        policy_status = EXCLUDED.policy_status`,
    [JSON.stringify(records)]);
    const targets = batch.flatMap(policy => [...new Map(policy.targets.map(target => [
      JSON.stringify([target.endServerId, target.hostname]), target,
    ])).values()].map(target => {
      // 有端點 ID 的 ACL 只用 ID 比對，保留未命中的原始目標。
      const vm = target.endServerId ? byId.get(target.endServerId) : byHost.get(target.hostKey ?? '');
      const status = !vm ? 'orphan' : vm.hostname.toLowerCase() === target.hostname.toLowerCase()
        ? 'matched_exact' : 'matched_normalized';
      return { ...target, policyId: policy.policyId, vmId: vm?.vmId, status };
    }));
    for (let start = 0; start < targets.length; start += 5000) {
      await db.query(`INSERT INTO _stg_policy_targets (policy_id, vm_id, target_end_server_id,
        target_server_raw, target_server_key, target_match_status)
        SELECT "policyId", "vmId", "endServerId", hostname, "hostKey", status
        FROM jsonb_to_recordset($1) AS r("policyId" text, "vmId" text, "endServerId" text, hostname text, "hostKey" text, status text)
        ON CONFLICT (policy_id, COALESCE(target_end_server_id, ''), target_server_raw) DO NOTHING`,
      [JSON.stringify(targets.slice(start, start + 5000))]);
    }
  }
  for (let start = 0; start < users.length; start += 500) {
    const accounts = users.slice(start, start + 500).map(({ accountKey, roleIds }) => ({ accountKey, roleIds }));
    await db.query(`INSERT INTO _stg_user_policies (user_key, policy_id)
      SELECT u."accountKey", p.policy_id
      FROM jsonb_to_recordset($1) AS u("accountKey" text, "roleIds" text[])
      CROSS JOIN LATERAL unnest(u."roleIds") AS role(id)
      JOIN _stg_policies p ON p.role_id = role.id
      ON CONFLICT DO NOTHING`, [JSON.stringify(accounts)]);
  }
}

export async function collectInto(db: PoolClient, _id: string, sources: Sources,
  progress: CollectionProgress = () => {}): Promise<Published> {
  progress('INVENTORY');
  const inventory = await sources.discover();
  const { vms, offline, rejected, onlineVerified } = inventory;
  if (!vms.length && rejected.length) throw new CollectionError('沒有可安全辨識的 VM，請檢查主機名與 DNS 尾綴');

  // 以短交易分批寫入連線私有 _stg_* 表：不長開交易、不鎖定正式表，且控制單機常駐記憶體。
  await withShortTx(db, async () => {
    await db.query(`INSERT INTO _stg_vms (vm_id, hostname, host_key, scan_status)
      SELECT "vmId", hostname, "hostKey", 'PENDING'
      FROM jsonb_to_recordset($1) AS r("vmId" text, hostname text, "hostKey" text)`, [JSON.stringify(vms)]);
  });

  let failed = 0;
  let incomplete = 0;
  if (vms.length) {
    progress('DOMAIN');
    await stage('Windows RPC 採集失敗，請檢查 AD 認證、網域與 DNS 設定', () => sources.withWindows(async windows => {
      const results = new Map<VM, ServerScan>();
      let next = 0;
      let processed = 0;
      progress('SCAN', { processed, total: vms.length, problems: failed });
      async function scanNext() {
        while (next < vms.length) {
          const vm = vms[next++];
          try {
            results.set(vm, await windows.scan(vm));
          } catch {
            failed++;
          }
          progress('SCAN', { processed: ++processed, total: vms.length, problems: failed });
        }
      }
      await Promise.all([scanNext(), scanNext()]);
      if (!results.size) throw new CollectionError('所有 VM 的 DNS 或 Windows RPC 查詢均失敗');

      progress('SAVE_RDP');
      await withShortTx(db, async () => {
        for (const vm of vms) {
          const scan = results.get(vm);
          if (scan) await saveStagedPrincipals(db, vm, scan);
          else await updateStagedVM(db, vm, ['DNS_OR_RPC_FAILED'], false, 'FAILED');
        }
      });

      let groups = 0;
      let groupProblems = 0;
      const total = [...results.values()].reduce((sum, scan) =>
        sum +
        scan.principals.filter(principal => principal.kind === 'GROUP').length +
        (scan.adminPrincipals ?? []).filter(principal => principal.kind === 'GROUP').length, 0);
      progress('GROUPS', { processed: 0, total, problems: 0 });
      for (const vm of vms) {
        const scan = results.get(vm);
        if (!scan) continue;
        scan.timeout = Date.now() + 180_000;
        let members: GroupMember[] = [];
        for (const group of scan.principals) {
          if (group.kind !== 'GROUP') continue;
          const { users, issues } = await windows.expand(scan, group);
          if (issues.length) groupProblems++;
          progress('GROUPS', { processed: ++groups, total, problems: groupProblems });
          for (const user of users) members.push({ ...user, groupSid: group.sid });
          if (members.length >= 5000) {
            const batch = members;
            members = [];
            await withShortTx(db, () => saveStagedGroupMembers(db, vm, batch));
          }
          scan.issues.push(...issues);
        }
        let adminComplete = scan.adminPrincipals !== undefined && !scan.issues.some(issue => issue.startsWith('ADMIN_'));
        let adminMembers: GroupMember[] = [];
        for (const group of scan.adminPrincipals ?? []) {
          if (group.kind !== 'GROUP') continue;
          const { users, issues } = await windows.expand(scan, group);
          if (issues.length) {
            groupProblems++;
            adminComplete = false;
          }
          progress('GROUPS', { processed: ++groups, total, problems: groupProblems });
          for (const user of users) adminMembers.push({ ...user, groupSid: group.sid });
          if (adminMembers.length >= 5000) {
            const batch = adminMembers;
            adminMembers = [];
            await withShortTx(db, () => saveStagedAdminGroupMembers(db, vm, batch));
          }
          scan.issues.push(...issues);
        }
        await withShortTx(db, async () => {
          await saveStagedGroupMembers(db, vm, members);
          await saveStagedAdminGroupMembers(db, vm, adminMembers);
          await updateStagedVM(db, vm, scan.issues, adminComplete);
        });
        if (scan.issues.length) incomplete++;
        results.delete(vm);
      }
    }));
  }
  progress('POLICIES');
  const { policies, users } = await stage('zCenter Policy、ACL 或使用者角色採集失敗', () =>
    sources.loadPolicies((processed, total) => progress('POLICIES', { processed, total, problems: 0 })));
  progress('PUBLISH');
  await withShortTx(db, () => saveStagedPolicies(db, vms, policies, users));
  return { status: failed || incomplete || rejected.length ? 'PARTIAL' : 'SUCCESS', diagnostics: {
    scannedScope: onlineVerified ? 'ONLINE' : 'INVENTORY', principalSourceRecorded: true, candidateVms: vms.length,
    offlineVms: offline, failedVms: failed, incompleteVms: incomplete,
    rejectedVms: rejected.length, rejected: rejected.slice(0, 100),
  } };
}

export async function collectSources(db: PoolClient, id: string, sources: Sources, progress?: CollectionProgress) {
  return collectInto(db, id, {
    ...sources,
    discover: () => stage('VM 清單無法使用，請檢查 zCenter 與清單設定', sources.discover),
  }, progress);
}
