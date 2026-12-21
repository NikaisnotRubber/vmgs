import type { Pool, PoolClient } from 'pg';
import { taipeiDateString } from './ad-group.ts';
import type { AdGroupSyncResult } from './ad-group.ts';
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

export type AccountStatus = 'Active' | 'Inactive' | 'Pending';
const statuses = new Set<AccountStatus>(['Active', 'Inactive', 'Pending']);
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function formatDateOnly(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : null;
  }
  if (!Number.isFinite(value.getTime())) return null;
  const y = String(value.getFullYear()).padStart(4, '0');
  const m = String(value.getMonth() + 1).padStart(2, '0');
  const d = String(value.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

type ParsedDateInput =
  | { readonly kind: 'preserve' }
  | { readonly kind: 'clear' }
  | { readonly kind: 'set'; readonly value: string };

/** 解析 YYYY-MM-DD 日曆日期；省略／null 保留原值，空字串清除。 */
export function parseLoaDate(raw: unknown, label = 'LOA 日期'): ParsedDateInput {
  if (raw === undefined || raw === null) return { kind: 'preserve' };
  if (typeof raw !== 'string') throw new InvalidRequest(`請輸入有效的 ${label}（YYYY-MM-DD）`);
  const trimmed = raw.trim();
  if (!trimmed) return { kind: 'clear' };

  const match = trimmed.match(ISO_DATE_RE);
  if (!match) throw new InvalidRequest(`請輸入有效的 ${label}（YYYY-MM-DD）`);

  const [, y, m, d] = match;
  const year = Number(y);
  const month = Number(m);
  const day = Number(d);

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw new InvalidRequest(`請輸入有效的 ${label}（YYYY-MM-DD）`);
  }
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (calendarCheck.getUTCFullYear() !== year ||
      calendarCheck.getUTCMonth() + 1 !== month ||
      calendarCheck.getUTCDate() !== day) {
    throw new InvalidRequest(`請輸入有效的 ${label}（YYYY-MM-DD）`);
  }

  return { kind: 'set', value: `${y}-${m}-${d}` };
}

export interface UpdateUserStatusOptions {
  readonly loaStartDate?: unknown;
  readonly onDeactivate?: (userKey: string) => Promise<AdGroupSyncResult>;
  readonly onActivate?: (userKey: string, groups: readonly string[]) => Promise<AdGroupSyncResult>;
  readonly defaultGroups?: readonly string[];
  readonly now?: Date;
}

export interface UpdateUserStatusResult {
  readonly ok: true;
  readonly status: AccountStatus;
  readonly loa_start_date: string | null;
  readonly loa_end_date: string | null;
  readonly version: number;
  readonly ad_sync: AdGroupSyncResult | null;
}

/**
 * 修改帳號狀態與 LOA 起迄日期（DATE）：
 * - 手動切回 Active：清空 removed_ad_groups、loa_start_date、loa_end_date，並非阻塞觸發 addAdUser。
 * - 轉入或更新 Inactive／Pending：未設置 loa_start_date 或 loa_start_date <= 今天（台北）時立即觸發 removeAdUser；
 *   若 loa_start_date > 今天，交由每日 00:00 與服務重啟排程檢查觸發。
 */
