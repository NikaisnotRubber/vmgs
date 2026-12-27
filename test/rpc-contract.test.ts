import assert from 'node:assert/strict';
import test from 'node:test';
import { DetailedError, hc, parseResponse } from 'hono/client';
import type { ExtractSchema } from 'hono/types';
import { testClient } from 'hono/testing';
import { batch, computed, effect, signal } from 'hono/jsx/signal';
import { Pool } from 'pg';
import { Sessions } from '../src/session.ts';
import type { GuiApiApp, GuiApiSchema } from '../src/api-contract.ts';
import { createApp } from '../src/http.ts';
import type { AppType } from '../src/http.ts';
import { bindCheck, bindInput, bindSelect } from '../web-src/signals.ts';

// 編譯期契約保護：確保 `src/http.ts` 的鏈式路由覆蓋前端共享契約 `GuiApiSchema` 的每一條路徑。
type BackendSchema = ExtractSchema<AppType>;
type MissingContractRoutes = Exclude<keyof GuiApiSchema, keyof BackendSchema>;
const _assertNoMissingRoutes: MissingContractRoutes extends never ? true : never = true;
void _assertNoMissingRoutes;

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

  const res = await app.request('http://localhost/api/export.csv?dataset=1', undefined, { peer: '127.0.0.1' });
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
  const options = { isCollecting: () => false, publicOrigin: headers.origin, sqlReader: pool };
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
