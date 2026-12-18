import type { Pool, PoolClient } from 'pg';
import { accountKey, hostKey } from './zentera.ts';
import { InvalidRequest } from './search.ts';

export class Conflict extends Error {}

type Fields = {
  account: string; bg: string; bu: string; vm: string;
  policy_name: string; group_name: string; nb_hostnames: string[];
};
type Edit = { match_id: string; version: number; user_version: number };

function field(value: unknown, name: string, required = true) {
  if (typeof value !== 'string' || value.length > 256 || /[\u0000-\u001f]/.test(value) || (required && !value.trim())) {
    throw new InvalidRequest('請輸入有效的 ' + name);
  }
  return value.trim();
}

function normalizedFields(raw: Fields, domain: string, suffix: string, original: {account: string; user_key: string; hostname: string; host_key: string}) {
  const account = field(raw.account, 'AD Account');
  if (!/^[a-z0-9_.-]{1,64}$/i.test(account)) throw new InvalidRequest('無效的 AD 帳號');
  const sameAccount = account.toLowerCase() === original.account.toLowerCase();
  const originalDomain = original.user_key.split('\\')[0];
  const namespace = /^[a-z0-9_.-]+$/i.test(originalDomain) && original.user_key.includes('\\') ? originalDomain : domain;
  if (!sameAccount && !/^[a-z0-9_.-]+$/i.test(namespace)) throw new InvalidRequest('無效的 AD 網域');
  const vm = field(raw.vm, 'VM Hostname');
  const key = vm.toLowerCase() === original.hostname.toLowerCase() ? original.host_key : hostKey(vm, suffix);
  if (!key) throw new InvalidRequest('無效的 VM Hostname');
  if (!Array.isArray(raw.nb_hostnames) || raw.nb_hostnames.length > 100) throw new InvalidRequest('無效的 NB Hostname 清單');
  const unique = new Map<string, string>();
  for (const value of raw.nb_hostnames) {
    const name = field(value, 'NB Hostname');
    if (!unique.has(name.toLowerCase())) unique.set(name.toLowerCase(), name);
  }
  const names = [...unique.values()];
  return { account, userKey: sameAccount ? original.user_key : accountKey(namespace, account), bg: field(raw.bg, 'BG', false), bu: field(raw.bu, 'BU', false),
    vm, key, policy: field(raw.policy_name, 'Policy Name'), group: field(raw.group_name, 'Group Name'), names };
}

async function transaction<T>(pool: Pool, work: (db: PoolClient) => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(154213, 3)');
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    if (typeof error === 'object' && error && 'code' in error && error.code === '23505') {
      throw new Conflict('此工單配對已存在，請重新載入');
    }
    throw error;
  } finally { db.release(); }
}

type NormalizedFields = ReturnType<typeof normalizedFields>;

async function storeIdentity(db: PoolClient, snapshot: string, requestId: string, fields: NormalizedFields) {
  const { userKey, account, bg, bu, vm, key, names } = fields;
  await db.query(`INSERT INTO sdp_user (snapshot_id,user_key,account,bg,nb_hostnames)
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT (snapshot_id,user_key,bg) DO NOTHING`, [snapshot, userKey, account, bg, names]);
  await db.query(`INSERT INTO sdp_vm (snapshot_id,host_key,hostname) VALUES ($1,$2,$3)
    ON CONFLICT (snapshot_id,host_key) DO NOTHING`, [snapshot, key, vm]);
  const { rows } = await db.query<{ id: string }>(`INSERT INTO sdp_request (snapshot_id,request_id,user_key,bg,bu,host_key)
    VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (snapshot_id,request_id,user_key,bg,host_key) DO UPDATE SET bu=excluded.bu RETURNING id`,
  [snapshot, requestId, userKey, bg, bu, key]);
  return rows[0].id;
}

/** 已確認申請依匯入時間排序，回傳編輯版本以拒絕過期畫面。 */
export async function listRequests(pool: Pool, snapshot: string) {
  const { rows } = await pool.query(`SELECT * FROM v_sdp_request WHERE snapshot_id=$1 ORDER BY imported_at DESC, match_id DESC`, [snapshot]);
  return { rows: rows.map(({ match_id, version, user_version, ...row }) => ({ ...row, edit: { match_id: String(match_id), version, user_version } })) };
}

