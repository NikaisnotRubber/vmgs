import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { createApp } from '../src/http.ts';
import { serviceAccounts } from '../src/integration/accounts.ts';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const accounts = serviceAccounts(JSON.stringify([
  { id: 'directory', token_sha256: digest('directory-token'), scopes: ['directory:read'], datasets: [], expires_at: '2099-01-01T00:00:00Z' },
  { id: 'revoked', token_sha256: digest('revoked-token'), scopes: ['directory:read'], datasets: [], expires_at: '2099-01-01T00:00:00Z', revoked: true },
  { id: 'expired', token_sha256: digest('expired-token'), scopes: ['directory:read'], datasets: [], expires_at: '2000-01-01T00:00:00Z' },
]));
const pool = { query: async () => ({ rows: [] }) } as unknown as Pool;
const env = { peer: '127.0.0.1' };

test('v1 rejects invalid, expired and revoked credentials independently of GUI cookies and operator tokens', async () => {
  const app = createApp(pool, { operatorToken: 'operator', isCollecting: () => false, integration: { accounts, domain: 'ad', dnsSuffix: '' } });
  for (const credential of ['Bearer operator', 'Bearer revoked-token', 'Bearer expired-token', 'Basic directory-token', 'Bearer !!!']) {
    const response = await app.request('/api/v1/health', { headers: { authorization: credential, cookie: 'ddp_session=fixture', 'X-SDP-Request': '1' } },env);
    assert.equal(response.status,401);
    assert.equal(response.headers.get('WWW-Authenticate'),'Bearer');
    assert.equal((await response.json()).error.code,'UNAUTHENTICATED');
  }
  const headers = { authorization: 'Bearer directory-token', 'content-type': 'application/json' };
  const response = await app.request('/api/v1/directory/lookups', {method:'POST',headers,body:JSON.stringify({lookups:[]})},env);
  assert.equal(response.status,400);
  const oversized = await app.request('/api/v1/directory/lookups',{method:'POST',headers,body:'x'.repeat(2 * 1024 * 1024 + 1)},env);
  assert.equal(oversized.status,413);
  const invalidType = await app.request('/api/v1/directory/lookups',{method:'POST',headers:{...headers,'content-type':'text/plain'},body:'{}'},env);
  assert.equal(invalidType.status,415);
  const head = await app.request('/api/v1/health',{method:'HEAD',headers},env);
  assert.equal(head.status,405);
  assert.equal(head.headers.get('Allow'),'GET');
  assert.equal(await head.text(),'');
  assert(head.headers.get('X-Request-Id'));
  assert.equal((await app.request('/api/v1/not-a-route',{headers},env)).status,404);
  assert.equal((await createApp(pool,{isCollecting:()=>false}).request('/api/v1/health',{headers},env)).status,401);
});

test('directory verifies a new account without snapshot membership, checks complete email and caches successful identities', async t => {
  let requests = 0;
  let active = 0;
  let maxActive = 0;
  const server = Bun.serve({port:0,hostname:'127.0.0.1',async fetch(req) {
    requests++;
    active++;
    maxActive = Math.max(maxActive,active);
    await new Promise(resolve => setTimeout(resolve,5));
    active--;
    const account = new URL(req.url).searchParams.get('action');
    if (account === 'unavailable') return new Response('unavailable',{status:503});
    if (!account || !/^[a-z0-9.]+$/.test(account)) return new Response('invalid',{status:400});
    return new Response('<dl><dt>帳號</dt><dd>' + account + '</dd><dt>CN</dt><dd>Fixture User</dd><dt>信箱</dt><dd>' + account + '@example.test</dd><dt>主管</dt><dd>boss</dd></dl>');
  }});
  t.after(() => server.stop(true));
  const app = createApp(pool, { isCollecting: () => false, integration: { accounts, domain:'ad',dnsSuffix:'',profile:{domain:'ad',url:new URL('http://127.0.0.1:' + server.port)} } });
  const request = (lookups: unknown) => app.request('/api/v1/directory/lookups',{method:'POST',headers:{authorization:'Bearer directory-token','content-type':'application/json'},body:JSON.stringify({lookups})},env);
  const inputs = Array.from({length:8},(_,i)=>({id:String(i),kind:'account',value:'new.user'+i}));
  const first = await request(inputs);
  assert.equal(first.status,200);
  const results = (await first.json()).results;
  assert(results.every((item: {status:string}) => item.status === 'ok'));
  assert.equal(results[0].account_key,'ad\\new.user0');
  assert.equal(maxActive,4);
  const second = await request([
    {id:'same',kind:'email',value:'new.user0@example.test'},
    {id:'wrong',kind:'email',value:'new.user0@other.test'},
    {id:'name',kind:'name',value:'Fixture User'},
    {id:'down',kind:'account',value:'unavailable'},
  ]);
  const data = await second.json();
  assert.deepEqual(data.results.map((item: {status:string})=>item.status),['ok','unverified','unverified','unavailable']);
  assert.equal(data.results[0].cached,true);
  assert.equal(data.results[0].profile.supervisor,'boss');
  assert.equal(requests,9);
});

test('grant input preserves original lookup identifiers and existing namespace account values', async () => {
  const { ArgumentError, grantInput } = await import('../src/integration/validation.ts');
  const input = grantInput({snapshot_revision:'00000000-0000-0000-0000-000000000000',lookups:[
    {id:' lookup one ',kind:'member',value:'AD\\工程師'},
    {id:'lookup two',kind:'member',value:'svc$'},
    {id:'lookup three',kind:'host',value:' VM01.example.test '},
  ]},{domain:'AD',dnsSuffix:'example.test'});
  assert.deepEqual(input.lookups.map(item=>item.key),['ad\\工程師','ad\\svc$','vm01']);
  assert.equal(input.lookups[0].id,' lookup one ');
  assert.equal(input.lookups[2].value,' VM01.example.test ');
  assert.throws(() => grantInput({
    snapshot_revision: '00000000-0000-0000-0000-000000000000',
    unknown_key: true,
    lookups: [{ id: 'a', kind: 'host', value: 'VM01' }],
  }, { domain: 'AD', dnsSuffix: 'example.test' }), ArgumentError);
  assert.throws(() => grantInput({
    snapshot_revision: '00000000-0000-0000-0000-000000000000',
    lookups: Array.from({ length: 11 }, (_, i) => ({ id: 'l' + i, kind: 'host', value: 'VM01', page_size: 1000 })),
  }, { domain: 'AD', dnsSuffix: 'example.test' }), ArgumentError);
});

test('static assets emit ETag and return 304 while API routes keep no-store', async () => {
  const app = createApp(pool, { isCollecting: () => false });
  const first = await app.request('/app.js', {}, env);
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag');
  assert(etag);
  assert.equal(first.headers.get('cache-control'), 'no-cache');
  const cached = await app.request('/app.js', { headers: { 'if-none-match': etag } }, env);
  assert.equal(cached.status, 304);
  const health = await app.request('/api/health', {}, env);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('cache-control'), 'no-store');
});
