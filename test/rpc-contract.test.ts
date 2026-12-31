import assert from 'node:assert/strict';
import test from 'node:test';
import { DetailedError, hc, parseResponse } from 'hono/client';
import type { ExtractSchema } from 'hono/types';
import type { JSONParsed } from 'hono/utils/types';
import { testClient } from 'hono/testing';
import { batch, computed, effect, signal } from 'hono/jsx/signal';
import { Pool } from 'pg';
import { database, migrate } from '../src/db.ts';
import { Sessions } from '../src/session.ts';
import type { GuiApiApp, GuiApiSchema } from '../src/api-contract.ts';
import { createExportBatchFormatter } from '../src/export.ts';
import { createApp } from '../src/http.ts';
import type { AppType } from '../src/http.ts';
import { sessionScope } from '../web-src/api.ts';
import { datasets, loadDatasets, selectedDatasetId, source } from '../web-src/state/dataset.ts';
import { includeItAdmin, optionsOpen, pageSize, SNAPSHOT_FILTERS } from '../web-src/state/query.ts';
import { localOperations, scheduleStatusText, showLogin } from '../web-src/state/session.ts';
import { bindCheck, bindInput, bindSelect } from '../web-src/signals.ts';

// 編譯期契約保護：確保 `src/http.ts` 的鏈式路由覆蓋前端共享契約 `GuiApiSchema` 的每一條路徑。
type BackendSchema = ExtractSchema<AppType>;
type MissingContractRoutes = Exclude<keyof GuiApiSchema, keyof BackendSchema>;
const _assertNoMissingRoutes: MissingContractRoutes extends never ? true : never = true;
void _assertNoMissingRoutes;

// 路徑存在仍可能發生方法、請求或回應欄位漂移。雙向核對成功契約，容許後端額外的錯誤回應。
type Matches<A, B> = [A, B] extends [B, A] ? true : never;
type TypedPost =
  | '/api/server/roles'
  | '/api/access'
  | '/api/job-limits'
  | '/api/snapshot/users'
  | '/api/sdp/users'
  | '/api/sdp/requests/edit';
type PostContracts = {
  [Path in TypedPost]: Matches<Extract<BackendSchema[Path]['$post'], { status: 200 }>, GuiApiSchema[Path]['$post']>;
};
const _postContracts: PostContracts = {
  '/api/server/roles': true,
  '/api/access': true,
  '/api/job-limits': true,
  '/api/snapshot/users': true,
  '/api/sdp/users': true,
  '/api/sdp/requests/edit': true,
};
void _postContracts;
// `/api/snapshot/user-status` 前端必傳 6 欄，後端亦相容省略選填 LOA／expected_status。
type UserStatusRoute = Extract<BackendSchema['/api/snapshot/user-status']['$post'], { status: 200 }>;
const _userStatusInputCompatible: GuiApiSchema['/api/snapshot/user-status']['$post']['input'] extends UserStatusRoute['input'] ? true : never = true;
const _userStatusOutputMatches: Matches<UserStatusRoute['output'], GuiApiSchema['/api/snapshot/user-status']['$post']['output']> = true;
void _userStatusInputCompatible;
void _userStatusOutputMatches;
type AccessGet = '/api/access' | '/api/access/candidates' | '/api/job-limits' | '/api/server/inventory';
const _accessReads: {
  [Path in AccessGet]: Matches<Extract<BackendSchema[Path]['$get'], { status: 200 }>, GuiApiSchema[Path]['$get']>;
} = { '/api/access': true, '/api/access/candidates': true, '/api/job-limits': true, '/api/server/inventory': true };
void _accessReads;

type CheckedGetOutput =
  | '/api/health'
  | '/api/session'
  | '/api/datasets'
  | '/api/status'
  | '/api/sync/changes'
  | '/api/summary'
  | '/api/server'
  | '/api/member'
  | '/api/query/name-list'
  | '/api/reports/orphans'
  | '/api/reports/no_target'
  | '/api/reports/multi_server_members';
const _getOutputs: {
  [Path in CheckedGetOutput]: Matches<
    Extract<BackendSchema[Path]['$get'], { status: 200 }>['output'],
    JSONParsed<GuiApiSchema[Path]['$get']['output']>
  >;
} = {
  '/api/health': true,
  '/api/session': true,
  '/api/datasets': true,
  '/api/status': true,
  '/api/sync/changes': true,
  '/api/summary': true,
  '/api/server': true,
  '/api/member': true,
  '/api/query/name-list': true,
  '/api/reports/orphans': true,
  '/api/reports/no_target': true,
  '/api/reports/multi_server_members': true,
};
void _getOutputs;

type CheckedPostOutput =
  | '/api/session/login'
  | '/api/session/logout'
  | '/api/session/schedule'
  | '/api/snapshot/user-status'
  | '/api/snapshot/users'
  | '/api/sdp/users'
  | '/api/sdp/requests/edit'
  | '/api/sql';
