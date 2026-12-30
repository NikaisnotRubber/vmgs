import type { Pool } from 'pg';
import type {
  GrantRecord,
  MemberDetailResponse,
  MemberWindowMembership,
  ReportRowByType,
  ReportType,
  ServerDetailResponse,
  ServerMemberEntry,
  ServerPrincipalEntry,
  ServerTargetEntry,
  SnapshotSummaryData,
  SummaryData,
  VmAdminMember,
  VmRoleAssignment,
} from './api-contract.ts';
import { capacityFor, readLimits } from './inventory.ts';
import { querySql, withTransaction } from './db.ts';
import type { QueryClient } from './db.ts';
import {
  AD_NAME_PATTERN,
  bgOptionSchema,
  columnFiltersSchema,
  dataSourceSchema,
  excludeAdminPolicySql,
  filterColumnSchema,
  filterColumns,
  InvalidRequest,
  matchModeSchema,
  memberNamesParamsSchema,
  parseOrThrow,
  positiveIntParamSchema,
} from './schemas.ts';
import type { ColumnFilters, FilterColumn, ServerRoleUpdateInput } from './schemas.ts';
import { splitSearchTerms } from './search-shared.ts';
import { sql } from './sql.ts';
import type { SqlFragment } from './sql.ts';
import { accountKey } from './zentera.ts';

export { filterColumns, InvalidRequest };

export const columns = [
  'policy_name', 'ps_computer_name', 'group_name', 'member_name', 'user_key', 'object_class', 'from_role',
  'policy_status', 'target_server_raw', 'target_match_status', 'policy_match_status', 'target_server_key', 'record_source', 'request_id', 'imported_at',
  'principal_source', 'access_policy_type', 'target_count', 'member_count', 'policy_id', 'rdp_id', 'vm_id', 'resolved_vm_key',
  'is_leader', 'is_deputy', 'is_admin',
] as const;
type Column = (typeof columns)[number];
export type Grant = Record<Column, string | number | boolean | Date | null>;
const grantColumns = sql.raw(columns.join(', '));
const exportLimit = 200_000;

export const EXPORT_HEADERS = [
  'AD Account',
  'AD Name (Chinese Name)',
  'BU',
  'Role',
  'NAS Folder Name',
  'policy_name',
  'ps_computer_name',
  'from_role',
  'target_server_raw',
  '班長',
  '副班長',
  'Administrator',
] as const;

/** 由 policy_name 依底線拆段取第 4 段作為 Role（例如 EVSBG_TWPJ_APABU_EE -> EE）。 */
export function parsePolicyRole(policyName: string | null | undefined): string {
  if (!policyName) return '';
  const parts = policyName.split('_');
  return parts.length >= 4 ? parts[3].trim() : '';
}

const sortKeys = new Set<string>(columns);
const pageParamSchema = positiveIntParamSchema(1, 1_000_000);
const pageSizeParamSchema = positiveIntParamSchema(50, 2000);
const matchedColumns = {
  policy: 'policy_name',
  ps: 'COALESCE(ps_computer_name, target_server_raw)',
  group: 'group_name',
  member: 'member_name',
};

function literal(value: string) {
  return value.replace(/[\\%_]/g, '\\$&');
}

function filterExpression(key: FilterColumn) {
  return sql.raw(key === 'ps_computer_name' ? matchedColumns.ps : key);
}

function columnCondition(key: FilterColumn, filter: NonNullable<ColumnFilters[FilterColumn]>) {
  const column = filterExpression(key);
  const selected = 'include' in filter ? filter.include : filter.exclude;
  const values = selected.filter(value => value !== null);
  const conditions: SqlFragment[] = [];
  if (values.length) {
    const type = typeof values[0] === 'number' ? 'int' : typeof values[0] === 'boolean' ? 'boolean' : 'text';
    conditions.push(sql`COALESCE(${column} = ANY(${values}::${sql.raw(type)}[]), false)`);
  }
  if (values.length !== selected.length) conditions.push(sql`${column} IS NULL`);
  const match = conditions.length ? sql`(${sql.join(conditions, ' OR ')})` : sql.raw('false');
  return 'include' in filter ? match : sql`NOT ${match}`;
}

