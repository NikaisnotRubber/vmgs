import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { database, migrate } from '../src/db.ts';
import { prepareStagingTables } from '../src/sync-merge.ts';
import { serverInventory } from '../src/inventory.ts';
import { collectInto, runSnapshot } from '../src/snapshot.ts';
import { queryGrants, queryUsers, queryValues, searchFilters, memberDetail, memberNames, serverDetail, summary } from '../src/search.ts';
import { editRequest, listRequests, updateUserStatus } from '../src/sdp.ts';
import { Sessions } from '../src/session.ts';
import type { Account, Policy } from '../src/zentera.ts';
import type { ServerScan } from '../src/rpc.ts';
import type { PoolClient } from 'pg';
import type { CollectionProgress } from '../src/snapshot.ts';

const john: Account = { accountKey: 'ad\\john.doe', username: 'john.doe' };
const mary: Account = { accountKey: 'ad\\mary.doe', username: 'mary.doe' };
const localJohn: Account = { accountKey: 'local:vm2\\john.doe', username: 'john.doe' };
const vms = [{ vmId: 'server-1', hostKey: 'vm1', hostname: 'VM1' }, { vmId: 'server-2', hostKey: 'vm2', hostname: 'VM2' }];
const group = { sid: 'S-1-5-21-111-1', name: 'AD\\Remote Group', kind: 'GROUP', type: 2 } as const;
const policies: Policy[] = ['allow-john', 'allow-mary', 'offline-policy'].map((name, i) => ({
  policyId: name, roleId: 'role-' + i, roleName: 'Role ' + i, name, status: 'Active',
  targets: [
    { endServerId: i === 2 ? 'not-in-inventory' : 'server-1', hostKey: 'vm1', hostname: 'VM1' },
    ...(i === 2 ? [] : [{ endServerId: 'server-2', hostKey: 'vm2', hostname: 'VM2' }]),
  ],
}));
const fakeSources = {
  discover: async () => ({ vms, offline: 1, rejected: [], onlineVerified: true }),
  withWindows: async <T>(work: (source: {
    scan: (vm: typeof vms[number]) => Promise<ServerScan>;
    expand: () => Promise<{ users: Account[]; issues: string[] }>;
  }) => Promise<T>) => work({
    scan: async vm => ({
      hostKey: vm.hostKey, address: '192.0.2.1', localSid: 'S-1-5-21-222', adSid: 'S-1-5-21-111',
      timeout: 0, names: new Map(), issues: [],
      principals: vm.hostKey === 'vm1'
        ? [group, { sid: 'S-1-5-21-111-4', name: 'AD\\mary.doe', kind: 'USER', user: mary }]
        : [{ sid: 'S-1-5-21-222-4', name: 'VM2\\john.doe', kind: 'USER', user: localJohn }],
    }),
    expand: async () => ({ users: [john], issues: [] }),
  }),
  loadPolicies: async () => ({ policies, users: [{ ...john, roleIds: ['role-0', 'role-2'] }, { ...mary, roleIds: ['role-1'] }] }),
};

test('VM scan replaces a finished worker while another VM is still waiting', { timeout: 1500 }, async () => {
  const nextVM = { vmId: 'server-3', hostKey: 'vm3', hostname: 'VM3' };
  let releaseSlowVM!: () => void;
  const slowVM = new Promise<void>(resolve => { releaseSlowVM = resolve; });
  let running = 0;
  let maxRunning = 0;
  const progress: Parameters<CollectionProgress>[] = [];
  const db = { query: async () => ({ rows: [] }) } as unknown as PoolClient;
  const result = await collectInto(db, '1', {
    ...fakeSources,
    discover: async () => ({ vms: [...vms, nextVM], offline: 0, rejected: [], onlineVerified: true }),
    withWindows: work => fakeSources.withWindows(windows => work({
      ...windows,
      scan: async vm => {
        maxRunning = Math.max(maxRunning, ++running);
        try {
          if (vm === vms[0]) await slowVM;
          if (vm === vms[1]) throw new Error('fixture timeout');
          if (vm === nextVM) releaseSlowVM();
          return await windows.scan(vm);
        } finally {
          running--;
        }
      },
    })),
  }, (...event) => progress.push(event));
  assert.equal(maxRunning, 2);
  assert.equal(result.status, 'PARTIAL');
  assert.equal(result.diagnostics.failedVms, 1);
  assert.deepEqual(progress.filter(([phase]) => phase === 'SCAN').map(([, counts]) => counts), [
    { processed: 0, total: 3, problems: 0 }, { processed: 1, total: 3, problems: 1 },
    { processed: 2, total: 3, problems: 1 }, { processed: 3, total: 3, problems: 1 },
  ]);
  assert.deepEqual(progress.filter(([phase]) => phase === 'GROUPS').at(-1)?.[1],
    { processed: 1, total: 1, problems: 0 });
});

test('跨批次展開共用群組時，以 VM 與成員類型區隔證據並保留不完整的管理員結果', {
  skip: process.env.DDP_TEST_POSTGRES !== '1',
}, async () => {
  const pool = database();
  const db = await pool.connect();
  try {
    await prepareStagingTables(db);
    const accounts = Array.from({ length: 5001 }, (_, i) => ({ accountKey: 'ad\\u' + i, username: 'u' + i }));
    const result = await collectInto(db, '1', {
      ...fakeSources,
      withWindows: work => fakeSources.withWindows(windows => work({
        scan: async vm => ({
          ...await windows.scan(vm),
          principals: vm === vms[0] ? [group] : [],
          adminPrincipals: vm === vms[1] ? [group] : [],
        }),
        expand: async scan => scan.hostKey === 'vm1'
          ? { users: accounts, issues: [] }
          : { users: [accounts[0]], issues: ['PARTIAL'] },
      })),
    });
    assert.equal(result.status, 'PARTIAL');
    const groups = await db.query(`SELECT vm_id, count(*)::int AS count FROM _stg_rdp_group_users GROUP BY vm_id`);
    assert.deepEqual(groups.rows, [{ vm_id: 'server-1', count: accounts.length }]);
    const admins = await db.query('SELECT vm_id, user_key FROM _stg_vm_admin_group_users');
    assert.deepEqual(admins.rows, [{ vm_id: 'server-2', user_key: accounts[0].accountKey }]);
    const hosts = await db.query('SELECT scan_status, admin_scan_complete FROM _stg_vms ORDER BY vm_id');
    assert.deepEqual(hosts.rows, [
      { scan_status: 'SCANNED', admin_scan_complete: true },
      { scan_status: 'PARTIAL', admin_scan_complete: false },
    ]);
  } finally {
    db.release(true);
    await pool.end();
  }
});

test('完整與部分快照發布前更新查詢統計，發布後可立即查詢帳號與摘要', {
  skip: !process.env.DDP_TEST_POSTGRES,
}, async () => {
  const pool = database();
  try {
    await migrate(pool);
    for (const status of ['SUCCESS', 'PARTIAL'] as const) {
      const sources = status === 'PARTIAL'
        ? {
          ...fakeSources,
          withWindows: <T>(work: Parameters<typeof fakeSources.withWindows<T>>[0]) => fakeSources.withWindows(win => work({
            ...win,
            scan: async vm => {
              const scan = await win.scan(vm);
              return vm.hostKey === 'vm2' ? { ...scan, issues: ['模擬部分掃描警告'] } : scan;
            },
          })),
        }
        : fakeSources;
      const result = await runSnapshot(pool, null, async (db, id) => {
        const collected = await collectInto(db, id, sources);
        return { ...collected, status };
      });
      assert.equal(result.status, status);
      if (!('id' in result)) throw new Error('快照未建立');
      const { id } = result;
      // 立即送出本連線的統計計數，避免依賴背景工作或等待固定秒數。
      await pool.query('SELECT pg_stat_force_next_flush()');
      const { rows } = await pool.query(`SELECT t.relname FROM pg_stat_user_tables t, snapshots s
        WHERE s.id=$1 AND t.schemaname='ddp' AND t.last_analyze BETWEEN s.started_at AND s.finished_at`, [id]);
      const analyzed = new Set(rows.map(row => row.relname));
      for (const table of ['vms', 'users', 'rdp_principals', 'rdp_group_users', 'policies', 'policy_targets',
        'user_policies', 'vm_admin_principals', 'vm_admin_group_users']) {
        assert.ok(analyzed.has(table), `${status} 發布前未更新 ${table} 統計`);
      }
      const [accounts, stats] = await Promise.all([
        queryUsers(pool, id, searchFilters(new URLSearchParams('page_size=1'))),
        summary(pool, id),
      ]);
      assert.equal(accounts.total, 2);
      assert.equal(stats.access_grants, 2);
    }
  } finally { await pool.end(); }
});

