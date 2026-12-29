import assert from 'node:assert/strict';
import test from 'node:test';
import { createZenteraUserLoader, loadPolicies, loadZenteraUserDirectory, readInventory, signRequest } from '../src/zentera.ts';
import { RdpCollector } from '../src/rpc.ts';
import { classifyPrincipalSource } from '../src/snapshot.ts';
import { dueSlot } from '../src/schedule.ts';

const dc = '192.0.2.1';
const host = '192.0.2.2';
const ad = 'S-1-5-21-100';
const local = 'S-1-5-21-200';

test('signs the zCenter request using the reference JSON layout', () => {
  const signed = signRequest('key', Buffer.from('test-secret'), '$Customer.listUsers', { status: 'all' });
  assert.deepEqual(signed, {
    request: { cmd: '$Customer.listUsers', args: { status: 'all' } },
    kid: 'key',
    hmac: 'yeedUDfCZfy3im8H+PUakXauaVM=',
  });
});

test('online inventory handles an offline VM and ambiguous duplicate DNS names', () => {
  const inventory = readInventory([
    { endServerId: '1', hostname: 'VM1.example.test.', status: 'ONLINE' },
    { endServerId: '2', hostname: 'VM2', status: 'offline' },
    { endServerId: '3', hostname: 'vm1', status: 'online' },
    { endServerId: '4', hostname: 'outside.invalid', status: 'online' },
    { endServerId: '5', hostname: 'vm5', status: 'online' },
  ], 'example.test', 'status', 'online');
  assert.deepEqual(inventory.vms.map(({ vmId, hostKey }) => [vmId, hostKey]), [['5', 'vm5']]);
  assert.equal(inventory.offline, 1);
  assert.equal(inventory.onlineVerified, true);
  assert.equal(inventory.rejected.length, 3);
  assert.throws(() => readInventory([{ endServerId: '1', hostname: 'vm1' }], 'example.test', 'status', 'online'));
});

test('uses the returned inventory when the online contract is not configured', () => {
  const inventory = readInventory([{ endServerId: '1', hostname: 'vm1' }], 'example.test');
  assert.equal(inventory.onlineVerified, false);
  assert.deepEqual(inventory.vms.map(vm => vm.hostKey), ['vm1']);
});

test('reads ACL target IDs and maps users to policies by role ID', async () => {
  const call = async (cmd: string) => {
    if (cmd.endsWith('listRemoteDesktopAccessPolicies')) return [
      { accessPolicyId: 'policy1', accessPolicyName: 'A', userRoleId: 'r1' },
      { accessPolicyId: 'policy2', accessPolicyName: 'B', userRoleId: 'r2' },
    ];
    if (cmd.endsWith('listUsers')) return [{ account: 'John.Doe', userRoleIds: ['r1'] }];
    if (cmd.endsWith('listAllUserRoles')) return [{ userRoleId: 'r1', userRoleName: 'Role 1' }];
    return [{ endServerId: 'end1', hostname: 'VM1' }];
  };
  const result = await loadPolicies(call, 'example.test', 'ACME');
  assert.deepEqual(result.policies.map(p => [p.policyId, p.targets[0].endServerId]), [['policy1', 'end1'], ['policy2', 'end1']]);
  assert.deepEqual(result.users.map(u => [u.accountKey, u.roleIds]), [['acme\\john.doe', ['r1']]]);
});

