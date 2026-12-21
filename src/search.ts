import type { Pool } from 'pg';

export const columns = [
  'policy_name', 'ps_computer_name', 'group_name', 'member_name', 'user_key', 'object_class', 'from_role',
  'policy_status', 'target_server_raw', 'target_match_status', 'policy_match_status', 'target_server_key', 'record_source', 'request_id', 'imported_at',
  'principal_source', 'access_policy_type', 'target_count', 'member_count', 'policy_id', 'rdp_id', 'vm_id', 'resolved_vm_key',
] as const;
type Column = (typeof columns)[number];
type Grant = Record<Column, string | number | Date | null>;
const sortKeys = new Set<string>(columns);

export class InvalidRequest extends Error {}

function positiveInt(value: string | null, fallback: number, max: number) {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) throw new InvalidRequest('分頁參數超出範圍');
  return parsed;
}

function literal(value: string) {
  return value.replace(/[\\%_]/g, '\\$&');
}

export const filterColumns = ['member_name', 'ps_computer_name', 'group_name', 'policy_name', 'policy_match_status', 'target_match_status', 'record_source', 'target_count'] as const;
const filterKeys = new Set<string>(filterColumns);

export function searchFilters(params: URLSearchParams, omitColumn?: string) {
  const clauses = ['snapshot_id = $1'];
  const source = params.get('source') || 'snapshot';
  if (!['snapshot', 'all', 'sdp'].includes(source)) throw new InvalidRequest('無效的資料來源');
  if (source !== 'all') clauses.push(source === 'snapshot' ? "record_source='snapshot'" : "record_source='sdp_request'");
  const scope = [...clauses];
  const values: (string | string[] | number[])[] = [];
  const param = (value: string | string[] | number[]) => '$' + (values.push(value) + 1);
  const matchedColumns = { policy: 'policy_name', ps: 'COALESCE(ps_computer_name, target_server_raw)', group: 'group_name', member: 'member_name' };
  let memberSearch = false;
  for (const [key, column] of Object.entries(matchedColumns)) {
    const value = params.get(key)?.trim();
    if (!value) continue;
    if (value.length > 8000 || value.includes('\0')) throw new InvalidRequest('搜尋條件過長或格式無效');
    const mode = params.get(key + '_mode') || 'like';
    if (mode === 'like') {
      const term = param('%' + literal(value) + '%');
      const name = column + ' ILIKE ' + term;
      clauses.push(key === 'member' ? '(' + name + ' OR user_key ILIKE ' + term + ')'
        : key === 'group' ? '(' + name + ' OR principal_name ILIKE ' + term + ')' : name);
    } else if (mode === 'exact' || mode === 'multi') {
      const terms = mode === 'exact' ? [value] : [...new Set(value.split(/[,，\n]/).map(term => term.trim().toLowerCase()).filter(Boolean))];
      if (terms.length > 200) throw new InvalidRequest('每個欄位最多比對 200 個值');
      if (terms.length) {
        const arg = param(terms.map(term => term.toLowerCase())) + '::text[]';
        const condition = 'lower(' + column + ') = ANY(' + arg + ')';
        clauses.push(key === 'member' ? '(' + condition + ' OR user_key = ANY(' + arg + '))'
          : key === 'group' ? '(' + condition + ' OR lower(principal_name) = ANY(' + arg + '))' : condition);
      }
    } else throw new InvalidRequest('無效的比對模式');
    if (key === 'member' && (mode !== 'multi' || /[^,，\s]/.test(value))) {
      memberSearch = true;
      scope.push(clauses.at(-1)!);
    }
  }
  const q = params.get('q')?.trim();
  if (q) {
    if (q.length > 512 || q.includes('\0')) throw new InvalidRequest('搜尋關鍵字過長或格式無效');
    const term = param('%' + literal(q) + '%');
    clauses.push('(' + [...Object.values(matchedColumns), 'request_id'].map(column => column + ' ILIKE ' + term).join(' OR ') + ')');
  }
  for (const key of ['object_class', 'principal_source', 'access_policy_type', 'policy_match_status', 'target_match_status']) {
    const value = params.get(key);
    if (!value) continue;
    if (source === 'sdp') continue;
    if (value.length > 80 || value.includes('\0')) throw new InvalidRequest('篩選條件過長或格式無效');
    if (key === 'policy_match_status' && value === 'mixed') clauses.push("policy_match_status IN ('matched', 'mixed')");
    else clauses.push((key === 'object_class' ? 'upper(object_class)' : key) + ' = ' + param(
      key === 'object_class' ? value.toUpperCase() : value));
    if (key === 'policy_match_status' || key === 'target_match_status') scope.push(clauses.at(-1)!);
    else if (source === 'all') clauses[clauses.length - 1] = "(record_source='sdp_request' OR " + clauses.at(-1)! + ')';
  }
  if (params.get('include_it_admin') !== '1') {
    const role = "upper(policy_name) <> 'DDP-IT-ADMIN' AND upper(policy_name) NOT LIKE 'TRA%'";
    clauses.push(role);
    scope.push(role);
  }
  if (params.has('filters')) {
    let filters: unknown;
    try { filters = JSON.parse(params.get('filters')!); } catch { throw new InvalidRequest('無效的欄位篩選'); }
    if (!filters || typeof filters !== 'object' || Array.isArray(filters)) throw new InvalidRequest('無效的欄位篩選');
    for (const [key, filter] of Object.entries(filters)) {
      if (!filterKeys.has(key) || !filter || typeof filter !== 'object' || Array.isArray(filter)) throw new InvalidRequest('無效的欄位篩選');
      const keys = Object.keys(filter);
      const mode = keys[0];
      const selected: unknown = filter[mode];
      if (keys.length !== 1 || !['include', 'exclude'].includes(mode) || !Array.isArray(selected) || selected.length > 10_000 ||
          selected.some(value => value !== null && (key === 'target_count' ? !Number.isSafeInteger(value) || value < 0 || value > 2147483647 : typeof value !== 'string' || value.includes('\0')))) throw new InvalidRequest('無效的欄位篩選');
      if (key === omitColumn) continue;
      const column = key === 'ps_computer_name' ? matchedColumns.ps : key;
      const strings = selected.filter((value): value is string => typeof value === 'string');
      const numbers = selected.filter((value): value is number => typeof value === 'number');
      const conditions = [];
      if (strings.length) conditions.push(`COALESCE(${column} = ANY(${param(strings)}::text[]), false)`);
      if (numbers.length) conditions.push(`COALESCE(${column} = ANY(${param(numbers)}::int[]), false)`);
      if (selected.includes(null)) conditions.push(`${column} IS NULL`);
      const condition = conditions.length ? '(' + conditions.join(' OR ') + ')' : 'false';
      clauses.push(mode === 'include' ? condition : 'NOT ' + condition);
    }
  }
  const requestedSort = params.get('sort') ?? 'policy_name';
  const sort = sortKeys.has(requestedSort) ? requestedSort : 'policy_name';
  const dir = params.get('dir') === 'desc' ? 'DESC' : 'ASC';
  return {
    where: clauses.join(' AND '), scope: scope.join(' AND '), values, memberSearch, dir,
    order: sort + ' ' + dir + ' NULLS LAST, policy_id, target_server_raw, vm_id, rdp_id, user_key',
    page: positiveInt(params.get('page'), 1, 1_000_000),
    pageSize: positiveInt(params.get('page_size'), 50, 2000),
  };
}

