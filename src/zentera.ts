import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { AD_NAME_PATTERN, HOST_KEY_PATTERN } from './schemas.ts';

type Args = Record<string, string>;
type Row = Record<string, unknown>;
export type ZenteraCall = (command: string, args?: Args) => Promise<Row[]>;
export type VM = { vmId: string; hostname: string; hostKey: string };
export type Target = { endServerId: string | null; hostname: string; hostKey: string | null };
export type Policy = { policyId: string; name: string; roleId: string; roleName: string; status: string; targets: Target[] };
export type Account = { accountKey: string; username: string };
export type ZenteraUser = Account & { roleIds: string[] };
export type ZenteraUserDirectoryEntry = Account & {
  firstName: string;
  lastName: string;
  email: string;
  status: string;
};

function row(value: unknown): Row {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('zCenter 資料格式無效');
  return value as Row;
}

function field(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function required(value: unknown, name: string): string {
  const result = field(value);
  if (!result || result.includes('\0')) throw new Error('zCenter 缺少有效欄位 ' + name);
  return result;
}

function id(value: unknown): string {
  return Number.isSafeInteger(value) ? String(value) : field(value);
}

type SignedJson = string | { [key: string]: SignedJson };

function referenceJson(value: SignedJson): string {
  if (typeof value === 'string') {
    return JSON.stringify(value).replace(/[^\x00-\x7E]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
  }
  return '{' + Object.entries(value).map(([key, item]) => referenceJson(key) + ': ' + referenceJson(item)).join(', ') + '}';
}

export function signRequest(keyId: string, secret: Buffer, cmd: string, args: Args) {
  const request = { cmd, args };
  const hmac = createHmac('sha1', secret).update(referenceJson(request)).digest('base64');
  return { request, kid: keyId, hmac };
}

export async function zenteraClient(caFile?: string, insecure = false): Promise<ZenteraCall> {
  let keys: Row;
  try {
    keys = row(JSON.parse(await readFile(new URL('../credentials.json', import.meta.url), 'utf8')));
  } catch {
    throw new Error('無法讀取專案根目錄的 credentials.json');
  }
  const keyId = required(keys.apiKeyId, 'apiKeyId');
  const secretBase64 = required(keys.apiSecretKeyBase64, 'apiSecretKeyBase64');
  const secret = Buffer.from(secretBase64, 'base64');
  const domain = required(keys.serviceDomainName, 'serviceDomainName');
  if (!secret.length || secret.toString('base64') !== secretBase64 ||
      !/^[a-z0-9.-]+(?::[0-9]{1,5})?$/i.test(domain)) {
    throw new Error('credentials.json 的金鑰或服務網址格式無效');
  }
  const url = new URL('https://' + domain + '/zCenter/webapi/doApi');
  const ca = caFile ? await readFile(caFile) : undefined;
  return async (cmd, args = {}) => {
    const body = referenceJson(signRequest(keyId, secret, cmd, args));
    const data = await new Promise<Row[]>((resolve, reject) => {
      const failed = () => reject(new Error('zCenter 呼叫失敗 ' + cmd));
      const req = request(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        ca, rejectUnauthorized: !insecure, signal: AbortSignal.timeout(120_000),
      }, res => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 64 * 1024 * 1024) req.destroy(new Error('RESPONSE_TOO_LARGE'));
          else chunks.push(chunk);
        });
        res.on('error', failed);
        res.on('end', () => {
          try {
            const payload = row(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            if (![200, 201].includes(res.statusCode ?? 0) || field(payload.status).toUpperCase() !== 'OK' ||
                !Array.isArray(payload.data)) return failed();
            resolve(payload.data.map(row));
          } catch {
            failed();
          }
        });
      });
      req.on('error', failed);
      req.end(body);
    });
    return data;
  };
}

export function hostKey(value: string, suffix: string): string | null {
  let host = value.trim().toLowerCase().replace(/\.$/, '');
  if (isIP(host)) return null;
  if (host.endsWith('.' + suffix)) host = host.slice(0, -suffix.length - 1);
  return HOST_KEY_PATTERN.test(host) && !/^\d+$/.test(host) ? host : null;
}

export function readInventory(rows: Row[], suffix: string, statusField = '', onlineValue = 'online', offlineValue = 'offline') {
  if (!rows.length) throw new Error('zCenter 未回傳任何 VM');
  const rejected: { vmId: string; hostname: string; reason: string }[] = [];
  const candidates: VM[] = [];
  let offline = 0;
  for (const item of rows) {
    const vmId = id(item.endServerId);
    const hostname = field(item.hostname);
    const key = hostKey(hostname, suffix);
    const rawStatus = item[statusField];
    const status = typeof rawStatus === 'boolean' || typeof rawStatus === 'number'
      ? String(rawStatus) : field(rawStatus).toLowerCase();
    if (statusField) {
      if (status === offlineValue) {
        offline++;
        continue;
      }
      if (status !== onlineValue) throw new Error('zCenter 回傳未識別的在線狀態，請核對在線欄位與值');
    }
    if (!vmId || !key) rejected.push({ vmId, hostname, reason: 'INVALID_VM' });
    else candidates.push({ vmId, hostname, hostKey: key });
  }

  const unique = [...new Map(candidates.map(vm => [JSON.stringify([vm.vmId, vm.hostKey]), vm])).values()];
  const hostCounts = new Map<string, number>();
  const idCounts = new Map<string, number>();
  for (const vm of unique) {
    hostCounts.set(vm.hostKey, (hostCounts.get(vm.hostKey) ?? 0) + 1);
    idCounts.set(vm.vmId, (idCounts.get(vm.vmId) ?? 0) + 1);
  }
  const vms = unique.filter(vm => {
    if (hostCounts.get(vm.hostKey) === 1 && idCounts.get(vm.vmId) === 1) return true;
    rejected.push({ vmId: vm.vmId, hostname: vm.hostname, reason: 'AMBIGUOUS_VM' });
    return false;
  });
  return { vms, offline, rejected, onlineVerified: Boolean(statusField) };
}

