import type { QueryResultRow } from 'pg';
import type { QueryClient } from '../db.ts';
import { excludeAdminPolicySql } from '../schemas.ts';
import { compileSql, sql } from '../sql.ts';
import type { SqlFragment } from '../sql.ts';
import type {
  MembershipsBody,
  PolicyTargetsBody,
  RelationsBody,
  SdpRequestsBody,
  SnapshotUsersBody,
} from './schemas.ts';
import { accountKey, normalizedHost } from './validation.ts';
import type { grantInput, Normalization } from './validation.ts';

type Paging = { page: number; page_size: number; offset: number };

const groupName = "substring(r.principal_name from '[^\\\\]+$')";
const objectClass = "CASE r.principal_kind WHEN 'GROUP' THEN 'Group' WHEN 'USER' THEN 'User' END";
const accountPolicy = `EXISTS (SELECT 1 FROM user_policies up WHERE (up.snapshot_id,up.user_key,up.policy_id)=(p.snapshot_id,m.user_key,p.policy_id))`;
const excludeAdmin = excludeAdminPolicySql('p');
const policyFrom = `FROM policies p JOIN v_policy_status ps USING (snapshot_id,policy_id)
LEFT JOIN policy_targets t USING (snapshot_id,policy_id)
LEFT JOIN vms v ON (v.snapshot_id,v.vm_id)=(t.snapshot_id,t.vm_id)`;
const rdpJoin = `LEFT JOIN rdp_principals r ON (r.snapshot_id,r.vm_id)=(v.snapshot_id,v.vm_id)
LEFT JOIN v_vm_user m ON (m.snapshot_id,m.vm_id,m.sid)=(r.snapshot_id,r.vm_id,r.sid)`;

function toPaging(body: { page: number; page_size: number }): Paging {
  return { page: body.page, page_size: body.page_size, offset: (body.page - 1) * body.page_size };
}

async function page<T extends QueryResultRow>(
  db: QueryClient,
  base: SqlFragment,
  order: string,
  paging: Paging,
  outerSelect?: SqlFragment,
) {
  // 單條查詢以視窗函數取得總數；僅於超出末頁（offset > 0 且本頁無列）時補查 count(*)，將一般分頁查詢減半。
  const pagedFragment = outerSelect
    ? sql`WITH paged AS (
        SELECT *, count(*) OVER() AS _total FROM (${base}) base
        ORDER BY ${sql.raw(order)} LIMIT ${paging.page_size} OFFSET ${paging.offset}
      )
      SELECT ${outerSelect}, _total FROM paged ORDER BY ${sql.raw(order)}`
    : sql`SELECT *, count(*) OVER() AS _total FROM (${base}) result ORDER BY ${sql.raw(order)} LIMIT ${paging.page_size} OFFSET ${paging.offset}`;
  const pagedQuery = compileSql(pagedFragment);
  const result = await db.query<T & { _total: string }>(pagedQuery.text, pagedQuery.values);
  let total: number;
  if (result.rows.length) {
    total = Number(result.rows[0]._total);
  } else if (paging.offset > 0) {
    const countQuery = compileSql(sql`SELECT count(*) AS total FROM (${base}) result`);
    const count = await db.query<{ total: string }>(countQuery.text, countQuery.values);
    total = Number(count.rows[0].total);
  } else {
    total = 0;
  }
  const rows = result.rows.map(({ _total: _, ...row }) => row);
  return { page: paging.page, page_size: paging.page_size, total, has_more: paging.offset + rows.length < total, rows };
}

