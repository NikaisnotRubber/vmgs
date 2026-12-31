import type { Pool, PoolClient } from 'pg';
import type { SyncChangeSummary } from './api-contract.ts';
import { ADVISORY_LOCKS, LIVE_SNAPSHOT_ID_SQL, withAdvisoryLock, withClientTransaction } from './db.ts';
import { captureSnapshotUsers } from './sdp.ts';
import { refreshSnapshotSummary } from './search.ts';
import {
  analyzeStagingTables,
  dropStagingTables,
  mergeStagedIntoLive,
  prepareStagingTables,
  recordGrantChanges,
  snapshotPrevGrants,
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

/**
 * 單一即時快照＋增量更新同步管線：
 * 1. 於連線私有的 TEMP staging 表（_stg_*）完成網路採集（零 WAL、零鎖定正式表）。
 * 2. 於單一原子交易內以集合式 diff + upsert + delete 僅更新異動資料至唯一 is_live 快照，並寫入 sync_runs／sync_changes 變更紀錄。
 * 3. 若採集或發布交易失敗，既有即時快照維持原狀，僅於 sync_runs 紀錄 FAILED。
 */
export function runSnapshot(pool: Pool, scheduledFor: string | null,
  collect: (db: PoolClient, id: string) => Promise<Published>): Promise<SnapshotResult> {
  return withAdvisoryLock<SnapshotResult>(pool, ADVISORY_LOCKS.SNAPSHOT, async db => {
    const existingLive = await db.query<{ id: string }>(LIVE_SNAPSHOT_ID_SQL);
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

    try {
      await prepareStagingTables(db);
      const result = await collect(db, initialLiveId ?? runId);
      await analyzeStagingTables(db);

      const published = await withClientTransaction(db, async () => {
        const lockedLive = await db.query<{ id: string; status: string; revision: string; grants_materialized: boolean }>(
          `SELECT id, status, revision, grants_materialized
           FROM snapshots
           WHERE status IN ('SUCCESS', 'PARTIAL')
           ORDER BY is_live DESC, id DESC
           LIMIT 1
           FOR UPDATE`,
        );

        const previous = lockedLive.rows.at(0);
        const isInitial = !previous;
        const live = previous ?? (await db.query<{ id: string; revision: string }>(
          `INSERT INTO snapshots (scheduled_for, started_at, status, is_live)
           VALUES ($1, $2, 'RUNNING', true)
           RETURNING id, revision`,
          [scheduledFor, runStartedAt],
        )).rows[0];
        const merged = await mergeStagedIntoLive(db, live.id, runId, isInitial);
        const evidenceChanged = isInitial || merged.total_changes > 0;
        const rebuildGrants = evidenceChanged || !previous?.grants_materialized;
        if (!isInitial && evidenceChanged) await snapshotPrevGrants(db, live.id);

        if (rebuildGrants) {
          // 發布前更新規劃器統計：若受鎖阻塞則於交易內拋錯並完整回滾，上一份即時快照維持不受影響。
          await stage('快照查詢統計更新失敗', () => db.query(`ANALYZE
            ddp.vms, ddp.users, ddp.rdp_principals, ddp.rdp_group_users,
            ddp.policies, ddp.policy_targets, ddp.user_policies,
            ddp.vm_admin_principals, ddp.vm_admin_group_users`));
          await db.query('SELECT ddp.materialize_snapshot_grants($1)', [live.id]);
          await refreshSnapshotSummary(db, live.id, true);
        }

        const changeSummary = evidenceChanged
          ? await recordGrantChanges(db, live.id, runId, isInitial, merged)
          : merged;

        await captureSnapshotUsers(db, live.id);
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
            [live.id],
          );
        }

        const rotateRevision = evidenceChanged || previous?.status !== result.status;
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
          [live.id, result.status, result.diagnostics, scheduledFor, runStartedAt, runId, rotateRevision],
        );
        const revision = updatedSnap.rows[0]?.revision ?? live.revision;

        await db.query(
          `UPDATE sync_runs
           SET snapshot_id = $2,
               status = $3,
               revision = $4,
               diagnostics = $5,
               change_summary = $6,
               finished_at = clock_timestamp()
           WHERE id = $1`,
          [runId, live.id, result.status, revision, result.diagnostics, changeSummary],
        );
        return { id: live.id, changeSummary, rebuildGrants };
      });
      if (published.rebuildGrants) {
        await db.query('ANALYZE ddp.snapshot_grants').catch(() => {});
      }
      return { id: published.id, runId, status: result.status, changeSummary: published.changeSummary };
    } catch (error) {
      const diagnostics = {
        error: error instanceof CollectionError ? error.message : '採集失敗，請檢查 zCenter、RPC 與 PostgreSQL 設定',
      };
      console.error('快照採集失敗', error instanceof Error ? error.name : 'UnknownError',
        typeof error === 'object' && error && 'code' in error ? error.code : '');
      // 單一即時快照完全不受影響，僅於 sync_runs 紀錄失敗結果。
      await db.query(
        `UPDATE sync_runs SET status = 'FAILED', diagnostics = $2, finished_at = clock_timestamp()
         WHERE id = $1`,
        [runId, diagnostics],
      );
      return { id: initialLiveId ?? runId, runId, status: 'FAILED' };
    } finally {
      await dropStagingTables(db).catch(() => {});
    }
  }, () => ({ status: 'BUSY' }));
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