function snapshotPredicate(clauses: SqlFragment[]) {
  const conditions = clauses.length ? sql` AND ${sql.join(clauses, ' AND ')}` : sql.empty;
  return (id: string) => sql`snapshot_id = ${id}${conditions}`;
}

export function searchFilters(params: URLSearchParams, omitColumn?: FilterColumn) {
  const clauses: SqlFragment[] = [];
  const source = parseOrThrow(dataSourceSchema, params.get('source') || 'snapshot', '無效的資料來源');
  if (source !== 'all') {
    clauses.push(sql.raw(source === 'snapshot' ? "record_source='snapshot'" : "record_source='sdp_request'"));
  }
  const scopeClauses: SqlFragment[] = [...clauses];
  let memberSearch = false;

  for (const [key, column] of Object.entries(matchedColumns)) {
    const value = params.get(key)?.trim();
    if (!value) continue;
    if (value.length > 8000 || value.includes('\0')) throw new InvalidRequest('搜尋條件過長或格式無效');
    const mode = parseOrThrow(matchModeSchema, params.get(key + '_mode') || 'like', '無效的比對模式');
    const terms = splitSearchTerms(value);
    if (terms.length > 200) throw new InvalidRequest('每個欄位最多比對 200 個值');
    if (!terms.length) continue;

    const alternate = key === 'member' ? 'user_key' : key === 'group' ? 'principal_name' : null;
    let condition: SqlFragment;
    if (mode === 'like') {
      const patterns = terms.map(term => '%' + literal(term) + '%');
      const match = patterns.length === 1
        ? sql`ILIKE ${sql.param(patterns[0])}`
        : sql`ILIKE ANY(${sql.param(patterns)}::text[])`;
      const name = sql`${sql.raw(column)} ${match}`;
      condition = alternate ? sql`(${name} OR ${sql.raw(alternate)} ${match})` : name;
    } else {
      const match = sql`= ANY(${sql.param(terms.map(term => term.toLowerCase()))}::text[])`;
      const name = sql`lower(${sql.raw(column)}) ${match}`;
      condition = alternate === 'user_key' ? sql`(${name} OR user_key ${match})`
        : alternate === 'principal_name' ? sql`(${name} OR lower(principal_name) ${match})`
        : name;
    }
    clauses.push(condition);
    if (key === 'member') {
      memberSearch = true;
      scopeClauses.push(condition);
    }
  }

  const rawBg = params.get('bg')?.trim();
  if (rawBg) {
    const bg = parseOrThrow(bgOptionSchema, rawBg, '無效的 BG 選項');
    clauses.push(sql`policy_name ILIKE ${sql.param('%' + literal(bg) + '%')}`);
  }

  const q = params.get('q')?.trim();
  if (q) {
    if (q.length > 512 || q.includes('\0')) throw new InvalidRequest('搜尋關鍵字過長或格式無效');
    const term = sql.param('%' + literal(q) + '%');
    const fields = [...Object.values(matchedColumns), 'request_id'];
    clauses.push(sql`(${sql.join(fields.map(col => sql`${sql.raw(col)} ILIKE ${term}`), ' OR ')})`);
  }

  for (const key of ['object_class', 'principal_source', 'access_policy_type', 'policy_match_status', 'target_match_status'] as const) {
    const value = params.get(key);
    if (!value) continue;
    if (source === 'sdp') continue;
    if (value.length > 80 || value.includes('\0')) throw new InvalidRequest('篩選條件過長或格式無效');
    let clause: SqlFragment;
    if (key === 'policy_match_status' && value === 'mixed') {
      clause = sql.raw("policy_match_status IN ('matched', 'mixed')");
    } else if (key === 'object_class') {
      clause = sql`upper(object_class) = ${value.toUpperCase()}`;
    } else {
      clause = sql`${sql.raw(key)} = ${value}`;
    }
    if (key === 'policy_match_status' || key === 'target_match_status') {
      clauses.push(clause);
      scopeClauses.push(clause);
    } else if (source === 'all') {
      clauses.push(sql`(record_source='sdp_request' OR ${clause})`);
    } else {
      clauses.push(clause);
    }
  }

  if (params.get('include_it_admin') !== '1') {
    const role = sql.raw(excludeAdminPolicySql());
    clauses.push(role);
    scopeClauses.push(role);
  }

  const filters = params.get('filters');
  if (filters !== null) {
    let rawFilters: unknown;
    try { rawFilters = JSON.parse(filters); } catch { throw new InvalidRequest('無效的欄位篩選'); }
    const parsedFilters = parseOrThrow(columnFiltersSchema, rawFilters, '無效的欄位篩選');
    for (const key of filterColumns) {
      const filter = parsedFilters[key];
      if (filter && key !== omitColumn) clauses.push(columnCondition(key, filter));
    }
  }

  const requestedSort = params.get('sort') ?? 'policy_name';
  const sort = sortKeys.has(requestedSort) ? requestedSort : 'policy_name';
  const dir = params.get('dir') === 'desc' ? 'DESC' : 'ASC';

  return {
    whereFrag: snapshotPredicate(clauses),
    scopeFrag: snapshotPredicate(scopeClauses),
    memberSearch,
    dir,
    order: sort + ' ' + dir + ' NULLS LAST, policy_id, target_server_raw, vm_id, rdp_id, user_key',
    page: parseOrThrow(pageParamSchema, params.get('page'), '分頁參數超出範圍'),
    pageSize: parseOrThrow(pageSizeParamSchema, params.get('page_size'), '分頁參數超出範圍'),
  };
}