const _postOutputs: {
  [Path in CheckedPostOutput]: Matches<
    Extract<BackendSchema[Path]['$post'], { status: 200 }>['output'],
    JSONParsed<GuiApiSchema[Path]['$post']['output']>
  >;
} = {
  '/api/session/login': true,
  '/api/session/logout': true,
  '/api/session/schedule': true,
  '/api/snapshot/user-status': true,
  '/api/snapshot/users': true,
  '/api/sdp/users': true,
  '/api/sdp/requests/edit': true,
  '/api/sql': true,
};
void _postOutputs;

test('Hono v5 testClient + hc + parseResponse communicate with chained GUI API routes and surface DetailedError', async () => {
  const pool = {
    query: async (sql: string) => {
      if (sql === 'SELECT 1') return { rows: [{ '?column?': 1 }] };
      return { rows: [] };
    },
  } as unknown as Pool;

  const app = createApp(pool, {
    isCollecting: () => false,
    collectionProgress: () => ({
      phase: 'SCAN',
      status: 'RUNNING',
      startedAt: 100,
      phaseStartedAt: 120,
      updatedAt: 150,
      counts: { processed: 2, total: 5, problems: 0 },
    }),
  });

  const client = testClient(app, { peer: '127.0.0.1' });

  const health = await parseResponse(client.api.health.$get());
  assert.deepEqual(health, { ok: true });

  const session = await parseResponse(client.api.session.$get());
  assert.deepEqual(session, {
    required: false,
    role: null,
    username: null,
    scheduleOwner: null,
    ownsSchedule: false,
  });

  const datasets = await parseResponse(client.api.datasets.$get());
  assert.deepEqual(datasets, { datasets: [] });

  const local = testClient(app, { peer: '127.0.0.1' }, undefined, {
    headers: { Host: 'localhost', Origin: 'http://localhost', 'X-SDP-Request': '1' },
  });
  for (const api of [local.api.snapshot, local.api.sdp]) {
    const accounts = ['alice'];
    assert.equal((await api.users.$post({ json: { dataset: 'bad', accounts } })).status, 400);
    const missing = await api.users.$post({ json: { dataset: '42', accounts } });
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: '目前無法查詢所選快照' });
  }

  const status = await parseResponse(client.api.status.$get());
  assert.equal('runs' in status, true);
  if ('runs' in status) {
    assert.deepEqual(status.runs, []);
    assert.equal(status.collecting, false);
    assert.equal(status.scheduleEnabled, false);
  }

  const guiRpc = hc<GuiApiApp>('http://localhost', {
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve(app.request(input, init, { peer: '127.0.0.1' })),
  });
  const progressRes = await parseResponse(guiRpc.api.status.$get({ query: { progress: '1' } }));
  assert.equal('progress' in progressRes && progressRes.progress?.phase, 'SCAN');

  // 驗證未匹配路徑經 app.notFound 回傳 404 JSON，且 parseResponse 拋出 DetailedError。
  await assert.rejects(
    () => parseResponse(client.api.snapshot.collect[':jobId'].$get({ param: { jobId: 'missing' } })),
    (error: unknown) => {
      assert(error instanceof DetailedError);
      assert.equal(error.statusCode, 404);
      const data = (error.detail as { data?: { error?: string } })?.data;
      assert.equal(data?.error, '找不到這次手動採集，請查看採集紀錄');
      return true;
    },
  );
});

test('Hono v5 signal binding helpers update signals reactively and batch cleanly', () => {
  const text = signal('');
  const choice = signal<'a' | 'b'>('a');
  const flag = signal(false);
  const pageNum = signal(3);
  const summary = computed(() => `${text.value}:${choice.value}:${flag.value}:${pageNum.value}`);

  const snapshots: string[] = [];
  const dispose = effect(() => {
    snapshots.push(summary.value);
  });

  const inputProps = bindInput(text);
  const selectProps = bindSelect(choice, () => { pageNum.value = 1; });
  const checkProps = bindCheck(flag);

  assert.equal(inputProps.value, text);
  assert.equal(selectProps.value, choice);
  assert.equal(checkProps.checked, flag);

  batch(() => {
    inputProps.onInput({ currentTarget: { value: 'alice' } } as unknown as Event);
    selectProps.onChange({ currentTarget: { value: 'b' } } as unknown as Event);
    checkProps.onChange({ currentTarget: { checked: true } } as unknown as Event);
  });

  dispose();
  assert.deepEqual(snapshots, [':a:false:3', 'alice:b:true:1']);
});

