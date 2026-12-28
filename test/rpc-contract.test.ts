import assert from 'node:assert/strict';
import test from 'node:test';
import { DetailedError, hc, parseResponse } from 'hono/client';
import type { ExtractSchema } from 'hono/types';
import { testClient } from 'hono/testing';
import { batch, computed, effect, signal } from 'hono/jsx/signal';
import { Pool } from 'pg';
import { database, migrate } from '../src/db.ts';
import { Sessions } from '../src/session.ts';
import type { GuiApiApp, GuiApiSchema } from '../src/api-contract.ts';
import { createApp, createExportBatchFormatter } from '../src/http.ts';
import type { AppType } from '../src/http.ts';
import { showLogin, source, localOperations } from '../web-src/store.ts';
import { bindCheck, bindInput, bindSelect } from '../web-src/signals.ts';

// 編譯期契約保護：確保 `src/http.ts` 的鏈式路由覆蓋前端共享契約 `GuiApiSchema` 的每一條路徑。
type BackendSchema = ExtractSchema<AppType>;
type MissingContractRoutes = Exclude<keyof GuiApiSchema, keyof BackendSchema>;
const _assertNoMissingRoutes: MissingContractRoutes extends never ? true : never = true;
void _assertNoMissingRoutes;

// 路徑存在仍可能發生方法、請求或回應欄位漂移。雙向核對成功契約，容許後端額外的錯誤回應。
type Matches<A, B> = [A, B] extends [B, A] ? true : never;
type RolePost = '/api/server/roles' | '/api/access';
type PostContracts = {
  [Path in RolePost]: Matches<Extract<BackendSchema[Path]['$post'], { status: 200 }>, GuiApiSchema[Path]['$post']>;
};
const _roleContracts: PostContracts = { '/api/server/roles': true, '/api/access': true };
void _roleContracts;
type AccessGet = '/api/access' | '/api/access/candidates';
const _accessReads: {
  [Path in AccessGet]: Matches<Extract<BackendSchema[Path]['$get'], { status: 200 }>, GuiApiSchema[Path]['$get']>;
} = { '/api/access': true, '/api/access/candidates': true };
void _accessReads;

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
  const summary = computed(() => `${text.value}:${choice.value}:${flag.value}`);

  const snapshots: string[] = [];
  const dispose = effect(() => {
    snapshots.push(summary.value);
  });

  const inputProps = bindInput(text);
  const selectProps = bindSelect(choice);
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
  assert.deepEqual(snapshots, [':a:false', 'alice:b:true']);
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
    'sdp/requests', 'query?source=all', 'query/values?source=sdp', 'summary?source=all']) {
    assert.equal((await app.request('/api/' + path, { headers }, env)).status, 403, path);
  }
  for (const path of ['snapshot/collect', 'session/schedule', 'sql', 'snapshot/users', 'snapshot/user-status',
    'server/roles', 'sdp/users', 'sdp/requests/edit', 'access']) {
    assert.equal((await app.request('/api/' + path, { method: 'POST', headers }, env)).status, 403, path);
  }
  const noAd = testClient(createApp(pool, { isCollecting: () => false }), env, undefined, { headers });
  assert.equal((await noAd.api.access.$get()).status, 403);
  assert.equal((await noAd.api.access.$post({ json: { username: 'viewer', role: 'system_admin' } })).status, 403);
});

test('System admin 專屬權限 RPC 使用 AD 短帳號，變更後撤銷登入和排程', {
  skip: !process.env.DDP_TEST_POSTGRES,
}, async () => {
  const pool = database();
  try {
    await migrate(pool);
    const { rows: [snapshot] } = await pool.query("INSERT INTO snapshots (status) VALUES ('SUCCESS') RETURNING id");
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

test('管理員登出後不將本機 SDP 查詢範圍沿用至下一個帳號', () => {
  localOperations.value = true;
  source.value = 'all';
  showLogin();
  assert.equal(localOperations.value, false);
  assert.equal(source.value, 'snapshot');
});