type Filters = ReturnType<typeof searchFilters>;

function orderedGrants(where: SqlFragment, order: string) {
  return sql`SELECT ${grantColumns} FROM v_explorer_grant WHERE ${where} ORDER BY ${sql.raw(order)}`;
}

type AccountMetadata = { user_key: string; status: string; loa_start_date?: string | null; loa_end_date?: string | null;
  sdp_request_ids?: string[]; sdp_updated_at?: Date | null; nb_hostnames?: string[]; source_bg?: string | null; source_bu?: string | null };

/** 先依符合全部條件的帳號分頁，再取得同一帳號的 VM 關聯及命中狀態。 */
export async function queryUsers(pool: QueryClient, id: string, filters: Filters, includePrivate = false, includeLoa = true) {
  const { whereFrag, scopeFrag, memberSearch, dir, page, pageSize } = filters;
  const whereSql = whereFrag(id);
  const paged = await querySql<{ total: number; keys: string[] }>(pool, sql`
    WITH matched AS (
      SELECT DISTINCT user_key FROM v_explorer_grant WHERE ${whereSql} AND user_key IS NOT NULL
    ),
    page_keys AS (
      SELECT user_key FROM matched ORDER BY user_key ${sql.raw(dir)} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
    )
    SELECT (SELECT count(*)::int FROM matched) AS total,
           COALESCE((SELECT array_agg(user_key ORDER BY user_key ${sql.raw(dir)}) FROM page_keys), '{}'::text[]) AS keys`);
  const { total, keys } = paged.rows[0];
  const metadata = {
    total, page, page_size: pageSize, page_count: Math.max(1, Math.ceil(total / pageSize)),
    columns, filter_columns: filterColumns, sortable_columns: ['member_name'],
  };
  if (!keys.length) return { rows: [], ...metadata };
  const detailQuery = sql`
    SELECT ${grantColumns}, COALESCE((${whereSql}), false) AS matched
    FROM v_explorer_grant WHERE ${memberSearch ? scopeFrag(id) : whereSql} AND user_key = ANY(${keys}::text[])
    ORDER BY user_key ${sql.raw(dir)}, ps_computer_name, policy_name, group_name, policy_id, rdp_id`;
  const [result, meta] = await Promise.all([
    querySql<Grant & { user_key: string; member_name: string | null; matched: boolean }>(pool, detailQuery),
    pool.query<AccountMetadata>(`SELECT s.account_key AS user_key, COALESCE(e.status, 'Active') AS status${includeLoa ? ', e.loa_start_date::text AS loa_start_date, e.loa_end_date::text AS loa_end_date' : ''}${includePrivate ? ',u.sdp_request_ids,u.sdp_updated_at,u.nb_hostnames,u.source_bg,u.source_bu' : ''}
      FROM users s LEFT JOIN explorer_user e ON e.user_key=s.account_key
      ${includePrivate ? 'LEFT JOIN snapshot_user_sdp u ON u.user_key=s.account_key AND u.snapshot_id=$1' : ''}
      WHERE s.snapshot_id=$1 AND s.account_key=ANY($2::text[])`, [id, keys]),
  ]);
  const accounts = Map.groupBy(result.rows, row => row.user_key);
  const byAccount = new Map(meta.rows.map(({ user_key, ...fields }) => [user_key, fields]));
  const rows = Array.from(accounts, ([user_key, relations]) => ({
    user_key, member_name: relations[0].member_name, relations, ...byAccount.get(user_key),
  }));
  return { rows, ...metadata };
}