test('統計更新失敗時不發布新快照，上一份快照仍可查詢', {
  skip: !process.env.DDP_TEST_POSTGRES,
}, async () => {
  const pool = database();
  try {
    await migrate(pool);
    const previous = await runSnapshot(pool, null, (db, id) => collectInto(db, id, fakeSources));
    assert.equal(previous.status, 'SUCCESS');
    if (!('id' in previous)) throw new Error('快照未建立');

    // 阻擋 ANALYZE，確認包含異動的增量合併完整回滾，上一份即時快照不受影響且失敗紀錄寫入 sync_runs。
    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE ddp.vm_admin_group_users IN SHARE UPDATE EXCLUSIVE MODE');
      const mutatedSources = {
        ...fakeSources,
        discover: async () => ({
          vms: [...vms, { vmId: 'server-blocked', hostKey: 'vm-blocked', hostname: 'VM-BLOCKED' }],
          offline: 1,
          rejected: [],
          onlineVerified: true,
        }),
      };
      const failed = await runSnapshot(pool, null, async (db, id) => {
        const collected = await collectInto(db, id, mutatedSources);
        await db.query("SET lock_timeout = '100ms'");
        return collected;
      });
      assert.equal(failed.status, 'FAILED');
      if (!('id' in failed) || !failed.runId) throw new Error('缺少失敗同步紀錄');
      const { rows } = await pool.query("SELECT status, diagnostics->>'error' AS error FROM sync_runs WHERE id=$1", [failed.runId]);
      assert.deepEqual(rows, [{ status: 'FAILED', error: '快照查詢統計更新失敗' }]);
      assert.equal((await pool.query("SELECT status FROM snapshots WHERE id=$1", [previous.id])).rows[0]?.status, 'SUCCESS');
      assert.equal((await pool.query("SELECT 1 FROM vms WHERE vm_id='server-blocked'")).rowCount, 0);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    assert.equal((await summary(pool, previous.id)).access_grants, 2);
  } finally { await pool.end(); }
});

test('PostgreSQL collection requires the policy, VM, group and user to agree', {
  skip: !process.env.DDP_TEST_POSTGRES,
}, async () => {
  const pool = database();
  try {
    await migrate(pool, process.env.DDP_SQL_PASSWORD);
    const slot = new Date().toISOString();
    const result = await runSnapshot(pool, slot, (db, id) => collectInto(db, id, fakeSources));
    assert.equal(result.status, 'SUCCESS');
    if (!('id' in result)) throw new Error('沒有快照 ID');
    const snapshot = result.id;
    assert.equal((await runSnapshot(pool, slot, (db, id) => collectInto(db, id, fakeSources))).status, 'EXISTS');

    const johnRows = await queryGrants(pool, snapshot, searchFilters(new URLSearchParams('member=john.doe&member_mode=exact')));
    assert.deepEqual(johnRows.rows.map(r => [r.policy_name, r.ps_computer_name, r.group_name]), [['allow-john', 'VM1', 'Remote Group']]);
    assert.equal(johnRows.rows[0].principal_source, 'ActiveDirectory');
    assert.equal(johnRows.rows[0].target_count, 2);
    assert.equal((await memberNames(pool, snapshot, 'server-1', group.sid)).value, 'john.doe');
    assert.equal((await queryGrants(pool, snapshot, searchFilters(new URLSearchParams({ filters: JSON.stringify({target_count:{include:[1]}}) })))).rows.every(row => row.target_count === 1), true);
    const maryRows = await queryGrants(pool, snapshot, searchFilters(new URLSearchParams('member=mary.doe&member_mode=exact')));
    assert.deepEqual(maryRows.rows.map(r => [r.policy_name, r.object_class]), [['allow-mary', 'USER']]);
    const invalid = await queryGrants(pool, snapshot, searchFilters(new URLSearchParams('member=john.doe&policy=allow-mary')));
    assert.equal(invalid.total, 0);
    const accounts = await queryUsers(pool, snapshot, searchFilters(new URLSearchParams('page_size=1')));
    assert.equal(accounts.total, 2);
    assert.equal(accounts.page_count, 2);
    assert.deepEqual(accounts.rows.map(row => [row.member_name, row.relations.length]), [['john.doe', 1]]);
    const selected = await queryUsers(pool, snapshot, searchFilters(new URLSearchParams('member=john.doe&ps=VM1')));
    assert.equal(selected.total, 1);
    assert.equal(selected.rows[0].relations[0].matched, true);
    const candidates = await queryValues(pool, snapshot, new URLSearchParams({ column: 'group_name',
      filters: JSON.stringify({ group_name: { include: ['missing'] } }), member: 'john.doe' }));
    assert.deepEqual(candidates.values, ['Remote Group']);
    const emptyPage = await queryUsers(pool, snapshot, searchFilters(new URLSearchParams('page=3&page_size=1')));
    assert.deepEqual(emptyPage, { ...accounts, page: 3, rows: [] });
    assert.deepEqual(accounts.filter_columns, [
      'member_name', 'ps_computer_name', 'group_name', 'policy_name', 'policy_match_status',
      'target_match_status', 'record_source', 'target_count', 'is_leader', 'is_deputy', 'is_admin',
    ]);
    await assert.rejects(queryValues(pool, snapshot, new URLSearchParams('column=user_key')), /無效的欄位篩選/);
    const orphan = new URLSearchParams({ policy: 'offline-policy', column: 'ps_computer_name' });
    assert.deepEqual((await queryValues(pool, snapshot, orphan)).values, ['VM1']);
    for (const [filter, total] of [
      [{ include: [] }, 0], [{ exclude: [] }, 1], [{ include: [null] }, 1],
      [{ exclude: ['john.doe'] }, 1], [{ exclude: ['john.doe', null] }, 0],
    ] as const) {
      orphan.set('filters', JSON.stringify({ member_name: filter, ps_computer_name: { include: ['VM1'] } }));
      assert.equal((await queryGrants(pool, snapshot, searchFilters(orphan))).total, total);
    }
    const exact = await queryGrants(pool, snapshot, searchFilters(new URLSearchParams('policy=offline-policy')));
    assert.equal(exact.rows[0].target_match_status, 'orphan');
    assert.deepEqual((await memberDetail(pool, snapshot, 'john.doe')).rows.map(r => r.policy_name), ['allow-john']);
    assert.deepEqual((await serverDetail(pool, snapshot, 'vm2')).grants, []);
    const inventory = await serverInventory(pool, snapshot, null);
    assert.deepEqual(inventory.rows.map(row => [row.host_key, row.capacity.access_count]), [['vm1', 2], ['vm2', 0]]);
    assert.deepEqual(inventory.rows[0].capacity, (await serverDetail(pool, snapshot, 'vm1')).capacity);

    // 同一帳號在第二台 VM 有授權時，只有上方帳號搜尋會帶出未命中的關聯。
    await pool.query(`INSERT INTO rdp_principals(snapshot_id, vm_id, sid, principal_name, principal_kind, user_key)
      VALUES ($1, 'server-2', 'fixture-ad-john', 'AD\\john.doe', 'USER', $2)`, [snapshot, john.accountKey]);
    const context = await queryUsers(pool, snapshot, searchFilters(new URLSearchParams('member=john.doe&ps=VM1')));
    assert.deepEqual(context.rows[0].relations.map(row => [row.ps_computer_name, row.matched]), [['VM1', true], ['VM2', false]]);
    const related = await serverInventory(pool, snapshot, 'vm1');
    assert.equal(related.rows[0].host_key, 'vm2');
    assert.equal(related.rows[0].similarity, 0.5);
    const onlyVM = await queryUsers(pool, snapshot, searchFilters(new URLSearchParams('ps=VM1')));
    assert(onlyVM.rows.every(row => row.relations.every(relation => relation.ps_computer_name === 'VM1')));

    const failed = await runSnapshot(pool, null, async db => {
      await db.query("INSERT INTO _stg_vms (vm_id, hostname, host_key, scan_status, issues, admin_scan_complete) VALUES ('partial', 'PARTIAL', 'partial', 'PENDING', '[]', false)");
      throw new Error('模擬故障');
    });
    assert.equal(failed.status, 'FAILED');
    assert.equal((await pool.query("SELECT FROM vms WHERE vm_id = 'partial'")).rowCount, 0);
  } finally {
    await pool.end();
  }
});