test('reads direct RDP users, expands nested groups, and distinguishes AD from local principals', async () => {
  const rpc = new RdpCollector(dc, async (_address, command) => {
    // 加網域主機上 lsaquery 回傳的是 AD 網域 SID；本機 SAM SID 來自 lookupdomain <hostKey>。
    if (command === 'lsaquery') return 'Domain Sid: ' + ad;
    if (command === 'lookupdomain vm1') return 'Name: VM1 Domain: VM1 Sid: ' + local;
    if (command === 'queryaliasmem builtin 0x22b') return ['1', '2', '3'].map((n, i) =>
      'sid:[' + (i === 2 ? local : ad) + '-' + n + ']').join('\n');
    if (command === 'querygroupmem 2') return 'rid:[0x4] attr:[0x7]';
    if (command === 'querygroupmem 4') return 'rid:[0x2] attr:[0x7]\nrid:[0x5] attr:[0x7]';
    if (command === 'queryaliasmem domain 3') return 'sid:[' + local + '-6]';
    const names = new Map([
      [ad + '-1', 'ACME\\direct (1)'], [ad + '-2', 'ACME\\Group (2)'],
      [ad + '-4', 'ACME\\Nested (2)'], [ad + '-5', 'ACME\\John.Doe (1)'],
      [local + '-3', 'VM1\\LocalGroup (4)'], [local + '-6', 'VM1\\john.doe (1)'],
    ]);
    return command.split(' ').slice(1).map(sid => sid + ' ' + names.get(sid)).join('\n');
  });
  const server = await rpc.scan('vm1', host, await rpc.getDomainSid());
  assert.equal(server.localSid, local);
  assert.deepEqual(server.principals.map(item => [item.name, item.kind, classifyPrincipalSource(item, server)]), [
    ['ACME\\direct', 'USER', 'ActiveDirectory'],
    ['ACME\\Group', 'GROUP', 'ActiveDirectory'],
    ['VM1\\LocalGroup', 'GROUP', 'Local'],
  ]);
  const expanded = await Promise.all(server.principals.filter(p => p.kind === 'GROUP').map(p => rpc.expand(server, p)));
  assert.deepEqual(expanded.map(result => result.users.map(u => u.accountKey)), [
    ['acme\\john.doe'], ['local:vm1\\john.doe'],
  ]);
});

test('never treats AD domain SID from lsaquery as localSid when lookupdomain fails', async () => {
  const rpc = new RdpCollector(dc, async (_address, command) => {
    if (command === 'lsaquery') return 'Domain Sid: ' + ad;
    if (command.startsWith('lookupdomain ')) throw new Error('RPC_STATUS_ERROR');
    if (command === 'queryaliasmem builtin 0x22b') return `sid:[${ad}-10]\nsid:[${local}-11]\nsid:[S-1-5-32-544]`;
    const names = new Map([
      [ad + '-10', 'ACME\\Alice (1)'],
      [local + '-11', 'VM1\\LocalAdmin (1)'],
      ['S-1-5-32-544', 'BUILTIN\\Administrators (4)'],
    ]);
    return command.split(' ').slice(1).map(sid => sid + ' ' + names.get(sid)).join('\n');
  });
  const server = await rpc.scan('vm1', host, await rpc.getDomainSid());
  assert.equal(server.localSid, '');
  assert.deepEqual(server.principals.map(item => [item.name, classifyPrincipalSource(item, server)]), [
    ['ACME\\Alice', 'ActiveDirectory'],
    ['VM1\\LocalAdmin', 'Local'],
    ['BUILTIN\\Administrators', 'Local'],
  ]);
});

test('uses the current Taipei slot and includes its UTC offset', () => {
  assert.equal(dueSlot(new Date('2026-11-25T23:29:59Z')), null);
  assert.equal(dueSlot(new Date('2026-11-25T23:30:00Z')), '2026-11-26T07:30:00+08:00');
  assert.equal(dueSlot(new Date('2026-11-26T04:30:00Z')), '2026-11-26T12:30:00+08:00');
  assert.equal(dueSlot(new Date('2026-11-26T16:00:00Z')), null);
});