test('CSV export formats 12 columns with on-demand zCenter Chinese name, Role, and V markers', async () => {
  let fetched = false;
  let zenteraCalls = 0;
  const mockClient = {
    query: async (sql: string) => {
      if (sql.startsWith('FETCH ')) {
        if (fetched) return { rows: [] };
        fetched = true;
        return {
          rows: [
            {
              policy_name: 'EVSBG_TWPJ_APABU_EE',
              ps_computer_name: 'TWPJRDEVAPAEE01',
              group_name: 'L-TW-EVSAPAEE01',
              member_name: 'RT.LO',
              user_key: 'acme\\rt.lo',
              from_role: 'EVSBG_TWPJ_APABU_EE',
              target_server_raw: 'TWPJRDEVAPAEE01',
              is_leader: false,
              is_deputy: true,
              is_admin: false,
            },
            {
              policy_name: 'EVSBG_TWPJ_APABU_EE',
              ps_computer_name: 'TWPJRDEVAPAEE01',
              group_name: 'L-TW-EVSAPAEE01',
              member_name: 'SCOTT.CHUANG',
              user_key: 'acme\\scott.chuang',
              from_role: 'EVSBG_TWPJ_APABU_EE',
              target_server_raw: 'TWPJRDEVAPAEE01',
              is_leader: true,
              is_deputy: false,
              is_admin: true,
            },
          ],
        };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  };
  const pool = {
    query: async (sql: string) => {
      if (sql.includes('FROM snapshots')) return { rows: [{ id: '1' }] };
      return { rows: [] };
    },
    connect: async () => mockClient,
  } as unknown as Pool;

  const app = createApp(pool, {
    isCollecting: () => false,
    zenteraUsers: async () => {
      zenteraCalls++;
      return new Map([
        ['acme\\scott.chuang', { accountKey: 'acme\\scott.chuang', username: 'SCOTT.CHUANG', firstName: '小明', lastName: '莊', email: 'scott@example.test', status: 'active' }],
      ]);
    },
  });

  const res = await app.request('http://localhost/api/export.csv?dataset=1', { headers: { host: 'localhost', 'x-sdp-request': '1' } }, { peer: '127.0.0.1' });
  assert.equal(res.status, 200);
  const text = (await res.text()).replace(/^\ufeff/, '');
  const lines = text.trim().split('\r\n');
  assert.equal(zenteraCalls, 1);
  assert.equal(
    lines[0],
    '"AD Account","AD Name (Chinese Name)","BU","Role","NAS Folder Name","policy_name","ps_computer_name","from_role","target_server_raw","班長","副班長","Administrator"',
  );
  assert.equal(
    lines[1],
    '"RT.LO","","","EE","L-TW-EVSAPAEE01","EVSBG_TWPJ_APABU_EE","TWPJRDEVAPAEE01","EVSBG_TWPJ_APABU_EE","TWPJRDEVAPAEE01","","V",""',
  );
  assert.equal(
    lines[2],
    '"SCOTT.CHUANG","莊小明","","EE","L-TW-EVSAPAEE01","EVSBG_TWPJ_APABU_EE","TWPJRDEVAPAEE01","EVSBG_TWPJ_APABU_EE","TWPJRDEVAPAEE01","V","","V"',
  );
});

test('操作 API 依 AD 工作階段及部署設定授權，純查詢仍驗證 Bearer', async () => {
  const pool = new Pool();
  const sessions = new Sessions();
  const session = sessions.create({ username: 'alice', password: 'fixture' });
  assert(session);
  const headers = { origin: 'https://example.test', cookie: '__Host-ddp_session=' + session.id };
  const collection = {
    sessions,
    verify: async () => {},
    start: async () => ({ status: 'BUSY' } as const),
  };
  const options = { systemAdmin: 'alice', domain: 'ad', isCollecting: () => false, publicOrigin: headers.origin, sqlReader: pool };
  const operatorToken = 'fixture-token';
  const ad = testClient(createApp(pool, { ...options, collection, operatorToken }), {}, undefined, { headers });
  const disabled = testClient(createApp(pool, { ...options, collection }), {}, undefined, { headers });
  const query = testClient(createApp(pool, { ...options, operatorToken }));

  assert.equal((await disabled.api.session.schedule.$post()).status, 403);
  assert.equal((await disabled.api.snapshot.collect.$post()).status, 403);
  assert.equal((await disabled.api.sql.$post()).status, 403);
  const owner = await parseResponse(ad.api.session.schedule.$post());
  assert.equal(owner.ownsSchedule, true);
  const job = await parseResponse(ad.api.snapshot.collect.$post());
  assert.equal(job.accepted, true);
  assert(job.jobId);

  // 空 SQL 請求通過授權後會停在輸入驗證，不會連線至資料庫。
  assert.equal((await ad.api.sql.$post()).status, 400);
  assert.equal((await query.api.sql.$post()).status, 403);
  assert.equal((await query.api.sql.$post({}, { headers: { Authorization: 'Bearer ' + operatorToken } })).status, 400);
  sessions.remove(session.id);
  assert.equal((await ad.api.sql.$post()).status, 401);
  await pool.end();
});

test('VM 幹部 RPC 驗證指派、切換、移除、查無 VM 與無效帳號', async () => {
  const updated = new Date('2026-12-01T00:00:00Z');
  const writes: unknown[][] = [];
  let state: unknown[] = [];
  const db = {
    query: async (sql: string, args: string[]) => {
      if (sql.includes('SELECT host_key FROM vms')) return { rowCount: Number(args[1] === 'vm1') };
      if (sql.includes('INSERT INTO vm_role_assignments')) {
        writes.push(args);
        state = [{ user_key: args[1], username: "o'connor", role: args[2], updated_at: updated }];
      }
      if (sql.includes('DELETE FROM vm_role_assignments')) {
        writes.push(args);
        state = [];
      }
      if (sql.includes('FROM vm_role_assignments r')) return { rows: state };
      if (sql.includes('FROM users WHERE')) throw new Error('不得從其他 VM 推測網域');
      return { rows: [] };
    },
    release() {},
  };
  const pool = {
    query: async () => ({ rows: [{ id: '1' }] }),
    connect: async () => db,
  } as unknown as Pool;
  const app = createApp(pool, { isCollecting: () => false, domain: 'AD' });
  const client = testClient(app, { peer: '127.0.0.1' }, undefined, {
    headers: { Host: 'localhost', Origin: 'http://localhost', 'X-SDP-Request': '1' },
  });
  const post = client.api.server.roles.$post;
  const key = "ad\\o'connor";
  for (const role of ['leader', 'deputy', null] as const) {
    const payload: GuiApiSchema['/api/server/roles']['$post']['input'] = {
      json: { dataset: '1', host_key: 'VM1', user_key: role === 'leader' ? "O'Connor" : key, role },
    };
    const response: GuiApiSchema['/api/server/roles']['$post']['output'] = await parseResponse(post(payload));
    assert.deepEqual(response, { ok: true, host_key: 'vm1', roles: role ? [
      { user_key: key, username: "o'connor", role, updated_at: updated.toISOString() },
    ] : [] });
  }
  assert.deepEqual(writes, [['vm1', key, 'leader'], ['vm1', key, 'deputy'], ['vm1', key]]);
  const json = { dataset: '1', host_key: 'vm1', user_key: 'local:vm2\\alice', role: 'leader' as const };
  assert.equal((await post({ json })).status, 400);
  assert.equal((await post({ json: { ...json, user_key: 'bad name' } })).status, 400);
  assert.equal((await post({ json: { ...json, host_key: 'vm2' } })).status, 400);
  assert.equal(writes.length, 3);
  assert.equal((await post({ json: { ...json, user_key: 'local:vm1\\alice' } })).status, 200);
  assert.deepEqual(writes.at(-1), ['vm1', 'local:vm1\\alice', 'leader']);
});

test('匯出補全共用時限，zCenter 無回應也能繼續輸出後續批次', { timeout: 1000 }, async () => {
  let calls = 0;
  const format = createExportBatchFormatter({
    zenteraUsers: () => { calls++; return new Promise(() => {}); },
  }, new AbortController().signal, 25);
  const row = { member_name: 'alice', user_key: 'ad\\alice', is_admin: null } as Parameters<typeof format>[0][number];
  for (let i = 0; i < 2; i++) {
    const [cells] = await format([row]);
    assert.deepEqual(cells.slice(0, 3), ['alice', '', '']);
    assert.equal(cells.at(-1), '未知');
  }
  assert.equal(calls, 1);
});

test('users 即使帶操作權杖及本機標頭，也僅能查閱快照，不可存取人員或管理功能', async () => {
  const sessions = new Sessions();
  const session = sessions.create({ username: 'viewer', password: 'fixture' })!;
  const pool = { query: async () => ({ rows: [] }) } as unknown as Pool;
  const app = createApp(pool, {
    isCollecting: () => false, operatorToken: 'token', sqlReader: pool, domain: 'ad',
    profile: { domain: 'ad', url: new URL('https://example.invalid') },
    collection: { sessions, verify: async () => {}, start: () => null },
  });
  const headers = {
    host: 'localhost', origin: 'http://localhost', cookie: 'ddp_session=' + session.id,
    'x-sdp-request': '1', authorization: 'Bearer token',
  };
  const env = { peer: '127.0.0.1' };
  const client = testClient(app, env, undefined, { headers });
  assert.equal((await parseResponse(client.api.session.$get())).role, 'users');
  assert.deepEqual(await parseResponse(client.api.datasets.$get()), { datasets: [] });
  const status = await parseResponse(client.api.status.$get());
  assert('runs' in status);
  for (const flag of ['manualEnabled', 'scheduleEnabled', 'sqlEnabled', 'canEditStatus', 'profileEnabled', 'localOperations'] as const) {
    assert.equal(status[flag], false, flag);
  }
  for (const path of ['export.csv', 'export.xlsx', 'member-profile', 'access', 'access/candidates?prefix=a',
    'job-limits', 'server/inventory?dataset=1&source=sdp', 'sdp/requests', 'query?source=all',
    'query/values?source=sdp', 'summary?source=all']) {
    assert.equal((await app.request('/api/' + path, { headers }, env)).status, 403, path);
  }
  for (const path of ['snapshot/collect', 'session/schedule', 'sql', 'snapshot/users', 'snapshot/user-status',
    'server/roles', 'sdp/users', 'sdp/requests/edit', 'access', 'job-limits']) {
    assert.equal((await app.request('/api/' + path, { method: 'POST', headers }, env)).status, 403, path);
  }
  const noAd = testClient(createApp(pool, { isCollecting: () => false }), env, undefined, { headers });
  assert.equal((await noAd.api.access.$get()).status, 403);
  assert.equal((await noAd.api.access.$post({ json: { username: 'viewer', role: 'system_admin' } })).status, 403);
  assert.equal((await noAd.api['job-limits'].$get()).status, 403);
  assert.equal((await noAd.api['job-limits'].$post({ json: { job: 'ME', user_limit: 1 } })).status, 403);
});

test('System admin 專屬權限 RPC 使用 AD 短帳號，變更後撤銷登入和排程', {
  skip: !process.env.DDP_TEST_POSTGRES,
}, async () => {
  const pool = database();
  try {
    await migrate(pool);
    await pool.query('UPDATE snapshots SET is_live = false WHERE is_live');
    const { rows: [snapshot] } = await pool.query("INSERT INTO snapshots (status, is_live) VALUES ('SUCCESS', true) RETURNING id");
    await pool.query("INSERT INTO users (snapshot_id,account_key,username) VALUES ($1,$2,'Ada'), ($1,$3,'Alan'), ($1,$4,'Ann')",
      [snapshot.id, 'ad\\ada', 'other\\alan', 'local:vm1\\ann']);
    const sessions = new Sessions();
    const app = createApp(pool, {
      isCollecting: () => false, operatorToken: 'fixture', domain: 'AD', systemAdmin: 'Owner',
      collection: { sessions, verify: async () => {}, start: () => null },
    });
    const clientFor = (username: string) => {
      const session = sessions.create({ username, password: 'fixture' })!;
      return testClient(app, { peer: '127.0.0.1' }, undefined, {
        headers: { host: 'localhost', origin: 'http://localhost', cookie: 'ddp_session=' + session.id },
      }).api;
    };
    const owner = clientFor('OWNER');
    const before = clientFor('ada');
    assert.deepEqual(await parseResponse(owner.access.$get()), {
      domain: 'ad', owner: 'owner', members: [{ username: 'owner', role: 'system_admin' }],
    });
    assert.deepEqual(await parseResponse(owner.access.candidates.$get({ query: { prefix: 'A' } })), { usernames: ['ada'] });
    assert.equal((await owner.access.$post({ json: { username: 'owner', role: 'users' } })).status, 400);
    assert.equal((await owner.access.$post({ json: { username: 'other\\alan', role: 'system_admin' } })).status, 400);
    const assign = (role: 'system_admin' | 'administrator' | 'users') =>
      parseResponse(owner.access.$post({ json: { username: 'Ada', role } }));
    assert.deepEqual(await assign('administrator'), { username: 'ada', role: 'administrator' });
    assert.equal((await before.datasets.$get()).status, 401);
    const admin = clientFor('ADA');
    assert.equal((await parseResponse(admin.session.$get())).role, 'administrator');
    assert.equal((await admin.access.$get()).status, 403);
    assert.equal((await admin.access.candidates.$get({ query: { prefix: '' } })).status, 403);
    assert.equal((await admin.access.$post({ json: { username: 'ada', role: 'system_admin' } })).status, 403);
    assert.equal((await admin['job-limits'].$get()).status, 403);
    assert.equal((await admin['job-limits'].$post({ json: { job: 'ME', user_limit: 1 } })).status, 403);
    assert.equal((await admin.session.schedule.$post()).status, 200);
    assert(sessions.schedule());
    await assign('system_admin');
    assert.equal(sessions.schedule(), undefined);
    assert.equal((await admin.session.schedule.$post()).status, 401);
    const delegated = clientFor('ada');
    assert.equal((await parseResponse(delegated.access.$get())).members.length, 2);
    for (const username of ['owner', 'ada']) {
      assert.equal((await delegated.access.$post({ json: { username, role: 'users' } })).status, 400);
    }
    await assign('users');
    assert.equal((await delegated.access.$get()).status, 401);
    assert.equal((await parseResponse(clientFor('ada').session.$get())).role, 'users');
    assert.equal((await parseResponse(owner.access.$get())).members.length, 1);
  } finally {
    await pool.end();
  }
});

test('VM 盤點與單機共用授權交集、職系上限及超載判定，關聯只計共用帳號', {
  skip: process.env.DDP_TEST_POSTGRES !== '1',
}, async () => {
  const pool = database();
  try {
    await migrate(pool);
    await pool.query('UPDATE snapshots SET is_live = false WHERE is_live');
    const { rows: [{ id: dataset }] } = await pool.query<{ id: string }>(
      "INSERT INTO snapshots (status, is_live) VALUES ('SUCCESS', true) RETURNING id",
    );
    const insert = (sql: string) => pool.query(sql, [dataset]);
    await insert(`INSERT INTO vms (snapshot_id,vm_id,hostname,host_key,scan_status) VALUES
      ($1,'1','VM-A','vm-a','SCANNED'), ($1,'2','VM-B','vm-b','SCANNED'), ($1,'3','VM-C','vm-c','SCANNED')`);
    await insert(`INSERT INTO policies (snapshot_id,policy_id,policy_name,role_id,role_name,policy_status) VALUES
      ($1,'p1','BG_SITE_BU_ME','r1','BG_SITE_OTHER','Active'), ($1,'p2','BG_BU_ME','r2','BG_SITE_OTHER','Active'),
      ($1,'p3','BG_BU_EE','r3','BG_SITE_OTHER','Active'), ($1,'p4','DDP-IT-ADMIN','r4','BG_SITE_OTHER','Active')`);
    // VM-A 重複三次的 EE 目標只算一票。VM-C 的兩個職系並列，沒有已授權帳號。
    await insert(`INSERT INTO policy_targets (snapshot_id,vm_id,policy_id,target_server_raw,target_match_status)
      SELECT $1,vm,policy,hostname,'matched_exact' FROM (VALUES
        ('1','p1'),('1','p2'),('1','p3'),('1','p3'),('1','p3'),('1','p4'),
        ('2','p3'),('3','p2'),('3','p3')) AS targets(vm,policy)
      JOIN vms ON snapshot_id=$1 AND vm_id=vm`);
    await insert(String.raw`INSERT INTO users (snapshot_id,account_key,username)
      SELECT $1,'ad\' || name,name FROM (VALUES ('alice'),('bob'),('cara'),('pending')) AS names(name)`);
    await insert(String.raw`INSERT INTO rdp_principals (snapshot_id,vm_id,sid,principal_name,principal_kind,user_key)
      SELECT $1,vm,name,name,'USER','ad\' || name FROM (VALUES
        ('1','alice'),('1','bob'),('1','pending'),('2','alice'),('2','cara')) AS members(vm,name)`);
    await insert(String.raw`INSERT INTO user_policies (snapshot_id,user_key,policy_id) VALUES
      ($1,'ad\alice','p1'),($1,'ad\alice','p2'),($1,'ad\alice','p3'),($1,'ad\bob','p4'),($1,'ad\cara','p3')`);
    await insert(String.raw`INSERT INTO sdp_user (snapshot_id,user_key,account,bg) VALUES ($1,'ad\pending','pending','BG')`);
    await insert("INSERT INTO sdp_vm (snapshot_id,host_key,hostname) VALUES ($1,'vm-a','VM-A')");
    await insert(String.raw`WITH request AS (
      INSERT INTO sdp_request (snapshot_id,request_id,user_key,bg,bu,host_key)
      VALUES ($1,'ticket','ad\pending','BG','BU','vm-a') RETURNING id
    ) INSERT INTO sdp_request_match (request_fk,policy_name,group_name) SELECT id,'BG_BU_EE','pending' FROM request`);

    const sessions = new Sessions();
    const app = createApp(pool, {
      isCollecting: () => false, domain: 'ad', systemAdmin: 'owner',
      collection: { sessions, verify: async () => {}, start: () => null },
    });
    const apiFor = (username: string) => {
      const session = sessions.create({ username, password: 'fixture' });
      assert(session);
      return testClient(app, { peer: '127.0.0.1' }, undefined, {
        headers: { host: 'localhost', origin: 'http://localhost', cookie: 'ddp_session=' + session.id },
      }).api;
    };
    const limits = apiFor('owner')['job-limits'];
    const viewer = apiFor('viewer').server;
    const detail = async () => (await parseResponse(viewer.$get({ query: { dataset, key: 'vm-a' } }))).capacity;
    const defaults = await parseResponse(limits.$get());
    assert.equal(defaults.default_limit, 10);
    assert.deepEqual(defaults.rows.find(row => row.job === 'ME'), { job: 'ME', user_limit: null });
    assert.equal((await testClient(app).api.server.inventory.$get({ query: { dataset } })).status, 401);
    assert.equal((await viewer.inventory.$get({ query: { dataset, focus: 'missing' } })).status, 400);
    assert.equal((await viewer.inventory.$get({ query: { dataset: '0' } })).status, 404);
    assert.equal((await limits.$post({ json: { job: 'ME', user_limit: 1 } }, { headers: { origin: 'https://other.test' } })).status, 403);
    for (const user_limit of [0, -1, 1.5, 2147483648]) {
      assert.equal((await limits.$post({ json: { job: 'ME', user_limit } })).status, 400);
    }
    assert.equal((await limits.$post({ json: { job: 'BG_BU_ME', user_limit: 1 } })).status, 400);
    const save = (user_limit: number | null) => parseResponse(limits.$post({ json: { job: 'me', user_limit } }));
    assert.deepEqual(await save(2), { job: 'ME', user_limit: 2 });
    assert.equal((await detail())?.state, 'full');
    await save(1);
    assert.deepEqual((await parseResponse(limits.$get())).rows.find(row => row.job === 'ME'), { job: 'ME', user_limit: 1 });
    const { rows } = await parseResponse(viewer.inventory.$get({ query: { dataset, focus: 'vm-a' } }));
    assert.equal(rows.length, 3);
    const a = rows.find(row => row.host_key === 'vm-a');
    const b = rows.find(row => row.host_key === 'vm-b');
    const c = rows.find(row => row.host_key === 'vm-c');
    assert(a && b && c);
    assert.deepEqual(a.capacity, {
      job: 'ME', tied: false, access_count: 2, user_limit: 1, uses_default: false, ratio: 2, state: 'overloaded', excess: 1,
    });
    assert.deepEqual(await detail(), a.capacity);
    assert.equal(a.shared_count, 0);
    assert.equal(b.capacity.job, 'EE');
    assert.equal(b.capacity.user_limit, 10);
    assert.equal(b.shared_count, 1);
    assert.equal(b.similarity, 1 / 3);
    assert.equal(c.capacity.tied, true);
    assert.equal(c.capacity.job, null);
    assert.equal(c.capacity.user_limit, 10);
    assert.equal(c.capacity.access_count, 0);
    assert.equal(c.similarity, 0);
    const { rows: [newer] } = await pool.query<{ id: string }>(
      "INSERT INTO snapshots (status) VALUES ('PARTIAL') RETURNING id",
    );
    await pool.query(`INSERT INTO vms (snapshot_id,vm_id,hostname,host_key,scan_status)
      VALUES ($1,'1','VM-A','vm-a','FAILED')`, [newer.id]);
    const other = await parseResponse(viewer.inventory.$get({ query: { dataset: newer.id } }));
    assert.equal(other.rows[0].capacity.job, null);
    assert.equal(other.rows[0].capacity.access_count, 0);
    assert.equal(other.rows[0].capacity.state, 'unverified');
    assert.equal((await detail())?.user_limit, 1);
    assert.deepEqual((await parseResponse(limits.$get())).rows.find(row => row.job === 'ME'), { job: 'ME', user_limit: 1 });
    await save(null);
    assert.deepEqual(await detail(), {
      job: 'ME', tied: false, access_count: 2, user_limit: 10, uses_default: true, ratio: 0.2, state: 'available', excess: 0,
    });
  } finally {
    await pool.end();
  }
});

test('人員目錄沒有回應時，匯出截止後中止在途請求並略過後續查詢', { timeout: 2000 }, async () => {
  let calls = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: async req => {
      calls++;
      await new Promise(resolve => req.signal.addEventListener('abort', resolve, { once: true }));
      return new Response();
    },
  });
  try {
    const format = createExportBatchFormatter({
      profile: { domain: 'ad', url: server.url },
    }, new AbortController().signal, 150);
    const accounts = Array.from({ length: 36 }, (_, i) =>
      ({ member_name: 'slow' + i, user_key: 'ad\\slow' + i }) as Parameters<typeof format>[0][number]);
    const output = await format(accounts);
    assert.equal(output.length, 36);
    assert(output.every(cells => !cells[1] && !cells[2]));
    assert.equal(calls, 4);
    await format(accounts);
    assert.equal(calls, 4);
  } finally {
    await server.stop(true);
  }
});