test('HTTP serves verified grants, exports and the read-only SQL console for AD sessions', {
  skip: !process.env.DDP_TEST_POSTGRES,
}, async () => {
  const { createApp } = await import('../src/http.ts');
  const { default: ExcelJS } = await import('exceljs');
  const pool = database();
  const reader = database({ ...process.env, DDP_SQL_PASSWORD: 'temporary-test-reader' }, true);
  const directory = createServer((_req, res) => res.end('<dl><dt>帳號</dt><dd>john.doe</dd><dt>CN</dt><dd>Demo User</dd><dt>FirstName</dt><dd>Demo</dd><dt>LastName</dt><dd>User</dd></dl>'));
  await new Promise<void>(resolve => directory.listen(0, '127.0.0.1', resolve));
  const directoryAddress = directory.address();
  if (!directoryAddress || typeof directoryAddress === 'string') throw new Error('測試人員目錄未啟動');
  const operatorToken = 'temporary-test-operator';
  let started = false;
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const app = createApp(pool, {
    systemAdmin: 'john.doe', domain: 'ad', operatorToken, sqlReader: reader,
    profile: { domain: 'ad', url: new URL('http://127.0.0.1:' + directoryAddress.port) },
    isCollecting: () => started,
    collection: {
      sessions: new Sessions(),
      verify: async credentials => {
        assert.deepEqual(credentials, { username: 'john.doe', password: 'fixture-password' });
      },
      start: credentials => {
        assert.deepEqual(credentials, { username: 'john.doe', password: 'fixture-password' });
        if (started) return null;
        started = true;
        return gate.then(() => runSnapshot(pool, null, (db, id) => collectInto(db, id, fakeSources)))
          .finally(() => { started = false; });
      },
    },
  });
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    await migrate(pool, 'temporary-test-reader');
    const result = await runSnapshot(pool, null, (db, id) => collectInto(db, id, fakeSources));
    if (!('id' in result) || result.status !== 'SUCCESS') throw new Error('快照未建立');
    server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch: (request, server) => app.fetch(request, { peer: server.requestIP(request)?.address }),
    });
    const origin = 'http://127.0.0.1:' + server.port;
    const at = (path: string) => origin + path;
    const login = await fetch(at('/api/session/login'), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ username: 'john.doe', password: 'fixture-password' }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    assert(cookie);
    const go = (path: string) => fetch(at(path), { headers: { cookie } });
    const home = await go('/');
    assert.match(await home.text(), /授權查詢/);
    assert.equal((await go('/api/health')).status, 200);
    assert.equal((await go('/credentials.json')).status, 404);
    assert.equal((await go('/api/sdp/sync')).status, 404);
    const filters = '?dataset=' + result.id + '&member=john.doe&member_mode=exact';
    const response = await (await go('/api/query' + filters)).json();
    assert.deepEqual(response.rows.map((row: { policy_name: string }) => row.policy_name), ['allow-john']);
    const grouped = await (await go('/api/query' + filters + '&view=users')).json();
    assert.equal(grouped.total, 1);
    assert.equal(grouped.rows[0].relations[0].policy_name, 'allow-john');
    assert.equal((await go('/api/query' + filters + '&source=all')).status, 403);
    assert.equal((await fetch(at('/api/query' + filters + '&source=all'), { headers: {cookie, 'X-SDP-Request': '1'} })).status, 200);
    const legacy = await (await go('/api/member-profile?dataset=' + result.id + '&key=john.doe')).json();
    assert.equal(legacy.profile.name, 'Demo User');
    assert.equal(legacy.profile.firstName, undefined);
    const profileBody = JSON.stringify({dataset: result.id, accounts: [john.accountKey]});
    const profileHeaders = {'Content-Type': 'application/json', Origin: origin, cookie};
    assert.equal((await fetch(at('/api/snapshot/users'), { method: 'POST', headers: profileHeaders, body: profileBody })).status, 403);
    const localProfile = await fetch(at('/api/snapshot/users'), {method: 'POST', headers: {...profileHeaders, 'X-SDP-Request': '1'}, body: profileBody});
    assert.equal(localProfile.status, 200);
    assert.equal((await localProfile.json()).users[john.accountKey].firstName, 'Demo');
    const reports = await (await go('/api/reports/orphans?dataset=' + result.id)).json();
    assert.deepEqual(reports.rows.map((row: { target_server_raw: string }) => row.target_server_raw), ['VM1']);
    const localExport = (path: string) => fetch(at(path), { headers: { cookie, 'X-SDP-Request': '1' } });
    const redacted = await (await go('/api/export.csv' + filters)).text();
    assert.doesNotMatch(redacted, /UserDemo/);
    const csv = await (await localExport('/api/export.csv' + filters)).text();
    assert.match(csv, /"john.doe","UserDemo","","","Remote Group","allow-john","VM1"/);
    assert.doesNotMatch(csv, /allow-mary/);
    const xlsx = await localExport('/api/export.xlsx' + filters);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await xlsx.arrayBuffer());
    const rows = workbook.getWorksheet('access_grant');
    assert.equal(rows?.rowCount, 2);
    assert.equal(rows?.getCell('B2').text, 'UserDemo');
    assert.equal(rows?.getCell('L2').text, '未知');
    const masked = new ExcelJS.Workbook();
    await masked.xlsx.load(await (await go('/api/export.xlsx' + filters)).arrayBuffer());
    assert.equal(masked.getWorksheet('access_grant')?.getCell('B2').text, '');
    assert.deepEqual([rows?.getCell('A2').text, rows?.getCell('F2').text], ['john.doe', 'allow-john']);

    const paged = new URLSearchParams({
      dataset: result.id, member: 'AD\\john.doe，mary.doe', member_mode: 'exact', page_size: '1', page: '2',
    });
    const secondPage = await (await go('/api/query?' + paged)).json();
    assert.equal(secondPage.total, 2);
    assert.deepEqual(secondPage.rows.map((row: { member_name: string }) => row.member_name), ['mary.doe']);
    const exported = await (await go('/api/export.csv?' + paged)).text();
    assert.deepEqual(exported.trim().split('\r\n').slice(1).map(line => line.split(',')[0]), ['"john.doe"', '"mary.doe"']);

    const post = (path: string, body: unknown, token?: string) => fetch(at(path), {
      method: 'POST', headers: {
        'Content-Type': 'application/json', Origin: origin, cookie,
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      body: JSON.stringify(body),
    });
    for (const role of ['leader', 'deputy', null]) {
      const saved = await post('/api/server/roles', {
        dataset: result.id, host_key: 'VM1', user_key: john.accountKey, role,
      });
      assert.equal(saved.status, 200);
      const { roles } = await saved.json();
      const detail = await (await go('/api/server?dataset=' + result.id + '&key=VM1')).json();
      assert.deepEqual(detail.roles, roles);
      if (role === null) {
        assert.deepEqual(roles, []);
      } else {
        const updated_at = new Date(roles[0].updated_at).toISOString();
        assert.deepEqual(roles, [{ user_key: john.accountKey, username: john.username, role, updated_at }]);
      }
      const { rows } = await (await go('/api/query' + filters)).json();
      const member = await (await go('/api/member?dataset=' + result.id + '&key=john.doe')).json();
      assert.deepEqual([member.rows[0].is_leader, member.rows[0].is_deputy, member.rows[0].is_admin],
        [role === 'leader', role === 'deputy', null]);
      assert.deepEqual([rows[0].is_leader, rows[0].is_deputy], [role === 'leader', role === 'deputy']);
    }
    assert.equal((await post('/api/snapshot/collect', {}, 'invalid')).status, 403);
    const accepted = await post('/api/snapshot/collect', {}, operatorToken);
    assert.equal(accepted.status, 202);
    const { jobId } = await accepted.json();
    const jobUrl = '/api/snapshot/collect/' + jobId;
    assert.deepEqual(await (await go(jobUrl)).json(), { status: 'RUNNING' });
    assert.equal((await post('/api/snapshot/collect', {}, operatorToken)).status, 409);
    release();
    let job = await (await go(jobUrl)).json();
    for (let attempt = 0; job.status === 'RUNNING' && attempt < 100; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      job = await (await go(jobUrl)).json();
    }
    assert.equal(job.status, 'SUCCESS');
    assert.equal(job.id, result.id);
    assert.ok(job.runId);
    const datasetList = await (await go('/api/datasets')).json();
    assert.equal(datasetList.datasets.length, 1);
    assert.equal(datasetList.datasets[0].id, result.id);
    const statusInfo = await (await go('/api/status')).json();
    assert.ok(statusInfo.runs.length >= 2);
    const manual = await (await go('/api/query?dataset=' + job.id + '&member=john.doe&member_mode=exact')).json();
    assert.deepEqual(manual.rows.map((row: { policy_name: string }) => row.policy_name), ['allow-john']);
    assert.equal((await post('/api/sql', { sql: 'SELECT 1' }, 'invalid')).status, 403);
    const sql = await post('/api/sql', { sql: "SELECT current_user, current_setting('transaction_read_only')" });
    assert.equal(sql.status, 200);
    assert.deepEqual((await sql.json()).rows, [['ddp_sql_reader', 'on']]);
    const limited = await post('/api/sql', { sql: 'SELECT generate_series(1,4)', limit: 2 }, operatorToken);
    assert.equal(limited.status, 200);
    assert.deepEqual((await limited.json()).rows, [[1],[2]]);
    assert.equal((await post('/api/sql', { sql: 'SELECT * FROM snapshot_user_sdp' }, operatorToken)).status, 400);
    assert.equal((await post('/api/sql', { sql: 'SELECT * FROM vm_job_limits' }, operatorToken)).status, 400);
    assert.equal((await post('/api/sql', { sql: 'SELECT * FROM v_access_grant; DELETE FROM vms' }, operatorToken)).status, 400);
  } finally {
    release();
    await server?.stop(true);
    directory.close();
    await Promise.all([pool.end(), reader.end()]);
  }
});