export async function grantLookups(db: QueryClient, snapshot: string, input: ReturnType<typeof grantInput>) {
  const results = [];
  for (const lookup of input.lookups) {
    const member = lookup.kind === 'member';
    const needsMembers = lookup.kind === 'member' || lookup.kind === 'supervisor' || lookup.members.length > 0;
    const field = lookup.kind === 'host' ? 'v.host_key' : lookup.kind === 'group' ? `lower(${groupName})` : 'm.user_key';
    const matchStatus = sql.param(input.policy_match_status);
    const base = sql`SELECT DISTINCT p.policy_name, ${sql.raw(groupName)} AS group_name, v.hostname AS ps_computer_name,
        upper(v.host_key) AS server_key, ${sql.raw(objectClass)} AS object_class
      FROM policies p
      JOIN v_policy_status ps USING (snapshot_id,policy_id)
      JOIN policy_targets t USING (snapshot_id,policy_id)
      JOIN vms v ON (v.snapshot_id,v.vm_id)=(t.snapshot_id,t.vm_id)
      JOIN rdp_principals r ON (r.snapshot_id,r.vm_id)=(v.snapshot_id,v.vm_id)
      ${sql.raw(needsMembers ? 'JOIN v_vm_user m ON (m.snapshot_id,m.vm_id,m.sid)=(r.snapshot_id,r.vm_id,r.sid)' : '')}
      WHERE p.snapshot_id=${snapshot} AND t.target_match_status='matched_exact' AND r.principal_source='ActiveDirectory'
      AND ${sql.raw(excludeAdmin)} AND (${matchStatus}='all' OR ps.policy_match_status=${matchStatus} OR (${matchStatus}='mixed' AND ps.policy_match_status='matched'))
      AND ${sql.raw(field)}=${lookup.key}
      ${lookup.groups.length ? sql`AND lower(${sql.raw(groupName)})=ANY(${lookup.groups}::text[])` : sql.empty}
      ${needsMembers && lookup.members.length ? sql`AND m.user_key=ANY(${lookup.members}::text[])` : sql.empty}
      ${sql.raw(member ? `AND ${accountPolicy}` : '')}
      AND nullif(${sql.raw(groupName)},'') IS NOT NULL AND nullif(v.hostname,'') IS NOT NULL`;
    const found = await page(db, base, 'policy_name,group_name,ps_computer_name,server_key,object_class', lookup);
    results.push({ id: lookup.id, kind: lookup.kind, value: lookup.value, status: found.total ? 'found' : 'no_match',
      policy_membership_mode: member ? 'enforced' : 'not_applied', ...found });
  }
  return { record_source: 'snapshot', policy_match_status: input.policy_match_status, results };
}

const relationFields = {
  accounts: 'm.user_key', hosts: 'v.host_key', groups: `lower(${groupName})`, policy_names: 'lower(p.policy_name)',
  object_classes: objectClass, principal_sources: 'r.principal_source', access_policy_types: "'Remote Desktop Access'::text",
  policy_statuses: 'p.policy_status', policy_match_statuses: 'ps.policy_match_status', target_match_statuses: 't.target_match_status',
} as const;

type FilterEntryValue = readonly (string | null)[] | boolean | undefined;

function buildFilterClause(
  parsed: Record<string, FilterEntryValue>,
  fields: Record<string, string>,
  normalization: Normalization,
): { where: SqlFragment; normalizedHosts?: string[] } {
  const conditions: SqlFragment[] = [];
  let normalizedHosts: string[] | undefined;

  for (const [name, entry] of Object.entries(parsed)) {
    if (entry === undefined) continue;
    const expr = fields[name];
    if (!expr) continue;
    if (typeof entry === 'boolean') {
      conditions.push(sql`${sql.raw(expr)}=${entry}::boolean`);
      continue;
    }

    const keys = entry.map((value, idx) => {
      if (value === null) return null;
      const field = `filters.${name}[${idx}]`;
      if (name === 'accounts') return accountKey(value, normalization.domain, field);
      if (name === 'hosts') return normalizedHost(value, normalization.dnsSuffix, field);
      if (name === 'groups' || name === 'policy_names' || name === 'bgs') return value.toLowerCase();
      return value;
    });

    if (name === 'hosts') {
      normalizedHosts = keys.filter((item): item is string => item !== null);
    }

    const nonNull = keys.filter((item): item is string => item !== null);
    const hasNull = keys.some(item => item === null);
    if (nonNull.length && hasNull) {
      conditions.push(sql`(${sql.raw(expr)} = ANY(${nonNull}::text[]) OR ${sql.raw(expr)} IS NULL)`);
    } else if (nonNull.length) {
      conditions.push(sql`${sql.raw(expr)} = ANY(${nonNull}::text[])`);
    } else {
      conditions.push(sql`${sql.raw(expr)} IS NULL`);
    }
  }

  return {
    where: conditions.length ? sql` AND ${sql.join(conditions, ' AND ')}` : sql.empty,
    normalizedHosts,
  };
}

