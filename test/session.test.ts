import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { Pool } from 'pg';
import { createApp } from '../src/http.ts';
import { Sessions } from '../src/session.ts';
import type { Credentials } from '../src/session.ts';

const token = 'test-operator';
const password = ' test password % 密碼 ';
const unsigned = { required: true, role: null, username: null, scheduleOwner: null, ownsSchedule: false };

async function fixture(t: TestContext, publicOrigin?: string, enabled = true) {
  const sessions = new Sessions();
  const verified: Credentials[] = [];
  const used: Credentials[] = [];
  const pool = { query: async (sql: string, params?: string[]) => ({
    rows: sql.includes('FROM app_access_roles') && params?.[1] === 'bob' ? [{ role: 'administrator' }] : [],
  }) } as unknown as Pool;
  const app = createApp(pool, {
    systemAdmin: 'Alice', domain: 'ad', operatorToken: token, publicOrigin, isCollecting: () => false,
    collectionProgress: () => ({
      phase: 'SCAN', status: 'RUNNING', startedAt: 1, phaseStartedAt: 2, updatedAt: 3,
      counts: { processed: 1, total: 3, problems: 0 },
    }),
    collection: enabled ? {
      sessions,
      verify: async credentials => {
        verified.push(credentials);
        if (credentials.password !== password) throw new Error('private RPC error');
      },
      start: async credentials => {
        used.push(credentials);
        return { status: 'BUSY' };
      },
    } : undefined,
  });
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch: (request, server) => app.fetch(request, { peer: server.requestIP(request)?.address }),
  });
  t.after(() => server.stop(true));
  const origin = 'http://127.0.0.1:' + server.port;
  const request = (path: string, headers?: HeadersInit) => fetch(origin + path, { headers });
  const post = (path: string, body: unknown, overrides?: Record<string, string>) => fetch(origin + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: publicOrigin ?? origin, ...overrides },
    body: JSON.stringify(body),
  });
  async function login(username: string, overrides?: Record<string, string>) {
    const response = await post('/api/session/login', { username, password }, overrides);
    assert.equal(response.status, 200);
    const setCookie = response.headers.get('set-cookie');
    assert(setCookie);
    const cookie = setCookie.split(';')[0];
    return { cookie, setCookie, response: await response.json() };
  }
  return { request, post, login, sessions, verified, used, origin };
}

test('collection protects data, verifies short accounts and sends only an opaque cookie', async t => {
  const { request, post, login, verified, origin } = await fixture(t);
  assert.equal((await request('/')).status, 200);
  assert.equal((await request('/api/health')).status, 200);
  assert.deepEqual(await (await request('/api/session')).json(), unsigned);
  for (const path of ['/api/status', '/api/status?progress=1', '/api/datasets', '/api/query', '/api/export.csv']) {
    assert.equal((await request(path)).status, 401);
  }
  const submit = (username: string, input: string) => post('/api/session/login', { username, password: input });
  assert.equal((await submit('domain\\alice', password)).status, 400);
  assert.equal((await submit('alice@ad.example', password)).status, 400);
  assert.equal((await submit('alice', '\n')).status, 400);
  assert.equal((await submit('alice', '碼'.repeat(42) + 'ab')).status, 400);
  assert.equal((await post('/api/session/login', { username: 'alice', password }, {
    Origin: 'http://elsewhere.example.invalid', Host: 'elsewhere.example.invalid',
  })).status, 403);
  assert.equal((await post('/api/session/login', { username: 'alice', password }, {
    Origin: origin + '.example.invalid',
  })).status, 403);
  assert.deepEqual(verified, []);
  const denied = await submit('alice', 'wrong');
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get('set-cookie'), null);
  assert.doesNotMatch(await denied.text(), /private RPC error|wrong/);

  const { cookie, setCookie, response } = await login('alice');
  assert.match(setCookie, /; HttpOnly\b/);
  assert.match(setCookie, /; SameSite=Strict\b/);
  assert.match(setCookie, /; Max-Age=86400\b/);
  assert.doesNotMatch(setCookie, /alice|password/);
  assert.deepEqual(response, { ...unsigned, role: 'system_admin', username: 'alice' });
  assert.deepEqual(verified.at(-1), { username: 'alice', password });
  assert.equal((await request('/api/datasets', { cookie })).status, 200);
  const { progress, now } = await (await request('/api/status?progress=1', { cookie })).json();
  assert.equal(progress.phase, 'SCAN');
  assert.deepEqual(progress.counts, { processed: 1, total: 3, problems: 0 });
  assert(now >= progress.updatedAt);
});