export async function updateUserStatus(
  pool: Pool,
  snapshot: string,
  account: unknown,
  status: unknown,
  expected: unknown,
  loaEndDateRaw: unknown,
  options?: UpdateUserStatusOptions,
): Promise<UpdateUserStatusResult> {
  const key = field(account, '帳號鍵');
  if (typeof status !== 'string' || !statuses.has(status as AccountStatus)) {
    throw new InvalidRequest('無效的帳號狀態');
  }
  if (expected !== undefined && expected !== null &&
      (typeof expected !== 'string' || !statuses.has(expected as AccountStatus))) {
    throw new InvalidRequest('無效的帳號狀態');
  }
  const nextStatus = status as AccountStatus;
  const parsedStart = parseLoaDate(options?.loaStartDate, 'LOA Start Date');
  const parsedEnd = parseLoaDate(loaEndDateRaw, 'LOA End Date');
  const today = taipeiDateString(options?.now ?? new Date());

  const committed = await transaction(pool, async db => {
    const exists = await db.query('SELECT 1 FROM users WHERE snapshot_id=$1 AND account_key=$2', [snapshot, key]);
    if (!exists.rowCount) throw new InvalidRequest('所選快照沒有此帳號');

    await db.query('INSERT INTO explorer_user (user_key) VALUES ($1) ON CONFLICT DO NOTHING', [key]);
    const { rows } = await db.query<{
      status: AccountStatus;
      loa_start_date: string | Date | null;
      loa_end_date: string | Date | null;
      loa_start_applied_date: string | Date | null;
      removed_ad_groups: readonly string[];
      version: number;
    }>(
      `SELECT status,
              loa_start_date::text AS loa_start_date,
              loa_end_date::text AS loa_end_date,
              loa_start_applied_date::text AS loa_start_applied_date,
              removed_ad_groups,
              version
       FROM explorer_user
       WHERE user_key=$1 FOR UPDATE`,
      [key],
    );
    const current = rows[0];
    if (!current) throw new InvalidRequest('所選快照沒有此帳號');
    if (expected && expected !== current.status) {
      throw new Conflict('使用者狀態已變更，請重新載入後再修改');
    }

    const currentStartDate = formatDateOnly(current.loa_start_date);
    const currentEndDate = formatDateOnly(current.loa_end_date);
    const currentAppliedDate = formatDateOnly(current.loa_start_applied_date);

    let nextStartDate: string | null;
    let nextEndDate: string | null;
    let nextAppliedDate: string | null;

    if (nextStatus === 'Active') {
      nextStartDate = null;
      nextEndDate = null;
      nextAppliedDate = null;
    } else {
      nextStartDate = parsedStart.kind === 'set'
        ? parsedStart.value
        : parsedStart.kind === 'clear'
          ? null
          : currentStartDate;
      nextEndDate = parsedEnd.kind === 'set'
        ? parsedEnd.value
        : parsedEnd.kind === 'clear'
          ? null
          : currentEndDate;

      if (current.status === 'Active' && nextStatus === 'Pending' && !nextEndDate) {
        throw new InvalidRequest('Pending 必須填寫 LOA End Date');
      }
      if (nextStartDate && nextEndDate && nextStartDate > nextEndDate) {
        throw new InvalidRequest('LOA Start Date 不可晚於 LOA End Date');
      }

      nextAppliedDate = nextStartDate !== currentStartDate ? null : currentAppliedDate;
    }

    const updated = await db.query<{ version: number }>(
      `UPDATE explorer_user
       SET status=$2,
           loa_start_date=$3,
           loa_end_date=$4,
           loa_start_applied_date=$5,
           removed_ad_groups=CASE WHEN $2 = 'Active' THEN '{}'::text[] ELSE removed_ad_groups END,
           version=version+1,
           updated_at=clock_timestamp()
       WHERE user_key=$1
       RETURNING version`,
      [key, nextStatus, nextStartDate, nextEndDate, nextAppliedDate],
    );
    const shouldDeactivateNow = nextStatus !== 'Active' &&
      (!nextStartDate || nextStartDate <= today) &&
      (current.status === 'Active' ||
        nextStartDate !== currentStartDate ||
        (nextStartDate !== null && currentAppliedDate !== nextStartDate));
    const shouldActivateNow = nextStatus === 'Active' && current.status !== 'Active';

    return {
      status: nextStatus,
      loa_start_date: nextStartDate,
      loa_end_date: nextEndDate,
      previousRemovedGroups: [...current.removed_ad_groups],
      shouldDeactivateNow,
      shouldActivateNow,
      version: updated.rows[0].version,
    };
  });

  // 在資料庫交易外執行 Samba RPC，避免長時間持有列鎖；AD 異常僅回傳提示不影響狀態儲存。
  let adSync: AdGroupSyncResult | null = null;
  let finalVersion = committed.version;

  if (committed.shouldActivateNow && options?.onActivate) {
    const targetGroups = committed.previousRemovedGroups.length > 0
      ? committed.previousRemovedGroups
      : (options.defaultGroups ?? []);
    try {
      adSync = await options.onActivate(key, targetGroups);
    } catch {
      adSync = {
        action: 'add',
        status: 'failed',
        account: key,
        changedGroups: [],
        unchangedGroups: [],
        missingGroups: [],
        failedGroups: [...targetGroups],
        userNotFound: false,
        message: 'AD 群組恢復時發生未預期錯誤，帳號狀態已切回 Active 並清空紀錄',
      };
    }
  } else if (committed.shouldDeactivateNow && options?.onDeactivate) {
    try {
      adSync = await options.onDeactivate(key);
      const shouldMarkApplied = committed.loa_start_date !== null &&
        (adSync.status === 'completed' || adSync.status === 'noop');
      if (adSync.changedGroups.length > 0 || shouldMarkApplied) {
        const appliedDate = shouldMarkApplied ? committed.loa_start_date : null;
        const merged = await pool.query<{ version: number }>(
          `UPDATE explorer_user
           SET removed_ad_groups=(
             SELECT COALESCE(array_agg(DISTINCT g ORDER BY g), '{}'::text[])
             FROM unnest(removed_ad_groups || $2::text[]) AS g
           ),
               loa_start_applied_date=COALESCE($4::date, loa_start_applied_date),
               version=version+1,
               updated_at=clock_timestamp()
           WHERE user_key=$1 AND version=$3 AND status IN ('Inactive', 'Pending')
           RETURNING version`,
          [key, [...adSync.changedGroups], committed.version, appliedDate],
        );
        if (merged.rows[0]) finalVersion = merged.rows[0].version;
      }
    } catch {
      adSync = {
        action: 'remove',
        status: 'failed',
        account: key,
        changedGroups: [],
        unchangedGroups: [],
        missingGroups: [],
        failedGroups: [],
        userNotFound: false,
        message: 'AD 群組移除時發生未預期錯誤，帳號狀態已儲存',
      };
    }
  } else if (committed.status !== 'Active' && committed.loa_start_date && committed.loa_start_date > today) {
    adSync = {
      action: 'remove',
      status: 'skipped',
      account: key,
      changedGroups: [],
      unchangedGroups: [],
      missingGroups: [],
      failedGroups: [],
      userNotFound: false,
      message: `已排定於 ${committed.loa_start_date} 觸發 AD 群組移除`,
    };
  }

  return {
    ok: true,
    status: committed.status,
    loa_start_date: committed.loa_start_date,
    loa_end_date: committed.loa_end_date,
    version: finalVersion,
    ad_sync: adSync,
  };
}