/** 候選不受分頁限制，也不套用本欄既有篩選。 */
export async function queryValues(pool: QueryClient, id: string, params: URLSearchParams) {
  const column = parseOrThrow(filterColumnSchema, params.get('column'), '無效的欄位篩選');
  const { whereFrag } = searchFilters(params, column);
  const result = await querySql<{ value: string | number | boolean | null }>(pool, sql`
    SELECT DISTINCT ${filterExpression(column)} AS value FROM v_explorer_grant WHERE ${whereFrag(id)} ORDER BY value NULLS FIRST`);
  return { column, values: result.rows.map(row => row.value) };
}

export async function queryGrants(pool: QueryClient, id: string, filters: Filters) {
  const { whereFrag, order, page, pageSize } = filters;
  const whereSql = whereFrag(id);
  const [result, totals] = await Promise.all([
    querySql<Grant>(pool, sql`${orderedGrants(whereSql, order)} LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`),
    querySql<{ total: number }>(pool, sql`SELECT count(*)::integer AS total FROM v_explorer_grant WHERE ${whereSql}`),
  ]);
  return { rows: result.rows, total: totals.rows[0].total, page, page_size: pageSize };
}

async function listVmRoles(pool: QueryClient, snapshot: string, hostKey: string): Promise<VmRoleAssignment[]> {
  type RoleRow = Omit<VmRoleAssignment, 'updated_at'> & { updated_at: Date | string };
  const { rows } = await pool.query<RoleRow>(
    `SELECT r.user_key,
            COALESCE(u.username, substring(r.user_key from '[^\\\\]+$')) AS username,
            r.role,
            r.updated_at
     FROM vm_role_assignments r
     LEFT JOIN users u ON u.snapshot_id = $1 AND u.account_key = r.user_key
     WHERE r.host_key = $2
     ORDER BY CASE r.role WHEN 'leader' THEN 0 ELSE 1 END, lower(COALESCE(u.username, r.user_key)), r.user_key`,
    [snapshot, hostKey],
  );
  return rows.map(({ updated_at, ...role }) => ({
    ...role,
    updated_at: updated_at instanceof Date ? updated_at.toISOString() : updated_at,
  }));
}