test('Existing SDP data, edits and cross-snapshot status keep pending requests outside authorization', {
  skip: !process.env.DDP_TEST_POSTGRES,
}, async () => {
  const pool = database();
  try {
    await migrate(pool);
    const first = await runSnapshot(pool, null, (db, id) => collectInto(db, id, fakeSources));
    if (!('id' in first)) throw new Error('快照未建立');
    const candidate = { account: 'john.doe', bg: 'TEST', bu: 'Test BU', vm: 'VM1',
      policy_name: 'Requested Role', group_name: 'Requested Group', nb_hostnames: ['NB1', 'nb1', 'NB2'] };
    await pool.query(`INSERT INTO sdp_user (snapshot_id,user_key,account,bg,nb_hostnames) VALUES ($1,$2,'john.doe','TEST',ARRAY['NB1','NB2'])`, [first.id, john.accountKey]);
    await pool.query(`INSERT INTO sdp_vm VALUES ($1,'vm1','VM1'),($1,'vm2','VM2')`, [first.id]);
    await pool.query(`INSERT INTO sdp_request (snapshot_id,request_id,user_key,bg,bu,host_key)
      VALUES ($1,'0001',$2,'TEST','Test BU','vm1'),($1,'0002',$2,'TEST','Test BU','vm2')`, [first.id, john.accountKey]);
    await pool.query(`INSERT INTO sdp_request_match (request_fk,policy_name,group_name)
      SELECT id,'Requested Role','Requested Group' FROM sdp_request WHERE snapshot_id=$1`, [first.id]);
    assert.equal((await summary(pool, first.id, true)).sdp_pairs, 2);
    assert.equal((await queryGrants(pool, first.id, searchFilters(new URLSearchParams('source=sdp')))).total, 2);
    assert.equal((await queryGrants(pool, first.id, searchFilters(new URLSearchParams('source=all&target_match_status=matched_exact')))).rows.some(row => row.record_source === 'sdp_request'), false);
    assert.deepEqual((await memberDetail(pool, first.id, 'john.doe')).rows.map(row => row.policy_name), ['allow-john']);

    const row = (await listRequests(pool, first.id)).rows[0];
    await editRequest(pool, first.id, row.edit, {...candidate, vm: row.hostname, nb_hostnames: ['NB3']}, 'ad', '');
    assert((await listRequests(pool, first.id)).rows.every(item => item.nb_hostnames.join(',') === 'NB3'));
    await assert.rejects(() => editRequest(pool, first.id, row.edit, candidate, 'ad', ''), /申請已變更/);

    await assert.rejects(() => updateUserStatus(pool, first.id, john.accountKey, 'Pending', 'Active', null), /必須填寫/);
    await updateUserStatus(pool, first.id, john.accountKey, 'Pending', 'Active', '2026-12-19', { loaStartDate: '2026-12-18' });
    await assert.rejects(() => updateUserStatus(pool, first.id, john.accountKey, 'Inactive', 'Active', null), /已變更/);
    const second = await runSnapshot(pool, null, (db, id) => collectInto(db, id, fakeSources));
    if (!('id' in second)) throw new Error('快照未建立');
    assert.equal(second.id, first.id);
    const userFilter = searchFilters(new URLSearchParams('member=john.doe'));
    const user = (await queryUsers(pool, second.id, userFilter, true)).rows[0];
    assert.equal(user.status, 'Pending');
    assert.equal(user.loa_start_date, '2026-12-18');
    assert.equal(user.loa_end_date, '2026-12-19');
    assert.deepEqual(user.sdp_request_ids, ['0001', '0002']);
    assert.deepEqual(user.nb_hostnames, ['NB3']);
    assert.equal((await queryUsers(pool, second.id, userFilter)).rows[0].sdp_request_ids, undefined);
    await updateUserStatus(pool, second.id, john.accountKey, 'Active', 'Pending', null);
    assert.equal((await queryUsers(pool, first.id, userFilter)).rows[0].loa_start_date, null);
    assert.equal((await queryUsers(pool, first.id, userFilter)).rows[0].loa_end_date, null);

    await pool.query(`DELETE FROM sdp_request WHERE snapshot_id=$1 AND request_id='0001'`, [first.id]);
    assert.equal((await listRequests(pool, first.id)).rows.length, 1);
    await pool.query(`DELETE FROM sdp_request WHERE snapshot_id=$1`, [first.id]);
    await pool.query(`INSERT INTO sdp_import_state (snapshot_id) VALUES ($1)`, [first.id]);
    const third = await runSnapshot(pool, null, (db, id) => collectInto(db, id, fakeSources));
    if (!('id' in third)) throw new Error('快照未建立');
    assert.equal(third.id, first.id);
    assert.equal((await queryUsers(pool, third.id, userFilter, true)).rows[0].sdp_request_ids, null);
    assert.equal((await pool.query('SELECT count(*)::int AS cnt FROM snapshots WHERE is_live')).rows[0]?.cnt, 1);
    const runIds = (await pool.query<{ id: string }>('SELECT id FROM sync_runs WHERE id = ANY($1::bigint[])', [[first.runId, second.runId, third.runId]])).rows;
    assert.equal(runIds.length, 3);
  } finally { await pool.end(); }
});