type Filters = ReturnType<typeof searchFilters>;
type AccountMetadata = { user_key: string; status: string; loa_start_date: string | null; loa_end_date: string | null;
  sdp_request_ids?: string[]; sdp_updated_at?: Date | null; nb_hostnames?: string[]; source_bg?: string | null; source_bu?: string | null };

/** 先依符合全部條件的帳號分頁，再取得同一帳號的 VM 關聯及命中狀態。 */
export async function queryUsers(pool: Pool, id: string, filters: Filters, includePrivate = false) {
  const { where, scope, values, memberSearch, dir, page, pageSize } = filters;
  const args = [id, ...values];
  const paged = await pool.query<{ total: number; keys: string[] }>(`
    WITH matched AS (
      SELECT DISTINCT user_key FROM v_explorer_grant WHERE ${where} AND user_key IS NOT NULL
    ),
    page_keys AS (
      SELECT user_key FROM matched ORDER BY user_key ${dir} LIMIT $${args.length + 1} OFFSET $${args.length + 2}
    )
    SELECT (SELECT count(*)::int FROM matched) AS total,
           COALESCE((SELECT array_agg(user_key ORDER BY user_key ${dir}) FROM page_keys), '{}'::text[]) AS keys`,
  [...args, pageSize, (page - 1) * pageSize]);
  const { total, keys } = paged.rows[0];
  if (!keys.length) {
    return { rows: [], total, page, page_size: pageSize, page_count: Math.max(1, Math.ceil(total / pageSize)),
      columns, filter_columns: filterColumns, sortable_columns: ['member_name'] };
  }
  const [result, meta] = await Promise.all([
    pool.query<Grant & { user_key: string; member_name: string | null; matched: boolean }>(`
      SELECT ${columns.join(', ')}, COALESCE((${where}), false) AS matched
      FROM v_explorer_grant WHERE ${memberSearch ? scope : where} AND user_key = ANY($${args.length + 1}::text[])
      ORDER BY user_key ${dir}, ps_computer_name, policy_name, group_name, policy_id, rdp_id`,
    [...args, keys]),
    pool.query<AccountMetadata>(`SELECT s.account_key AS user_key, COALESCE(e.status, 'Active') AS status, e.loa_start_date::text AS loa_start_date, e.loa_end_date::text AS loa_end_date${includePrivate ? ',u.sdp_request_ids,u.sdp_updated_at,u.nb_hostnames,u.source_bg,u.source_bu' : ''}
      FROM users s LEFT JOIN explorer_user e ON e.user_key=s.account_key
      ${includePrivate ? 'LEFT JOIN snapshot_user_sdp u ON u.user_key=s.account_key AND u.snapshot_id=$1' : ''}
      WHERE s.snapshot_id=$1 AND s.account_key=ANY($2::text[])`, [id, keys]),
  ]);
  const accounts = new Map<string, { user_key: string; member_name: string | null; relations: typeof result.rows }>();
  for (const row of result.rows) {
    if (!accounts.has(row.user_key)) accounts.set(row.user_key, { user_key: row.user_key, member_name: row.member_name, relations: [] });
    accounts.get(row.user_key)!.relations.push(row);
  }
  const byAccount = new Map(meta.rows.map(({ user_key, ...fields }) => [
    user_key,
    fields,
  ]));
  return { rows: [...accounts.values()].map(account => ({ ...account, ...byAccount.get(account.user_key) })), total, page, page_size: pageSize, page_count: Math.max(1, Math.ceil(total / pageSize)),
    columns, filter_columns: filterColumns, sortable_columns: ['member_name'] };
}

