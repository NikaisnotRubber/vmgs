import { setServers } from 'node:dns';
import { isIPv4 } from 'node:net';
import { addAdUser, createNetRpc, extractAdUsername, removeAdUser, syncResult, taipeiDateString } from './ad-group.ts';
import type { AdGroupSyncResult } from './ad-group.ts';
import { createAccess } from './access.ts';
import { loadAppConfig } from './config.ts';
import { database, integrationDatabase, migrate } from './db.ts';
import { serviceAccounts } from './integration/accounts.ts';
import { createApp } from './http.ts';
import { createRpc, RdpCollector, resolveVM } from './rpc.ts';
import { AD_NAME_PATTERN } from './schemas.ts';
import { deactivateDueUsers, reinstateDueUsers } from './sdp.ts';
import { Sessions } from './session.ts';
import type { Credentials } from './session.ts';
import { collectSources, runSnapshot } from './snapshot.ts';
import type { CollectionProgress, CollectionState } from './snapshot.ts';
import { createZenteraUserLoader, loadPolicies, readInventory, zenteraClient } from './zentera.ts';

const env = process.env;
const config = loadAppConfig(env);
const pool = database();
const enabled = config.collection.enabled;
const domain = config.ad.netbiosDomain;
const dc = config.ad.dcIp;
const normalization = { domain, dnsSuffix: config.ad.dnsSuffix };
const operatorToken = env.DDP_OPERATOR_TOKEN?.trim() || undefined;
const sqlEnabled = Boolean(env.DDP_SQL_PASSWORD && operatorToken);
const sqlReader = sqlEnabled ? database(env, true) : undefined;
const LONG_RUNNING_PATHS: ReadonlySet<string> = new Set([
  '/api/snapshot/users',
  '/api/sdp/users',
  '/api/export.csv',
  '/api/export.xlsx',
  '/api/member-profile',
]);
pool.on('error', () => console.error('PostgreSQL 閒置連線中斷'));
sqlReader?.on('error', () => console.error('PostgreSQL 唯讀連線中斷'));

function parsePort(raw: string | undefined): number {
  if (!raw || !raw.trim()) return 8787;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error('PORT 必須是 1 到 65535 的整數');
  }
  return parsed;
}

function connectWindows(credentials: Credentials) {
  return new RdpCollector(dc, createRpc({ ...credentials, domain }));
}

function withDomainNetRpc(
  action: 'remove' | 'add',
  credentials: Credentials,
  userKey: string,
  run: (runner: ReturnType<typeof createNetRpc>, username: string) => Promise<AdGroupSyncResult>,
): Promise<AdGroupSyncResult> {
  const username = extractAdUsername(userKey, domain);
  if (!username) {
    const label = action === 'remove' ? '移除' : '恢復';
    return Promise.resolve(syncResult(action, 'skipped', userKey, `非本網域 AD 帳號，已略過 AD 群組${label}`));
  }
  return run(createNetRpc({ domain, dcIp: dc, credentials }), username);
}

function removeDomainUserGroups(credentials: Credentials, userKey: string): Promise<AdGroupSyncResult> {
  return withDomainNetRpc('remove', credentials, userKey, (runner, username) =>
    removeAdUser(runner, username, config.ad.managedGroups));
}

function restoreDomainUserGroups(
  credentials: Credentials,
  userKey: string,
  groups: readonly string[],
): Promise<AdGroupSyncResult> {
  return withDomainNetRpc('add', credentials, userKey, (runner, username) =>
    addAdUser(runner, username, groups));
}

function collect(scheduledFor: string | null, credentials: Credentials, progress: CollectionProgress) {
  return runSnapshot(pool, scheduledFor, async (db, id) => {
    const suffix = normalization.dnsSuffix;
    const { onlineField, onlineValue, offlineValue, caBundle, insecureTls } = config.zentera;
    const call = await zenteraClient(caBundle, insecureTls);
    const result = await collectSources(db, id, {
      discover: async () => {
        if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(suffix) ||
            (onlineField && (!onlineValue || !offlineValue || onlineValue === offlineValue))) {
          throw new Error('Invalid inventory configuration');
        }
        return readInventory(await call('$Customer.listEndServers'), suffix, onlineField, onlineValue, offlineValue);
      },
      withWindows: async work => {
        const rdp = connectWindows(credentials);
        const domainSid = await rdp.getDomainSid();
        return work({
          scan: async vm => rdp.scan(vm.hostKey, await resolveVM(vm.hostKey, suffix), domainSid),
          expand: (scan, group) => rdp.expand(scan, group),
        });
      },
      loadPolicies: report => loadPolicies(call, suffix, domain, report),
    }, progress);
    return { ...result, diagnostics: { ...result.diagnostics, normalization } };
  });
}

