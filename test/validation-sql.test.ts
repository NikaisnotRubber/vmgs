import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import * as v from 'valibot';
import { createApp } from '../src/http.ts';
import { serviceAccounts } from '../src/integration/accounts.ts';
import {
  grantLookupsBodySchema,
  membershipsBodySchema,
  policyTargetsBodySchema,
  relationsBodySchema,
  sdpRequestsBodySchema,
} from '../src/integration/schemas.ts';
import {
  columnFiltersSchema,
  credentialsSchema,
  isoCalendarDateSchema,
  loaDateInputSchema,
  parseOrThrow,
  snapshotIdSchema,
  sqlConsoleBodySchema,
  userStatusInputSchema,
} from '../src/schemas.ts';
import { InvalidRequest, searchFilters } from '../src/search.ts';
import { compileSql, sql } from '../src/sql.ts';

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
});

test('plain object schemas reject JSON arrays on all-optional filters and top-level v1 bodies', async () => {
  const rev = '00000000-0000-0000-0000-000000000000';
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

  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const accounts = serviceAccounts(JSON.stringify([
    { id: 'reader', token_sha256: digest('token'), scopes: ['snapshot:read', 'directory:read'], datasets: ['snapshot-1'], expires_at: '2099-01-01T00:00:00Z' },
  ]));
  const pool = { query: async () => ({ rows: [] }) } as unknown as Pool;
  const app = createApp(pool, { isCollecting: () => false, integration: { accounts, domain: 'ad', dnsSuffix: '' } });
  const headers = { authorization: 'Bearer token', 'content-type': 'application/json' };
  const env = { peer: '127.0.0.1' };

  for (const endpoint of ['/api/v1/directory/lookups', '/api/v1/datasets/snapshot-1/relations/search']) {
    const res = await app.request(endpoint, { method: 'POST', headers, body: '[]' }, env);
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, 'INVALID_ARGUMENT');
    assert.equal(body.error.field, 'body');
  }
});

test('integration v1 schemas enforce cross-field rules and reject unknown keys', () => {
  const rev = '00000000-0000-0000-0000-000000000000';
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

  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  assert.throws(() => serviceAccounts(JSON.stringify([
    { id: 'dup', token_sha256: digest('a'), scopes: ['directory:read'], datasets: [], expires_at: '2099-01-01T00:00:00Z' },
    { id: 'dup', token_sha256: digest('b'), scopes: ['directory:read'], datasets: [], expires_at: '2099-01-01T00:00:00Z' },
  ])));
});

test('v1 defineHandler preserves INVALID_ARGUMENT error format for malformed JSON and schema issues', async () => {
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const accounts = serviceAccounts(JSON.stringify([
    { id: 'reader', token_sha256: digest('token'), scopes: ['snapshot:read', 'directory:read'], datasets: ['snapshot-1'], expires_at: '2099-01-01T00:00:00Z' },
  ]));
  const pool = { query: async () => ({ rows: [] }) } as unknown as Pool;
  const app = createApp(pool, { isCollecting: () => false, integration: { accounts, domain: 'ad', dnsSuffix: '' } });
  const headers = { authorization: 'Bearer token', 'content-type': 'application/json' };
  const env = { peer: '127.0.0.1' };

  const malformed = await app.request('/api/v1/directory/lookups', { method: 'POST', headers, body: '{bad-json' }, env);
  assert.equal(malformed.status, 400);
  const malformedBody = await malformed.json();
  assert.equal(malformedBody.error.code, 'INVALID_ARGUMENT');
  assert.equal(malformedBody.error.field, 'body');
  assert(malformedBody.trace_id);

  const invalidField = await app.request('/api/v1/datasets/snapshot-1/relations/search', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      snapshot_revision: '00000000-0000-0000-0000-000000000000',
      account_scope: 'policy_membership',
    }),
  }, env);
  assert.equal(invalidField.status, 400);
  const invalidBody = await invalidField.json();
  assert.equal(invalidBody.error.code, 'INVALID_ARGUMENT');
  assert.equal(invalidBody.error.field, 'filters.accounts');
});

test('searchFilters validates column filters and compiles parameterized SQL clauses', () => {
  const params = new URLSearchParams({
    source: 'snapshot',
    filters: JSON.stringify({ target_count: { exclude: [0, null] }, member_name: { include: ['alice'] } }),
  });
  const parsed = searchFilters(params);
  assert.deepEqual(parsed.values, [['alice'], [0]]);
  assert.match(parsed.where, /COALESCE\(member_name = ANY\(\$2::text\[\]\), false\)/);
  assert.match(parsed.where, /COALESCE\(target_count = ANY\(\$3::int\[\]\), false\)/);

  assert.throws(
    () => searchFilters(new URLSearchParams({ source: 'invalid' })),
    InvalidRequest,
  );
  assert.throws(
    () => searchFilters(new URLSearchParams({ filters: JSON.stringify({ bad_col: { include: ['x'] } }) })),
    InvalidRequest,
  );
});
