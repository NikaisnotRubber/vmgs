import type { Pool, PoolClient } from 'pg';
import { insertUsers } from './db.ts';
import { captureSnapshotUsers } from './sdp.ts';
import { refreshSnapshotSummary } from './search.ts';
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
export type SnapshotResult = { status: 'BUSY' | 'EXISTS' } | { id: string; status: 'SUCCESS' | 'PARTIAL' | 'FAILED' };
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

export async function runSnapshot(pool: Pool, scheduledFor: string | null,
  collect: (db: PoolClient, id: string) => Promise<Published>): Promise<SnapshotResult> {
  const db = await pool.connect();
  let locked = false;
  let destroy = false;
  try {
    const lock = await db.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(154213, 2) AS locked');
    if (!lock.rows[0].locked) return { status: 'BUSY' };
    locked = true;
    const created = await db.query<{ id: string }>(`INSERT INTO snapshots (scheduled_for, status)
      VALUES ($1, 'RUNNING') ON CONFLICT (scheduled_for) DO NOTHING RETURNING id`, [scheduledFor]);
    if (!created.rows.length) return { status: 'EXISTS' };
    const { id } = created.rows[0];
    let result: { status: 'SUCCESS' | 'PARTIAL' | 'FAILED'; diagnostics: Record<string, unknown> };
    try {
      result = await collect(db, id);
      // 歷史快照累積後，單次寫入可能未達自動分析門檻。先讓規劃器取得新快照的資料分布，再整理帳號並發布。
      await stage('快照查詢統計更新失敗', () => db.query(`ANALYZE
        ddp.vms, ddp.users, ddp.rdp_principals, ddp.rdp_group_users,
        ddp.policies, ddp.policy_targets, ddp.user_policies,
        ddp.vm_admin_principals, ddp.vm_admin_group_users`));
      await withShortTx(db, async () => {
        await captureSnapshotUsers(db, id);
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
            [id],
          );
        }
        await db.query('SELECT ddp.materialize_snapshot_grants($1)', [id]);
        await refreshSnapshotSummary(db, id);
        await db.query('UPDATE snapshots SET status=$2, diagnostics=$3, finished_at=clock_timestamp() WHERE id=$1',
          [id, result.status, result.diagnostics]);
      });
      await db.query('ANALYZE ddp.snapshot_grants').catch(() => {});
    } catch (error) {
      result = { status: 'FAILED', diagnostics: {
        error: error instanceof CollectionError ? error.message : '採集失敗，請檢查 zCenter、RPC 與 PostgreSQL 設定',
      } };
      console.error('快照採集失敗', error instanceof Error ? error.name : 'UnknownError',
        typeof error === 'object' && error && 'code' in error ? error.code : '');
      // 清除本次 RUNNING 階段可能已分批寫入的暫存子列，保留失敗快照紀錄且不影響先前已發布快照。
      await withShortTx(db, async () => {
        await db.query('DELETE FROM snapshot_grants WHERE snapshot_id=$1', [id]);
        await db.query('DELETE FROM snapshot_summary WHERE snapshot_id=$1', [id]);
        await db.query('DELETE FROM policy_targets WHERE snapshot_id=$1', [id]);
        await db.query('DELETE FROM user_policies WHERE snapshot_id=$1', [id]);
        await db.query('DELETE FROM policies WHERE snapshot_id=$1', [id]);
        await db.query('DELETE FROM vms WHERE snapshot_id=$1', [id]);
        await db.query('DELETE FROM snapshot_user_sdp WHERE snapshot_id=$1', [id]);
        await db.query('DELETE FROM users WHERE snapshot_id=$1', [id]);
        await db.query('UPDATE snapshots SET status=$2, diagnostics=$3, grants_materialized=false, finished_at=clock_timestamp() WHERE id=$1',
          [id, result.status, result.diagnostics]);
      });
    }
    return { id, status: result.status };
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