test('重載快照會取消舊請求，即使舊回應晚到也不會覆寫目前清單', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const slow = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<AbortSignal>();
  let calls = 0;
  sessionScope.start();
  try {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { origin: 'http://localhost' } } });
    Object.assign(globalThis, { fetch: async (_input: RequestInfo | URL, init: RequestInit) => {
      if (++calls > 1) return Response.json({ datasets: [] });
      assert.ok(init.signal);
      started.resolve(init.signal);
      return slow.promise;
    } });
    const older = loadDatasets();
    const signal = await started.promise;
    await loadDatasets();
    assert.ok(signal.aborted);
    slow.resolve(Response.json({ datasets: [{ id: '1', status: 'SUCCESS' }] }));
    await older;
    assert.deepEqual(datasets.value, []);
    assert.equal(selectedDatasetId.value, '');
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    showLogin();
  }
});

test('管理員登出後不將本機 SDP 查詢範圍、篩選狀態與排程訊息沿用至下一個帳號', () => {
  localOperations.value = true;
  source.value = 'all';
  scheduleStatusText.value = '排程帳號 admin';
  pageSize.value = '100';
  includeItAdmin.value = true;
  optionsOpen.value = true;
  SNAPSHOT_FILTERS[0].signal.value = 'GROUP';
  showLogin();
  assert.equal(localOperations.value, false);
  assert.equal(source.value, 'snapshot');
  assert.equal(scheduleStatusText.value, '');
  assert.equal(pageSize.value, '25');
  assert.equal(includeItAdmin.value, false);
  assert.equal(optionsOpen.value, false);
  for (const filter of SNAPSHOT_FILTERS) {
    assert.equal(filter.signal.value, filter.defaultValue);
  }
});