test('only the configured HTTPS origin can change collection sessions behind a proxy', async t => {
  const { request, post, login, origin, verified } = await fixture(t, 'https://explorer.example.invalid');
  const credentials = { username: 'alice', password };
  assert.equal((await post('/api/session/login', credentials, { Origin: origin })).status, 403);
  assert.equal((await post('/api/session/login', credentials, {
    Origin: 'https://elsewhere.example.invalid', 'X-Forwarded-Host': 'elsewhere.example.invalid', 'X-Forwarded-Proto': 'https',
  })).status, 403);
  assert.equal((await post('/api/session/login', credentials, { Origin: '' })).status, 403);
  assert.deepEqual(verified, []);
  const { cookie, setCookie } = await login('alice');
  assert.match(setCookie, /; Secure\b/);
  assert.equal((await post('/api/session/logout', null, { cookie, Origin: origin })).status, 403);
  assert.equal((await request('/api/datasets', { cookie })).status, 200);
  const logout = await post('/api/session/logout', null, { cookie });
  assert.equal(logout.status, 200);
  assert.deepEqual(await logout.json(), { ok: true });
  assert.match(logout.headers.get('set-cookie') ?? '', /; Max-Age=0\b.*; Secure\b/);
  assert.equal((await request('/api/datasets', { cookie })).status, 401);
});

test('jobs and the schedule belong to the initiating session, with AD authorization for writes', async t => {
  const { request, post, login, sessions, used } = await fixture(t);
  const first = (await login('alice')).cookie;
  const second = (await login('alice')).cookie;
  const operator = (cookie: string) => ({ cookie, Authorization: 'Bearer ' + token });
  assert.notEqual(first, second);
  for (const path of ['/api/session/schedule', '/api/snapshot/collect', '/api/sql']) {
    assert.equal((await post(path, {}, { cookie: first, Origin: 'https://other.invalid' })).status, 403);
    assert.equal((await post(path, {}, { cookie: first, Authorization: 'Bearer wrong' })).status, 403);
    assert.equal((await post(path, {})).status, 401);
  }
  assert.equal((await post('/api/session/schedule', {}, operator('missing'))).status, 401);
  const owner = await post('/api/session/schedule', {}, { cookie: first });
  assert.deepEqual(await owner.json(), { ...unsigned, role: 'system_admin', username: 'alice', scheduleOwner: 'alice', ownsSchedule: true });
  assert.equal((await post('/api/session/schedule', {}, operator(first))).status, 200);
  assert.equal((await post('/api/session/schedule', {}, operator(second))).status, 409);
  assert.deepEqual(await (await request('/api/session', { cookie: second })).json(), {
    ...unsigned, role: 'system_admin', username: 'alice', scheduleOwner: 'alice',
  });
  assert.deepEqual(await (await request('/api/session')).json(), unsigned);
  assert.equal((await (await request('/api/status', { cookie: first })).json()).scheduleReady, true);
  assert.deepEqual(sessions.schedule()?.credentials, { username: 'alice', password });

  const bob = (await login('bob')).cookie;
  const accepted = await post('/api/snapshot/collect', {}, { cookie: bob });
  assert.equal(accepted.status, 202);
  const job = '/api/snapshot/collect/' + (await accepted.json()).jobId;
  assert.deepEqual(used, [{ username: 'bob', password }]);
  assert.deepEqual(await (await request(job, { cookie: bob })).json(), { status: 'BUSY' });
  assert.equal((await request(job, { cookie: first })).status, 404);

  await post('/api/session/logout', null, { cookie: first });
  assert.equal((await (await request('/api/status', { cookie: second })).json()).scheduleReady, false);
  assert.equal(sessions.schedule(), undefined);
  assert.equal((await post('/api/session/schedule', {}, operator(second))).status, 200);
  const renewed = (await login('alice', { cookie: second })).cookie;
  assert.notEqual(renewed, second);
  assert.equal((await request('/api/status', { cookie: second })).status, 401);
  assert.deepEqual(await (await request('/api/session', { cookie: renewed })).json(), { ...unsigned, role: 'system_admin', username: 'alice' });
});

test('a session and its schedule authorization expire after 24 hours', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const { request, post, login, sessions } = await fixture(t);
  const { cookie } = await login('alice');
  assert.equal((await post('/api/session/schedule', {}, { cookie, Authorization: 'Bearer ' + token })).status, 200);
  t.mock.timers.tick(24 * 60 * 60 * 1000 - 1);
  assert.equal((await request('/api/status', { cookie })).status, 200);
  t.mock.timers.tick(1);
  assert.equal(sessions.schedule(), undefined);
  assert.deepEqual(await (await request('/api/session', { cookie })).json(), unsigned);
  assert.equal((await request('/api/status', { cookie })).status, 401);
});

test('login attempts are bounded and pure query mode remains available without AD', async t => {
  const enabled = await fixture(t);
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await enabled.post('/api/session/login', { username: 'alice', password: 'bad' })).status, 401);
  }
  assert.equal((await enabled.post('/api/session/login', { username: 'ALICE', password })).status, 429);
  assert.equal(enabled.verified.length, 5);

  const disabled = await fixture(t, undefined, false);
  assert.equal((await disabled.request('/api/datasets')).status, 200);
  assert.equal((await disabled.request('/api/status')).status, 200);
  assert.deepEqual(await (await disabled.request('/api/session')).json(), { ...unsigned, required: false });
  assert.equal((await disabled.post('/api/session/login', { username: 'alice', password })).status, 404);
  assert.deepEqual(disabled.verified, []);
});