export async function serverDetail(pool: QueryClient, id: string, host: string): Promise<ServerDetailResponse> {
  const vm = (await pool.query<NonNullable<ServerDetailResponse['vm']>>(`SELECT vm_id, hostname, host_key, scan_status, admin_scan_complete, issues FROM vms
    WHERE snapshot_id=$1 AND (host_key=lower($2) OR lower(hostname)=lower($2))`, [id, host])).rows[0];
  if (!vm) return { key: host, vm: null, capacity: null, entries: [], grants: [], members: [], admins: [], roles: [], targets: [] };
  const args = [id, vm.vm_id];
  const selectGrants = columns.join(', ');
  const [entries, grants, members, admins, roles, targets, limits] = await Promise.all([
    pool.query<ServerPrincipalEntry>(`SELECT p.principal_name, p.principal_kind, p.principal_source, p.sid, p.member_count
      FROM rdp_principals p
      WHERE p.snapshot_id=$1 AND p.vm_id=$2 ORDER BY p.principal_name`, args),
    pool.query<GrantRecord>(`SELECT ${selectGrants} FROM v_explorer_grant WHERE snapshot_id=$1 AND vm_id=$2 AND record_source='snapshot' AND user_key IS NOT NULL
      ORDER BY policy_name, principal_name, member_name, user_key`, args),
    pool.query<ServerMemberEntry>(`SELECT principal_name, principal_kind, username, user_key FROM v_vm_user
      WHERE snapshot_id=$1 AND vm_id=$2 ORDER BY principal_name, username, user_key`, args),
    pool.query<VmAdminMember>(`SELECT principal_name, principal_kind, principal_source, username, user_key FROM v_vm_admin
      WHERE snapshot_id=$1 AND vm_id=$2 ORDER BY principal_name, username, user_key`, args),
    listVmRoles(pool, id, vm.host_key),
    pool.query<ServerTargetEntry>(`SELECT p.policy_id, p.policy_name, p.role_name, t.target_server_raw, t.target_match_status FROM policy_targets t JOIN policies p USING (snapshot_id, policy_id)
      WHERE t.snapshot_id=$1 AND t.vm_id=$2 ORDER BY p.policy_name, p.policy_id`, args),
    readLimits(pool),
  ]);
  return {
    key: vm.host_key,
    vm,
    capacity: capacityFor({
      names: targets.rows.map(row => row.policy_name),
      count: new Set(grants.rows.map(row => row.user_key)).size,
      limits,
      scanStatus: vm.scan_status,
    }),
    entries: entries.rows,
    grants: grants.rows,
    members: members.rows,
    admins: admins.rows,
    roles,
    targets: targets.rows,
    member_count: new Set(members.rows.map(row => row.user_key)).size,
    admin_count: new Set(admins.rows.map(row => row.user_key)).size,
    policy_count: new Set(targets.rows.map(row => row.policy_id)).size,
  };
}

function normalizeVmRoleUserKey(input: ServerRoleUpdateInput, domain: string): string {
  const raw = input.user_key.toLowerCase();
  const slash = raw.indexOf('\\');
  const ns = slash < 0 ? domain : raw.slice(0, slash);
  const user = raw.slice(slash + 1);
  if (!ns) throw new InvalidRequest('請輸入完整網域帳號（例如 DOMAIN\\account）');
  // 舊版可能已把別台 VM 的本機帳號綁到這台，仍允許以已儲存的完整鍵移除。
  if (slash >= 0 && input.role === null) return raw;
  if (ns !== 'local:' + input.host_key && !AD_NAME_PATTERN.test(ns)) {
    throw new InvalidRequest('請輸入有效網域或此 VM 的本機帳號');
  }
  try { return accountKey(ns, user); }
  catch { throw new InvalidRequest('無效的使用者帳號'); }
}

/** 新增、切換或移除指定 VM（host_key）的班長／副班長（跨快照保留且同 VM 同人互斥）。 */
export async function updateServerRole(pool: Pool, snapshot: string, parsed: ServerRoleUpdateInput, domain: string) {
  const normalizedKey = normalizeVmRoleUserKey(parsed, domain);
  return withTransaction(pool, async db => {
    const vmRes = await db.query<{ host_key: string }>(
      'SELECT host_key FROM vms WHERE snapshot_id=$1 AND host_key=$2',
      [snapshot, parsed.host_key],
    );
    if (!vmRes.rowCount) throw new InvalidRequest('所選快照找不到此 VM');

    if (parsed.role === null) {
      await db.query(
        'DELETE FROM vm_role_assignments WHERE host_key=$1 AND user_key=$2',
        [parsed.host_key, normalizedKey],
      );
    } else {
      await db.query(
        'INSERT INTO explorer_user (user_key) VALUES ($1) ON CONFLICT DO NOTHING',
        [normalizedKey],
      );
      await db.query(
        `INSERT INTO vm_role_assignments (host_key, user_key, role, updated_at)
         VALUES ($1, $2, $3, clock_timestamp())
         ON CONFLICT (host_key, user_key)
         DO UPDATE SET role = excluded.role, updated_at = clock_timestamp()`,
        [parsed.host_key, normalizedKey, parsed.role],
      );
    }
    const roles = await listVmRoles(db, snapshot, parsed.host_key);
    return { ok: true as const, host_key: parsed.host_key, roles };
  });
}