const STAGING_BATCH_SIZE = 5000;

function* batches<T>(rows: readonly T[], size = STAGING_BATCH_SIZE) {
  for (let start = 0; start < rows.length; start += size) yield rows.slice(start, start + size);
}

async function insertStagedUsers(db: PoolClient, accounts: Account[]) {
  for (const chunk of batches(accounts)) {
    await db.query(`INSERT INTO _stg_users (account_key, username)
      SELECT "accountKey", username FROM jsonb_to_recordset($1) AS u("accountKey" text, username text)
      ON CONFLICT (account_key) DO UPDATE SET username = EXCLUDED.username`,
    [JSON.stringify(chunk)]);
  }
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

type StagedPrincipalRow = {
  vmId: string;
  sid: string;
  name: string;
  kind: Principal['kind'];
  user_key: string | null;
  source: ReturnType<typeof classifyPrincipalSource>;
};

async function insertStagedPrincipals(
  db: PoolClient,
  table: '_stg_rdp_principals' | '_stg_vm_admin_principals',
  rows: StagedPrincipalRow[],
) {
  for (const chunk of batches(rows)) {
    await db.query(`INSERT INTO ${table} (vm_id, sid, principal_name, principal_kind, user_key, principal_source)
      SELECT "vmId", sid, name, kind, user_key, source
      FROM jsonb_to_recordset($1) AS r("vmId" text, sid text, name text, kind text, user_key text, source text)
      ON CONFLICT (vm_id, sid) DO UPDATE SET
        principal_name = EXCLUDED.principal_name,
        principal_kind = EXCLUDED.principal_kind,
        user_key = EXCLUDED.user_key,
        principal_source = EXCLUDED.principal_source`,
    [JSON.stringify(chunk)]);
  }
}

async function stageDirectMembers(db: PoolClient, vms: VM[], scans: Map<VM, ServerScan>) {
  const users = new Map<string, Account>();
  const rdp: StagedPrincipalRow[] = [];
  const admins: StagedPrincipalRow[] = [];
  let groups = 0;
  for (const vm of vms) {
    const scan = scans.get(vm);
    if (!scan) continue;
    for (const [principals, rows] of [[scan.principals, rdp], [scan.adminPrincipals ?? [], admins]] as const) {
      for (const p of principals) {
        if (p.kind === 'USER') users.set(p.user.accountKey, p.user);
        else groups++;
        rows.push({
          vmId: vm.vmId, sid: p.sid, name: p.name, kind: p.kind,
          user_key: p.kind === 'USER' ? p.user.accountKey : null,
          source: classifyPrincipalSource(p, scan),
        });
      }
    }
  }
  await withClientTransaction(db, async () => {
    await insertStagedUsers(db, [...users.values()]);
    await insertStagedPrincipals(db, '_stg_rdp_principals', rdp);
    await insertStagedPrincipals(db, '_stg_vm_admin_principals', admins);
  });
  return groups;
}

type StagedHost = VM & {
  status: 'FAILED' | 'PARTIAL' | 'SCANNED';
  issues: string[];
  adminComplete: boolean;
};
type GroupMember = { vmId: string; groupSid: string; accountKey: string };

async function insertGroupMembers(
  db: PoolClient,
  table: '_stg_rdp_group_users' | '_stg_vm_admin_group_users',
  members: GroupMember[],
) {
  if (!members.length) return;
  await db.query(`INSERT INTO ${table} (vm_id, group_sid, user_key)
    SELECT "vmId", "groupSid", "accountKey" FROM jsonb_to_recordset($1) AS r("vmId" text, "groupSid" text, "accountKey" text)
    ON CONFLICT DO NOTHING`, [JSON.stringify(members)]);
}

/** 跨 VM 批次寫入成員與最終掃描狀態。等待 Windows 回應時不占用交易。 */
async function stageGroupMembers(
  db: PoolClient, windows: Windows, vms: VM[], scans: Map<VM, ServerScan>,
  total: number, progress: CollectionProgress,
) {
  const users = new Map<string, Account>();
  const rdp: GroupMember[] = [];
  const admins: GroupMember[] = [];
  const hosts: StagedHost[] = [];
  let processed = 0;
  let problems = 0;
  let incomplete = 0;
  progress('GROUPS', { processed, total, problems });

  async function flush() {
    if (!hosts.length && !rdp.length && !admins.length) return;
    await withClientTransaction(db, async () => {
      await insertStagedUsers(db, [...users.values()]);
      await insertGroupMembers(db, '_stg_rdp_group_users', rdp);
      await insertGroupMembers(db, '_stg_vm_admin_group_users', admins);
      if (hosts.length) {
        await db.query(`INSERT INTO _stg_vms (vm_id, hostname, host_key, scan_status, issues, admin_scan_complete)
          SELECT "vmId", hostname, "hostKey", status, issues, "adminComplete"
          FROM jsonb_to_recordset($1) AS r("vmId" text, hostname text, "hostKey" text, status text, issues jsonb, "adminComplete" boolean)`,
        [JSON.stringify(hosts)]);
      }
    });
    users.clear();
    rdp.length = 0;
    admins.length = 0;
    hosts.length = 0;
  }

  async function expandGroups(vm: VM, scan: ServerScan, principals: readonly Principal[], members: GroupMember[]) {
    let complete = true;
    for (const group of principals) {
      if (group.kind !== 'GROUP') continue;
      const expansion = await windows.expand(scan, group);
      if (expansion.issues.length) {
        problems++;
        complete = false;
        scan.issues.push(...expansion.issues);
      }
      progress('GROUPS', { processed: ++processed, total, problems });
      for (const user of expansion.users) {
        users.set(user.accountKey, user);
        members.push({ vmId: vm.vmId, groupSid: group.sid, accountKey: user.accountKey });
        if (rdp.length + admins.length >= STAGING_BATCH_SIZE) await flush();
      }
    }
    return complete;
  }

  for (const vm of vms) {
    const scan = scans.get(vm);
    if (!scan) {
      hosts.push({ ...vm, status: 'FAILED', issues: ['DNS_OR_RPC_FAILED'], adminComplete: false });
    } else {
      scan.timeout = Date.now() + 180_000;
      await expandGroups(vm, scan, scan.principals, rdp);
      const adminScanned = scan.adminPrincipals !== undefined && !scan.issues.some(issue => issue.startsWith('ADMIN_'));
      const groupsComplete = await expandGroups(vm, scan, scan.adminPrincipals ?? [], admins);
      if (scan.issues.length) incomplete++;
      hosts.push({
        ...vm, status: scan.issues.length ? 'PARTIAL' : 'SCANNED', issues: scan.issues.slice(0, 100),
        adminComplete: adminScanned && groupsComplete,
      });
      scans.delete(vm);
    }
    if (hosts.length >= STAGING_BATCH_SIZE) await flush();
  }
  await flush();
  return incomplete;
}

async function saveStagedPolicies(db: PoolClient, vms: VM[], policies: Policy[], users: ZenteraUser[]) {
  const byId = new Map(vms.map(vm => [vm.vmId, vm]));
  const byHost = new Map(vms.map(vm => [vm.hostKey, vm]));
  await insertStagedUsers(db, users);
  for (const batch of batches(policies, 250)) {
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
    for (const chunk of batches(targets)) {
      await db.query(`INSERT INTO _stg_policy_targets (policy_id, vm_id, target_end_server_id,
        target_server_raw, target_server_key, target_match_status)
        SELECT "policyId", "vmId", "endServerId", hostname, "hostKey", status
        FROM jsonb_to_recordset($1) AS r("policyId" text, "vmId" text, "endServerId" text, hostname text, "hostKey" text, status text)
        ON CONFLICT (policy_id, COALESCE(target_end_server_id, ''), target_server_raw) DO NOTHING`,
      [JSON.stringify(chunk)]);
    }
  }
  for (const batch of batches(users, 500)) {
    const accounts = batch.map(({ accountKey, roleIds }) => ({ accountKey, roleIds }));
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
      const totalGroups = await stageDirectMembers(db, vms, results);
      incomplete = await stageGroupMembers(db, windows, vms, results, totalGroups, progress);
    }));
  }
  progress('POLICIES');
  const { policies, users } = await stage('zCenter Policy、ACL 或使用者角色採集失敗', () =>
    sources.loadPolicies((processed, total) => progress('POLICIES', { processed, total, problems: 0 })));
  progress('PUBLISH');
  await withClientTransaction(db, () => saveStagedPolicies(db, vms, policies, users));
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