const pagedTargetCount = (snapshot: ReturnType<typeof sql.param>) =>
  sql`(SELECT count(*)::int FROM policy_targets tc WHERE (tc.snapshot_id,tc.policy_id)=(${snapshot},paged.policy_id))`;
const pagedMemberCount = (snapshot: ReturnType<typeof sql.param>) =>
  sql`CASE WHEN paged.rdp_id IS NULL THEN NULL WHEN paged.object_class='User' THEN 1 ELSE (SELECT count(*)::int FROM rdp_group_users mc WHERE (mc.snapshot_id,mc.vm_id,mc.group_sid)=(${snapshot},paged.vm_id,paged.rdp_id)) END`;
const pagedAccountPolicy = (snapshot: ReturnType<typeof sql.param>) =>
  sql`EXISTS (SELECT 1 FROM user_policies up WHERE (up.snapshot_id,up.user_key,up.policy_id)=(${snapshot},paged.member_key,paged.policy_id))`;
const hasPolicy = 'EXISTS (SELECT 1 FROM policy_targets tp WHERE (tp.snapshot_id,tp.vm_id)=(v.snapshot_id,v.vm_id))';
const pagedPolicyCount = (snapshot: ReturnType<typeof sql.param>) =>
  sql`(SELECT count(DISTINCT tp.policy_id)::int FROM policy_targets tp WHERE (tp.snapshot_id,tp.vm_id)=(${snapshot},paged.vm_id))`;

export async function relations(db: QueryClient, snapshot: string, body: RelationsBody, normalization: Normalization) {
  const { where } = buildFilterClause(body.filters, relationFields, normalization);
  const snap = sql.param(snapshot);
  const scope = body.account_scope;
  const admin = body.include_admin_roles;
  const raw = body.include_raw;
  const base = sql`SELECT 'snapshot' AS record_source,p.policy_id,t.id AS target_id,v.vm_id,r.sid AS rdp_id,
    p.policy_name,p.role_name AS from_role,'Remote Desktop Access' AS access_policy_type,p.policy_status,ps.policy_match_status,t.target_match_status,
    t.target_server_raw,upper(t.target_server_key) AS target_server_key,v.hostname AS ps_computer_name,upper(v.host_key) AS server_key,v.scan_status,
    ${sql.raw(groupName)} AS group_name,upper(${sql.raw(groupName)}) AS group_key,r.principal_name,${sql.raw(objectClass)} AS object_class,r.principal_source,
    m.username AS member_name,m.user_key AS member_key
    ${sql.raw(policyFrom)} ${sql.raw(rdpJoin)} WHERE p.snapshot_id=${snap}${where}
    ${sql.raw(admin ? '' : ' AND ' + excludeAdmin)} ${sql.raw(scope === 'policy_membership' ? ' AND ' + accountPolicy : '')}`;
  const outerSelect = sql`paged.record_source,paged.policy_id,paged.target_id,paged.vm_id,paged.rdp_id,
    paged.policy_name,paged.from_role,paged.access_policy_type,paged.policy_status,paged.policy_match_status,paged.target_match_status,
    paged.target_server_raw,paged.target_server_key,paged.ps_computer_name,paged.server_key,paged.scan_status,
    paged.group_name,paged.group_key,paged.principal_name,paged.object_class,paged.principal_source,
    paged.member_name,paged.member_key,CASE WHEN paged.member_key IS NULL THEN NULL ELSE ${pagedAccountPolicy(snap)} END AS has_account_policy,
    ${pagedMemberCount(snap)} AS member_count,${pagedTargetCount(snap)} AS target_count,NULL::int AS policy_row_no,NULL::int AS target_seq
    ${sql.raw(raw ? ',NULL::text AS name_list_raw,NULL::text AS to_raw' : '')}`;
  return {
    record_source: 'snapshot',
    policy_membership_mode: scope === 'policy_membership' ? 'enforced' : 'not_applied',
    ...await page(db, base, 'policy_id,target_id NULLS FIRST,vm_id NULLS FIRST,rdp_id NULLS FIRST,member_key NULLS FIRST', toPaging(body), outerSelect),
  };
}