export interface DueReinstatementRow {
  readonly user_key: string;
  readonly status: AccountStatus;
  readonly loa_end_date: string | Date;
  readonly removed_ad_groups: readonly string[];
  readonly version: number;
}

export interface ReinstatementRunSummary {
  readonly locked: boolean;
  readonly candidates: number;
  readonly reinstated: number;
  readonly skippedConflict: number;
  readonly failed: number;
  readonly results: readonly { readonly userKey: string; readonly sync: AdGroupSyncResult; readonly updated: boolean }[];
}

/** 掃描台北日期 loa_end_date <= 今天 的停用／待處理帳號，執行 AD 群組恢復並以樂觀鎖切回 Active。 */
export async function reinstateDueUsers(
  pool: Pool,
  restoreAdUser: (userKey: string, groups: readonly string[]) => Promise<AdGroupSyncResult>,
  defaultGroups: readonly string[],
  now = new Date(),
): Promise<ReinstatementRunSummary> {
  const today = taipeiDateString(now);
  const lockClient = await pool.connect();
  let acquired = false;
  try {
    const lock = await lockClient.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(154213, 4) AS locked');
    acquired = Boolean(lock.rows[0]?.locked);
    if (!acquired) {
      return { locked: false, candidates: 0, reinstated: 0, skippedConflict: 0, failed: 0, results: [] };
    }

    const { rows } = await pool.query<DueReinstatementRow>(
      `SELECT user_key, status, loa_end_date::text AS loa_end_date, removed_ad_groups, version
       FROM explorer_user
       WHERE status IN ('Inactive', 'Pending')
         AND loa_end_date IS NOT NULL
         AND loa_end_date <= $1::date
       ORDER BY loa_end_date ASC, user_key ASC`,
      [today],
    );

    let reinstated = 0;
    let skippedConflict = 0;
    let failed = 0;
    const results: { readonly userKey: string; readonly sync: AdGroupSyncResult; readonly updated: boolean }[] = [];

    for (const row of rows) {
      const targetGroups = row.removed_ad_groups.length > 0 ? row.removed_ad_groups : defaultGroups;
      let sync: AdGroupSyncResult;
      try {
        sync = await restoreAdUser(row.user_key, targetGroups);
      } catch {
        sync = {
          action: 'add',
          status: 'failed',
          account: row.user_key,
          changedGroups: [],
          unchangedGroups: [],
          missingGroups: [],
          failedGroups: [...targetGroups],
          userNotFound: false,
          message: 'AD 群組恢復時發生未預期錯誤，將於下次排程重試',
        };
      }

      if (sync.status === 'failed' || sync.status === 'partial') {
        failed++;
        results.push({ userKey: row.user_key, sync, updated: false });
        continue;
      }

      const updated = await pool.query(
        `UPDATE explorer_user
         SET status='Active',
             loa_start_date=NULL,
             loa_end_date=NULL,
             loa_start_applied_date=NULL,
             removed_ad_groups='{}'::text[],
             version=version+1,
             updated_at=clock_timestamp()
         WHERE user_key=$1
           AND version=$2
           AND status IN ('Inactive', 'Pending')
         RETURNING user_key`,
        [row.user_key, row.version],
      );
      if (updated.rowCount) {
        reinstated++;
        results.push({ userKey: row.user_key, sync, updated: true });
      } else {
        skippedConflict++;
        results.push({ userKey: row.user_key, sync, updated: false });
      }
    }

    return {
      locked: true,
      candidates: rows.length,
      reinstated,
      skippedConflict,
      failed,
      results,
    };
  } finally {
    if (acquired) {
      await lockClient.query('SELECT pg_advisory_unlock(154213, 4)').catch(() => {});
    }
    lockClient.release();
  }
}

