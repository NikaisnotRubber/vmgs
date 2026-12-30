import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import {
  addAdUser,
  createNetRpc,
  extractAdUsername,
  removeAdUser,
  taipeiDateString,
} from '../src/ad-group.ts';
import type { NetRpcRunner } from '../src/ad-group.ts';
import { Conflict, deactivateDueUsers, formatDateOnly, parseLoaDate, reinstateDueUsers, updateUserStatus } from '../src/sdp.ts';
import { InvalidRequest } from '../src/search.ts';
import { runSnapshot } from '../src/snapshot.ts';

test('createNetRpc passes password only through PASSWD_FD=0 and validates credentials', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ddp-net-fixture-'));
  const previousPath = process.env.PATH;
  try {
    await writeFile(join(directory, 'net'), String.raw`#!/bin/sh
set -eu
[ "$PASSWD_FD" = 0 ]
! env | grep -Eq '^PASSWD(_FILE)?='
[ "$*" = '--use-kerberos=off --client-protection=sign -U EXAMPLE/op -I 192.0.2.10 rpc group delmem DDP_HSM alice' ]
IFS= read -r password
[ "$password" = ' demo % pass ' ]
printf '%s\n' 'Removed alice from DDP_HSM'
`, { mode: 0o700 });
    process.env.PATH = directory + delimiter + (previousPath ?? '');
    const runner = createNetRpc({
      domain: 'EXAMPLE',
      dcIp: '192.0.2.10',
      credentials: { username: 'op', password: ' demo % pass ' },
    });
    const out = await runner(['rpc', 'group', 'delmem', 'DDP_HSM', 'alice']);
    assert.equal(out.ok, true);
    assert.match(out.stdout, /Removed alice/);

    assert.throws(() => createNetRpc({
      domain: 'EXAMPLE',
      dcIp: 'not-an-ip',
      credentials: { username: 'op', password: 'secret' },
    }), /INVALID_RPC_ADDRESS/);
    assert.throws(() => createNetRpc({
      domain: 'EXAMPLE',
      dcIp: '192.0.2.10',
      credentials: { username: 'op', password: 'line\nbreak' },
    }), /INVALID_RPC_CREDENTIALS/);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  }
});

test('extractAdUsername handles domain accounts, local accounts, and domain mismatch', () => {
  assert.equal(extractAdUsername('EXAMPLE\\alice', 'example'), 'alice');
  assert.equal(extractAdUsername('alice', 'example'), 'alice');
  assert.equal(extractAdUsername('local:vm01\\admin', 'example'), null);
  assert.equal(extractAdUsername('OTHER\\alice', 'example'), null);
  assert.equal(extractAdUsername('bad user!', 'example'), null);
});

test('removeAdUser is idempotent and returns non-blocking hints when user is absent or not in groups', async () => {
  const calls: string[][] = [];
  const runner: NetRpcRunner = async args => {
    calls.push([...args]);
    const group = args[3];
    if (group === 'DDP_HSM') return { ok: true, stdout: '', stderr: '' };
    if (group === 'DDP_Altium') return { ok: false, stdout: '', stderr: 'NT_STATUS_MEMBER_NOT_IN_GROUP' };
    return { ok: false, stdout: '', stderr: 'NT_STATUS_NO_SUCH_GROUP' };
  };
  const result = await removeAdUser(runner, 'alice', ['DDP_HSM', 'DDP_Altium', 'DDP_Missing']);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.changedGroups, ['DDP_HSM']);
  assert.deepEqual(result.unchangedGroups, ['DDP_Altium']);
  assert.deepEqual(result.missingGroups, ['DDP_Missing']);
  assert.equal(calls.length, 3);

  // User not found short-circuits remaining groups without throwing.
  let userMissingCalls = 0;
  const missingUserRunner: NetRpcRunner = async () => {
    userMissingCalls++;
    return { ok: false, stdout: '', stderr: 'NT_STATUS_NO_SUCH_USER' };
  };
  const missingRes = await removeAdUser(missingUserRunner, 'ghost', ['DDP_HSM', 'DDP_Altium']);
  assert.equal(missingRes.status, 'noop');
  assert.equal(missingRes.userNotFound, true);
  assert.equal(userMissingCalls, 1);
  assert.match(missingRes.message, /查無帳號/);

  // User not in any group returns noop hint.
  const noneRunner: NetRpcRunner = async () => ({ ok: false, stdout: '', stderr: 'NT_STATUS_MEMBER_NOT_IN_GROUP' });
  const noneRes = await removeAdUser(noneRunner, 'bob', ['DDP_HSM', 'DDP_Altium']);
  assert.equal(noneRes.status, 'noop');
  assert.match(noneRes.message, /無需移除/);
});