export async function memberships(db: QueryClient, snapshot: string, body: MembershipsBody, normalization: Normalization) {
  const fields = {
    accounts: relationFields.accounts, hosts: relationFields.hosts, groups: relationFields.groups,
    object_classes: objectClass, principal_sources: 'r.principal_source', has_policy: hasPolicy,
  };
  const { where, normalizedHosts } = buildFilterClause(body.filters, fields, normalization);
  const snap = sql.param(snapshot);
  const raw = body.include_raw;
  const base = sql`SELECT 'snapshot' AS record_source,v.vm_id,r.sid AS rdp_id,
    v.hostname AS ps_computer_name,upper(v.host_key) AS server_key,v.scan_status,r.principal_name,
    ${sql.raw(groupName)} AS group_name,upper(${sql.raw(groupName)}) AS group_key,${sql.raw(objectClass)} AS object_class,r.principal_source,
    m.username AS member_name,m.user_key AS member_key
    FROM vms v JOIN rdp_principals r USING(snapshot_id,vm_id)
    LEFT JOIN v_vm_user m ON (m.snapshot_id,m.vm_id,m.sid)=(r.snapshot_id,r.vm_id,r.sid)
    WHERE v.snapshot_id=${snap}${where}`;
  const outerSelect = sql`paged.record_source,paged.vm_id,paged.rdp_id,NULL::int AS rdp_row_no,
    paged.ps_computer_name,paged.server_key,paged.scan_status,paged.principal_name,
    paged.group_name,paged.group_key,paged.object_class,paged.principal_source,
    paged.member_name,paged.member_key,${pagedMemberCount(snap)} AS member_count,${pagedPolicyCount(snap)} AS policy_count
    ${sql.raw(raw ? ',NULL::text AS name_list_raw' : '')}`;
  const result = await page(db, base, 'server_key,rdp_id,member_key NULLS FIRST,vm_id', toPaging(body), outerSelect);
  const host_results = normalizedHosts ? (await db.query(`SELECT upper(h.key) AS server_key,v.vm_id,v.scan_status
    FROM unnest($2::text[]) WITH ORDINALITY AS h(key,ord) LEFT JOIN vms v ON v.snapshot_id=$1 AND v.host_key=h.key ORDER BY h.ord`,
    [snapshot, normalizedHosts])).rows : undefined;
  return { record_source: 'snapshot', ...result, ...(host_results ? { host_results } : {}) };
}