test('v1 uses scoped read-only snapshots and preserves candidate evidence for all nine endpoints', {
  skip: !process.env.DDP_TEST_POSTGRES,
}, async () => {
  const { createHash } = await import('node:crypto');
  const { createApp } = await import('../src/http.ts');
  const { serviceAccounts } = await import('../src/integration/accounts.ts');
  const { integrationDatabase } = await import('../src/db.ts');
  const pool = database();
  const reader = integrationDatabase({ ...process.env, DDP_INTEGRATION_DB_PASSWORD: 'temporary-integration-reader' });
  try {
    await migrate(pool, undefined, 'temporary-integration-reader');
    const result = await runSnapshot(pool, null, (db,id) => collectInto(db,id,fakeSources));
    if (!('id' in result)) throw new Error('快照未建立');
    const name = 'snapshot-' + result.id;
    const token = 'fixture-integration';
    const scopes = ['snapshot:read','directory:read','people:read','sdp:read'];
    const accounts = serviceAccounts(JSON.stringify([
      { id: 'fixture', token_sha256: createHash('sha256').update(token).digest('hex'), scopes, datasets: [name,'snapshot-9223372036854775807'], expires_at: '2099-01-01T00:00:00Z' },
      { id: 'directory', token_sha256: createHash('sha256').update('fixture-directory').digest('hex'), scopes: ['directory:read'], datasets: [], expires_at: '2099-01-01T00:00:00Z' },
      { id: 'snapshot', token_sha256: createHash('sha256').update('fixture-snapshot').digest('hex'), scopes: ['snapshot:read'], datasets: [name], expires_at: '2099-01-01T00:00:00Z' },
    ]));
    const app = createApp(pool, { isCollecting: () => false, integration: { pool: reader, accounts, domain: 'ad', dnsSuffix: 'example.test' } });
    const request = (path: string, payload?: unknown, access = token, method = payload === undefined ? 'GET' : 'POST', peer = '127.0.0.1') =>
      app.request('/api/v1' + path, { method, headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json', 'X-Request-Id': 'untrusted' },
        ...(payload === undefined ? {} : {body: JSON.stringify(payload)}) }, { peer });
    const health = await request('/health');
    assert.equal(health.status,200);
    const healthBody = await health.json();
    assert.equal(healthBody.trace_id, health.headers.get('x-request-id'));
    assert.notEqual(healthBody.trace_id,'untrusted');
    assert.equal((await request('/health',undefined,'bad')).status,401);
    assert.equal((await request('/health',undefined,token,'HEAD')).status,405);
    assert.equal((await request('/health',undefined,token,'GET','192.0.2.1')).status,403);
    assert.equal((await request('/health',undefined,'fixture-directory')).status,200);
    assert.equal((await request('/datasets',undefined,'fixture-directory')).status,403);
    const list = await (await request('/datasets')).json();
    assert.equal(list.datasets.length,1);
    assert.equal(list.datasets[0].name,name);
    const snapshot_revision = list.datasets[0].revision;
    const path = '/datasets/' + name;
    const lookups = [
      {id:'member',kind:'member',value:'john.doe'},
      {id:'supervisor',kind:'supervisor',value:'AD\\john.doe'},
      {id:'host',kind:'host',value:'VM1.example.test',conditions:{groups:['Remote Group'],members:['john.doe']}},
      {id:'group',kind:'group',value:'Remote Group',conditions:{members:['john.doe']}},
      {id:'local',kind:'host',value:'vm2'},
      {id:'page',kind:'member',value:'john.doe',page:2,page_size:1},
    ];
    const grants = await request(path + '/grant-lookups',{snapshot_revision,lookups});
    assert.equal(grants.status,200,await grants.clone().text());
    const data = await grants.json();
    assert.deepEqual(data.results.map((r: {id:string}) => r.id),lookups.map(l => l.id));
    assert.deepEqual(data.results[0].rows.map((r: {policy_name:string}) => r.policy_name),['allow-john']);
    for (const i of [1,2,3]) assert.deepEqual(data.results[i].rows.map((r: {policy_name:string}) => r.policy_name),['allow-john','allow-mary']);
    assert.equal(data.results[4].total,0);
    assert.equal(data.results[5].status,'found');
    assert.deepEqual(data.results[5].rows,[]);
    assert.equal((await request(path + '/grant-lookups',{snapshot_revision:'00000000-0000-0000-0000-000000000000',lookups})).status,409);
    assert.equal((await request('/datasets/snapshot-999/grant-lookups',{snapshot_revision,lookups})).status,403);
    assert.equal((await request('/datasets/snapshot-9223372036854775807/grant-lookups',{snapshot_revision,lookups})).status,404);
    assert.equal((await request(path + '/grant-lookups',{snapshot_revision,lookups:[lookups[0],lookups[0]]})).status,400);
    const relationsResponse = await request(path + '/relations/search',{snapshot_revision,filters:{accounts:['john.doe']},account_scope:'policy_membership'});
    assert.equal(relationsResponse.status,200,await relationsResponse.clone().text());
    assert.equal((await relationsResponse.json()).rows.length,1);
    const membershipsResponse = await request(path + '/rdp-memberships/search',{snapshot_revision,filters:{hosts:['VM1','missing'],has_policy:true}});
    assert.equal(membershipsResponse.status,200,await membershipsResponse.clone().text());
    const memberData = await membershipsResponse.json();
    assert.equal(memberData.total,2);
    assert.equal('observed_at' in memberData, false);
    assert.equal(memberData.host_results[1].vm_id,null);
    const membershipPage = async (page: number) => (await request(path + '/rdp-memberships/search', {
      snapshot_revision, filters: { hosts: ['vm1.example.test', 'missing'], has_policy: true }, page, page_size: 1,
    })).json();
    for (const page of [1, 2, 3]) {
      const part = await membershipPage(page);
      assert.deepEqual(part.rows, memberData.rows.slice(page - 1, page));
      assert.deepEqual(part.host_results, memberData.host_results);
      assert.deepEqual([part.page, part.page_size, part.total, part.has_more], [page, 1, 2, page === 1]);
    }
    const targets = await request(path + '/policy-targets/search',{snapshot_revision,filters:{target_match_statuses:['orphan']}});
    assert.equal(targets.status,200,await targets.clone().text());
    assert.equal((await targets.json()).total,1);
    const orphanHost = { snapshot_revision, filters: { hosts: ['VM1.example.test'], target_match_statuses: ['orphan'] } };
    const byTarget = await (await request(path + '/policy-targets/search', orphanHost)).json();
    const byVM = await (await request(path + '/relations/search', orphanHost)).json();
    assert.equal(byTarget.total, 1);
    assert.equal(byVM.total, 0);
    const orphanPrincipal = await (await request(path + '/relations/search', {
      snapshot_revision, filters: { object_classes: [null, 'Group'], target_match_statuses: ['orphan'] },
    })).json();
    assert.equal(orphanPrincipal.total, 1);
    assert.equal(orphanPrincipal.rows[0].object_class, null);
    const users = await request(path + '/snapshot-users/lookups',{snapshot_revision,accounts:['john.doe','missing']});
    assert.equal(users.status,200,await users.clone().text());
    const people = await users.json();
    assert(Number.isFinite(Date.parse(people.observed_at)));
    assert.deepEqual(people.rows.map((r: {found:boolean}) => r.found),[true,false]);
    assert.equal((await request(path + '/snapshot-users/lookups',{snapshot_revision,accounts:['john.doe']},'fixture-snapshot')).status,403);
    await pool.query('DELETE FROM sdp_request WHERE snapshot_id=$1', [result.id]);
    await pool.query('DELETE FROM sdp_user WHERE snapshot_id=$1', [result.id]);
    await pool.query('DELETE FROM sdp_vm WHERE snapshot_id=$1', [result.id]);
    await pool.query('DELETE FROM sdp_import_state WHERE snapshot_id=$1', [result.id]);
    const emptySdp = await request(path + '/sdp-requests/search',{snapshot_revision,filters:{accounts:['john.doe']}});
    assert.equal(emptySdp.status,200,await emptySdp.clone().text());
    const pending = await emptySdp.json();
    assert(Number.isFinite(Date.parse(pending.observed_at)));
    assert.equal(pending.total, 0);
    await pool.query(`INSERT INTO sdp_user (snapshot_id,user_key,account,bg,nb_hostnames) VALUES ($1,$2,'john.doe','TEST',ARRAY['NB1','NB2'])`, [result.id,john.accountKey]);
    await pool.query(`INSERT INTO sdp_vm VALUES ($1,'vm1','VM1')`,[result.id]);
    await pool.query(`INSERT INTO sdp_request (snapshot_id,request_id,user_key,bg,bu,host_key) VALUES ($1,'000007',$2,'TEST','BU','vm1')`,[result.id,john.accountKey]);
    await pool.query(`INSERT INTO sdp_request_match (request_fk,policy_name,group_name) SELECT id,'pending-role','pending-group' FROM sdp_request WHERE snapshot_id=$1`,[result.id]);
    const sdp = await request(path + '/sdp-requests/search',{snapshot_revision,filters:{request_ids:['000007'],accounts:['john.doe']}});
    assert.equal(sdp.status,200,await sdp.clone().text());
    const sdpRows = (await sdp.json()).rows;
    assert.equal(sdpRows.length,1);
    assert.equal(sdpRows[0].request_id,'000007');
    assert.equal(sdpRows[0].nb_hostname,'NB1 / NB2');
    assert.equal(sdpRows[0].request_state,'pending_activation');
    assert.equal(sdpRows[0].version,undefined);
    const afterSdp = await (await request(path + '/grant-lookups',{snapshot_revision,lookups})).json();
    assert.deepEqual(afterSdp.results,data.results);
    const directory = await request('/directory/lookups',{lookups:[{id:'new',kind:'account',value:'new.user'}]});
    assert.equal(directory.status,200);
    assert.equal((await directory.json()).results[0].status,'unavailable');
    await assert.rejects(reader.query("UPDATE snapshots SET status='FAILED'"));
  } finally {
    await Promise.all([pool.end(),reader.end()]);
  }
});

test('Administrator 只有完整採集能證明「否」，舊快照與失敗為未知，部分結果保留正向證據', {
  skip: !process.env.DDP_TEST_POSTGRES,
}, async () => {
  const pool = database();
  try {
    await migrate(pool);
    for (const mode of ['legacy', 'failed', 'empty', 'partial', 'complete'] as const) {
      const adminGroup = { ...group, sid: 'S-1-5-21-111-9', name: 'AD\\Admins' };
      const result = await runSnapshot(pool, null, (db, id) => collectInto(db, id, {
        ...fakeSources,
        withWindows: work => fakeSources.withWindows(windows => work({
          scan: async vm => {
            const scan = await windows.scan(vm);
            if (mode !== 'legacy') scan.adminPrincipals = mode === 'partial' || mode === 'complete' ? [adminGroup] : [];
            if (mode === 'failed') scan.issues.push('ADMIN_RPC_FAILED');
            return scan;
          },
          expand: async (_, target) => target.sid === adminGroup.sid
            ? { users: [john], issues: mode === 'partial' ? ['GROUP_RPC_FAILED'] : [] }
            : windows.expand(),
        })),
      }));
      if (!('id' in result)) throw new Error('快照未建立');
      const complete = mode === 'complete' || mode === 'empty';
      const positive = mode === 'complete' || mode === 'partial';
      const detail = await serverDetail(pool, result.id, 'vm1');
      assert.equal(detail.vm?.admin_scan_complete, complete, mode);
      assert.equal((await memberDetail(pool, result.id, 'john.doe')).rows[0].is_admin, positive ? true : complete ? false : null, mode);
      assert.equal((await memberDetail(pool, result.id, 'mary.doe')).rows[0].is_admin, complete ? false : null, mode);
      for (const expected of [true, false, null]) {
        const params = new URLSearchParams({ member: 'mary.doe', filters: JSON.stringify({ is_admin: { include: [expected] } }) });
        assert.equal((await queryGrants(pool, result.id, searchFilters(params))).total, Number(expected === (complete ? false : null)), mode);
      }
    }
  } finally {
    await pool.end();
  }
});

