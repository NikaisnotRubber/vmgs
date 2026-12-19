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

async function page(db: DB, sql: string, values: unknown[], order: string, paging: ReturnType<typeof pagination>) {
  // 總數與頁面使用同一唯讀交易，超出末頁仍可取得完整總數。
  const count = await db.query<{ total: string }>(`SELECT count(*) AS total FROM (${sql}) result`, values);
  const total = Number(count.rows[0].total);
  const rows = await db.query(`SELECT * FROM (${sql}) result ORDER BY ${order} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, paging.page_size, paging.offset]);
  return { page: paging.page, page_size: paging.page_size, total, has_more: paging.offset + rows.rows.length < total, rows: rows.rows };
}

export async function grantLookups(db: DB, snapshot: string, input: ReturnType<typeof grantInput>) {
  const results = [];
  for (const lookup of input.lookups) {
    const member = lookup.kind === 'member';
    const field = lookup.kind === 'host' ? 'v.host_key' : lookup.kind === 'group' ? `lower(${groupName})` : 'm.user_key';
    const sql = `SELECT DISTINCT p.policy_name, ${groupName} AS group_name, v.hostname AS ps_computer_name,
        upper(v.host_key) AS server_key, ${objectClass} AS object_class
      ${policyFrom} ${rdpJoin}
      WHERE p.snapshot_id=$1 AND t.target_match_status='matched_exact' AND r.principal_source='ActiveDirectory'
      AND ${excludeAdmin} AND ($2='all' OR ps.policy_match_status=$2 OR ($2='mixed' AND ps.policy_match_status='matched'))
      AND ${field}=$3
      AND (cardinality($4::text[])=0 OR lower(${groupName})=ANY($4))
      AND (cardinality($5::text[])=0 OR m.user_key=ANY($5))
      AND (NOT $6::boolean OR ${accountPolicy})
      AND nullif(${groupName},'') IS NOT NULL AND nullif(v.hostname,'') IS NOT NULL`;
    const found = await page(db, sql, [snapshot, input.policy_match_status, lookup.key, lookup.groups, lookup.members, member],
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
    values.push(keys);
    const param = '$' + values.length;
    conditions.push(`EXISTS (SELECT 1 FROM unnest(${param}::text[]) AS f(value) WHERE ${fields[name]} IS NOT DISTINCT FROM f.value)`);
  }
  return { parsed, values, where: conditions.length ? ' AND ' + conditions.join(' AND ') : '' };
}

const targetCount = '(SELECT count(*)::int FROM policy_targets tc WHERE (tc.snapshot_id,tc.policy_id)=(p.snapshot_id,p.policy_id))';
const memberCount = '(SELECT count(*)::int FROM v_vm_user mc WHERE (mc.snapshot_id,mc.vm_id,mc.sid)=(r.snapshot_id,r.vm_id,r.sid))';
const hasPolicy = 'EXISTS (SELECT 1 FROM policy_targets tp WHERE (tp.snapshot_id,tp.vm_id)=(v.snapshot_id,v.vm_id))';
const policyCount = '(SELECT count(DISTINCT tp.policy_id)::int FROM policy_targets tp WHERE (tp.snapshot_id,tp.vm_id)=(v.snapshot_id,v.vm_id))';

export async function relations(db: DB, snapshot: string, input: unknown, normalization: Normalization) {
  const body = object(input, ['snapshot_revision','filters','page','page_size','include_raw','include_admin_roles','account_scope'], 'body');
  const scope = choice(body.account_scope === undefined ? 'scan_membership' : body.account_scope, ['scan_membership','policy_membership'], 'account_scope');
  const f = filters(body.filters, relationFields, normalization, snapshot);
  if (scope === 'policy_membership' && !f.parsed.accounts) throw new ArgumentError('filters.accounts');
  const admin = bool(body.include_admin_roles, true, 'include_admin_roles');
  const raw = bool(body.include_raw, false, 'include_raw');
  const sql = `SELECT 'snapshot' AS record_source,p.policy_id,t.id AS target_id,v.vm_id,r.sid AS rdp_id,
    p.policy_name,p.role_name AS from_role,'Remote Desktop Access' AS access_policy_type,p.policy_status,ps.policy_match_status,t.target_match_status,
    t.target_server_raw,upper(t.target_server_key) AS target_server_key,v.hostname AS ps_computer_name,upper(v.host_key) AS server_key,v.scan_status,
    ${groupName} AS group_name,upper(${groupName}) AS group_key,r.principal_name,${objectClass} AS object_class,r.principal_source,
    m.username AS member_name,m.user_key AS member_key,CASE WHEN m.user_key IS NULL THEN NULL ELSE ${accountPolicy} END AS has_account_policy,
    CASE WHEN r.sid IS NULL THEN NULL ELSE ${memberCount} END AS member_count,${targetCount} AS target_count,NULL::int AS policy_row_no,NULL::int AS target_seq
    ${raw ? ',NULL::text AS name_list_raw,NULL::text AS to_raw' : ''}
    ${policyFrom} ${rdpJoin} WHERE p.snapshot_id=$1 ${f.where}
    ${admin ? '' : ' AND ' + excludeAdmin} ${scope === 'policy_membership' ? ' AND ' + accountPolicy : ''}`;
  return { record_source: 'snapshot', policy_membership_mode: scope === 'policy_membership' ? 'enforced' : 'not_applied',
    ...await page(db, sql, f.values, 'policy_id,target_id NULLS FIRST,vm_id NULLS FIRST,rdp_id NULLS FIRST,member_key NULLS FIRST', pagination(body)) };
}

export async function memberships(db: DB, snapshot: string, input: unknown, normalization: Normalization) {
  const body = object(input, ['snapshot_revision','filters','page','page_size','include_raw'], 'body');
  const fields = { accounts: relationFields.accounts, hosts: relationFields.hosts, groups: relationFields.groups,
    object_classes: objectClass, principal_sources: 'r.principal_source', has_policy: hasPolicy };
  const f = filters(body.filters, fields, normalization, snapshot);
  const raw = bool(body.include_raw, false, 'include_raw');
  const sql = `SELECT 'snapshot' AS record_source,v.vm_id,r.sid AS rdp_id,NULL::int AS rdp_row_no,
    v.hostname AS ps_computer_name,upper(v.host_key) AS server_key,v.scan_status,r.principal_name,
    ${groupName} AS group_name,upper(${groupName}) AS group_key,${objectClass} AS object_class,r.principal_source,
    m.username AS member_name,m.user_key AS member_key,${memberCount} AS member_count,${policyCount} AS policy_count
    ${raw ? ',NULL::text AS name_list_raw' : ''}
    FROM vms v JOIN rdp_principals r USING(snapshot_id,vm_id)
    LEFT JOIN v_vm_user m ON (m.snapshot_id,m.vm_id,m.sid)=(r.snapshot_id,r.vm_id,r.sid)
    WHERE v.snapshot_id=$1 ${f.where}`;
  const result = await page(db, sql, f.values, 'server_key,rdp_id,member_key NULLS FIRST,vm_id', pagination(body));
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
  const sql = `SELECT 'snapshot' AS record_source,p.policy_id,t.id AS target_id,NULL::int AS policy_row_no,NULL::int AS target_seq,
    t.target_server_raw,upper(t.target_server_key) AS target_server_key,v.vm_id,p.policy_name,p.role_name AS from_role,p.policy_status,
    'Remote Desktop Access' AS access_policy_type,ps.policy_match_status,t.target_match_status,${targetCount} AS target_count,
    CASE WHEN t.id IS NULL THEN NULL ELSE (SELECT count(*)::int FROM rdp_principals rp WHERE (rp.snapshot_id,rp.vm_id)=(v.snapshot_id,v.vm_id)) END AS matched_rdp_count,
    upper(v.host_key) AS server_key,v.scan_status ${raw ? ',NULL::text AS from_raw,NULL::text AS to_raw' : ''}
    ${policyFrom} WHERE p.snapshot_id=$1 ${f.where} ${admin ? '' : ' AND ' + excludeAdmin}`;
  return { record_source: 'snapshot', ...await page(db, sql, f.values, 'policy_id,target_id NULLS FIRST', pagination(body)) };
}

export async function snapshotUsers(db: DB, snapshot: string, input: unknown, normalization: Normalization) {
  const body = object(input, ['snapshot_revision','accounts'], 'body');
  const accounts = [...new Set(array(body.accounts,'accounts',(value,field) => accountKey(identifier(value,field), normalization.domain,field),100))];
  const { rows } = await db.query(`SELECT a.key AS user_key,u.account_key IS NOT NULL AS found,u.username,
    array_to_string(s.sdp_request_ids,', ') AS sdp_request_ids,s.sdp_updated_at,array_to_string(s.nb_hostnames,' / ') AS nb_hostnames,
    s.source_bg AS sdp_bg,s.source_bu AS sdp_bu,e.status AS management_status,e.reinstated_time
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