async function updateVM(db: PoolClient, id: string, vm: VM, issues: string[], adminComplete = false, status = issues.length ? 'PARTIAL' : 'SCANNED') {
  await db.query('UPDATE vms SET scan_status=$3, issues=$4, admin_scan_complete=$5 WHERE snapshot_id=$1 AND vm_id=$2',
    [id, vm.vmId, status, JSON.stringify(issues.slice(0, 100)), adminComplete]);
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

async function savePrincipals(db: PoolClient, snapshot: string, vm: VM, scan: ServerScan) {
  const adminPrincipals = scan.adminPrincipals ?? [];
  const directUsers = [...scan.principals, ...adminPrincipals].flatMap(p => p.kind === 'USER' ? [p.user] : []);
  await insertUsers(db, snapshot, [...new Map(directUsers.map(u => [u.accountKey, u])).values()]);
  await db.query(`INSERT INTO rdp_principals (snapshot_id, vm_id, sid, principal_name, principal_kind, user_key, principal_source)
    SELECT $1, $2, sid, name, kind, user_key, source FROM jsonb_to_recordset($3) AS r(sid text, name text, kind text, user_key text, source text)`,
  [snapshot, vm.vmId, JSON.stringify(scan.principals.map(p => ({
    sid: p.sid, name: p.name, kind: p.kind, user_key: p.kind === 'USER' ? p.user.accountKey : null,
    source: classifyPrincipalSource(p, scan),
  })))]);
  if (adminPrincipals.length) {
    await db.query(`INSERT INTO vm_admin_principals (snapshot_id, vm_id, sid, principal_name, principal_kind, user_key, principal_source)
      SELECT $1, $2, sid, name, kind, user_key, source FROM jsonb_to_recordset($3) AS r(sid text, name text, kind text, user_key text, source text)`,
    [snapshot, vm.vmId, JSON.stringify(adminPrincipals.map(p => ({
      sid: p.sid, name: p.name, kind: p.kind, user_key: p.kind === 'USER' ? p.user.accountKey : null,
      source: classifyPrincipalSource(p, scan),
    })))]);
  }
}

type GroupMember = Account & { groupSid: string };

async function saveGroupMembers(db: PoolClient, snapshot: string, vm: VM, members: GroupMember[]) {
  if (!members.length) return;
  await insertUsers(db, snapshot, [...new Map(members.map(member => [member.accountKey, member])).values()]);
  await db.query(`INSERT INTO rdp_group_users (snapshot_id, vm_id, group_sid, user_key)
    SELECT $1, $2, "groupSid", "accountKey" FROM jsonb_to_recordset($3) AS r("groupSid" text, "accountKey" text)
    ON CONFLICT DO NOTHING`, [snapshot, vm.vmId, JSON.stringify(members)]);
}

async function saveAdminGroupMembers(db: PoolClient, snapshot: string, vm: VM, members: GroupMember[]) {
  if (!members.length) return;
  await insertUsers(db, snapshot, [...new Map(members.map(member => [member.accountKey, member])).values()]);
  await db.query(`INSERT INTO vm_admin_group_users (snapshot_id, vm_id, group_sid, user_key)
    SELECT $1, $2, "groupSid", "accountKey" FROM jsonb_to_recordset($3) AS r("groupSid" text, "accountKey" text)
    ON CONFLICT DO NOTHING`, [snapshot, vm.vmId, JSON.stringify(members)]);
}

async function savePolicies(db: PoolClient, snapshot: string, vms: VM[], policies: Policy[], users: ZenteraUser[]) {
  const byId = new Map(vms.map(vm => [vm.vmId, vm]));
  const byHost = new Map(vms.map(vm => [vm.hostKey, vm]));
  await insertUsers(db, snapshot, users);
  for (let offset = 0; offset < policies.length; offset += 250) {
    const batch = policies.slice(offset, offset + 250);
    const records = batch.map(({ policyId, name, roleId, roleName, status }) => ({ policyId, name, roleId, roleName, status }));
    await db.query(`INSERT INTO policies (snapshot_id, policy_id, policy_name, role_id, role_name, policy_status)
      SELECT $1, "policyId", name, "roleId", "roleName", status
      FROM jsonb_to_recordset($2) AS p("policyId" text, name text, "roleId" text, "roleName" text, status text)`,
    [snapshot, JSON.stringify(records)]);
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
      await db.query(`INSERT INTO policy_targets (snapshot_id, policy_id, vm_id, target_end_server_id,
        target_server_raw, target_server_key, target_match_status)
        SELECT $1, "policyId", "vmId", "endServerId", hostname, "hostKey", status
        FROM jsonb_to_recordset($2) AS r("policyId" text, "vmId" text, "endServerId" text, hostname text, "hostKey" text, status text)`,
      [snapshot, JSON.stringify(targets.slice(start, start + 5000))]);
    }
  }
  for (let start = 0; start < users.length; start += 500) {
    const accounts = users.slice(start, start + 500).map(({ accountKey, roleIds }) => ({ accountKey, roleIds }));
    await db.query(`INSERT INTO user_policies (snapshot_id, user_key, policy_id)
      SELECT p.snapshot_id, u."accountKey", p.policy_id
      FROM jsonb_to_recordset($2) AS u("accountKey" text, "roleIds" text[])
      CROSS JOIN LATERAL unnest(u."roleIds") AS role(id)
      JOIN policies p ON p.snapshot_id = $1 AND p.role_id = role.id
      ON CONFLICT DO NOTHING`, [snapshot, JSON.stringify(accounts)]);
  }
}

export async function collectInto(db: PoolClient, id: string, sources: Sources,
  progress: CollectionProgress = () => {}): Promise<Published> {
  progress('INVENTORY');
  const inventory = await sources.discover();
  const { vms, offline, rejected, onlineVerified } = inventory;
  if (!vms.length && rejected.length) throw new CollectionError('沒有可安全辨識的 VM，請檢查主機名與 DNS 尾綴');

  // 以短交易分批寫入 RUNNING 快照：避免網路採集期間長開交易，同時控制單機常駐記憶體。
  await withShortTx(db, async () => {
    await db.query(`INSERT INTO vms (snapshot_id, vm_id, hostname, host_key, scan_status)
      SELECT $1, "vmId", hostname, "hostKey", 'PENDING'
      FROM jsonb_to_recordset($2) AS r("vmId" text, hostname text, "hostKey" text)`, [id, JSON.stringify(vms)]);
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
          if (scan) await savePrincipals(db, id, vm, scan);
          else await updateVM(db, id, vm, ['DNS_OR_RPC_FAILED'], false, 'FAILED');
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
            await withShortTx(db, () => saveGroupMembers(db, id, vm, batch));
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
            await withShortTx(db, () => saveAdminGroupMembers(db, id, vm, batch));
          }
          scan.issues.push(...issues);
        }
        await withShortTx(db, async () => {
          await saveGroupMembers(db, id, vm, members);
          await saveAdminGroupMembers(db, id, vm, adminMembers);
          await updateVM(db, id, vm, scan.issues, adminComplete);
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
  await withShortTx(db, () => savePolicies(db, id, vms, policies, users));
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
