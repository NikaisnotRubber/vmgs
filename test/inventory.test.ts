import assert from 'node:assert/strict';
import test from 'node:test';
import { capacityFor, inferJob } from '../src/inventory.ts';

test('三段、四段 Zentera Role 依去重後的名稱投票，並列不套用任一職系', () => {
  const names = ['ICTBG_TWTAO_TISBU_ME', 'BG_BU_EE', ' bg_bu_ee ', 'BG_BU_EE'];
  assert.deepEqual(inferJob(names), { job: null, tied: true });
  assert.deepEqual(inferJob([...names, 'BG_A-B_me']), { job: 'ME', tied: false });
  assert.deepEqual(inferJob(['A_B_EE', 'A_B_ME', 'A_B_TE', 'A_C_TE']), { job: 'TE', tied: false });
  const fallback = capacityFor({ names, count: 11, limits: new Map([['ME', 15], ['EE', 12]]), scanStatus: 'PARTIAL' });
  assert.equal(fallback.user_limit, 10);
  assert.equal(fallback.state, 'overloaded');
  assert.equal(fallback.excess, 1);
});

test('管理與格式不符的 Role 不參與職系判定，缺少職系仍套用預設上限', () => {
  const names = ['DDP-IT-ADMIN', 'ddp-it-admin', 'A_B', 'A_B_C_D_E', 'A__ME', 'A_B_', 'A_B_!', 'A_ _X', 'A_B_---'];
  assert.deepEqual(inferJob(names), { job: null, tied: false });
  assert.deepEqual(capacityFor({ names: [], count: 10, limits: new Map(), scanStatus: 'SCANNED' }), {
    job: null, tied: false, access_count: 10, user_limit: 10, uses_default: true, ratio: 1, state: 'full', excess: 0,
  });
});

test('不完整掃描只以已確認授權判定滿額及超載', () => {
  const status = (count: number) => capacityFor({ names: [], count, limits: new Map(), scanStatus: 'PARTIAL' }).state;
  assert.equal(status(9), 'unverified');
  assert.equal(status(10), 'full');
  assert.equal(status(11), 'overloaded');
});