test('readBody 依 UTF-8 位元組上限拒收多位元組 JSON，非 GET/POST 回傳 Allow 標頭並錨定 /api/v1 邊界', async () => {
  const pool = { query: async () => ({ rows: [] }) } as unknown as Pool;
  const app = createApp(pool, {
    isCollecting: () => false,
    collection: {
      sessions: new Sessions(),
      verify: async () => {},
      start: () => null,
    },
  });

  const methodNotAllowed = await app.request('http://localhost/api/health', { method: 'DELETE' }, { peer: '127.0.0.1' });
  assert.equal(methodNotAllowed.status, 405);
  assert.equal(methodNotAllowed.headers.get('allow'), 'GET, POST');

  // /api/v10 不得被誤判為 /api/v1 整合路徑而略過 GUI 方法與驗證守門。
  const siblingMethod = await app.request('http://localhost/api/v10', { method: 'DELETE' }, { peer: '127.0.0.1' });
  assert.equal(siblingMethod.status, 405);
  assert.equal(siblingMethod.headers.get('allow'), 'GET, POST');
  const siblingGet = await app.request('http://localhost/api/v10', {}, { peer: '127.0.0.1' });
  assert.equal(siblingGet.status, 401);

  // 2000 個中文字在 JS 字串僅 2000 code unit，但 UTF-8 為 6000 bytes（超過登入 4096 bytes 上限）。
  const cjkPayload = JSON.stringify({ username: 'a', password: '中'.repeat(2000) });
  assert.ok(cjkPayload.length < 4096);
  assert.ok(Buffer.byteLength(cjkPayload, 'utf8') > 4096);
  const res = await app.request('http://localhost/api/session/login', {
    method: 'POST',
    headers: {
      host: 'localhost',
      origin: 'http://localhost',
      'content-type': 'application/json',
    },
    body: cjkPayload,
  }, { peer: '127.0.0.1' });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: '登入資料過長' });
});

