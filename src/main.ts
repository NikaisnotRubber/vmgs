import { setServers } from 'node:dns';
import { isIPv4 } from 'node:net';
import { database, integrationDatabase, migrate } from './db.ts';
import { serviceAccounts } from './integration/accounts.ts';
import { createApp } from './http.ts';
import { createRpc, RdpCollector, resolveVM } from './rpc.ts';
import { dueSlot } from './schedule.ts';
import { Sessions } from './session.ts';
import type { Credentials } from './session.ts';
import { collectSources, runSnapshot } from './snapshot.ts';
import type { CollectionProgress, CollectionState } from './snapshot.ts';
import { loadPolicies, readInventory, zenteraClient } from './zentera.ts';

const env = process.env;
const pool = database();
const enabled = (env.DDP_COLLECTION_ENABLED ?? 'true') === 'true';
const domain = (env.AD_NETBIOS_DOMAIN ?? '').trim();
const dc = (env.DC_IP ?? '').trim();
const normalization = { domain, dnsSuffix: (env.DNS_SUFFIX ?? '').trim().toLowerCase().replace(/\.$/, '') };
const sqlEnabled = Boolean(env.DDP_SQL_PASSWORD && env.DDP_OPERATOR_TOKEN);
const sqlReader = sqlEnabled ? database(env, true) : undefined;
pool.on('error', () => console.error('PostgreSQL 閒置連線中斷'));
sqlReader?.on('error', () => console.error('PostgreSQL 唯讀連線中斷'));

function connectWindows(credentials: Credentials) {
  return new RdpCollector(dc, createRpc({ ...credentials, domain }));
}

function collect(scheduledFor: string | null, credentials: Credentials, progress: CollectionProgress) {
  return runSnapshot(pool, scheduledFor, async (db, id) => {
    const suffix = normalization.dnsSuffix;
    const onlineField = (env.ZENTERA_ONLINE_FIELD ?? '').trim();
    const onlineValue = (env.ZENTERA_ONLINE_VALUE ?? 'online').trim().toLowerCase();
    const offlineValue = (env.ZENTERA_OFFLINE_VALUE ?? 'offline').trim().toLowerCase();
    const call = await zenteraClient(env.DDP_ZCENTER_CA_BUNDLE, env.DDP_ZCENTER_INSECURE_TLS === 'true');
    const result = await collectSources(db, id, {
      discover: async () => {
        if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(suffix) ||
            (onlineField && (!onlineValue || !offlineValue || onlineValue === offlineValue))) {
          throw new Error('Invalid inventory configuration');
        }
        return readInventory(await call('$Customer.listEndServers'), suffix, onlineField, onlineValue, offlineValue);
      },
      withWindows: async work => {
        if (env.DDP_DNS_SERVERS) setServers(env.DDP_DNS_SERVERS.split(',').map(server => server.trim()));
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

async function main() {
  if (enabled && (!/^[a-z0-9_.-]+$/i.test(domain) || !isIPv4(dc))) {
    throw new Error('請設定 AD 網域和網域控制站 IPv4 位址');
  }
  const sessions = enabled ? new Sessions() : undefined;
  const profileUrl = env.DDP_USER_INFO_URL ? new URL(env.DDP_USER_INFO_URL) : null;
  if (profileUrl && !['https:', 'http:'].includes(profileUrl.protocol)) throw new Error('人員目錄網址須使用 HTTPS 或 HTTP');
  let active = false;
  let processedSlot: string | null = null;
  let collectionProgress: CollectionState | null = null;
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
  function schedule() {
    const slot = dueSlot(new Date());
    const session = sessions?.schedule();
    if (session && slot && slot !== processedSlot) {
      void start(slot, session.credentials)?.catch(() => console.error('無法儲存快照，將在下次排程檢查時重試'));
    }
  }
  const accounts = serviceAccounts(env.DDP_INTEGRATION_ACCOUNTS);
  if (accounts.length && !env.DDP_INTEGRATION_DB_PASSWORD) throw new Error('請設定 DDP_INTEGRATION_DB_PASSWORD');
  const integrationPool = accounts.length ? integrationDatabase() : undefined;
  integrationPool?.on('error', () => console.error('整合 API 唯讀連線中斷'));
  const app = createApp(pool, {
    integration: { accounts, pool: integrationPool, ...normalization,
      allowRemote: env.DDP_INTEGRATION_ALLOW_REMOTE === 'true',
      profile: profileUrl && domain ? { url: profileUrl, domain } : undefined },
    operatorToken: env.DDP_OPERATOR_TOKEN, sqlReader, publicOrigin: env.DDP_PUBLIC_ORIGIN,
    ...normalization,
    profile: profileUrl && env.AD_NETBIOS_DOMAIN ? { url: profileUrl, domain: env.AD_NETBIOS_DOMAIN } : undefined,
    isCollecting: () => active,
    collectionProgress: () => collectionProgress,
    collection: sessions ? {
      sessions,
      verify: async credentials => { await connectWindows(credentials).getDomainSid(); },
      start: credentials => start(null, credentials),
    } : undefined,
  });
  await migrate(pool, sqlEnabled ? env.DDP_SQL_PASSWORD : undefined, accounts.length ? env.DDP_INTEGRATION_DB_PASSWORD : undefined, normalization);
  Bun.serve({
    port: Number(env.PORT ?? 8787),
    hostname: env.HOST ?? '0.0.0.0',
    idleTimeout: 60,
    fetch: (request, server) => {
      const path = new URL(request.url).pathname;
      // 舊 GUI 批次可查 100 人，匯出亦可能長時間等待；維持原服務的回應期限。
      if (['/api/snapshot/users','/api/sdp/users','/api/export.csv','/api/export.xlsx','/api/member-profile'].includes(path)) {
        server.timeout(request, 0);
      }
      return app.fetch(request, { peer: server.requestIP(request)?.address });
    },
  });
  console.log('DDP Explorer 已啟動');
  if (enabled) {
    schedule();
    setInterval(schedule, 15_000).unref();
  }
}

main().catch(async error => {
  console.error('DDP Explorer 啟動失敗', error instanceof Error ? error.message : '');
  process.exitCode = 1;
  await pool.end();
});