/** 候選不受分頁限制，也不套用本欄既有篩選。 */
export async function queryValues(pool: Pool, id: string, params: URLSearchParams) {
  const column = params.get('column') ?? '';
  if (!filterKeys.has(column)) throw new InvalidRequest('無效的欄位篩選');
  const { where, values } = searchFilters(params, column);
  const expression = column === 'ps_computer_name' ? 'COALESCE(ps_computer_name, target_server_raw)' : column;
  const result = await pool.query<{ value: string | number | null }>(`SELECT DISTINCT ${expression} AS value FROM v_explorer_grant WHERE ${where} ORDER BY value NULLS FIRST`, [id, ...values]);
  return { column, values: result.rows.map(row => row.value) };
}

export async function queryGrants(pool: Pool, id: string, filters: Filters, exportRows = false) {
  const { where, values, order, page, pageSize } = filters;
  const args = [id, ...values];
  const limit = exportRows ? 200_001 : pageSize;
  const offset = exportRows ? 0 : (page - 1) * pageSize;
  const data = pool.query<Grant>(
    'SELECT ' + columns.join(', ') + ' FROM v_explorer_grant WHERE ' + where +
    ' ORDER BY ' + order + ' LIMIT $' + (args.length + 1) + ' OFFSET $' + (args.length + 2),
    [...args, limit, offset],
  );
  const count = exportRows ? null : pool.query<{ total: number }>('SELECT count(*)::integer AS total FROM v_explorer_grant WHERE ' + where, args);
  const [result, totals] = await Promise.all([data, count]);
  if (exportRows && result.rows.length > 200_000) throw new InvalidRequest('最多匯出 200,000 筆，請縮小篩選範圍');
  return { rows: result.rows, total: totals?.rows[0].total ?? result.rows.length, page, page_size: pageSize };
}

