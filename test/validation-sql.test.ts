import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { Pool } from 'pg';
import * as v from 'valibot';
import { createApp } from '../src/http.ts';
import { serviceAccounts } from '../src/integration/accounts.ts';
import {
  grantLookupsBodySchema,
  membershipsBodySchema,
  policyTargetsBodySchema,
  relationsBodySchema,
  sdpRequestsBodySchema,
  serviceAccountsConfigSchema,
} from '../src/integration/schemas.ts';
import { parseDatasetName } from '../src/integration/validation.ts';
import {
  accessMemberSchema,
  columnFiltersSchema,
  credentialsSchema,
  isoCalendarDateSchema,
  loaDateInputSchema,
  memberNamesParamsSchema,
  parseOrThrow,
  positiveIntParamSchema,
  snapshotIdSchema,
  sqlConsoleBodySchema,
  syncChangeTypeSchema,
  syncEntityTypeSchema,
  userStatusInputSchema,
} from '../src/schemas.ts';
import { InvalidRequest, searchFilters } from '../src/search.ts';
import { compileSql, sql } from '../src/sql.ts';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const rev = '00000000-0000-0000-0000-000000000000';

test('sql builder compiles nested fragments with sequential PostgreSQL placeholders', () => {
  const inner = sql`lower(member_name) = ANY(${['alice', 'bob']}::text[])`;
  const combined = sql.join([sql`snapshot_id = ${'42'}`, inner, sql`limit_col > ${10}`], ' AND ');
  const query = compileSql(sql`SELECT * FROM v_explorer_grant WHERE ${combined} ORDER BY ${sql.raw('user_key ASC')}`);
  assert.equal(
    query.text,
    'SELECT * FROM v_explorer_grant WHERE snapshot_id = $1 AND lower(member_name) = ANY($2::text[]) AND limit_col > $3 ORDER BY user_key ASC',
  );
  assert.deepEqual(query.values, ['42', ['alice', 'bob'], 10]);

  const offsetQuery = compileSql(inner, 2);
  assert.equal(offsetQuery.text, 'lower(member_name) = ANY($2::text[])');
  assert.deepEqual(offsetQuery.values, [['alice', 'bob']]);
});

test('core Valibot schemas enforce login, SQL console, snapshot ID, column filters and Taipei time rules', () => {
  assert.equal(v.safeParse(snapshotIdSchema, '9223372036854775807').success, true);
  assert.equal(v.safeParse(snapshotIdSchema, '9223372036854775808').success, false);
  assert.equal(v.safeParse(snapshotIdSchema, 'abc').success, false);
  assert.equal(parseDatasetName('snapshot-9223372036854775807'), '9223372036854775807');
  assert.equal(parseDatasetName('snapshot-9223372036854775808'), null);
  const baseSvc = { id: 'svc', token_sha256: digest('t'), scopes: ['directory:read'], expires_at: '2099-01-01T00:00:00Z' };
  assert.equal(v.safeParse(serviceAccountsConfigSchema, [{ ...baseSvc, datasets: ['snapshot-9223372036854775807'] }]).success, true);
  assert.equal(v.safeParse(serviceAccountsConfigSchema, [{ ...baseSvc, datasets: ['snapshot-9223372036854775808'] }]).success, false);

  assert.equal(v.safeParse(credentialsSchema, { username: 'alice.wu', password: 'secret' }).success, true);
  assert.equal(v.safeParse(credentialsSchema, { username: 'ad\\alice', password: 'secret' }).success, false);
  assert.equal(v.safeParse(credentialsSchema, { username: 'alice', password: 'bad\npass' }).success, false);

  const parsedSql = v.parse(sqlConsoleBodySchema, { sql: '  SELECT 1;  ' });
  assert.deepEqual(parsedSql, { sql: 'SELECT 1', limit: 500 });
  const badLimit = v.safeParse(sqlConsoleBodySchema, { sql: 'SELECT 1', limit: 5001 });
  assert.equal(badLimit.success, false);
  assert.equal(badLimit.issues[0].message, '最大列數須為 1 至 5000');

  assert.equal(v.safeParse(columnFiltersSchema, { target_count: { include: [0, 3, null] } }).success, true);
  assert.equal(v.safeParse(columnFiltersSchema, { target_count: { include: ['not-a-number'] } }).success, false);
  assert.equal(v.safeParse(columnFiltersSchema, { unknown_col: { include: ['a'] } }).success, false);

  assert.equal(
    v.safeParse(userStatusInputSchema, {
      account: 'ad\\alice',
      status: 'Pending',
      loaStartDate: '2026-12-20',
      loaEndDate: '2026-12-22',
    }).success,
    true,
  );
  assert.equal(
    v.safeParse(userStatusInputSchema, {
      account: 'ad\\alice',
      status: 'Pending',
      loaStartDate: null,
      loaEndDate: '2026-02-30',
    }).success,
    false,
  );
  assert.deepEqual(v.parse(loaDateInputSchema('LOA End Date'), undefined), { kind: 'preserve' });
  assert.deepEqual(v.parse(loaDateInputSchema('LOA End Date'), ''), { kind: 'clear' });
  assert.deepEqual(v.parse(loaDateInputSchema('LOA End Date'), ' 2026-12-22 '), { kind: 'set', value: '2026-12-22' });
  // 極端溢位或無效日曆日期字串不可拋出異常。
  assert.equal(v.safeParse(isoCalendarDateSchema, '+275760-09-13').success, false);
  assert.equal(v.safeParse(isoCalendarDateSchema, '2026-02-29').success, false);

  // /api/sql 收到 null / [] / {} 時須回傳中文訊息，不外洩 Valibot 英文預設訊息。
  for (const invalidSqlBody of [null, [], {}]) {
    assert.throws(
      () => parseOrThrow(sqlConsoleBodySchema, invalidSqlBody, '請輸入一段 SELECT 或 WITH 查詢'),
      (error: unknown) => error instanceof InvalidRequest && error.message === '請輸入一段 SELECT 或 WITH 查詢',
    );
  }

  // 其他表單／查詢驗證失敗皆須回傳中文訊息，不外洩 Valibot 預設英文訊息。
  for (const [schema, badInput] of [
    [syncEntityTypeSchema, 'unknown'],
    [syncChangeTypeSchema, 'deleted'],
    [accessMemberSchema, { username: 123, role: 'users' }],
    [positiveIntParamSchema(1, 1000), '0'],
    [memberNamesParamsSchema, { vm_id: '', rdp_id: '' }],
  ] as const) {
    const parsed = v.safeParse(schema, badInput);
    assert.equal(parsed.success, false);
    assert.doesNotMatch(parsed.issues[0].message, /Invalid (type|key|length)/);
  }
});