test('directoryProfiles 以單次批次查詢與 in-flight 去重避免重複呼叫上游目錄，且中止隔離不誤殺其他併發呼叫端', async () => {
  const { directoryProfiles } = await import('../src/profile.ts');
  let upstreamCalls = 0;
  let dbCalls = 0;
  let resolveSoloAbort!: () => void;
  const soloAbortObserved = new Promise<boolean>(resolve => {
    resolveSoloAbort = () => resolve(true);
  });
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async req => {
      upstreamCalls++;
      const acct = new URL(req.url).searchParams.get('action') ?? '';
      if (acct === 'solo.abort') {
        await new Promise<void>(resolve => {
          req.signal.addEventListener('abort', () => {
            resolveSoloAbort();
            resolve();
          }, { once: true });
        });
        return new Response();
      }
      await new Promise(resolve => setTimeout(resolve, 40));
      return new Response(
        `<dl><dt>帳號</dt><dd>${acct}</dd><dt>CN</dt><dd>${acct} Name</dd><dt>信箱</dt><dd>${acct}@example.test</dd></dl>`,
        { headers: { 'content-type': 'text/html; charset=utf-8' } },
      );
    },
  });
  try {
    const db = {
      query: async (_sql: string, values?: unknown[]) => {
        dbCalls++;
        const keys = (values?.[1] as string[]) ?? [];
        return {
          rows: keys.map(key => ({ user_key: key, username: key.split('\\')[1] })),
        };
      },
    } as unknown as Pool;
    const [first, second] = await Promise.all([
      directoryProfiles(db, '1', ['dedup.user.a', 'DEDUP.USER.A'], 'ad', server.url),
      directoryProfiles(db, '1', ['dedup.user.a'], 'ad', server.url),
    ]);
    assert.equal(dbCalls, 2);
    assert.equal(upstreamCalls, 1);
    assert.equal(first['dedup.user.a']?.email, 'dedup.user.a@example.test');
    assert.equal(first['DEDUP.USER.A']?.email, 'dedup.user.a@example.test');
    assert.equal(second['dedup.user.a']?.email, 'dedup.user.a@example.test');

    // 共用 in-flight 時，呼叫端 A 提早 abort 不得中止呼叫端 B 的上游查詢。
    const abortA = new AbortController();
    const pA = directoryProfiles(db, '1', ['shared.abort.user'], 'ad', server.url, 'snapshot', abortA.signal);
    const pB = directoryProfiles(db, '1', ['shared.abort.user'], 'ad', server.url, 'snapshot');
    setTimeout(() => abortA.abort(), 10);
    const [resA, resB] = await Promise.all([pA, pB]);
    assert.equal(resA['shared.abort.user'], null);
    assert.equal(resB['shared.abort.user']?.email, 'shared.abort.user@example.test');
    assert.equal(upstreamCalls, 2);

    // 單一呼叫端中止時仍須立即取消上游連線。
    const soloController = new AbortController();
    setTimeout(() => soloController.abort(), 15);
    const soloRes = await directoryProfiles(db, '1', ['solo.abort'], 'ad', server.url, 'snapshot', soloController.signal);
    assert.equal(soloRes['solo.abort'], null);
    const aborted = await Promise.race([
      soloAbortObserved,
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 500)),
    ]);
    assert.equal(aborted, true);
  } finally {
    await server.stop(true);
  }
});
