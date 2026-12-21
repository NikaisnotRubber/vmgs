import type { QueryResult, QueryResultRow } from 'pg';
import { accountKey, array, bool, choice, identifier, normalizedHost, object, pagination, ArgumentError } from './validation.ts';
import type { grantInput, Normalization } from './validation.ts';

type DB = { query<T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<T>> };

const groupName = "substring(r.principal_name from '[^\\\\]+$')";
const objectClass = "CASE r.principal_kind WHEN 'GROUP' THEN 'Group' WHEN 'USER' THEN 'User' END";
const accountPolicy = `EXISTS (SELECT 1 FROM user_policies up WHERE (up.snapshot_id,up.user_key,up.policy_id)=(p.snapshot_id,m.user_key,p.policy_id))`;
const excludeAdmin = "upper(p.policy_name) <> 'DDP-IT-ADMIN' AND upper(p.policy_name) NOT LIKE 'TRA%'";
const policyFrom = `FROM policies p JOIN v_policy_status ps USING (snapshot_id,policy_id)
LEFT JOIN policy_targets t USING (snapshot_id,policy_id)
LEFT JOIN vms v ON (v.snapshot_id,v.vm_id)=(t.snapshot_id,t.vm_id)`;
const rdpJoin = `LEFT JOIN rdp_principals r ON (r.snapshot_id,r.vm_id)=(v.snapshot_id,v.vm_id)
LEFT JOIN v_vm_user m ON (m.snapshot_id,m.vm_id,m.sid)=(r.snapshot_id,r.vm_id,r.sid)`;