/** 修改一筆待開通配對。帳號、BG 的 NB 清單由同一身分共用。 */
export async function editRequest(pool: Pool, snapshot: string, edit: Edit, raw: Fields, domain: string, suffix: string) {
  if (!edit || typeof edit.match_id !== 'string' || !/^\d{1,19}$/.test(edit.match_id) || BigInt(edit.match_id) > 9223372036854775807n ||
      !Number.isSafeInteger(edit.version) || !Number.isSafeInteger(edit.user_version) || !raw) throw new InvalidRequest('無效的編輯識別資料');
  return transaction(pool, async db => {
    const { rows } = await db.query(`SELECT v.*, m.request_fk FROM v_sdp_request v JOIN sdp_request_match m ON m.id=v.match_id
      WHERE v.snapshot_id=$1 AND v.match_id=$2`, [snapshot, edit.match_id]);
    const original = rows[0];
    if (!original || original.version !== edit.version || original.user_version !== edit.user_version) throw new Conflict('申請已變更，請重新載入後再編輯');
    const fields = normalizedFields(raw, domain, suffix, original);
    const identityChanged = original.user_key !== fields.userKey || original.bg !== fields.bg;
    const nbChanged = JSON.stringify(original.nb_hostnames) !== JSON.stringify(fields.names);
    if (identityChanged && nbChanged) throw new InvalidRequest('變更帳號或 BG 後，請另行編輯 NB Hostname');
    const duplicate = await db.query(`SELECT 1 FROM v_sdp_request WHERE snapshot_id=$1 AND request_id=$2 AND user_key=$3 AND host_key=$4
      AND lower(policy_name)=lower($5) AND lower(group_name)=lower($6) AND match_id<>$7`,
    [snapshot, original.request_id, fields.userKey, fields.key, fields.policy, fields.group, edit.match_id]);
    if (duplicate.rowCount) throw new Conflict('此工單配對已存在，請重新載入');
    const request = await storeIdentity(db, snapshot, original.request_id, { ...fields, names: identityChanged ? [] : fields.names });
    await db.query(`UPDATE sdp_request_match SET request_fk=$2,policy_name=$3,group_name=$4,vm_raw=$5,version=version+1 WHERE id=$1`,
      [edit.match_id, request, fields.policy, fields.group, fields.vm]);
    await db.query('UPDATE sdp_request_match SET version=version+1 WHERE request_fk=$1 AND id<>$2', [request, edit.match_id]);
    if (!identityChanged && (nbChanged || original.bu !== fields.bu || original.account !== fields.account)) await db.query(`UPDATE sdp_user SET nb_hostnames=$4,account=$5,updated_at=clock_timestamp(),version=version+1
      WHERE snapshot_id=$1 AND user_key=$2 AND bg=$3`, [snapshot, fields.userKey, fields.bg, fields.names, fields.account]);
    await db.query('DELETE FROM sdp_request WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM sdp_request_match WHERE request_fk=$1)', [original.request_fk]);
    return { ok: true };
  });
}

/** 新快照僅擷取最後一次已確認來源，跨 BG 歧義則保持空值。 */
export async function captureSnapshotUsers(db: PoolClient, snapshot: string) {
  await db.query(`INSERT INTO explorer_user (user_key) SELECT account_key FROM users WHERE snapshot_id=$1 ON CONFLICT DO NOTHING`, [snapshot]);
  await db.query(`WITH source AS (SELECT snapshot_id FROM (
      SELECT snapshot_id,confirmed_at FROM sdp_import_state
      UNION ALL SELECT snapshot_id,max(imported_at) FROM v_sdp_request WHERE NOT EXISTS (SELECT 1 FROM sdp_import_state) GROUP BY snapshot_id
    ) origins ORDER BY confirmed_at DESC, snapshot_id DESC LIMIT 1),
    requests AS (SELECT r.snapshot_id, r.user_key, min(r.bg) AS bg,
        CASE WHEN count(DISTINCT r.bu)=1 THEN nullif(min(r.bu),'') END AS bu,
        array_agg(DISTINCT r.request_id ORDER BY r.request_id) request_ids
      FROM sdp_request r JOIN source USING (snapshot_id) GROUP BY r.snapshot_id,r.user_key HAVING count(DISTINCT r.bg)=1)
    INSERT INTO snapshot_user_sdp (snapshot_id,user_key,sdp_request_ids,sdp_updated_at,nb_hostnames,source_bg,source_bu)
    SELECT dst.snapshot_id,dst.account_key,r.request_ids,u.updated_at,u.nb_hostnames,nullif(r.bg,''),r.bu
    FROM requests r JOIN sdp_user u USING (snapshot_id,user_key,bg)
    JOIN users dst ON dst.snapshot_id=$1 AND dst.account_key=r.user_key`, [snapshot]);
}

const statuses = new Set(['Active', 'Inactive', 'Pending']);

/** 只修改 Explorer 人員管理紀錄，日期到期不會自動恢復任何 AD 權限。 */
export async function updateUserStatus(pool: Pool, snapshot: string, account: unknown, status: unknown, expected: unknown, time: unknown) {
  const key = field(account, '帳號鍵');
  if (typeof status !== 'string' || !statuses.has(status) || (expected !== undefined && (typeof expected !== 'string' || !statuses.has(expected)))) {
    throw new InvalidRequest('無效的帳號狀態');
  }
  if (time != null && (typeof time !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:00\+08:00$/.test(time) || !Number.isFinite(Date.parse(time)) ||
      new Date(Date.parse(time) + 8 * 3600_000).toISOString().slice(0, 19) !== time.slice(0, 19))) throw new InvalidRequest('請輸入有效的台北時間');
  return transaction(pool, async db => {
    const { rows } = await db.query<{ status: string }>(`SELECT e.status FROM explorer_user e WHERE e.user_key=$2
      AND EXISTS (SELECT 1 FROM users WHERE snapshot_id=$1 AND account_key=$2) FOR UPDATE`, [snapshot, key]);
    const current = rows[0]?.status;
    if (!current) throw new InvalidRequest('所選快照沒有此帳號');
    if (expected && expected !== current) throw new Conflict('使用者狀態已變更，請重新載入後再修改');
    if (current === status) throw new InvalidRequest('請選擇不同的帳號狀態');
    if (current === 'Active' && status === 'Pending' && !time) throw new InvalidRequest('Pending 必須填寫 Reinstated time');
    await db.query('UPDATE explorer_user SET status=$2,reinstated_time=$3 WHERE user_key=$1', [key, status, status === 'Active' ? null : time ?? null]);
    return { ok: true };
  });
}