test('collects BUILTIN\\Administrators (0x220) direct users and expands nested groups', async () => {
  const rpc = new RdpCollector(dc, async (_address, command) => {
    if (command === 'lsaquery') return 'Domain Sid: ' + ad;
    if (command === 'lookupdomain vm1') return 'Name: VM1 Domain: VM1 Sid: ' + local;
    if (command === 'queryaliasmem builtin 0x22b') return `sid:[${ad}-1]`;
    if (command === 'queryaliasmem builtin 0x220') return `sid:[${ad}-1]\nsid:[${ad}-20]\nsid:[${local}-500]`;
    if (command === 'querygroupmem 20') return 'rid:[0x15] attr:[0x7]';
    const names = new Map([
      [ad + '-1', 'ACME\\Scott.Chuang (1)'],
      [ad + '-20', 'ACME\\Domain Admins (2)'],
      [ad + '-21', 'ACME\\RT.Lo (1)'],
      [local + '-500', 'VM1\\Administrator (1)'],
    ]);
    return command.split(' ').slice(1).map(sid => sid + ' ' + names.get(sid)).join('\n');
  });
  const server = await rpc.scan('vm1', host, await rpc.getDomainSid());
  assert.deepEqual(server.issues, []);
  assert.deepEqual((server.adminPrincipals ?? []).map(p => [p.name, p.kind]), [
    ['ACME\\Scott.Chuang', 'USER'],
    ['ACME\\Domain Admins', 'GROUP'],
    ['VM1\\Administrator', 'USER'],
  ]);
  const adminGroups = (server.adminPrincipals ?? []).filter(p => p.kind === 'GROUP');
  const expanded = await Promise.all(adminGroups.map(g => rpc.expand(server, g)));
  assert.deepEqual(expanded.map(r => r.users.map(u => u.accountKey)), [['acme\\rt.lo']]);
});

test('records ADMIN_RPC_FAILED and preserves RDP scan when 0x220 query fails', async () => {
  const rpc = new RdpCollector(dc, async (_address, command) => {
    if (command === 'lsaquery') return 'Domain Sid: ' + ad;
    if (command === 'lookupdomain vm1') return 'Name: VM1 Domain: VM1 Sid: ' + local;
    if (command === 'queryaliasmem builtin 0x22b') return `sid:[${ad}-1]`;
    if (command === 'queryaliasmem builtin 0x220') throw new Error('RPC_STATUS_ERROR');
    return `${ad}-1 ACME\\Alice (1)`;
  });
  const server = await rpc.scan('vm1', host, await rpc.getDomainSid());
  assert.equal(server.principals.length, 1);
  assert.deepEqual(server.adminPrincipals, []);
  assert.deepEqual(server.issues, ['ADMIN_RPC_FAILED']);
});

test('loads zCenter user firstName/lastName/email in one batch call with TTL cache', async () => {
  let calls = 0;
  const loader = createZenteraUserLoader(
    async () => async cmd => {
      calls++;
      assert.equal(cmd, '$Customer.listUsers');
      return [
        { account: 'ACME\\SCOTT.CHUANG', status: 'active', firstName: '小明', lastName: '莊', email: 'scott@example.test' },
        { account: 'RT.LO', status: 'active', firstName: '大華', lastName: '羅', email: 'rt@example.test' },
      ];
    },
    'example.test',
    'ACME',
    60_000,
  );
  const first = await loader();
  const second = await loader();
  assert.equal(calls, 1);
  assert.equal(first, second);
  assert.equal(first.get('acme\\scott.chuang')?.lastName, '莊');
  assert.equal(first.get('acme\\scott.chuang')?.firstName, '小明');
  assert.equal(first.get('rt.lo')?.email, 'rt@example.test');

  const direct = await loadZenteraUserDirectory(async () => [
    { account: 'ACME\\ALICE', status: 'inactive', email: 'alice@example.test' },
  ], 'example.test', 'ACME');
  assert.equal(direct.get('acme\\alice')?.firstName, '');
  assert.equal(direct.get('acme\\alice')?.status, 'inactive');
});

test('scopes local accounts accurately when Windows RPC truncates >15-char NetBIOS hostnames', async () => {
  const longHost = 'vm-very-long-hostname-01';
  const netbios15 = longHost.slice(0, 15).toUpperCase();
  const rpc = new RdpCollector(dc, async (_address, command) => {
    if (command === 'lsaquery') return 'Domain Sid: ' + ad;
    if (command.startsWith('lookupdomain ')) throw new Error('RPC_STATUS_ERROR');
    if (command === 'queryaliasmem builtin 0x22b') return `sid:[${local}-500]`;
    if (command === 'queryaliasmem builtin 0x220') return '';
    return `${local}-500 ${netbios15}\\LocalOps (1)`;
  });
  const server = await rpc.scan(longHost, host, await rpc.getDomainSid());
  const principal = server.principals[0];
  assert.equal(principal?.kind, 'USER');
  assert.equal(principal.user.accountKey, `local:${longHost}\\localops`);
  assert.equal(classifyPrincipalSource(principal, server), 'Local');
});