test('所有欄位皆可省略的篩選物件仍須拒絕陣列', () => {
  assert.equal(v.safeParse(columnFiltersSchema, []).success, false);
  assert.throws(() => searchFilters(new URLSearchParams({ filters: '[]' })), InvalidRequest);
  assert.equal(v.safeParse(relationsBodySchema, { snapshot_revision: rev, filters: [] }).success, false);
  assert.equal(v.safeParse(membershipsBodySchema, { snapshot_revision: rev, filters: [] }).success, false);
  assert.equal(v.safeParse(policyTargetsBodySchema, { snapshot_revision: rev, filters: [] }).success, false);
  assert.equal(
    v.safeParse(grantLookupsBodySchema, {
      snapshot_revision: rev,
      lookups: [{ id: '1', kind: 'host', value: 'vm01', conditions: [] }],
    }).success,
    false,
  );
});

test('integration v1 schemas enforce cross-field rules and reject unknown keys', () => {
  const missingAccounts = v.safeParse(relationsBodySchema, {
    snapshot_revision: rev,
    account_scope: 'policy_membership',
  });
  assert.equal(missingAccounts.success, false);

  assert.equal(
    v.safeParse(relationsBodySchema, {
      snapshot_revision: rev,
      account_scope: 'policy_membership',
      filters: { accounts: ['alice'] },
    }).success,
    true,
  );

  assert.equal(
    v.safeParse(membershipsBodySchema, { snapshot_revision: rev, filters: { has_policy: true } }).success,
    true,
  );
  assert.equal(
    v.safeParse(policyTargetsBodySchema, { snapshot_revision: rev, filters: { target_match_statuses: ['orphan'] } }).success,
    true,
  );
  assert.equal(v.safeParse(sdpRequestsBodySchema, { snapshot_revision: rev, filters: {} }).success, false);
  assert.equal(
    v.safeParse(sdpRequestsBodySchema, { snapshot_revision: rev, filters: { request_ids: ['12345'] } }).success,
    true,
  );

  assert.throws(() => serviceAccounts(JSON.stringify([
    { id: 'dup', token_sha256: digest('a'), scopes: ['directory:read'], datasets: [], expires_at: '2099-01-01T00:00:00Z' },
    { id: 'dup', token_sha256: digest('b'), scopes: ['directory:read'], datasets: [], expires_at: '2099-01-01T00:00:00Z' },
  ])));
});