test('addAdUser is idempotent when user is already in group and reports partial/failed cleanly', async () => {
  const runner: NetRpcRunner = async args => {
    if (args[3] === 'DDP_HSM') return { ok: true, stdout: '', stderr: '' };
    return { ok: false, stdout: '', stderr: 'NT_STATUS_MEMBER_IN_GROUP' };
  };
  const res = await addAdUser(runner, 'alice', ['DDP_HSM', 'DDP_Altium']);
  assert.equal(res.status, 'completed');
  assert.deepEqual(res.changedGroups, ['DDP_HSM']);
  assert.deepEqual(res.unchangedGroups, ['DDP_Altium']);

  const partialRunner: NetRpcRunner = async args => {
    if (args[3] === 'DDP_HSM') return { ok: true, stdout: '', stderr: '' };
    return { ok: false, stdout: '', stderr: 'NT_STATUS_ACCESS_DENIED' };
  };
  const partial = await addAdUser(partialRunner, 'alice', ['DDP_HSM', 'DDP_Altium']);
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.failedGroups, ['DDP_Altium']);
});

test('parseLoaDate validates YYYY-MM-DD calendar dates and supports preserve/clear/set', () => {
  assert.deepEqual(parseLoaDate(undefined), { kind: 'preserve' });
  assert.deepEqual(parseLoaDate(null), { kind: 'preserve' });
  assert.deepEqual(parseLoaDate(''), { kind: 'clear' });
  assert.deepEqual(parseLoaDate('2026-12-21'), { kind: 'set', value: '2026-12-21' });
  assert.deepEqual(parseLoaDate(' 2026-02-28 '), { kind: 'set', value: '2026-02-28' });
  assert.throws(() => parseLoaDate('2026-12-21T09:30:00+08:00'), InvalidRequest);
  assert.throws(() => parseLoaDate('2026-02-30'), InvalidRequest);
  assert.throws(() => parseLoaDate('2026-13-01'), InvalidRequest);
  assert.equal(taipeiDateString(new Date('2026-12-21T16:30:00Z')), '2026-12-22');
  assert.equal(formatDateOnly(new Date('2026-12-21T16:30:00Z')), '2026-12-22');
  assert.equal(formatDateOnly('2026-12-21T00:00:00Z'), '2026-12-21');
});