async function page<T extends QueryResultRow>(db: DB, sql: string, values: unknown[], order: string, paging: ReturnType<typeof pagination>) {
  // 單條查詢以視窗函數取得總數；僅於超出末頁（offset > 0 且本頁無列）時補查 count(*)，將一般分頁查詢減半。
  const result = await db.query<T & { _total: string }>(
    `SELECT *, count(*) OVER() AS _total FROM (${sql}) result ORDER BY ${order} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, paging.page_size, paging.offset],
  );
  let total: number;
  if (result.rows.length) {
    total = Number(result.rows[0]._total);
  } else if (paging.offset > 0) {
    const count = await db.query<{ total: string }>(`SELECT count(*) AS total FROM (${sql}) result`, values);
    total = Number(count.rows[0].total);
  } else {
    total = 0;
  }
  const rows = result.rows.map(({ _total: _, ...row }) => row);
  return { page: paging.page, page_size: paging.page_size, total, has_more: paging.offset + rows.length < total, rows };
}

export async function grantLookups(db: DB, snapshot: string, input: ReturnType<typeof grantInput>) {
  const results = [];
  for (const lookup of input.lookups) {
    const member = lookup.kind === 'member';
    const needsMembers = lookup.kind === 'member' || lookup.kind === 'supervisor' || lookup.members.length > 0;
    const field = lookup.kind === 'host' ? 'v.host_key' : lookup.kind === 'group' ? `lower(${groupName})` : 'm.user_key';
    const sql = `SELECT DISTINCT p.policy_name, ${groupName} AS group_name, v.hostname AS ps_computer_name,
        upper(v.host_key) AS server_key, ${objectClass} AS object_class
      FROM policies p
      JOIN v_policy_status ps USING (snapshot_id,policy_id)
      JOIN policy_targets t USING (snapshot_id,policy_id)
      JOIN vms v ON (v.snapshot_id,v.vm_id)=(t.snapshot_id,t.vm_id)
      JOIN rdp_principals r ON (r.snapshot_id,r.vm_id)=(v.snapshot_id,v.vm_id)
      ${needsMembers ? 'JOIN v_vm_user m ON (m.snapshot_id,m.vm_id,m.sid)=(r.snapshot_id,r.vm_id,r.sid)' : ''}
      WHERE p.snapshot_id=$1 AND t.target_match_status='matched_exact' AND r.principal_source='ActiveDirectory'
      AND ${excludeAdmin} AND ($2='all' OR ps.policy_match_status=$2 OR ($2='mixed' AND ps.policy_match_status='matched'))
      AND ${field}=$3
      ${lookup.groups.length ? `AND lower(${groupName})=ANY($4::text[])` : ''}
      ${needsMembers && lookup.members.length ? `AND m.user_key=ANY($${lookup.groups.length ? 5 : 4}::text[])` : ''}
      ${member ? `AND ${accountPolicy}` : ''}
      AND nullif(${groupName},'') IS NOT NULL AND nullif(v.hostname,'') IS NOT NULL`;
    const params: unknown[] = [snapshot, input.policy_match_status, lookup.key];
    if (lookup.groups.length) params.push(lookup.groups);
    if (needsMembers && lookup.members.length) params.push(lookup.members);
    const found = await page(db, sql, params,
      'policy_name,group_name,ps_computer_name,server_key,object_class', lookup);
    results.push({ id: lookup.id, kind: lookup.kind, value: lookup.value, status: found.total ? 'found' : 'no_match',
      policy_membership_mode: member ? 'enforced' : 'not_applied', ...found });
  }
  return { record_source: 'snapshot', policy_match_status: input.policy_match_status, results };
}

const relationFields = {
  accounts: 'm.user_key', hosts: 'v.host_key', groups: `lower(${groupName})`, policy_names: 'lower(p.policy_name)',
  object_classes: objectClass, principal_sources: 'r.principal_source', access_policy_types: "'Remote Desktop Access'::text",
  policy_statuses: 'p.policy_status', policy_match_statuses: 'ps.policy_match_status', target_match_statuses: 't.target_match_status',
};
const rawFields = new Set(['object_classes', 'principal_sources', 'access_policy_types', 'policy_statuses']);

function filters(value: unknown, fields: Record<string, string>, normalization: Normalization, snapshot: string) {
  const parsed = value === undefined ? {} : object(value, Object.keys(fields), 'filters');
  const values: unknown[] = [snapshot];
  const conditions = [];
  for (const [name, entry] of Object.entries(parsed)) {
    if (name === 'has_policy') {
      values.push(bool(entry, false, 'filters.has_policy'));
      conditions.push(fields[name] + '=$' + values.length + '::boolean');
      continue;
    }
    const keys = array(entry, 'filters.' + name, (value, field) => {
      if (rawFields.has(name)) {
        if (value === null || value === '') return value;
        if (typeof value !== 'string' || value.length > 256 || value.includes('\0') || !value.trim()) throw new ArgumentError(field);
        return value;
      }
      const key = identifier(value, field);
      if (name === 'accounts') return accountKey(key, normalization.domain, field);
      if (name === 'hosts') return normalizedHost(key, normalization.dnsSuffix, field);
      if (name === 'policy_match_statuses') return choice(key, ['matched', 'mixed', 'orphan', 'empty'], field);
      if (name === 'target_match_statuses') return choice(key, ['matched_exact', 'matched_normalized', 'orphan'], field);
      if (name === 'request_ids' && !/^\d+$/.test(key)) throw new ArgumentError(field);
      return name === 'request_ids' ? key : key.toLowerCase();
    });
    const nonNull = keys.filter((entry): entry is string => entry !== null);
    const hasNull = keys.some(entry => entry === null);
    if (nonNull.length && hasNull) {
      values.push(nonNull);
      conditions.push(`(${fields[name]} = ANY($${values.length}::text[]) OR ${fields[name]} IS NULL)`);
    } else if (nonNull.length) {
      values.push(nonNull);
      conditions.push(`${fields[name]} = ANY($${values.length}::text[])`);
    } else {
      conditions.push(`${fields[name]} IS NULL`);
    }
  }
  return { parsed, values, where: conditions.length ? ' AND ' + conditions.join(' AND ') : '' };
}

async function pageEnriched<T extends QueryResultRow>(
  db: DB,
  baseSql: string,
  outerSelect: string,
  values: unknown[],
  order: string,
  paging: ReturnType<typeof pagination>,
) {
  const result = await db.query<T & { _total: string }>(
    `WITH paged AS (
       SELECT *, count(*) OVER() AS _total FROM (${baseSql}) base
       ORDER BY ${order} LIMIT $${values.length + 1} OFFSET $${values.length + 2}
     )
     SELECT ${outerSelect}, _total FROM paged ORDER BY ${order}`,
    [...values, paging.page_size, paging.offset],
  );
  let total: number;
  if (result.rows.length) {
    total = Number(result.rows[0]._total);
  } else if (paging.offset > 0) {
    const count = await db.query<{ total: string }>(`SELECT count(*) AS total FROM (${baseSql}) base`, values);
    total = Number(count.rows[0].total);
  } else {
    total = 0;
  }
  const rows = result.rows.map(({ _total: _, ...row }) => row);
  return { page: paging.page, page_size: paging.page_size, total, has_more: paging.offset + rows.length < total, rows };
}

const pagedTargetCount = '(SELECT count(*)::int FROM policy_targets tc WHERE (tc.snapshot_id,tc.policy_id)=($1,paged.policy_id))';
const pagedMemberCount = `CASE WHEN paged.rdp_id IS NULL THEN NULL WHEN paged.object_class='User' THEN 1 ELSE (SELECT count(*)::int FROM rdp_group_users mc WHERE (mc.snapshot_id,mc.vm_id,mc.group_sid)=($1,paged.vm_id,paged.rdp_id)) END`;
const pagedAccountPolicy = 'EXISTS (SELECT 1 FROM user_policies up WHERE (up.snapshot_id,up.user_key,up.policy_id)=($1,paged.member_key,paged.policy_id))';
const hasPolicy = 'EXISTS (SELECT 1 FROM policy_targets tp WHERE (tp.snapshot_id,tp.vm_id)=(v.snapshot_id,v.vm_id))';
const pagedPolicyCount = '(SELECT count(DISTINCT tp.policy_id)::int FROM policy_targets tp WHERE (tp.snapshot_id,tp.vm_id)=($1,paged.vm_id))';

export async function relations(db: DB, snapshot: string, input: unknown, normalization: Normalization) {
  const body = object(input, ['snapshot_revision','filters','page','page_size','include_raw','include_admin_roles','account_scope'], 'body');
  const scope = choice(body.account_scope === undefined ? 'scan_membership' : body.account_scope, ['scan_membership','policy_membership'], 'account_scope');
  const f = filters(body.filters, relationFields, normalization, snapshot);
  if (scope === 'policy_membership' && !f.parsed.accounts) throw new ArgumentError('filters.accounts');
  const admin = bool(body.include_admin_roles, true, 'include_admin_roles');
  const raw = bool(body.include_raw, false, 'include_raw');
  const baseSql = `SELECT 'snapshot' AS record_source,p.policy_id,t.id AS target_id,v.vm_id,r.sid AS rdp_id,
    p.policy_name,p.role_name AS from_role,'Remote Desktop Access' AS access_policy_type,p.policy_status,ps.policy_match_status,t.target_match_status,
    t.target_server_raw,upper(t.target_server_key) AS target_server_key,v.hostname AS ps_computer_name,upper(v.host_key) AS server_key,v.scan_status,
    ${groupName} AS group_name,upper(${groupName}) AS group_key,r.principal_name,${objectClass} AS object_class,r.principal_source,
    m.username AS member_name,m.user_key AS member_key
    ${policyFrom} ${rdpJoin} WHERE p.snapshot_id=$1 ${f.where}
    ${admin ? '' : ' AND ' + excludeAdmin} ${scope === 'policy_membership' ? ' AND ' + accountPolicy : ''}`;
  const outerSelect = `paged.record_source,paged.policy_id,paged.target_id,paged.vm_id,paged.rdp_id,
    paged.policy_name,paged.from_role,paged.access_policy_type,paged.policy_status,paged.policy_match_status,paged.target_match_status,
    paged.target_server_raw,paged.target_server_key,paged.ps_computer_name,paged.server_key,paged.scan_status,
    paged.group_name,paged.group_key,paged.principal_name,paged.object_class,paged.principal_source,
    paged.member_name,paged.member_key,CASE WHEN paged.member_key IS NULL THEN NULL ELSE ${pagedAccountPolicy} END AS has_account_policy,
    ${pagedMemberCount} AS member_count,${pagedTargetCount} AS target_count,NULL::int AS policy_row_no,NULL::int AS target_seq
    ${raw ? ',NULL::text AS name_list_raw,NULL::text AS to_raw' : ''}`;
  return { record_source: 'snapshot', policy_membership_mode: scope === 'policy_membership' ? 'enforced' : 'not_applied',
    ...await pageEnriched(db, baseSql, outerSelect, f.values, 'policy_id,target_id NULLS FIRST,vm_id NULLS FIRST,rdp_id NULLS FIRST,member_key NULLS FIRST', pagination(body)) };
}

export async function memberships(db: DB, snapshot: string, input: unknown, normalization: Normalization) {
  const body = object(input, ['snapshot_revision','filters','page','page_size','include_raw'], 'body');
  const fields = { accounts: relationFields.accounts, hosts: relationFields.hosts, groups: relationFields.groups,
    object_classes: objectClass, principal_sources: 'r.principal_source', has_policy: hasPolicy };
  const f = filters(body.filters, fields, normalization, snapshot);
  const raw = bool(body.include_raw, false, 'include_raw');
  const baseSql = `SELECT 'snapshot' AS record_source,v.vm_id,r.sid AS rdp_id,
    v.hostname AS ps_computer_name,upper(v.host_key) AS server_key,v.scan_status,r.principal_name,
    ${groupName} AS group_name,upper(${groupName}) AS group_key,${objectClass} AS object_class,r.principal_source,
    m.username AS member_name,m.user_key AS member_key
    FROM vms v JOIN rdp_principals r USING(snapshot_id,vm_id)
    LEFT JOIN v_vm_user m ON (m.snapshot_id,m.vm_id,m.sid)=(r.snapshot_id,r.vm_id,r.sid)
    WHERE v.snapshot_id=$1 ${f.where}`;
  const outerSelect = `paged.record_source,paged.vm_id,paged.rdp_id,NULL::int AS rdp_row_no,
    paged.ps_computer_name,paged.server_key,paged.scan_status,paged.principal_name,
    paged.group_name,paged.group_key,paged.object_class,paged.principal_source,
    paged.member_name,paged.member_key,${pagedMemberCount} AS member_count,${pagedPolicyCount} AS policy_count
    ${raw ? ',NULL::text AS name_list_raw' : ''}`;
  const result = await pageEnriched(db, baseSql, outerSelect, f.values, 'server_key,rdp_id,member_key NULLS FIRST,vm_id', pagination(body));
  const hosts = f.parsed.hosts;
  const host_results = hosts ? (await db.query(`SELECT upper(h.key) AS server_key,v.vm_id,v.scan_status
    FROM unnest($2::text[]) WITH ORDINALITY AS h(key,ord) LEFT JOIN vms v ON v.snapshot_id=$1 AND v.host_key=h.key ORDER BY h.ord`,
    [snapshot, array(hosts, 'filters.hosts', (value, field) => normalizedHost(identifier(value,field),normalization.dnsSuffix,field))])).rows : undefined;
  return { record_source: 'snapshot', ...result, ...(host_results ? { host_results } : {}) };
}

export async function policyTargets(db: DB, snapshot: string, input: unknown, normalization: Normalization) {
  const body = object(input, ['snapshot_revision','filters','page','page_size','include_raw','include_admin_roles'], 'body');
  const fields = { policy_names: relationFields.policy_names, hosts: 't.target_server_key', access_policy_types: relationFields.access_policy_types,
    policy_statuses: relationFields.policy_statuses, policy_match_statuses: relationFields.policy_match_statuses, target_match_statuses: relationFields.target_match_statuses };
  const f = filters(body.filters, fields, normalization, snapshot);
  const raw = bool(body.include_raw, false, 'include_raw');
  const admin = bool(body.include_admin_roles, true, 'include_admin_roles');
  const baseSql = `SELECT 'snapshot' AS record_source,p.policy_id,t.id AS target_id,
    t.target_server_raw,upper(t.target_server_key) AS target_server_key,v.vm_id,p.policy_name,p.role_name AS from_role,p.policy_status,
    'Remote Desktop Access' AS access_policy_type,ps.policy_match_status,t.target_match_status,
    upper(v.host_key) AS server_key,v.scan_status
    ${policyFrom} WHERE p.snapshot_id=$1 ${f.where} ${admin ? '' : ' AND ' + excludeAdmin}`;
  const outerSelect = `paged.record_source,paged.policy_id,paged.target_id,NULL::int AS policy_row_no,NULL::int AS target_seq,
    paged.target_server_raw,paged.target_server_key,paged.vm_id,paged.policy_name,paged.from_role,paged.policy_status,
    paged.access_policy_type,paged.policy_match_status,paged.target_match_status,${pagedTargetCount} AS target_count,
    CASE WHEN paged.target_id IS NULL THEN NULL ELSE (SELECT count(*)::int FROM rdp_principals rp WHERE (rp.snapshot_id,rp.vm_id)=($1,paged.vm_id)) END AS matched_rdp_count,
    paged.server_key,paged.scan_status ${raw ? ',NULL::text AS from_raw,NULL::text AS to_raw' : ''}`;
  return { record_source: 'snapshot', ...await pageEnriched(db, baseSql, outerSelect, f.values, 'policy_id,target_id NULLS FIRST', pagination(body)) };
}

export async function snapshotUsers(db: DB, snapshot: string, input: unknown, normalization: Normalization) {
  const body = object(input, ['snapshot_revision','accounts'], 'body');
  const accounts = [...new Set(array(body.accounts,'accounts',(value,field) => accountKey(identifier(value,field), normalization.domain,field),100))];
  const { rows } = await db.query(`SELECT a.key AS user_key,u.account_key IS NOT NULL AS found,u.username,
    array_to_string(s.sdp_request_ids,', ') AS sdp_request_ids,s.sdp_updated_at,array_to_string(s.nb_hostnames,' / ') AS nb_hostnames,
    s.source_bg AS sdp_bg,s.source_bu AS sdp_bu,e.status AS management_status,
    e.loa_start_date::text AS loa_start_date,e.loa_end_date::text AS loa_end_date
    FROM unnest($2::text[]) WITH ORDINALITY a(key,ord)
    LEFT JOIN users u ON u.snapshot_id=$1 AND u.account_key=a.key
    LEFT JOIN snapshot_user_sdp s ON (s.snapshot_id,s.user_key)=(u.snapshot_id,u.account_key)
    LEFT JOIN explorer_user e ON e.user_key=u.account_key ORDER BY a.ord`, [snapshot,accounts]);
  return { record_source: 'snapshot', rows };
}

export async function sdpRequests(db: DB, snapshot: string, input: unknown, normalization: Normalization) {
  const body = object(input, ['snapshot_revision','filters'], 'body');
  const fields = { request_ids: 'request_id', accounts: 'user_key', hosts: 'host_key', groups: 'lower(group_name)', policy_names: 'lower(policy_name)', bgs: 'lower(bg)' };
  const f = filters(body.filters, fields, normalization, snapshot);
  if (!Object.keys(f.parsed).length) throw new ArgumentError('filters');
  const { rows } = await db.query(`SELECT 'sdp_request' AS record_source,'pending_activation' AS request_state,request_id,
    account AS ad_account,user_key AS account_key,bg,bu,array_to_string(nb_hostnames,' / ') AS nb_hostname,policy_name,group_name,
    upper(group_name) AS group_key,hostname AS vm_hostname,upper(host_key) AS server_key,imported_at,updated_at
    FROM v_sdp_request WHERE snapshot_id=$1 ${f.where}
    ORDER BY request_id,user_key,policy_name,host_key,lower(group_name),bg,bu,match_id LIMIT 2001`,f.values);
  return { total: rows.length, rows };
}
