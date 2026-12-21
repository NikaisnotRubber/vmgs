import type { Pool, PoolClient } from 'pg';
import {
  AD_NAME_PATTERN,
  InvalidRequest,
  parseOrThrow,
  sdpEditFieldsSchema,
  sdpEditMetaSchema,
  userStatusInputSchema,
} from './schemas.ts';
import { accountKey, hostKey } from './zentera.ts';

export class Conflict extends Error {}

function normalizedFields(raw: unknown, domain: string, suffix: string, original: { account: string; user_key: string; hostname: string; host_key: string }) {
  const parsed = parseOrThrow(sdpEditFieldsSchema, raw, '無效的編輯資料');
  const sameAccount = parsed.account.toLowerCase() === original.account.toLowerCase();
  const originalDomain = original.user_key.split('\\')[0];
  const namespace = AD_NAME_PATTERN.test(originalDomain) && original.user_key.includes('\\') ? originalDomain : domain;
  if (!sameAccount && !AD_NAME_PATTERN.test(namespace)) throw new InvalidRequest('無效的 AD 網域');
  const key = parsed.vm.toLowerCase() === original.hostname.toLowerCase() ? original.host_key : hostKey(parsed.vm, suffix);
  if (!key) throw new InvalidRequest('無效的 VM Hostname');
  const unique = new Map<string, string>();
  for (const name of parsed.nb_hostnames) {
    if (!unique.has(name.toLowerCase())) unique.set(name.toLowerCase(), name);
  }
  return {
    account: parsed.account,
    userKey: sameAccount ? original.user_key : accountKey(namespace, parsed.account),
    bg: parsed.bg,
    bu: parsed.bu,
    vm: parsed.vm,
    key,
    policy: parsed.policy_name,
    group: parsed.group_name,
    names: [...unique.values()],
  };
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
export async function editRequest(pool: Pool, snapshot: string, edit: unknown, raw: unknown, domain: string, suffix: string) {
  const meta = parseOrThrow(sdpEditMetaSchema, edit, '無效的編輯識別資料');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InvalidRequest('無效的編輯識別資料');
  return transaction(pool, async db => {
    const { rows } = await db.query(`SELECT v.*, m.request_fk FROM v_sdp_request v JOIN sdp_request_match m ON m.id=v.match_id
      WHERE v.snapshot_id=$1 AND v.match_id=$2`, [snapshot, meta.match_id]);
    const original = rows[0];
    if (!original || original.version !== meta.version || original.user_version !== meta.user_version) throw new Conflict('申請已變更，請重新載入後再編輯');
    const fields = normalizedFields(raw, domain, suffix, original);
    const identityChanged = original.user_key !== fields.userKey || original.bg !== fields.bg;
    const nbChanged = JSON.stringify(original.nb_hostnames) !== JSON.stringify(fields.names);
    if (identityChanged && nbChanged) throw new InvalidRequest('變更帳號或 BG 後，請另行編輯 NB Hostname');
    const duplicate = await db.query(`SELECT 1 FROM v_sdp_request WHERE snapshot_id=$1 AND request_id=$2 AND user_key=$3 AND host_key=$4
      AND lower(policy_name)=lower($5) AND lower(group_name)=lower($6) AND match_id<>$7`,
    [snapshot, original.request_id, fields.userKey, fields.key, fields.policy, fields.group, meta.match_id]);
    if (duplicate.rowCount) throw new Conflict('此工單配對已存在，請重新載入');
    const request = await storeIdentity(db, snapshot, original.request_id, { ...fields, names: identityChanged ? [] : fields.names });
    await db.query(`UPDATE sdp_request_match SET request_fk=$2,policy_name=$3,group_name=$4,vm_raw=$5,version=version+1 WHERE id=$1`,
      [meta.match_id, request, fields.policy, fields.group, fields.vm]);
    await db.query('UPDATE sdp_request_match SET version=version+1 WHERE request_fk=$1 AND id<>$2', [request, meta.match_id]);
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

/** 只修改 Explorer 人員管理紀錄，日期到期不會自動恢復任何 AD 權限。 */
export async function updateUserStatus(pool: Pool, snapshot: string, account: unknown, status: unknown, expected: unknown, time: unknown) {
  const parsed = parseOrThrow(userStatusInputSchema, { account, status, expected, time }, '無效的帳號狀態');
  return transaction(pool, async db => {
    const { rows } = await db.query<{ status: string }>(`SELECT e.status FROM explorer_user e WHERE e.user_key=$2
      AND EXISTS (SELECT 1 FROM users WHERE snapshot_id=$1 AND account_key=$2) FOR UPDATE`, [snapshot, parsed.account]);
    const current = rows[0]?.status;
    if (!current) throw new InvalidRequest('所選快照沒有此帳號');
    if (parsed.expected && parsed.expected !== current) throw new Conflict('使用者狀態已變更，請重新載入後再修改');
    if (current === parsed.status) throw new InvalidRequest('請選擇不同的帳號狀態');
    if (current === 'Active' && parsed.status === 'Pending' && !parsed.time) throw new InvalidRequest('Pending 必須填寫 Reinstated time');
    await db.query('UPDATE explorer_user SET status=$2,reinstated_time=$3 WHERE user_key=$1', [parsed.account, parsed.status, parsed.status === 'Active' ? null : parsed.time ?? null]);
    return { ok: true };
  });
}