test('updateUserStatus, deactivateDueUsers, and reinstateDueUsers enforce LOA date rules and AD sync', async () => {
  type UserRow = {
    user_key: string;
    status: 'Active' | 'Inactive' | 'Pending';
    loa_start_date: string | null;
    loa_end_date: string | null;
    loa_start_applied_date: string | null;
    removed_ad_groups: string[];
    version: number;
  };
  const users = new Map<string, UserRow>([
    ['example\\alice', { user_key: 'example\\alice', status: 'Active', loa_start_date: null, loa_end_date: null, loa_start_applied_date: null, removed_ad_groups: [], version: 0 }],
    ['example\\bob', { user_key: 'example\\bob', status: 'Inactive', loa_start_date: '2026-12-10', loa_end_date: '2026-12-20', loa_start_applied_date: '2026-12-10', removed_ad_groups: ['DDP_HSM'], version: 2 }],
    ['example\\carol', { user_key: 'example\\carol', status: 'Pending', loa_start_date: '2026-12-22', loa_end_date: '2026-12-25', loa_start_applied_date: null, removed_ad_groups: [], version: 1 }],
  ]);

  const queryHandler = async (sql: string, params: unknown[] = []) => {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK' || q.startsWith('SELECT pg_advisory_xact_lock')) {
      return { rows: [], rowCount: 0 };
    }
    if (q.startsWith('SELECT pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 };
    if (q.startsWith('SELECT pg_advisory_unlock')) return { rows: [], rowCount: 0 };
    if (q.startsWith('SELECT 1 FROM users')) {
      const exists = users.has(String(params[1]));
      return { rows: exists ? [{ '?column?': 1 }] : [], rowCount: exists ? 1 : 0 };
    }
    if (q.startsWith('INSERT INTO explorer_user')) return { rows: [], rowCount: 0 };
    if (q.startsWith('SELECT status, loa_start_date::text AS loa_start_date')) {
      const row = users.get(String(params[0]));
      return { rows: row ? [{ ...row, removed_ad_groups: [...row.removed_ad_groups] }] : [], rowCount: row ? 1 : 0 };
    }
    if (q.startsWith('UPDATE explorer_user SET status=$2, loa_start_date=$3, loa_end_date=$4, loa_start_applied_date=$5')) {
      const row = users.get(String(params[0]))!;
      row.status = params[1] as UserRow['status'];
      row.loa_start_date = (params[2] as string | null) ?? null;
      row.loa_end_date = (params[3] as string | null) ?? null;
      row.loa_start_applied_date = (params[4] as string | null) ?? null;
      if (row.status === 'Active') row.removed_ad_groups = [];
      row.version += 1;
      return { rows: [{ version: row.version }], rowCount: 1 };
    }
    if (q.startsWith('UPDATE explorer_user SET removed_ad_groups=')) {
      const row = users.get(String(params[0]));
      const incoming = params[1] as string[];
      const expectedVersion = Number(params[2]);
      const applied = (params[3] as string | null) ?? null;
      if (!row || row.version !== expectedVersion || row.status === 'Active') return { rows: [], rowCount: 0 };
      row.removed_ad_groups = [...new Set([...row.removed_ad_groups, ...incoming])].sort();
      if (applied) row.loa_start_applied_date = applied;
      row.version += 1;
      return { rows: [{ version: row.version }], rowCount: 1 };
    }
    if (q.startsWith('SELECT user_key, status, loa_end_date::text AS loa_end_date')) {
      const today = String(params[0]);
      const due = [...users.values()].filter(r =>
        (r.status === 'Inactive' || r.status === 'Pending') &&
        r.loa_end_date !== null &&
        r.loa_end_date <= today,
      ).sort((a, b) => a.loa_end_date!.localeCompare(b.loa_end_date!))
        .map(r => ({ ...r, removed_ad_groups: [...r.removed_ad_groups] }));
      return { rows: due, rowCount: due.length };
    }
    if (q.startsWith('SELECT user_key, status, loa_start_date::text AS loa_start_date')) {
      const today = String(params[0]);
      const due = [...users.values()].filter(r =>
        (r.status === 'Inactive' || r.status === 'Pending') &&
        r.loa_start_date !== null &&
        r.loa_start_date <= today &&
        (r.loa_start_applied_date === null || r.loa_start_applied_date < r.loa_start_date) &&
        (r.loa_end_date === null || r.loa_end_date > today),
      ).sort((a, b) => a.loa_start_date!.localeCompare(b.loa_start_date!))
        .map(r => ({ ...r, removed_ad_groups: [...r.removed_ad_groups] }));
      return { rows: due, rowCount: due.length };
    }
    if (q.startsWith("UPDATE explorer_user SET status='Active'")) {
      const row = users.get(String(params[0]));
      const expectedVersion = Number(params[1]);
      if (!row || row.version !== expectedVersion || row.status === 'Active') return { rows: [], rowCount: 0 };
      row.status = 'Active';
      row.loa_start_date = null;
      row.loa_end_date = null;
      row.loa_start_applied_date = null;
      row.removed_ad_groups = [];
      row.version += 1;
      return { rows: [{ user_key: row.user_key }], rowCount: 1 };
    }
    throw new Error('Unexpected SQL in mock: ' + q);
  };

  const fakePool = {
    query: queryHandler,
    connect: async () => ({ query: queryHandler, release: () => {} }),
  } as unknown as import('pg').Pool;

  const nowDec21 = new Date('2026-12-21T09:00:00+08:00');

  // 1. Active -> Pending without loa_end_date is rejected; start > end is rejected
  await assert.rejects(
    () => updateUserStatus(fakePool, '1', 'example\\alice', 'Pending', 'Active', '', { now: nowDec21 }),
    InvalidRequest,
  );
  await assert.rejects(
    () => updateUserStatus(fakePool, '1', 'example\\alice', 'Pending', 'Active', '2026-12-20', {
      loaStartDate: '2026-12-25',
      now: nowDec21,
    }),
    InvalidRequest,
  );

  // 2. Active -> Pending with future loa_start_date schedules deactivation (does not trigger removeAdUser immediately)
  let removeCalls = 0;
  const futureRes = await updateUserStatus(fakePool, '1', 'example\\alice', 'Pending', 'Active', '2026-12-30', {
    loaStartDate: '2026-12-24',
    now: nowDec21,
    onDeactivate: async () => {
      removeCalls++;
      return {
        action: 'remove', status: 'completed', account: 'alice',
        changedGroups: ['DDP_Altium'], unchangedGroups: [], missingGroups: [], failedGroups: [],
        userNotFound: false, message: 'removed',
      };
    },
  });
  assert.equal(removeCalls, 0);
  assert.equal(futureRes.status, 'Pending');
  assert.equal(futureRes.loa_start_date, '2026-12-24');
  assert.equal(futureRes.loa_end_date, '2026-12-30');
  assert.equal(futureRes.ad_sync?.status, 'skipped');

  // 3. Updating loa_start_date to today (<= now) triggers removeAdUser immediately and sets loa_start_applied_date
  const todayRes = await updateUserStatus(fakePool, '1', 'example\\alice', 'Pending', 'Pending', null, {
    loaStartDate: '2026-12-21',
    now: nowDec21,
    onDeactivate: async () => {
      removeCalls++;
      return {
        action: 'remove', status: 'completed', account: 'alice',
        changedGroups: ['DDP_Altium'], unchangedGroups: [], missingGroups: [], failedGroups: [],
        userNotFound: false, message: 'removed',
      };
    },
  });
  assert.equal(removeCalls, 1);
  assert.equal(todayRes.loa_start_date, '2026-12-21');
  assert.equal(todayRes.loa_end_date, '2026-12-30');
  assert.equal(users.get('example\\alice')?.loa_start_applied_date, '2026-12-21');
  assert.deepEqual(users.get('example\\alice')?.removed_ad_groups, ['DDP_Altium']);

  // 4. Manual switch back to Active triggers addAdUser with removed_ad_groups and clears both dates + groups
  const activateCalls: { userKey: string; groups: readonly string[] }[] = [];
  const reactivateRes = await updateUserStatus(fakePool, '1', 'example\\alice', 'Active', 'Pending', '', {
    now: nowDec21,
    onActivate: async (userKey, groups) => {
      activateCalls.push({ userKey, groups });
      return {
        action: 'add', status: 'completed', account: userKey,
        changedGroups: groups, unchangedGroups: [], missingGroups: [], failedGroups: [],
        userNotFound: false, message: '已恢復 AD 群組權限：' + groups.join(', '),
      };
    },
  });
  assert.equal(reactivateRes.status, 'Active');
  assert.equal(reactivateRes.loa_start_date, null);
  assert.equal(reactivateRes.loa_end_date, null);
  assert.equal(reactivateRes.ad_sync?.action, 'add');
  assert.deepEqual(activateCalls, [{ userKey: 'example\\alice', groups: ['DDP_Altium'] }]);
  assert.equal(users.get('example\\alice')?.loa_start_date, null);
  assert.equal(users.get('example\\alice')?.loa_end_date, null);
  assert.equal(users.get('example\\alice')?.loa_start_applied_date, null);
  assert.deepEqual(users.get('example\\alice')?.removed_ad_groups, []);

  // 5. Scheduled sync on 2026-12-22: reinstates bob (end 12-20) and deactivates carol (start 12-22, end 12-25)
  const restoredCalls: { userKey: string; groups: readonly string[] }[] = [];
  const reinstateSummary = await reinstateDueUsers(
    fakePool,
    async (userKey, groups) => {
      restoredCalls.push({ userKey, groups });
      return {
        action: 'add', status: 'completed', account: userKey,
        changedGroups: groups, unchangedGroups: [], missingGroups: [], failedGroups: [],
        userNotFound: false, message: 'ok',
      };
    },
    ['DDP_HSM', 'DDP_Altium'],
    new Date('2026-12-22T00:01:00+08:00'),
  );
  assert.equal(reinstateSummary.candidates, 1);
  assert.equal(reinstateSummary.reinstated, 1);
  assert.equal(users.get('example\\bob')?.status, 'Active');
  assert.deepEqual(restoredCalls, [{ userKey: 'example\\bob', groups: ['DDP_HSM'] }]);

  const deactivateSummary = await deactivateDueUsers(
    fakePool,
    async userKey => ({
      action: 'remove', status: 'completed', account: userKey,
      changedGroups: ['DDP_SOLIDWORKS'], unchangedGroups: [], missingGroups: [], failedGroups: [],
      userNotFound: false, message: 'removed',
    }),
    new Date('2026-12-22T00:01:00+08:00'),
  );
  assert.equal(deactivateSummary.candidates, 1);
  assert.equal(deactivateSummary.deactivated, 1);
  assert.equal(users.get('example\\carol')?.loa_start_applied_date, '2026-12-22');
  assert.deepEqual(users.get('example\\carol')?.removed_ad_groups, ['DDP_SOLIDWORKS']);

  // Second run same day does not re-trigger carol
  const secondDeactivate = await deactivateDueUsers(
    fakePool,
    async () => { throw new Error('should not run twice'); },
    new Date('2026-12-22T12:00:00+08:00'),
  );
  assert.equal(secondDeactivate.candidates, 0);

  // 6. Optimistic concurrency: if operator mutates row during RPC, reinstatement does not clobber it
  users.get('example\\carol')!.loa_end_date = '2026-12-22';
  const conflictSummary = await reinstateDueUsers(
    fakePool,
    async (userKey, groups) => {
      users.get(userKey)!.version += 1;
      return {
        action: 'add', status: 'completed', account: userKey,
        changedGroups: groups, unchangedGroups: [], missingGroups: [], failedGroups: [],
        userNotFound: false, message: 'ok',
      };
    },
    ['DDP_HSM'],
    new Date('2026-12-22T00:05:00+08:00'),
  );
  assert.equal(conflictSummary.candidates, 1);
  assert.equal(conflictSummary.reinstated, 0);
  assert.equal(conflictSummary.skippedConflict, 1);
  assert.equal(users.get('example\\carol')?.status, 'Pending');

  // 7. If both loa_start_date and loa_end_date <= today, deactivateDueUsers skips so reinstateDueUsers restores
  users.set('example\\dave', {
    user_key: 'example\\dave', status: 'Inactive',
    loa_start_date: '2026-12-18', loa_end_date: '2026-12-20',
    loa_start_applied_date: null, removed_ad_groups: ['DDP_HSM'], version: 1,
  });
  const skipExpired = await deactivateDueUsers(
    fakePool,
    async () => { throw new Error('should skip expired LOA'); },
    new Date('2026-12-22T00:10:00+08:00'),
  );
  assert.equal(skipExpired.candidates, 0);
});

test('removeAdUser does not report NT_STATUS_OK as failure reason when command fails', async () => {
  const runner: NetRpcRunner = async () => ({
    ok: false,
    stdout: 'connect: NT_STATUS_OK',
    stderr: 'timeout',
  });
  const res = await removeAdUser(runner, 'alice', ['DDP_HSM']);
  assert.equal(res.status, 'failed');
  assert.deepEqual(res.failedGroups, ['DDP_HSM']);
});

test('reinstateDueUsers and deactivateDueUsers destroy lock connection when pg_advisory_unlock fails', async () => {
  const releaseArgs: unknown[] = [];
  const brokenUnlockPool = {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => ({
      query: async (sql: string) => {
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 };
        if (sql.includes('pg_advisory_unlock')) throw new Error('connection reset');
        return { rows: [], rowCount: 0 };
      },
      release: (destroy?: unknown) => { releaseArgs.push(destroy); },
    }),
  } as unknown as import('pg').Pool;

  await reinstateDueUsers(brokenUnlockPool, async () => { throw new Error('unused'); }, ['DDP_HSM']);
  await deactivateDueUsers(brokenUnlockPool, async () => { throw new Error('unused'); });
  assert.deepEqual(releaseArgs, [true, true]);
});