export interface DueDeactivationRow {
  readonly user_key: string;
  readonly status: AccountStatus;
  readonly loa_start_date: string | Date;
  readonly removed_ad_groups: readonly string[];
  readonly version: number;
}

export interface DeactivationRunSummary {
  readonly locked: boolean;
  readonly candidates: number;
  readonly deactivated: number;
  readonly skippedConflict: number;
  readonly failed: number;
  readonly results: readonly { readonly userKey: string; readonly sync: AdGroupSyncResult; readonly updated: boolean }[];
}

/** 掃描台北日期 loa_start_date <= 今天（且尚未套用、LOA 尚未到期）的停用／待處理帳號，執行 AD 群組移除。 */
export async function deactivateDueUsers(
  pool: Pool,
  removeAdUser: (userKey: string) => Promise<AdGroupSyncResult>,
  now = new Date(),
): Promise<DeactivationRunSummary> {
  const today = taipeiDateString(now);
  const lockClient = await pool.connect();
  let acquired = false;
  try {
    const lock = await lockClient.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(154213, 5) AS locked');
    acquired = Boolean(lock.rows[0]?.locked);
    if (!acquired) {
      return { locked: false, candidates: 0, deactivated: 0, skippedConflict: 0, failed: 0, results: [] };
    }

    const { rows } = await pool.query<DueDeactivationRow>(
      `SELECT user_key, status, loa_start_date::text AS loa_start_date, removed_ad_groups, version
       FROM explorer_user
       WHERE status IN ('Inactive', 'Pending')
         AND loa_start_date IS NOT NULL
         AND loa_start_date <= $1::date
         AND (loa_start_applied_date IS NULL OR loa_start_applied_date < loa_start_date)
         AND (loa_end_date IS NULL OR loa_end_date > $1::date)
       ORDER BY loa_start_date ASC, user_key ASC`,
      [today],
    );

    let deactivated = 0;
    let skippedConflict = 0;
    let failed = 0;
    const results: { readonly userKey: string; readonly sync: AdGroupSyncResult; readonly updated: boolean }[] = [];

    for (const row of rows) {
      let sync: AdGroupSyncResult;
      try {
        sync = await removeAdUser(row.user_key);
      } catch {
        sync = {
          action: 'remove',
          status: 'failed',
          account: row.user_key,
          changedGroups: [],
          unchangedGroups: [],
          missingGroups: [],
          failedGroups: [],
          userNotFound: false,
          message: 'AD 群組移除時發生未預期錯誤，將於下次排程重試',
        };
      }

      const appliedDate = formatDateOnly(row.loa_start_date);
      if (sync.status === 'failed' || sync.status === 'partial') {
        if (sync.changedGroups.length > 0) {
          await pool.query(
            `UPDATE explorer_user
             SET removed_ad_groups=(
               SELECT COALESCE(array_agg(DISTINCT g ORDER BY g), '{}'::text[])
               FROM unnest(removed_ad_groups || $2::text[]) AS g
             ),
                 version=version+1,
                 updated_at=clock_timestamp()
             WHERE user_key=$1
               AND version=$3
               AND status IN ('Inactive', 'Pending')`,
            [row.user_key, [...sync.changedGroups], row.version],
          );
        }
        failed++;
        results.push({ userKey: row.user_key, sync, updated: false });
        continue;
      }

      const updated = await pool.query(
        `UPDATE explorer_user
         SET removed_ad_groups=(
           SELECT COALESCE(array_agg(DISTINCT g ORDER BY g), '{}'::text[])
           FROM unnest(removed_ad_groups || $2::text[]) AS g
         ),
             loa_start_applied_date=$4::date,
             version=version+1,
             updated_at=clock_timestamp()
         WHERE user_key=$1
           AND version=$3
           AND status IN ('Inactive', 'Pending')
         RETURNING user_key`,
        [row.user_key, [...sync.changedGroups], row.version, appliedDate],
      );
      if (updated.rowCount) {
        deactivated++;
        results.push({ userKey: row.user_key, sync, updated: true });
      } else {
        skippedConflict++;
        results.push({ userKey: row.user_key, sync, updated: false });
      }
    }

    return {
      locked: true,
      candidates: rows.length,
      deactivated,
      skippedConflict,
      failed,
      results,
    };
  } finally {
    if (acquired) {
      await lockClient.query('SELECT pg_advisory_unlock(154213, 5)').catch(() => {});
    }
    lockClient.release();
  }
}