test('migration 011 預計算精確去重使用者摘要並以觸發器維護 member_count 與 host_results 去重', {
  skip: !process.env.DDP_TEST_POSTGRES,
}, async () => {
  const { memberships } = await import('../src/integration/queries.ts');
  const pool = database();
  try {
    await migrate(pool);
    const result = await runSnapshot(pool, null, (db, id) => collectInto(db, id, fakeSources));
    if (!('id' in result)) throw new Error('快照未建立');

    // 驗證預計算摘要表已寫入，且精確區分授權使用者（Policy ∩ Windows）與全部 Windows 成員（AD / 本機）
    const cached = await pool.query<{
      authorized_users: number;
      members: number;
      ad_members: number;
      local_members: number;
    }>(
      'SELECT authorized_users, members, ad_members, local_members FROM snapshot_summary WHERE snapshot_id=$1',
      [result.id],
    );
    assert.equal(cached.rows.length, 1);
    const s = await summary(pool, result.id, false);
    assert.equal(s.authorized_users, 2); // john.doe + mary.doe
    assert.equal(s.ad_members, 2);
    assert.equal(s.local_members, 1); // local:vm2\mary.doe
    assert.equal(s.members, 3);
    assert.deepEqual(cached.rows[0], {
      authorized_users: 2,
      members: 3,
      ad_members: 2,
      local_members: 1,
    });

    // 驗證 rdp_principals.member_count 觸發器在 INSERT / DELETE 時保持精確
    const before = await pool.query<{ member_count: number }>(
      `SELECT member_count FROM rdp_principals WHERE snapshot_id=$1 AND vm_id='server-1' AND sid=$2`,
      [result.id, group.sid],
    );
    assert.equal(before.rows[0]?.member_count, 1);
    await pool.query(
      `INSERT INTO rdp_group_users (snapshot_id, vm_id, group_sid, user_key) VALUES ($1, 'server-1', $2, $3)`,
      [result.id, group.sid, mary.accountKey],
    );
    const afterIns = await pool.query<{ member_count: number }>(
      `SELECT member_count FROM rdp_principals WHERE snapshot_id=$1 AND vm_id='server-1' AND sid=$2`,
      [result.id, group.sid],
    );
    assert.equal(afterIns.rows[0]?.member_count, 2);
    await pool.query(
      `DELETE FROM rdp_group_users WHERE snapshot_id=$1 AND vm_id='server-1' AND group_sid=$2 AND user_key=$3`,
      [result.id, group.sid, mary.accountKey],
    );
    const afterDel = await pool.query<{ member_count: number }>(
      `SELECT member_count FROM rdp_principals WHERE snapshot_id=$1 AND vm_id='server-1' AND sid=$2`,
      [result.id, group.sid],
    );
    assert.equal(afterDel.rows[0]?.member_count, 1);

    // 驗證 memberships() 對重複輸入主機去重 host_results
    const { membershipsBodySchema } = await import('../src/integration/schemas.ts');
    const v = await import('valibot');
    const memInput = v.parse(membershipsBodySchema, {
      snapshot_revision: '00000000-0000-0000-0000-000000000000',
      filters: { hosts: ['VM1', 'vm1.example.test', 'missing', 'MISSING'] },
      page: 1,
      page_size: 50,
    });
    const mem = await memberships(pool, result.id, memInput, { domain: 'ad', dnsSuffix: 'example.test' });
    assert.equal(mem.host_results?.length, 2);
    assert.deepEqual(mem.host_results?.map(item => item.server_key), ['VM1', 'MISSING']);
  } finally {
    await pool.end();
  }
});

test('migration 012 物化 snapshot_grants 與原始交集完全一致，支援即時幹部疊加、異動失效保護與失敗清除', {
  skip: !process.env.DDP_TEST_POSTGRES,
}, async () => {
  const { updateServerRole } = await import('../src/search.ts');
  const pool = database();
  try {
    await migrate(pool);
    const result = await runSnapshot(pool, null, (db, id) => collectInto(db, id, fakeSources));
    if (!('id' in result)) throw new Error('快照未建立');

    // 1. 發布後自動完成物化，且 snapshot_grants 與未物化即時視圖完全一致
    const flag = await pool.query<{ grants_materialized: boolean }>(
      'SELECT grants_materialized FROM snapshots WHERE id=$1',
      [result.id],
    );
    assert.equal(flag.rows[0]?.grants_materialized, true);

    const materializedGrants = (await pool.query(
      `SELECT policy_id, target_server_raw, vm_id, rdp_id, user_key, policy_match_status, target_match_status
       FROM v_access_grant WHERE snapshot_id=$1
       ORDER BY policy_id, target_server_raw NULLS FIRST, vm_id NULLS FIRST, rdp_id NULLS FIRST, user_key NULLS FIRST`,
      [result.id],
    )).rows;
    assert.ok(materializedGrants.length > 0);

    // 暫時關閉旗標比對未物化 fallback 結果，驗證兩條路徑逐列相等
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE snapshots SET grants_materialized=false WHERE id=$1', [result.id]);
      const liveGrants = (await client.query(
        `SELECT policy_id, target_server_raw, vm_id, rdp_id, user_key, policy_match_status, target_match_status
         FROM v_access_grant WHERE snapshot_id=$1
         ORDER BY policy_id, target_server_raw NULLS FIRST, vm_id NULLS FIRST, rdp_id NULLS FIRST, user_key NULLS FIRST`,
        [result.id],
      )).rows;
      assert.deepEqual(materializedGrants, liveGrants);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    // 2. 更新 VM 幹部角色不影響 grants_materialized，且即時反映於 v_explorer_grant
    await updateServerRole(pool, result.id, { dataset: result.id, host_key: 'vm1', user_key: john.accountKey, role: 'leader' }, 'ad');
    const afterRoleFlag = await pool.query<{ grants_materialized: boolean }>(
      'SELECT grants_materialized FROM snapshots WHERE id=$1',
      [result.id],
    );
    assert.equal(afterRoleFlag.rows[0]?.grants_materialized, true);
    const roleCheck = await queryUsers(pool, result.id, searchFilters(new URLSearchParams('member=john.doe')));
    assert.equal(roleCheck.rows[0]?.relations.some(r => r.ps_computer_name === 'VM1' && r.is_leader), true);

    // 3. 若測試或維運直接異動原始證據表，防禦性觸發器自動失效物化旗標並立即切換回即時檢視
    await pool.query(
      `INSERT INTO rdp_principals (snapshot_id, vm_id, sid, principal_name, principal_kind, user_key, principal_source)
       VALUES ($1, 'server-2', 'S-1-5-21-999-888', 'AD\\john.doe', 'USER', $2, 'ActiveDirectory')`,
      [result.id, john.accountKey],
    );
    const invalidatedFlag = await pool.query<{ grants_materialized: boolean }>(
      'SELECT grants_materialized FROM snapshots WHERE id=$1',
      [result.id],
    );
    assert.equal(invalidatedFlag.rows[0]?.grants_materialized, false);
    const afterMutate = await queryUsers(pool, result.id, searchFilters(new URLSearchParams('member=john.doe')));
    assert.deepEqual(afterMutate.rows[0]?.relations.map(r => r.ps_computer_name), ['VM1', 'VM2']);

    // 4. 失敗同步僅於 sync_runs 紀錄 FAILED，不影響既有即時快照；下一次成功同步可自動修復物化旗標與交集
    const failed = await runSnapshot(pool, null, async () => {
      throw new Error('forced failure');
    });
    assert.equal(failed.status, 'FAILED');
    if ('runId' in failed && failed.runId) {
      const failedRun = await pool.query<{ status: string }>(
        'SELECT status FROM sync_runs WHERE id=$1',
        [failed.runId],
      );
      assert.equal(failedRun.rows[0]?.status, 'FAILED');
    }
    const healed = await runSnapshot(pool, null, (db, id) => collectInto(db, id, fakeSources));
    assert.equal(healed.status, 'SUCCESS');
    const healedState = await pool.query<{ grants_materialized: boolean }>(
      'SELECT grants_materialized FROM snapshots WHERE id=$1',
      [result.id],
    );
    assert.equal(healedState.rows[0]?.grants_materialized, true);
  } finally {
    await pool.end();
  }
});