export async function serverDetail(pool: Pool, id: string, host: string) {
  const vm = (await pool.query(`SELECT vm_id, hostname, host_key, scan_status, issues FROM vms
    WHERE snapshot_id=$1 AND (host_key=lower($2) OR lower(hostname)=lower($2))`, [id, host])).rows[0];
  if (!vm) return { key: host, vm: null, entries: [], grants: [], members: [], targets: [] };
  const args = [id, vm.vm_id];
  const [entries, grants, members, targets] = await Promise.all([
    pool.query(`SELECT p.principal_name, p.principal_kind, p.principal_source, p.sid, count(m.user_key)::int AS member_count
      FROM rdp_principals p LEFT JOIN v_vm_user m USING (snapshot_id, vm_id, sid)
      WHERE p.snapshot_id=$1 AND p.vm_id=$2 GROUP BY p.snapshot_id, p.vm_id, p.sid ORDER BY p.principal_name`, args),
    pool.query(`SELECT * FROM v_access_grant WHERE snapshot_id=$1 AND vm_id=$2 AND user_key IS NOT NULL
      ORDER BY policy_name, principal_name, member_name, user_key`, args),
    pool.query(`SELECT principal_name, principal_kind, username, user_key FROM v_vm_user
      WHERE snapshot_id=$1 AND vm_id=$2 ORDER BY principal_name, username, user_key`, args),
    pool.query(`SELECT p.policy_id, p.policy_name, p.role_name, t.target_server_raw, t.target_match_status FROM policy_targets t JOIN policies p USING (snapshot_id, policy_id)
      WHERE t.snapshot_id=$1 AND t.vm_id=$2 ORDER BY p.policy_name, p.policy_id`, args),
  ]);
  return { key: vm.host_key, vm, entries: entries.rows, grants: grants.rows, members: members.rows, targets: targets.rows,
    member_count: new Set(members.rows.map(row => row.user_key)).size, policy_count: new Set(targets.rows.map(row => row.policy_id)).size };
}

/** RPC 只保存展開成員，按 VM 與 SID 讀取成員清單。 */
export async function memberNames(pool: Pool, id: string, vm: string, sid: string) {
  if (!vm || !sid || vm.length > 256 || sid.length > 256 || /\0/.test(vm + sid)) throw new InvalidRequest('無效的成員清單識別資料');
  const { rows } = await pool.query<{ username: string }>(`SELECT username FROM v_vm_user
    WHERE snapshot_id=$1 AND vm_id=$2 AND sid=$3 ORDER BY lower(username),user_key`, [id, vm, sid]);
  return { value: rows.map(row => row.username).join(', ') };
}

export async function memberDetail(pool: Pool, id: string, name: string) {
  const [grants, members] = await Promise.all([
    pool.query(`SELECT * FROM v_access_grant WHERE snapshot_id=$1 AND (lower(member_name)=lower($2) OR user_key=lower($2))
      ORDER BY policy_name, ps_computer_name, principal_name, user_key`, [id, name]),
    pool.query(`SELECT vm.hostname, vm.host_key, m.principal_name, m.principal_kind, m.username, m.user_key
      FROM v_vm_user m JOIN vms vm USING (snapshot_id, vm_id)
      WHERE m.snapshot_id=$1 AND (lower(m.username)=lower($2) OR m.user_key=lower($2))
      ORDER BY m.user_key, vm.host_key, m.principal_name`, [id, name]),
  ]);
  const servers = [...new Set(grants.rows.map(r => r.ps_computer_name))];
  return { key: name, rows: grants.rows, server_count: servers.length, servers, windows_memberships: members.rows };
}