let integrationPool: ReturnType<typeof integrationDatabase> | undefined;

async function closePools() {
  await Promise.allSettled([
    pool.end(),
    sqlReader?.end(),
    integrationPool?.end(),
  ]);
}

async function main() {
  const port = parsePort(env.PORT);
  if (enabled && (!AD_NAME_PATTERN.test(domain) || !isIPv4(dc))) {
    throw new Error('請設定 AD 網域和網域控制站 IPv4 位址');
  }
  if (enabled && config.ad.dnsServers.length) {
    setServers([...config.ad.dnsServers]);
  }
  const systemAdmin = enabled ? env.DDP_SYSTEM_ADMIN : undefined;
  const access = createAccess(pool, domain, systemAdmin);
  const sessions = enabled ? new Sessions() : undefined;
  const profileUrl = config.profile.userInfoUrl;
  const profileConfig = profileUrl && domain ? { url: profileUrl, domain } : undefined;
  let active = false;
  let processedSlot: string | null = null;
  let collectionProgress: CollectionState | null = null;
  let loaSyncing = false;
  let lastLoaSyncDate: string | null = null;

  function runLoaSync(trigger: 'startup' | 'daily' | 'schedule-assigned') {
    if (!enabled || loaSyncing) return;
    const session = sessions?.schedule();
    if (!session) return;
    const now = new Date();
    const today = taipeiDateString(now);
    if (trigger === 'daily' && lastLoaSyncDate === today) return;
    loaSyncing = true;
    void (async () => {
      const reinstateSummary = await reinstateDueUsers(
        pool,
        (userKey, groups) => restoreDomainUserGroups(session.credentials, userKey, groups),
        config.ad.managedGroups,
        now,
      );
      const deactivateSummary = await deactivateDueUsers(
        pool,
        userKey => removeDomainUserGroups(session.credentials, userKey),
        now,
      );
      if (reinstateSummary.locked && reinstateSummary.failed === 0 &&
          deactivateSummary.locked && deactivateSummary.failed === 0) {
        lastLoaSyncDate = today;
      }
      if (reinstateSummary.candidates > 0) {
        console.log('到期帳號 AD 群組恢復', JSON.stringify({
          trigger,
          date: today,
          candidates: reinstateSummary.candidates,
          reinstated: reinstateSummary.reinstated,
          skippedConflict: reinstateSummary.skippedConflict,
          failed: reinstateSummary.failed,
        }));
      }
      if (deactivateSummary.candidates > 0) {
        console.log('到期帳號 AD 群組移除', JSON.stringify({
          trigger,
          date: today,
          candidates: deactivateSummary.candidates,
          deactivated: deactivateSummary.deactivated,
          skippedConflict: deactivateSummary.skippedConflict,
          failed: deactivateSummary.failed,
        }));
      }
    })().catch(() => {
      console.error('LOA 到期帳號 AD 群組同步失敗，將於下次排程檢查時重試');
    }).finally(() => {
      loaSyncing = false;
    });
  }
  function start(slot: string | null, credentials: Credentials) {
    if (active) return null;
    active = true;
    const startedAt = Date.now();
    const current: CollectionState = {
      phase: 'PREPARE', status: 'RUNNING', startedAt, phaseStartedAt: startedAt, updatedAt: startedAt,
    };
    collectionProgress = current;
    const logPhase = (now: number) => console.log('快照採集階段', current.phase, JSON.stringify({
      elapsedMs: now - current.phaseStartedAt, ...current.counts,
    }));
    return collect(slot, credentials, (phase, counts) => {
      const now = Date.now();
      if (phase !== current.phase) {
        logPhase(now);
        current.phase = phase;
        current.phaseStartedAt = now;
      }
      current.counts = counts;
      current.updatedAt = now;
    }).then(result => {
      if (slot && result.status !== 'BUSY') processedSlot = slot;
      current.status = result.status;
      if ('id' in result) current.snapshotId = result.id;
      return result;
    }).catch(error => {
      current.status = 'FAILED';
      throw error;
    }).finally(() => {
      const finishedAt = Date.now();
      current.updatedAt = finishedAt;
      logPhase(finishedAt);
      console.log('快照採集', current.status, JSON.stringify({ elapsedMs: finishedAt - startedAt }));
      active = false;
    });
  }
  async function schedule() {
    const owner = sessions?.schedule();
    if (!owner) return;
    if (await access.roleOf(owner.credentials.username) === 'users') {
      sessions?.revokeAccount(owner.credentials.username);
      return;
    }
    if (owner !== sessions?.schedule()) return;
    const slot = config.collection.schedule.dueSlot(new Date());
    if (slot && slot !== processedSlot) {
      void start(slot, owner.credentials)?.catch(() => console.error('無法儲存快照，將在下次排程檢查時重試'));
    }
    runLoaSync('daily');
  }
  const accounts = serviceAccounts(env.DDP_INTEGRATION_ACCOUNTS);
  if (accounts.length && !env.DDP_INTEGRATION_DB_PASSWORD) throw new Error('請設定 DDP_INTEGRATION_DB_PASSWORD');
  integrationPool = accounts.length ? integrationDatabase() : undefined;
  integrationPool?.on('error', () => console.error('整合 API 唯讀連線中斷'));
  const app = createApp(pool, {
    integration: {
      accounts,
      pool: integrationPool,
      ...normalization,
      allowRemote: config.integration.allowRemote,
      profile: profileConfig,
    },
    systemAdmin, operatorToken, sqlReader, publicOrigin: env.DDP_PUBLIC_ORIGIN,
    ...normalization,
    profile: profileConfig,
    zenteraUsers: createZenteraUserLoader(
      () => zenteraClient(config.zentera.caBundle, config.zentera.insecureTls),
      normalization.dnsSuffix,
      normalization.domain,
    ),
    schedule: {
      crons: config.collection.schedule.crons,
      timezone: config.collection.schedule.timezone,
    },
    isCollecting: () => active,
    collectionProgress: () => collectionProgress,
    collection: sessions ? {
      sessions,
      verify: async credentials => { await connectWindows(credentials).getDomainSid(); },
      start: credentials => start(null, credentials),
    } : undefined,
    adGroups: sessions ? {
      removeUser: removeDomainUserGroups,
      addUser: restoreDomainUserGroups,
      defaultGroups: config.ad.managedGroups,
      onScheduleAssigned: () => runLoaSync('schedule-assigned'),
    } : undefined,
  });
  await migrate(pool, sqlEnabled ? env.DDP_SQL_PASSWORD : undefined, accounts.length ? env.DDP_INTEGRATION_DB_PASSWORD : undefined, normalization);
  const server = Bun.serve({
    port,
    hostname: env.HOST ?? '0.0.0.0',
    idleTimeout: 60,
    fetch: (request, srv) => {
      // 舊 GUI 批次可查 100 人，匯出亦可能長時間等待；維持原服務的回應期限。
      const url = request.url;
      const pathStart = url.indexOf('/', url.indexOf('://') + 3);
      if (pathStart !== -1) {
        const queryStart = url.indexOf('?', pathStart);
        const path = queryStart === -1 ? url.slice(pathStart) : url.slice(pathStart, queryStart);
        if (LONG_RUNNING_PATHS.has(path)) srv.timeout(request, 0);
      }
      return app.fetch(request, { peer: srv.requestIP(request)?.address });
    },
  });
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`收到 ${signal}，正在關閉 DDP Explorer`);
    void (async () => {
      await server.stop();
      await closePools();
      process.exit(0);
    })();
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  console.log('DDP Explorer 已啟動');
  if (enabled) {
    runLoaSync('startup');
    const tick = () => void schedule().catch(() => console.error('無法確認排程權限，本次暫停'));
    tick();
    setInterval(tick, 15_000).unref();
  }
}

main().catch(async error => {
  console.error('DDP Explorer 啟動失敗', error instanceof Error ? error.message : '');
  process.exitCode = 1;
  await closePools();
});