test('單一快照增量同步：無異動快路徑、實體增刪改、主機名互換、principal_kind 切換、失敗回滾與 /api/sync/changes API', {
  skip: !process.env.DDP_TEST_POSTGRES,
}, async () => {
  const { createApp } = await import('../src/http.ts');
  const pool = database();
  try {
    await migrate(pool);
    // 清空先前測試殘留快照與紀錄，從零驗證單一即時快照不變量
    await pool.query('TRUNCATE snapshots, sync_runs CASCADE');

    // 1. 首次建立單一即時快照
    const first = await runSnapshot(pool, null, (db, id) => collectInto(db, id, fakeSources));
    assert.equal(first.status, 'SUCCESS');
    if (!('id' in first) || !first.runId) throw new Error('首次同步未完成');
    assert.equal((await pool.query('SELECT count(*)::int AS cnt FROM snapshots')).rows[0]?.cnt, 1);
    const rev1 = (await pool.query<{ revision: string; is_live: boolean }>('SELECT revision, is_live FROM snapshots WHERE id=$1', [first.id])).rows[0];
    assert.equal(rev1?.is_live, true);
    assert.equal(first.changeSummary?.initial_sync, true);

    // 2. 相同資料再次同步：走無異動快路徑，不旋轉 revision、不寫 sync_changes、snapshots 仍為 1 筆
    const second = await runSnapshot(pool, null, (db, id) => collectInto(db, id, fakeSources));
    assert.equal(second.status, 'SUCCESS');
    if (!('id' in second) || !second.runId) throw new Error('無異動同步未完成');
    assert.equal(second.id, first.id);
    assert.equal(second.changeSummary?.total_changes, 0);
    assert.equal((await pool.query('SELECT count(*)::int AS cnt FROM snapshots')).rows[0]?.cnt, 1);
    const rev2 = (await pool.query<{ revision: string; grants_materialized: boolean }>('SELECT revision, grants_materialized FROM snapshots WHERE id=$1', [first.id])).rows[0];
    assert.equal(rev2?.revision, rev1?.revision);
    assert.equal(rev2?.grants_materialized, true);
    assert.equal((await pool.query('SELECT count(*)::int AS cnt FROM sync_changes WHERE run_id=$1', [second.runId])).rows[0]?.cnt, 0);

    // 3. 複合異動增量同步：
    //    - server-1 與 server-2 互換 hostname / host_key（驗證 DEFERRABLE uk_vms_snapshot_host）
    //    - 新增 server-3 (VM3)
    //    - server-1 上 S-1-5-21-111-4 從 USER 切換為 GROUP 且含成員 bob.chen（驗證 principal_kind 切換與 member_count 觸發器）
    //    - Remote Group 成員從 john.doe 改為 alice.wu
    //    - allow-john 改為 Inactive、刪除 offline-policy、新增 allow-alice（指向 server-1 與 server-3）
    //    - server-1 啟用完整 Administrators 掃描，使 alice.wu 為 is_admin=true
    const alice: Account = { accountKey: 'ad\\alice.wu', username: 'alice.wu' };
    const bob: Account = { accountKey: 'ad\\bob.chen', username: 'bob.chen' };
    const mutatedVms = [
      { vmId: 'server-1', hostKey: 'vm2', hostname: 'VM2' },
      { vmId: 'server-2', hostKey: 'vm1', hostname: 'VM1' },
      { vmId: 'server-3', hostKey: 'vm3', hostname: 'VM3' },
    ];
    const convertedGroup = { sid: 'S-1-5-21-111-4', name: 'AD\\Mary Converted Group', kind: 'GROUP', type: 2 } as const;
    const mutatedPolicies: Policy[] = [
      {
        policyId: 'allow-john', roleId: 'role-0', roleName: 'Role 0', name: 'allow-john', status: 'Inactive',
        targets: [
          { endServerId: 'server-1', hostKey: 'vm2', hostname: 'VM2' },
          { endServerId: 'server-2', hostKey: 'vm1', hostname: 'VM1' },
        ],
      },
      {
        policyId: 'allow-mary', roleId: 'role-1', roleName: 'Role 1', name: 'allow-mary', status: 'Active',
        targets: [
          { endServerId: 'server-1', hostKey: 'vm2', hostname: 'VM2' },
        ],
      },
      {
        policyId: 'allow-alice', roleId: 'role-alice', roleName: 'Role Alice', name: 'allow-alice', status: 'Active',
        targets: [
          { endServerId: 'server-1', hostKey: 'vm2', hostname: 'VM2' },
          { endServerId: 'server-3', hostKey: 'vm3', hostname: 'VM3' },
        ],
      },
    ];
    const mutatedSources = {
      discover: async () => ({ vms: mutatedVms, offline: 0, rejected: [], onlineVerified: true }),
      withWindows: async <T>(work: (source: {
        scan: (vm: typeof mutatedVms[number]) => Promise<ServerScan>;
        expand: (scan: ServerScan, grp: { sid: string }) => Promise<{ users: Account[]; issues: string[] }>;
      }) => Promise<T>) => work({
        scan: async vm => ({
          hostKey: vm.hostKey, address: '192.0.2.1', localSid: 'S-1-5-21-222', adSid: 'S-1-5-21-111',
          timeout: 0, names: new Map(), issues: [],
          ...(vm.vmId === 'server-1'
            ? { adminPrincipals: [{ sid: 'S-1-5-21-111-9', name: 'AD\\alice.wu', kind: 'USER', user: alice }] }
            : {}),
          principals: vm.vmId === 'server-1'
            ? [group, convertedGroup]
            : vm.vmId === 'server-2'
              ? [{ sid: 'S-1-5-21-222-4', name: 'VM1\\john.doe', kind: 'USER', user: localJohn }]
              : [{ sid: 'S-1-5-21-111-9', name: 'AD\\alice.wu', kind: 'USER', user: alice }],
        }),
        expand: async (_scan, grp) => ({
          users: grp.sid === convertedGroup.sid ? [bob] : [alice],
          issues: [],
        }),
      }),
      loadPolicies: async () => ({
        policies: mutatedPolicies,
        users: [
          { ...alice, roleIds: ['role-alice'] },
          { ...bob, roleIds: ['role-1'] },
        ],
      }),
    };

    const third = await runSnapshot(pool, null, (db, id) => collectInto(db, id, mutatedSources));
    assert.equal(third.status, 'SUCCESS');
    if (!('id' in third) || !third.runId) throw new Error('增量異動同步未完成');
    assert.equal(third.id, first.id);
    assert.equal((await pool.query('SELECT count(*)::int AS cnt FROM snapshots')).rows[0]?.cnt, 1);

    const rev3 = (await pool.query<{ revision: string; grants_materialized: boolean }>('SELECT revision, grants_materialized FROM snapshots WHERE id=$1', [first.id])).rows[0];
    assert.notEqual(rev3?.revision, rev1?.revision);
    assert.equal(rev3?.grants_materialized, true);

    // 驗證變更摘要精確度
    const cs = third.changeSummary;
    assert.ok(cs);
    assert.deepEqual(cs.vms, { added: 1, updated: 2, removed: 0 });
    assert.deepEqual(cs.policies, { added: 1, updated: 1, removed: 1 });
    assert.ok((cs.rdp_principals?.added ?? 0) >= 1 && (cs.rdp_principals?.updated ?? 0) >= 1);
    assert.ok((cs.rdp_group_users?.added ?? 0) >= 2 && (cs.rdp_group_users?.removed ?? 0) >= 1);
    assert.ok((cs.grants?.added ?? 0) >= 2 && (cs.grants?.removed ?? 0) >= 2);
    assert.deepEqual(cs.vm_admin_principals, { added: 1, updated: 0, removed: 0 });
    assert.equal(cs.total_changes, 32, '僅統計 9 張原始證據表，不重複計入衍生的授權交集');

    // 驗證即時表狀態、主機名互換、member_count 觸發器、is_admin 與物化交集 100% 一致
    const vmRows = await pool.query<{ vm_id: string; hostname: string; host_key: string }>('SELECT vm_id, hostname, host_key FROM vms WHERE snapshot_id=$1 ORDER BY vm_id', [first.id]);
    assert.deepEqual(vmRows.rows, [
      { vm_id: 'server-1', hostname: 'VM2', host_key: 'vm2' },
      { vm_id: 'server-2', hostname: 'VM1', host_key: 'vm1' },
      { vm_id: 'server-3', hostname: 'VM3', host_key: 'vm3' },
    ]);
    const convertedRow = await pool.query<{ principal_kind: string; member_count: number }>(
      "SELECT principal_kind, member_count FROM rdp_principals WHERE snapshot_id=$1 AND vm_id='server-1' AND sid=$2",
      [first.id, convertedGroup.sid],
    );
    assert.deepEqual(convertedRow.rows[0], { principal_kind: 'GROUP', member_count: 1 });

    const aliceGrants = await queryGrants(pool, first.id, searchFilters(new URLSearchParams('member=alice.wu&member_mode=exact')));
    assert.equal(aliceGrants.total, 2);
    assert.equal(aliceGrants.rows.find(r => r.ps_computer_name === 'VM2')?.is_admin, true);
    assert.equal(aliceGrants.rows.find(r => r.ps_computer_name === 'VM3')?.is_admin, null);

    const bobGrants = await queryGrants(pool, first.id, searchFilters(new URLSearchParams('member=bob.chen&member_mode=exact')));
    assert.equal(bobGrants.total, 1);
    assert.equal(bobGrants.rows[0]?.policy_name, 'allow-mary');
    assert.equal(bobGrants.rows[0]?.is_admin, false);

    // 驗證 /api/sync/changes 路由權限、篩選與分頁
    const sessions = new Sessions();
    const app = createApp(pool, {
      systemAdmin: 'admin.user',
      domain: 'ad',
      isCollecting: () => false,
      collection: { sessions, verify: async () => {}, start: () => null },
    });
    assert.equal((await app.request('/api/sync/changes?run_id=' + third.runId, {}, { peer: '127.0.0.1' })).status, 401);
    const loginRes = await app.request('/api/session/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: 'localhost', Origin: 'http://localhost' },
      body: JSON.stringify({ username: 'normal.user', password: 'fixture-password' }),
    }, { peer: '127.0.0.1' });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    const authedGet = (url: string) => app.request(url, { headers: { Cookie: cookie, Host: 'localhost' } }, { peer: '127.0.0.1' });

    const vmChangesRes = await authedGet(`/api/sync/changes?run_id=${third.runId}&entity_type=vm`);
    assert.equal(vmChangesRes.status, 200);
    const vmChanges = await vmChangesRes.json();
    assert.equal(vmChanges.total, 3);
    assert.equal(vmChanges.rows.filter((r: { change_type: string }) => r.change_type === 'added').length, 1);
    assert.equal(vmChanges.rows.filter((r: { change_type: string }) => r.change_type === 'updated').length, 2);

    const removedPolicyRes = await authedGet(`/api/sync/changes?run_id=${third.runId}&entity_type=policy&change_type=removed`);
    const removedPolicy = await removedPolicyRes.json();
    assert.equal(removedPolicy.total, 1);
    assert.equal(removedPolicy.rows[0]?.entity_key, 'offline-policy');

    const page1 = await (await authedGet(`/api/sync/changes?run_id=${third.runId}&page=1&page_size=2`)).json();
    const page2 = await (await authedGet(`/api/sync/changes?run_id=${third.runId}&page=2&page_size=2`)).json();
    assert.equal(page1.rows.length, 2);
    assert.equal(page2.rows.length, 2);
    assert.notEqual(page1.rows[0].id, page2.rows[0].id);

    // 4. 失敗同步完全隔離：不影響已發布單一快照、不變動 revision、僅記錄 FAILED sync_runs
    const fourth = await runSnapshot(pool, null, async db => {
      await db.query("INSERT INTO _stg_vms (vm_id, hostname, host_key, scan_status, issues, admin_scan_complete) VALUES ('server-boom', 'BOOM', 'boom', 'PENDING', '[]', false)");
      throw new Error('simulated mid-sync crash');
    });
    assert.equal(fourth.status, 'FAILED');
    assert.equal((await pool.query("SELECT 1 FROM vms WHERE vm_id='server-boom'")).rowCount, 0);
    assert.equal((await pool.query<{ revision: string }>('SELECT revision FROM snapshots WHERE id=$1', [first.id])).rows[0]?.revision, rev3?.revision);
    assert.equal((await pool.query('SELECT count(*)::int AS cnt FROM sync_runs')).rows[0]?.cnt, 4);

    // 延後唯一性檢查會在 COMMIT 才失敗，未發布的摘要與明細不得外洩。
    const duplicateHost = await runSnapshot(pool, null, async db => {
      await db.query(`INSERT INTO _stg_vms (vm_id, hostname, host_key, scan_status) VALUES
        ('duplicate-1', 'DUP', 'dup', 'SCANNED'), ('duplicate-2', 'DUP', 'dup', 'SCANNED')`);
      return { status: 'SUCCESS', diagnostics: {} };
    });
    assert.equal(duplicateHost.status, 'FAILED');
    assert.ok('runId' in duplicateHost);
    assert.equal(duplicateHost.changeSummary, undefined);
    assert.equal(duplicateHost.id, first.id);
    assert.equal((await pool.query('SELECT revision FROM snapshots WHERE id=$1', [first.id])).rows[0].revision, rev3.revision);
    assert.equal((await pool.query('SELECT 1 FROM sync_changes WHERE run_id=$1', [duplicateHost.runId])).rowCount, 0);
  } finally {
    await pool.end();
  }
});