export async function policyTargets(db: QueryClient, snapshot: string, body: PolicyTargetsBody, normalization: Normalization) {
  const fields = {
    policy_names: relationFields.policy_names, hosts: 't.target_server_key', access_policy_types: relationFields.access_policy_types,
    policy_statuses: relationFields.policy_statuses, policy_match_statuses: relationFields.policy_match_statuses, target_match_statuses: relationFields.target_match_statuses,
  };
  const { where } = buildFilterClause(body.filters, fields, normalization);
  const snap = sql.param(snapshot);
  const raw = body.include_raw;
  const admin = body.include_admin_roles;
  const base = sql`SELECT 'snapshot' AS record_source,p.policy_id,t.id AS target_id,
    t.target_server_raw,upper(t.target_server_key) AS target_server_key,v.vm_id,p.policy_name,p.role_name AS from_role,p.policy_status,
    'Remote Desktop Access' AS access_policy_type,ps.policy_match_status,t.target_match_status,
    upper(v.host_key) AS server_key,v.scan_status
    ${sql.raw(policyFrom)} WHERE p.snapshot_id=${snap}${where} ${sql.raw(admin ? '' : ' AND ' + excludeAdmin)}`;
  const outerSelect = sql`paged.record_source,paged.policy_id,paged.target_id,NULL::int AS policy_row_no,NULL::int AS target_seq,
    paged.target_server_raw,paged.target_server_key,paged.vm_id,paged.policy_name,paged.from_role,paged.policy_status,
    paged.access_policy_type,paged.policy_match_status,paged.target_match_status,${pagedTargetCount(snap)} AS target_count,
    CASE WHEN paged.target_id IS NULL THEN NULL ELSE (SELECT count(*)::int FROM rdp_principals rp WHERE (rp.snapshot_id,rp.vm_id)=(${snap},paged.vm_id)) END AS matched_rdp_count,
    paged.server_key,paged.scan_status ${sql.raw(raw ? ',NULL::text AS from_raw,NULL::text AS to_raw' : '')}`;
  return { record_source: 'snapshot', ...await page(db, base, 'policy_id,target_id NULLS FIRST', toPaging(body), outerSelect) };
}

export async function snapshotUsers(db: QueryClient, snapshot: string, body: SnapshotUsersBody, normalization: Normalization) {
  const accounts = [...new Set(body.accounts.map((value, idx) => accountKey(value, normalization.domain, `accounts[${idx}]`)))];
  const { rows } = await db.query(`SELECT a.key AS user_key,u.account_key IS NOT NULL AS found,u.username,
    array_to_string(s.sdp_request_ids,', ') AS sdp_request_ids,s.sdp_updated_at,array_to_string(s.nb_hostnames,' / ') AS nb_hostnames,
    s.source_bg AS sdp_bg,s.source_bu AS sdp_bu,e.status AS management_status,
    e.loa_start_date::text AS loa_start_date,e.loa_end_date::text AS loa_end_date
    FROM unnest($2::text[]) WITH ORDINALITY a(key,ord)
    LEFT JOIN users u ON u.snapshot_id=$1 AND u.account_key=a.key
    LEFT JOIN snapshot_user_sdp s ON (s.snapshot_id,s.user_key)=(u.snapshot_id,u.account_key)
    LEFT JOIN explorer_user e ON e.user_key=u.account_key ORDER BY a.ord`, [snapshot, accounts]);
  return { record_source: 'snapshot', rows };
}

export async function sdpRequests(db: QueryClient, snapshot: string, body: SdpRequestsBody, normalization: Normalization) {
  const fields = {
    request_ids: 'request_id', accounts: 'user_key', hosts: 'host_key',
    groups: 'lower(group_name)', policy_names: 'lower(policy_name)', bgs: 'lower(bg)',
  };
  const { where } = buildFilterClause(body.filters, fields, normalization);
  const query = compileSql(sql`SELECT 'sdp_request' AS record_source,'pending_activation' AS request_state,request_id,
    account AS ad_account,user_key AS account_key,bg,bu,array_to_string(nb_hostnames,' / ') AS nb_hostname,policy_name,group_name,
    upper(group_name) AS group_key,hostname AS vm_hostname,upper(host_key) AS server_key,imported_at,updated_at
    FROM v_sdp_request WHERE snapshot_id=${snapshot}${where}
    ORDER BY request_id,user_key,policy_name,host_key,lower(group_name),bg,bu,match_id LIMIT 2001`);
  const { rows } = await db.query(query.text, query.values);
  return { total: rows.length, rows };
}
