import type { InventoryRow, JobLimit, JobLimitsResponse, VmCapacity, VmJob } from './api-contract.ts';
import type { QueryClient } from './db.ts';
import { InvalidRequest, JOB_CODE } from './schemas.ts';

const DEFAULT_LIMIT = 10;

/** Zentera Role 是 policy_name。只接受三或四段標準名稱，排除 DDP-IT-ADMIN 等特殊名稱。 */
function roleJob(name: string) {
  const parts = name.trim().split('_');
  if ((parts.length !== 3 && parts.length !== 4) || !parts.every(part => JOB_CODE.test(part))) return null;
  const job = parts[parts.length - 1];
  return job.length <= 64 ? job.toUpperCase() : null;
}

/** 每個不同的 Role 只計一票，避免重複 ACL、群組或人數左右結果。 */
export function inferJob(names: readonly string[]): VmJob {
  const votes = new Map<string, number>();
  const seen = new Set<string>();
  for (const name of names) {
    const job = roleJob(name);
    const role = name.trim().toUpperCase();
    if (!job || seen.has(role)) continue;
    seen.add(role);
    votes.set(job, (votes.get(job) ?? 0) + 1);
  }
  let top = 0;
  let result: VmJob = { job: null, tied: false };
  for (const [job, count] of votes) {
    if (count > top) {
      top = count;
      result = { job, tied: false };
    } else if (count === top) {
      result = { job: null, tied: true };
    }
  }
  return result;
}

export function capacityFor({ names, count, limits, scanStatus }: {
  names: readonly string[];
  count: number;
  limits: ReadonlyMap<string, number>;
  scanStatus: string;
}): VmCapacity {
  const match = inferJob(names);
  const custom = match.job === null ? undefined : limits.get(match.job);
  const limit = custom ?? DEFAULT_LIMIT;
  const base = { ...match, access_count: count, user_limit: limit, uses_default: custom === undefined, ratio: count / limit };
  if (count > limit) return { ...base, state: 'overloaded', excess: count - limit };
  if (count === limit) return { ...base, state: 'full', excess: 0 };
  return { ...base, state: scanStatus === 'SCANNED' ? 'available' : 'unverified', excess: 0 };
}

export async function readLimits(db: QueryClient) {
  const { rows } = await db.query<{ job: string; user_limit: number }>('SELECT job, user_limit FROM vm_job_limits');
  return new Map(rows.map(row => [row.job, row.user_limit]));
}

export async function jobLimits(db: QueryClient): Promise<JobLimitsResponse> {
  const [limits, { rows }] = await Promise.all([
    readLimits(db),
    db.query<{ policy_name: string }>(`
      SELECT DISTINCT p.policy_name FROM policies p JOIN policy_targets t USING (snapshot_id, policy_id)
      WHERE t.vm_id IS NOT NULL AND p.snapshot_id = (
        SELECT id FROM snapshots WHERE status IN ('SUCCESS','PARTIAL') ORDER BY id DESC LIMIT 1
      )`),
  ]);
  const jobs = new Set(limits.keys());
  for (const { policy_name } of rows) {
    const job = roleJob(policy_name);
    if (job) jobs.add(job);
  }
  return {
    default_limit: DEFAULT_LIMIT,
    rows: [...jobs].sort().map(job => ({ job, user_limit: limits.get(job) ?? null })),
  };
}

export async function saveJobLimit(db: QueryClient, setting: JobLimit) {
  if (setting.user_limit === null) {
    await db.query('DELETE FROM vm_job_limits WHERE job=$1', [setting.job]);
  } else {
    await db.query(`INSERT INTO vm_job_limits (job, user_limit) VALUES ($1, $2)
      ON CONFLICT (job) DO UPDATE SET user_limit=excluded.user_limit`, [setting.job, setting.user_limit]);
  }
  return setting;
}

type InventoryEvidence = Omit<InventoryRow, 'capacity' | 'similarity'> & {
  names: string[] | null;
  access_count: number;
};

/** 授權交集先依 VM 和帳號去重，只與指定主機比對，避免展開所有主機配對。已物化快照直接讀取 snapshot_grants。 */
export async function serverInventory(db: QueryClient, snapshot: string, focus: string | null) {
  const [limits, snapMeta] = await Promise.all([
    readLimits(db),
    db.query<{ grants_materialized: boolean }>('SELECT grants_materialized FROM snapshots WHERE id=$1', [snapshot]),
  ]);
  const grantedCte = snapMeta.rows[0]?.grants_materialized
    ? `SELECT DISTINCT vm_id, user_key
       FROM snapshot_grants
       WHERE snapshot_id=$1 AND vm_id IS NOT NULL AND user_key IS NOT NULL`
    : `SELECT DISTINCT t.vm_id, up.user_key
       FROM policy_targets t
       JOIN user_policies up ON (up.snapshot_id, up.policy_id) = (t.snapshot_id, t.policy_id)
       WHERE t.snapshot_id=$1 AND t.vm_id IS NOT NULL
         AND (
           EXISTS (
             SELECT 1 FROM rdp_principals rp
             WHERE rp.snapshot_id=$1 AND rp.vm_id=t.vm_id AND rp.user_key=up.user_key
           )
           OR EXISTS (
             SELECT 1 FROM rdp_group_users g
             WHERE g.snapshot_id=$1 AND g.vm_id=t.vm_id AND g.user_key=up.user_key
           )
         )`;
  const { rows } = await db.query<InventoryEvidence>(`
      WITH granted AS (
        ${grantedCte}
      ), focused AS (
        SELECT user_key FROM granted
        WHERE vm_id = (SELECT vm_id FROM vms WHERE snapshot_id=$1 AND host_key=$2)
      ), totals AS (
        SELECT g.vm_id, count(*)::int AS access_count, count(f.user_key)::int AS shared_count
        FROM granted g LEFT JOIN focused f USING (user_key)
        GROUP BY g.vm_id
      ), roles AS (
        SELECT t.vm_id, array_agg(DISTINCT p.policy_name) AS names
        FROM policy_targets t JOIN policies p USING (snapshot_id, policy_id)
        WHERE t.snapshot_id=$1 AND t.vm_id IS NOT NULL
        GROUP BY t.vm_id
      )
      SELECT vm.host_key, vm.hostname, vm.scan_status, roles.names,
             coalesce(totals.access_count, 0) AS access_count,
             coalesce(totals.shared_count, 0) AS shared_count
      FROM vms vm
      LEFT JOIN totals USING (vm_id)
      LEFT JOIN roles USING (vm_id)
      WHERE vm.snapshot_id=$1
      ORDER BY vm.host_key`, [snapshot, focus]);
  const base = rows.find(row => row.host_key === focus);
  if (focus && !base) throw new InvalidRequest('所選快照找不到此 VM');
  const inventory = rows.map(({ names, access_count, shared_count, ...vm }): InventoryRow => {
    const shared = vm.host_key === focus ? 0 : shared_count;
    const union = (base?.access_count ?? 0) + access_count - shared;
    return {
      ...vm,
      capacity: capacityFor({ names: names ?? [], count: access_count, limits, scanStatus: vm.scan_status }),
      shared_count: shared,
      similarity: union ? shared / union : 0,
    };
  });
  inventory.sort((a, b) => b.similarity - a.similarity || b.capacity.ratio - a.capacity.ratio);
  return { rows: inventory };
}