test('migration 013 既有庫升級壓縮：保留最新發布快照為單一即時快照、歷史轉入 sync_runs 並搬移 SDP', {
  skip: !process.env.DDP_TEST_POSTGRES,
}, async () => {
  const { readFile } = await import('node:fs/promises');
  const sql = await readFile(new URL('../db/013_single_snapshot_incremental_sync.sql', import.meta.url), 'utf8');
  const pool = database();
  const client = await pool.connect();
  try {
    await migrate(pool);
    await client.query('BEGIN');
    // 模擬升級前狀態：清空既有資料，建立 2 筆含完整關聯證據之歷史 SUCCESS 快照，且 SDP 掛在較舊快照上
    await client.query('TRUNCATE snapshots, sync_runs CASCADE');
    const s1 = (await client.query<{ id: string }>(
      "INSERT INTO snapshots (status, is_live, finished_at) VALUES ('SUCCESS', false, now() - interval '2 hours') RETURNING id",
    )).rows[0].id;
    const s2 = (await client.query<{ id: string }>(
      "INSERT INTO snapshots (status, is_live, finished_at) VALUES ('SUCCESS', false, now() - interval '1 hour') RETURNING id",
    )).rows[0].id;
    await client.query(
      "INSERT INTO vms (snapshot_id, vm_id, hostname, host_key, scan_status, issues) VALUES ($1, 'vm-old', 'VM-OLD', 'vm-old', 'SCANNED', '[]')",
      [s1],
    );
    await client.query(
      "INSERT INTO users (snapshot_id, account_key, username) VALUES ($1, 'ad\\john.doe', 'john.doe')",
      [s1],
    );
    await client.query(
      "INSERT INTO policies (snapshot_id, policy_id, role_id, role_name, policy_name, policy_status) VALUES ($1, 'pol-old', 'role-old', 'Role Old', 'pol-old', 'Active')",
      [s1],
    );
    await client.query(
      "INSERT INTO policy_targets (snapshot_id, policy_id, vm_id, target_end_server_id, target_server_raw, target_server_key, target_match_status) VALUES ($1, 'pol-old', 'vm-old', 'vm-old', 'VM-OLD', 'vm-old', 'matched_exact')",
      [s1],
    );
    await client.query(
      "INSERT INTO rdp_principals (snapshot_id, vm_id, sid, principal_name, principal_kind, user_key, principal_source) VALUES ($1, 'vm-old', 'S-1-5-21-1-1', 'AD\\john.doe', 'USER', 'ad\\john.doe', 'ActiveDirectory')",
      [s1],
    );
    await client.query(
      "INSERT INTO sdp_user (snapshot_id, user_key, account, bg, nb_hostnames) VALUES ($1, 'ad\\john.doe', 'john.doe', 'TEST', ARRAY['NB-MIG'])",
      [s1],
    );
    await client.query("INSERT INTO sdp_vm (snapshot_id, host_key, hostname) VALUES ($1, 'vm1', 'VM1')", [s1]);
    const req = (await client.query<{ id: string }>(
      "INSERT INTO sdp_request (snapshot_id, request_id, user_key, bg, bu, host_key) VALUES ($1, 'REQ-MIG', 'ad\\john.doe', 'TEST', 'BU', 'vm1') RETURNING id",
      [s1],
    )).rows[0].id;
    await client.query(
      "INSERT INTO sdp_request_match (request_fk, policy_name, group_name) VALUES ($1, 'Role Mig', 'Group Mig')",
      [req],
    );

    await client.query(sql);

    const snaps = await client.query<{ id: string; is_live: boolean }>('SELECT id, is_live FROM snapshots');
    assert.deepEqual(snaps.rows, [{ id: s2, is_live: true }]);
    const runs = await client.query<{ snapshot_id: string; status: string }>('SELECT snapshot_id, status FROM sync_runs ORDER BY id');
    assert.equal(runs.rows.length, 2);
    assert.ok(runs.rows.every(r => r.snapshot_id === s2 && r.status === 'SUCCESS'));
    const migratedSdp = await client.query<{ request_id: string; nb_hostnames: string[] }>(
      `SELECT r.request_id, u.nb_hostnames
       FROM sdp_request r
       JOIN sdp_user u ON u.snapshot_id = r.snapshot_id AND u.user_key = r.user_key AND u.bg = r.bg
       WHERE r.snapshot_id = $1`,
      [s2],
    );
    assert.deepEqual(migratedSdp.rows, [{ request_id: 'REQ-MIG', nb_hostnames: ['NB-MIG'] }]);
    await client.query('ROLLBACK');
  } finally {
    client.release();
    await pool.end();
  }
});