test('runSnapshot preserves non-Active or removed_ad_groups explorer_user rows on SUCCESS', async () => {
  const executedSql: string[] = [];
  const fakeClient = {
    query: async (sql: string) => {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      executedSql.push(normalized);
      if (normalized.startsWith('SELECT pg_try_advisory_lock')) return { rows: [{ locked: true }], rowCount: 1 };
      if (normalized.startsWith('INSERT INTO sync_runs')) return { rows: [{ id: '101', started_at: new Date() }], rowCount: 1 };
      if (normalized.startsWith('INSERT INTO snapshots')) return { rows: [{ id: '99', revision: 'rev-1' }], rowCount: 1 };
      if (normalized.startsWith('UPDATE snapshots')) return { rows: [{ revision: 'rev-1' }], rowCount: 1 };
      if (normalized.startsWith('WITH upserted AS')) return { rows: [{ added: 0, updated: 0 }], rowCount: 1 };
      if (normalized.startsWith('WITH deleted AS')) return { rows: [{ removed: 0 }], rowCount: 1 };
      if (normalized.startsWith('WITH inserted AS')) return { rows: [{ added: 0 }], rowCount: 1 };
      if (normalized.startsWith('WITH changes AS')) return { rows: [{ added: 0, updated: 0, removed: 0 }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  };
  const fakePool = {
    connect: async () => fakeClient,
  } as unknown as import('pg').Pool;

  const outcome = await runSnapshot(fakePool, null, async () => ({ status: 'SUCCESS', diagnostics: {} }));
  assert.equal(outcome.status, 'SUCCESS');
  assert.ok('id' in outcome);
  assert.equal(outcome.id, '99');
  assert.equal(outcome.runId, '101');
  const deleteSql = executedSql.find(q => q.startsWith('DELETE FROM explorer_user e'));
  assert.ok(deleteSql);
  assert.match(deleteSql, /e\.status = 'Active'/);
  assert.match(deleteSql, /e\.removed_ad_groups = '\{\}'::text\[\]/);
});