/** RPC 只保存展開成員，按 VM 與 SID 讀取成員清單。 */
export async function memberNames(pool: QueryClient, id: string, vm: string, sid: string) {
  const parsed = parseOrThrow(memberNamesParamsSchema, { vm, sid }, '無效的成員清單識別資料');
  const { rows } = await pool.query<{ username: string }>(`SELECT username FROM v_vm_user
    WHERE snapshot_id=$1 AND vm_id=$2 AND sid=$3 ORDER BY lower(username),user_key`, [id, parsed.vm, parsed.sid]);
  return { value: rows.map(row => row.username).join(', ') };
}

export async function memberDetail(pool: QueryClient, id: string, name: string): Promise<MemberDetailResponse> {
  const selectGrants = columns.join(', ');
  const [grants, members] = await Promise.all([
    pool.query<GrantRecord>(`SELECT ${selectGrants} FROM v_explorer_grant WHERE snapshot_id=$1 AND record_source='snapshot' AND (lower(member_name)=lower($2) OR user_key=lower($2))
      ORDER BY policy_name, ps_computer_name, principal_name, user_key`, [id, name]),
    pool.query<MemberWindowMembership>(`SELECT vm.hostname, vm.host_key, m.principal_name, m.principal_kind, m.username, m.user_key
      FROM v_vm_user m JOIN vms vm USING (snapshot_id, vm_id)
      WHERE m.snapshot_id=$1 AND (lower(m.username)=lower($2) OR m.user_key=lower($2))
      ORDER BY m.user_key, vm.host_key, m.principal_name`, [id, name]),
  ]);
  const servers = [...new Set(grants.rows.map(r => r.ps_computer_name))];
  return { key: name, rows: grants.rows, server_count: servers.length, servers, windows_memberships: members.rows };
}