/** 依唯讀交易與 PostgreSQL cursor 分批串流匯出列，避免一次緩衝 200,000 列於記憶體。 */
export async function openGrantExport(pool: Pool, id: string, filters: Filters) {
  const { where, values, order } = filters;
  const args = [id, ...values];
  const db = await pool.connect();
  let closed = false;
  let destroy = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await db.query('ROLLBACK'); } catch { destroy = true; }
    db.release(destroy);
  };
  try {
    await db.query('BEGIN READ ONLY');
    const overflow = await db.query(`SELECT 1 FROM v_explorer_grant WHERE ${where} OFFSET 200000 LIMIT 1`, args);
    if (overflow.rowCount) {
      await close();
      throw new InvalidRequest('最多匯出 200,000 筆，請縮小篩選範圍');
    }
    await db.query(`DECLARE grant_export NO SCROLL CURSOR FOR SELECT ${columns.join(', ')} FROM v_explorer_grant WHERE ${where} ORDER BY ${order} LIMIT 200000`, args);
    return {
      async nextBatch(size = 2000): Promise<Grant[]> {
        if (closed) return [];
        const batch = await db.query<Grant>(`FETCH ${size} FROM grant_export`);
        return batch.rows;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function summary(pool: Pool, id: string, includeSDP = false) {
  const snapshot = (await pool.query(`WITH pt AS (
      SELECT vm_id, target_match_status FROM policy_targets WHERE snapshot_id=$1
    ),
    rp AS (
      SELECT principal_kind, coalesce(principal_source,'未知') AS src FROM rdp_principals WHERE snapshot_id=$1
    ),
    ag AS (
      SELECT count(*)::int AS grant_rows, count(user_key)::int AS access_grants FROM v_access_grant WHERE snapshot_id=$1
    )
    SELECT
      (SELECT count(*)::int FROM policies WHERE snapshot_id=$1) AS policies,
      (SELECT count(*)::int FROM vms WHERE snapshot_id=$1) AS servers,
      (SELECT count(*)::int FROM rp) AS rdp_principals,
      (SELECT count(DISTINCT user_key)::int FROM v_vm_user WHERE snapshot_id=$1) AS members,
      (SELECT count(*)::int FROM user_policies WHERE snapshot_id=$1) AS user_policies,
      (SELECT access_grants FROM ag) AS access_grants,
      (SELECT count(*) FILTER (WHERE vm_id IS NULL)::int FROM pt) AS orphan_targets,
      (SELECT count(*)::int FROM pt) AS policy_targets,
      (SELECT count(*)::int FROM rdp_group_users WHERE snapshot_id=$1) AS group_links,
      (SELECT grant_rows FROM ag) AS grant_rows,
      (SELECT coalesce(jsonb_object_agg(k,n),'{}'::jsonb) FROM (SELECT policy_match_status k,count(*)::int n FROM v_policy_status WHERE snapshot_id=$1 GROUP BY k) x) AS policy_distribution,
      (SELECT coalesce(jsonb_object_agg(k,n),'{}'::jsonb) FROM (SELECT target_match_status k,count(*)::int n FROM pt GROUP BY k) x) AS target_distribution,
      (SELECT coalesce(jsonb_object_agg(k,n),'{}'::jsonb) FROM (SELECT principal_kind k,count(*)::int n FROM rp GROUP BY k) x) AS object_distribution,
      (SELECT coalesce(jsonb_object_agg(k,n),'{}'::jsonb) FROM (SELECT src k,count(*)::int n FROM rp GROUP BY k) x) AS principal_distribution`, [id])).rows[0];
  if (!includeSDP) return snapshot;
  const sdp = (await pool.query(`SELECT count(*)::int AS sdp_pairs,count(DISTINCT request_id)::int AS sdp_requests,
    count(DISTINCT user_key)::int AS sdp_accounts,count(DISTINCT host_key)::int AS sdp_vms,
    coalesce((SELECT confirmed_at FROM sdp_import_state WHERE snapshot_id=$1),max(imported_at)) AS sdp_confirmed_at FROM v_sdp_request WHERE snapshot_id=$1`, [id])).rows[0];
  return { ...snapshot, ...sdp };
}

const reports: Record<string, string> = {
  orphans: `SELECT coalesce(target_server_key,lower(target_server_raw)) AS server_key, min(target_server_raw) AS target_server_raw,
    count(*)::int AS target_count, count(DISTINCT policy_id)::int AS policy_count
    FROM policy_targets WHERE snapshot_id=$1 AND vm_id IS NULL GROUP BY coalesce(target_server_key,lower(target_server_raw))
    ORDER BY target_count DESC, server_key LIMIT 500`,
  no_target: `SELECT p.policy_name, p.role_name, p.policy_status FROM policies p JOIN v_policy_status s USING (snapshot_id, policy_id)
    WHERE p.snapshot_id=$1 AND s.policy_match_status='empty' ORDER BY p.policy_name LIMIT 500`,
  multi_server_members: `SELECT username AS member_name, user_key, count(DISTINCT vm_id)::int AS server_count,
    count(DISTINCT (vm_id,sid))::int AS group_count,
    string_agg(DISTINCT hostname, ', ' ORDER BY hostname) AS servers FROM v_vm_user JOIN vms USING (snapshot_id, vm_id)
    WHERE snapshot_id=$1 GROUP BY username, user_key HAVING count(DISTINCT vm_id) > 1
    ORDER BY server_count DESC, user_key LIMIT 500`,
};

export async function report(pool: Pool, id: string, name: string) {
  if (!Object.hasOwn(reports, name)) throw new InvalidRequest('未知的報表');
  return (await pool.query(reports[name], [id])).rows;
}