export function accountKey(domain: string, username: string): string {
  if (!domain || !username || /[\s\\@\u0000-\u001f]/.test(username)) {
    throw new Error('無法辨識使用者帳號的網域或名稱');
  }
  return (domain + '\\' + username).toLowerCase();
}

function parseZenteraAccount(u: Row, suffix: string, domain: string): Account {
  const account = required(u.account, 'account');
  const slash = account.indexOf('\\');
  const at = account.lastIndexOf('@');
  const username = slash >= 0 ? account.slice(slash + 1) : at >= 0 ? account.slice(0, at) : account;
  const rawDomain = slash >= 0 ? account.slice(0, slash) : at >= 0 ? account.slice(at + 1) : domain;
  const userDomain = rawDomain.toLowerCase() === suffix ? domain : rawDomain;
  if (!AD_NAME_PATTERN.test(userDomain)) throw new Error('zCenter 使用者網域格式無效');
  return { accountKey: accountKey(userDomain, username), username };
}

export async function loadPolicies(call: ZenteraCall, suffix: string, domain: string,
  report?: (processed: number, total: number) => void) {
  const [policyRows, users, roles] = await Promise.all([
    call('$Customer.listRemoteDesktopAccessPolicies'),
    call('$Customer.listUsers', { status: 'all' }),
    call('$Customer.listAllUserRoles'),
  ]);
  const roleNames = new Map(roles.map(r => [required(r.userRoleId, 'userRoleId'), field(r.userRoleName)]));
  const policies: Policy[] = [];
  const targetsByRole = new Map<string, Target[]>();
  const roleCount = new Set(policyRows.map(policy => required(policy.userRoleId, 'userRoleId'))).size;
  report?.(0, roleCount);
  for (const policy of policyRows) {
    const name = required(policy.accessPolicyName, 'accessPolicyName');
    const roleId = required(policy.userRoleId, 'userRoleId');
    let targets = targetsByRole.get(roleId);
    if (!targets) {
      const acl = await call('$UserRole.listVirtualDesktopAcls', { userRoleId: roleId });
      targets = acl.map(t => {
        const hostname = required(t.hostname, 'hostname');
        return { endServerId: id(t.endServerId) || null, hostname, hostKey: hostKey(hostname, suffix) };
      });
      targetsByRole.set(roleId, targets);
      report?.(targetsByRole.size, roleCount);
    }
    policies.push({
      policyId: id(policy.accessPolicyId) || JSON.stringify([name, roleId]),
      name, roleId, roleName: roleNames.get(roleId) ?? '', status: field(policy.status), targets,
    });
  }
  const accounts: ZenteraUser[] = users.map(u => {
    const parsed = parseZenteraAccount(u, suffix, domain);
    const roleIds = u.userRoleIds ?? [];
    if (!Array.isArray(roleIds)) throw new Error('zCenter 使用者角色格式無效');
    return { ...parsed, roleIds: roleIds.map(role => required(role, 'userRoleId')) };
  });
  return { policies, users: accounts };
}

/** 單次呼叫 $Customer.listUsers 批次取得使用者姓名與信箱（僅記憶體使用，不存入資料庫）。 */
export async function loadZenteraUserDirectory(
  call: ZenteraCall,
  suffix: string,
  domain: string,
): Promise<Map<string, ZenteraUserDirectoryEntry>> {
  const rows = await call('$Customer.listUsers', { status: 'all' });
  const map = new Map<string, ZenteraUserDirectoryEntry>();
  const byShort = new Map<string, ZenteraUserDirectoryEntry | null>();
  for (const u of rows) {
    let parsed: Account;
    try {
      parsed = parseZenteraAccount(u, suffix, domain);
    } catch {
      continue;
    }
    const entry: ZenteraUserDirectoryEntry = {
      ...parsed,
      firstName: field(u.firstName),
      lastName: field(u.lastName),
      email: field(u.email),
      status: field(u.status),
    };
    map.set(entry.accountKey, entry);
    const shortKey = entry.username.toLowerCase();
    byShort.set(shortKey, byShort.has(shortKey) ? null : entry);
  }
  for (const [shortKey, entry] of byShort) {
    if (entry && !map.has(shortKey)) map.set(shortKey, entry);
  }
  return map;
}

/** 建立具短時記憶體快取與併發合併的 zCenter 人員按需載入器；憑證缺失或查詢失敗時靜默回傳空表。 */
export function createZenteraUserLoader(
  loadClient: () => Promise<ZenteraCall>,
  suffix: string,
  domain: string,
  ttlMs = 300_000,
): () => Promise<ReadonlyMap<string, ZenteraUserDirectoryEntry>> {
  let cached: { expires: number; map: ReadonlyMap<string, ZenteraUserDirectoryEntry> } | null = null;
  let inflight: Promise<ReadonlyMap<string, ZenteraUserDirectoryEntry>> | null = null;
  return async () => {
    if (cached && cached.expires > Date.now()) return cached.map;
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const call = await loadClient();
        const map = await loadZenteraUserDirectory(call, suffix, domain);
        cached = { expires: Date.now() + ttlMs, map };
        return map;
      } catch {
        return new Map<string, ZenteraUserDirectoryEntry>();
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  };
}