test('v1 分頁預設值與上限一致，各端點只接受自己的篩選欄位', () => {
  const input = { snapshot_revision: rev };
  const defaults = { ...input, filters: {}, page: 1, page_size: 200, include_raw: false };
  assert.deepEqual(v.parse(membershipsBodySchema, input), defaults);
  assert.deepEqual(v.parse(policyTargetsBodySchema, input), { ...defaults, include_admin_roles: true });
  assert.deepEqual(v.parse(relationsBodySchema, input), {
    ...defaults, include_admin_roles: true, account_scope: 'scan_membership',
  });
  for (const schema of [membershipsBodySchema, policyTargetsBodySchema, relationsBodySchema]) {
    for (const extra of [{ page: 0 }, { page_size: 1001 }, { page: Number.MAX_SAFE_INTEGER, page_size: 2 }]) {
      assert.equal(v.safeParse(schema, { ...input, ...extra }).success, false);
    }
  }
  assert.equal(v.safeParse(membershipsBodySchema, { ...input, filters: { policy_names: ['p'] } }).success, false);
  assert.equal(v.safeParse(policyTargetsBodySchema, { ...input, filters: { accounts: ['a'] } }).success, false);
  assert.equal(v.safeParse(relationsBodySchema, { ...input, filters: { has_policy: true } }).success, false);
});

test('v1 拒絕錯誤 JSON、陣列和無效欄位，保留錯誤路徑及追蹤識別碼', async t => {
  const accounts = serviceAccounts(JSON.stringify([
    { id: 'reader', token_sha256: digest('token'), scopes: ['snapshot:read', 'directory:read'], datasets: ['snapshot-1'], expires_at: '2099-01-01T00:00:00Z' },
  ]));
  const pool = new Pool();
  t.after(() => pool.end());
  const app = createApp(pool, { isCollecting: () => false, integration: { accounts, domain: 'ad', dnsSuffix: '' } });
  const headers = { authorization: 'Bearer token', 'content-type': 'application/json' };
  const invalid = async (path: string, body: string, field: string) => {
    const response = await app.request('/api/v1/' + path, { method: 'POST', headers, body }, { peer: '127.0.0.1' });
    assert.equal(response.status, 400);
    const result = await response.json();
    assert.equal(result.error.code, 'INVALID_ARGUMENT');
    assert.equal(result.error.field, field);
    assert(result.trace_id);
    assert.equal(result.trace_id, response.headers.get('X-Request-Id'));
  };
  const relations = 'datasets/snapshot-1/relations/search';
  await invalid('directory/lookups', '{bad-json', 'body');
  await invalid('directory/lookups', '[]', 'body');
  await invalid(relations, '[]', 'body');
  await invalid(relations, JSON.stringify({ snapshot_revision: rev, account_scope: 'policy_membership' }), 'filters.accounts');
  const lookup = { id: 'first', kind: 'host', value: 'VM01' };
  for (const [input, field] of [
    [{ unknown_key: true, lookups: [lookup] }, 'unknown_key'],
    [{ lookups: [{ ...lookup, page_size: 1001 }] }, 'lookups[0].page_size'],
    [{ lookups: Array.from({ length: 11 }, (_, i) => ({ ...lookup, id: String(i), page_size: 1000 })) }, 'body'],
  ] as const) {
    await invalid('datasets/snapshot-1/grant-lookups', JSON.stringify({ snapshot_revision: rev, ...input }), field);
  }
});

test('searchFilters validates column filters and compiles parameterized SQL clauses', () => {
  const params = new URLSearchParams({
    source: 'snapshot',
    filters: JSON.stringify({ target_count: { exclude: [0, null] }, member_name: { include: ['alice'] } }),
  });
  const parsed = compileSql(searchFilters(params).whereFrag('42'));
  assert.deepEqual(parsed.values, ['42', ['alice'], [0]]);
  assert.match(parsed.text, /COALESCE\(member_name = ANY\(\$2::text\[\]\), false\)/);
  assert.match(parsed.text, /COALESCE\(target_count = ANY\(\$3::int\[\]\), false\)/);

  assert.throws(
    () => searchFilters(new URLSearchParams({ source: 'invalid' })),
    InvalidRequest,
  );
  assert.throws(
    () => searchFilters(new URLSearchParams({ filters: JSON.stringify({ bad_col: { include: ['x'] } }) })),
    InvalidRequest,
  );
});
