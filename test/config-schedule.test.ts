import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadAppConfig, parseYamlConfig } from '../src/config.ts';
import { createSchedule, parseCron } from '../src/schedule.ts';

test('parses valid 5-field cron expressions and rejects invalid ones', () => {
  const spec = parseCron('0,30 */6 1-15 * 1-5');
  assert.deepEqual([...spec.minutes], [0, 30]);
  assert.deepEqual([...spec.hours], [0, 6, 12, 18]);
  assert.deepEqual([...spec.daysOfWeek], [1, 2, 3, 4, 5]);
  assert.throws(() => parseCron('30 7 * *'));
  assert.throws(() => parseCron('60 7 * * *'));
  assert.throws(() => parseCron('0 24 * * *'));
  assert.throws(() => parseCron('0 7 * * 8'));
});

test('evaluates custom weekday cron schedule in configured timezone', () => {
  const schedule = createSchedule({
    timezone: 'Asia/Taipei',
    crons: ['15 9 * * 1-5', '45 18 * * 1-5'],
  });
  // 2026-11-26 is Thursday in Taipei (+08:00)
  assert.equal(schedule.dueSlot(new Date('2026-11-26T01:14:59Z')), null);
  assert.equal(schedule.dueSlot(new Date('2026-11-26T01:15:00Z')), '2026-11-26T09:15:00+08:00');
  assert.equal(schedule.dueSlot(new Date('2026-11-26T10:45:00Z')), '2026-11-26T18:45:00+08:00');
  // 2026-11-28 is Saturday in Taipei
  assert.equal(schedule.dueSlot(new Date('2026-11-28T05:00:00Z')), null);
});

test('evaluates UTC schedule and validates timezone names', () => {
  const schedule = createSchedule({ timezone: 'UTC', crons: ['0 */4 * * *'] });
  assert.equal(schedule.dueSlot(new Date('2026-11-26T08:30:00Z')), '2026-11-26T08:00:00+00:00');
  assert.throws(() => createSchedule({ timezone: 'Invalid/Zone', crons: ['0 0 * * *'] }));
});

test('loads YAML config and lets environment variables override YAML values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vmgs-config-'));
  try {
    const file = join(dir, 'config.yml');
    writeFileSync(file, `
collection:
  enabled: true
  schedule:
    timezone: Asia/Tokyo
    crons:
      - "0 8 * * 1-5"
      - "0 17 * * 1-5"
ad:
  netbiosDomain: ACME
  dcIp: 192.0.2.10
  dnsSuffix: ACME.LOCAL.
  dnsServers:
    - 192.0.2.53
zentera:
  onlineField: status
  onlineValue: ONLINE
  offlineValue: OFFLINE
  insecureTls: false
profile:
  userInfoUrl: https://dir.example.test/api
integration:
  allowRemote: true
`, 'utf8');

    const fromYaml = loadAppConfig({}, file);
    assert.equal(fromYaml.collection.enabled, true);
    assert.equal(fromYaml.collection.schedule.timezone, 'Asia/Tokyo');
    assert.deepEqual(fromYaml.collection.schedule.crons, ['0 8 * * 1-5', '0 17 * * 1-5']);
    assert.equal(fromYaml.ad.netbiosDomain, 'ACME');
    assert.equal(fromYaml.ad.dcIp, '192.0.2.10');
    assert.equal(fromYaml.ad.dnsSuffix, 'acme.local');
    assert.deepEqual(fromYaml.ad.dnsServers, ['192.0.2.53']);
    assert.equal(fromYaml.zentera.onlineField, 'status');
    assert.equal(fromYaml.zentera.onlineValue, 'online');
    assert.equal(fromYaml.profile.userInfoUrl?.href, 'https://dir.example.test/api');
    assert.equal(fromYaml.integration.allowRemote, true);

    const overridden = loadAppConfig({
      DDP_CONFIG_FILE: file,
      DDP_COLLECTION_ENABLED: 'false',
      DDP_SCHEDULE_TIMEZONE: 'Asia/Taipei',
      DDP_SCHEDULE_CRONS: '30 6 * * *',
      AD_NETBIOS_DOMAIN: 'CORP',
    });
    assert.equal(overridden.collection.enabled, false);
    assert.equal(overridden.collection.schedule.timezone, 'Asia/Taipei');
    assert.deepEqual(overridden.collection.schedule.crons, ['30 6 * * *']);
    assert.equal(overridden.ad.netbiosDomain, 'CORP');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fails fast on missing explicit config path or invalid YAML types', () => {
  assert.throws(() => loadAppConfig({ DDP_CONFIG_FILE: '/nonexistent/vmgs-config.yml' }));
  assert.throws(() => parseYamlConfig('collection:\n  enabled: "not-a-boolean"\n'));
  assert.throws(() => parseYamlConfig('- item1\n- item2\n'));
});

test('computes slot UTC offset at the slot instant across DST transitions', () => {
  // 2026-03-08 in America/New_York: 02:00 EST jumps to 03:00 EDT.
  // At 08:00 UTC (04:00 EDT), the 01:30 local slot happened before spring-forward (-05:00), not -04:00.
  const schedule = createSchedule({ timezone: 'America/New_York', crons: ['30 1 * * *'] });
  assert.equal(schedule.dueSlot(new Date('2026-03-08T08:00:00Z')), '2026-03-08T01:30:00-05:00');
  // After spring-forward, a 03:30 local slot uses EDT (-04:00).
  const postDst = createSchedule({ timezone: 'America/New_York', crons: ['30 3 * * *'] });
  assert.equal(postDst.dueSlot(new Date('2026-03-08T08:00:00Z')), '2026-03-08T03:30:00-04:00');
});