/** 依唯讀交易與 PostgreSQL cursor 分批串流匯出列，避免一次緩衝 200,000 列於記憶體。 */
export async function openGrantExport(pool: Pool, id: string, filters: Filters) {
  const { whereFrag, order } = filters;
  const whereSql = whereFrag(id);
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
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const overflow = await querySql(db, sql`SELECT 1 FROM v_explorer_grant WHERE ${whereSql} OFFSET ${exportLimit} LIMIT 1`);
    if (overflow.rowCount) {
      throw new InvalidRequest('最多匯出 200,000 筆，請縮小篩選範圍');
    }
    await querySql(db, sql`DECLARE grant_export NO SCROLL CURSOR FOR ${orderedGrants(whereSql, order)} LIMIT ${exportLimit}`);
    return {
      async nextBatch(): Promise<Grant[]> {
        if (closed) return [];
        const batch = await db.query<Grant>('FETCH 2000 FROM grant_export');
        return batch.rows;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

const SNAPSHOT_SUMMARY_FIELDS = `policies, servers, rdp_principals, authorized_users, members, ad_members, local_members,
  user_policies, access_grants, orphan_targets, policy_targets, group_links, grant_rows,
  policy_distribution, target_distribution, object_distribution, principal_distribution`;

function buildSummaryCte(materialized: boolean) {
  const grantMetrics = materialized
    ? `ag AS (
      SELECT count(*)::int AS grant_rows,
             count(user_key)::int AS access_grants,
             count(DISTINCT user_key)::int AS authorized_users
      FROM snapshot_grants
      WHERE snapshot_id=$1
    )`
    : `auth_users AS (
      SELECT count(DISTINCT up.user_key)::int AS authorized_users
      FROM policy_targets t
      JOIN user_policies up ON (up.snapshot_id, up.policy_id) = (t.snapshot_id, t.policy_id)
      WHERE t.snapshot_id=$1 AND t.vm_id IS NOT NULL
        AND (
          EXISTS (SELECT 1 FROM rdp_principals rp2 WHERE rp2.snapshot_id=$1 AND rp2.vm_id=t.vm_id AND rp2.user_key=up.user_key)
          OR EXISTS (SELECT 1 FROM rdp_group_users g2 WHERE g2.snapshot_id=$1 AND g2.vm_id=t.vm_id AND g2.user_key=up.user_key)
        )
    ),
    ag AS (
      SELECT count(*)::int AS grant_rows,
             count(user_key)::int AS access_grants,
             (SELECT authorized_users FROM auth_users) AS authorized_users
      FROM v_access_grant
      WHERE snapshot_id=$1
    )`;
  return `WITH pt AS (
      SELECT vm_id, target_match_status FROM policy_targets WHERE snapshot_id=$1
    ),
    rp AS (
      SELECT principal_kind, coalesce(principal_source,'未知') AS src FROM rdp_principals WHERE snapshot_id=$1
    ),
    win_users AS (
      SELECT
        count(*)::int AS members,
        count(*) FILTER (WHERE u.account_key NOT LIKE 'local:%')::int AS ad_members,
        count(*) FILTER (WHERE u.account_key LIKE 'local:%')::int AS local_members
      FROM users u
      WHERE u.snapshot_id=$1
        AND (
          EXISTS (SELECT 1 FROM rdp_principals p WHERE p.snapshot_id=$1 AND p.user_key=u.account_key)
          OR EXISTS (SELECT 1 FROM rdp_group_users g WHERE g.snapshot_id=$1 AND g.user_key=u.account_key)
        )
    ),
    ${grantMetrics}`;
}

const COMPUTE_SUMMARY_SELECT = `SELECT
      (SELECT count(*)::int FROM policies WHERE snapshot_id=$1) AS policies,
      (SELECT count(*)::int FROM vms WHERE snapshot_id=$1) AS servers,
      (SELECT count(*)::int FROM rp) AS rdp_principals,
      (SELECT authorized_users FROM ag) AS authorized_users,
      (SELECT members FROM win_users) AS members,
      (SELECT ad_members FROM win_users) AS ad_members,
      (SELECT local_members FROM win_users) AS local_members,
      (SELECT count(*)::int FROM user_policies WHERE snapshot_id=$1) AS user_policies,
      (SELECT access_grants FROM ag) AS access_grants,
      (SELECT count(*) FILTER (WHERE vm_id IS NULL)::int FROM pt) AS orphan_targets,
      (SELECT count(*)::int FROM pt) AS policy_targets,
      (SELECT count(*)::int FROM rdp_group_users WHERE snapshot_id=$1) AS group_links,
      (SELECT grant_rows FROM ag) AS grant_rows,
      (SELECT coalesce(jsonb_object_agg(k,n),'{}'::jsonb) FROM (SELECT policy_match_status k,count(*)::int n FROM v_policy_status WHERE snapshot_id=$1 GROUP BY k) x) AS policy_distribution,
      (SELECT coalesce(jsonb_object_agg(k,n),'{}'::jsonb) FROM (SELECT target_match_status k,count(*)::int n FROM pt GROUP BY k) x) AS target_distribution,
      (SELECT coalesce(jsonb_object_agg(k,n),'{}'::jsonb) FROM (SELECT principal_kind k,count(*)::int n FROM rp GROUP BY k) x) AS object_distribution,
      (SELECT coalesce(jsonb_object_agg(k,n),'{}'::jsonb) FROM (SELECT src k,count(*)::int n FROM rp GROUP BY k) x) AS principal_distribution`;

async function isGrantsMaterialized(db: QueryClient, id: string): Promise<boolean> {
  const res = await db.query<{ grants_materialized: boolean }>(
    'SELECT grants_materialized FROM snapshots WHERE id=$1',
    [id],
  );
  return Boolean(res.rows[0]?.grants_materialized);
}

/** 精確計算並持久化已發布快照的摘要統計（含去重的已授權使用者與 AD／本機 Windows 成員拆解）。 */
export async function refreshSnapshotSummary(db: QueryClient, id: string): Promise<SnapshotSummaryData> {
  const cte = buildSummaryCte(await isGrantsMaterialized(db, id));
  const { rows } = await db.query<SnapshotSummaryData>(
    `${cte},
    computed AS (${COMPUTE_SUMMARY_SELECT})
    INSERT INTO snapshot_summary (
      snapshot_id, ${SNAPSHOT_SUMMARY_FIELDS}, computed_at
    )
    SELECT $1::bigint, ${SNAPSHOT_SUMMARY_FIELDS}, clock_timestamp()
    FROM computed
    ON CONFLICT (snapshot_id) DO UPDATE SET
      policies = excluded.policies,
      servers = excluded.servers,
      rdp_principals = excluded.rdp_principals,
      authorized_users = excluded.authorized_users,
      members = excluded.members,
      ad_members = excluded.ad_members,
      local_members = excluded.local_members,
      user_policies = excluded.user_policies,
      access_grants = excluded.access_grants,
      orphan_targets = excluded.orphan_targets,
      policy_targets = excluded.policy_targets,
      group_links = excluded.group_links,
      grant_rows = excluded.grant_rows,
      policy_distribution = excluded.policy_distribution,
      target_distribution = excluded.target_distribution,
      object_distribution = excluded.object_distribution,
      principal_distribution = excluded.principal_distribution,
      computed_at = excluded.computed_at
    RETURNING ${SNAPSHOT_SUMMARY_FIELDS}`,
    [id],
  );
  return rows[0];
}

type SdpSummaryRow = {
  sdp_pairs: number;
  sdp_requests: number;
  sdp_accounts: number;
  sdp_vms: number;
  sdp_confirmed_at: Date | string | null;
};

export async function summary(pool: QueryClient, id: string, includeSDP = false): Promise<SummaryData> {
  const cached = await pool.query<SnapshotSummaryData>(
    `SELECT ${SNAPSHOT_SUMMARY_FIELDS} FROM snapshot_summary WHERE snapshot_id=$1`,
    [id],
  );
  let snapshot = cached.rows[0];
  if (!snapshot) {
    try {
      snapshot = await refreshSnapshotSummary(pool, id);
    } catch (error) {
      const code = typeof error === 'object' && error && 'code' in error ? error.code : undefined;
      if (code !== '25006' && code !== '42501') throw error;
      const cte = buildSummaryCte(await isGrantsMaterialized(pool, id));
      snapshot = (await pool.query<SnapshotSummaryData>(`${cte} ${COMPUTE_SUMMARY_SELECT}`, [id])).rows[0];
    }
  }
  if (!includeSDP) return snapshot;
  const sdp = (await pool.query<SdpSummaryRow>(`SELECT count(*)::int AS sdp_pairs,count(DISTINCT request_id)::int AS sdp_requests,
    count(DISTINCT user_key)::int AS sdp_accounts,count(DISTINCT host_key)::int AS sdp_vms,
    coalesce((SELECT confirmed_at FROM sdp_import_state WHERE snapshot_id=$1),max(imported_at)) AS sdp_confirmed_at FROM v_sdp_request WHERE snapshot_id=$1`, [id])).rows[0];
  return {
    ...snapshot,
    ...sdp,
    sdp_confirmed_at: sdp.sdp_confirmed_at instanceof Date ? sdp.sdp_confirmed_at.toISOString() : sdp.sdp_confirmed_at,
  };
}

const reports: Record<ReportType, string> = {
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

export async function report<T extends ReportType>(pool: QueryClient, id: string, name: T): Promise<ReportRowByType[T][]> {
  if (!Object.hasOwn(reports, name)) throw new InvalidRequest('未知的報表');
  return (await pool.query<ReportRowByType[T]>(reports[name], [id])).rows;
}
