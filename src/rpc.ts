import { execFile } from 'node:child_process';
import { resolve4 } from 'node:dns/promises';
import { isIPv4 } from 'node:net';
import { promisify } from 'node:util';
import { accountKey } from './zentera.ts';
import type { Account } from './zentera.ts';

const exec = promisify(execFile);
const sidShape = 'S-\\d+(?:-\\d+){2,}';
const ALIAS_SID_PATTERN = new RegExp('^\\s*sid:\\s*\\[\\s*(' + sidShape + ')\\s*\\]\\s*$', 'i');
const DOMAIN_SID_PATTERN = new RegExp('Domain Sid:\\s*(' + sidShape + ')', 'i');
const SAM_DOMAIN_SID_PATTERN = new RegExp('(?:Domain\\s+)?Sid:\\s*(' + sidShape + ')', 'i');
const LOOKUP_SID_LINE_PATTERN = new RegExp('^\\s*(' + sidShape + ')\\s+(.+?)\\s+\\(([^)]+)\\)\\s*$', 'i');
const groupTypes = new Map([
  ['1', 1], ['2', 2], ['4', 4], ['SIDTYPEUSER', 1], ['SID_TYPE_USER', 1],
  ['SIDTYPEGROUP', 2], ['SID_TYPE_DOM_GRP', 2], ['SIDTYPEALIAS', 4], ['SID_TYPE_ALIAS', 4],
]);

type Resolved = { sid: string; name: string; type: number };
type DirectUser = { sid: string; name: string; kind: 'USER'; user: Account };
export type Group = { sid: string; name: string; kind: 'GROUP'; type: number };
export type Principal = DirectUser | Group;
export type ServerScan = {
  hostKey: string; address: string; localSid: string; adSid: string;
  principals: Principal[]; adminPrincipals?: Principal[]; issues: string[]; names: Map<string, Resolved>; timeout: number;
};
type Expansion = { users: Account[]; issues: string[] };
type RPC = (address: string, command: string, timeout?: number) => Promise<string>;

// Samba 4.17 的 PASSWD_FD 讀取緩衝區為 128 bytes，其中一個 byte 保留給結尾。
export const rpcPasswordMaxBytes = 127;
export const SAMBA_ERROR_STATUS_RE = /\b(?:NT_STATUS_(?!OK\b)[A-Z0-9_]+|WERR_(?!OK\b)[A-Z0-9_]+)\b/;

export function createRpc(config: { domain: string; username: string; password: string }): RPC {
  if (!/^[a-z0-9_.-]+$/i.test(config.domain) || !/^[a-z0-9_.-]+$/i.test(config.username) ||
      !config.password || Buffer.byteLength(config.password) > rpcPasswordMaxBytes ||
      /[\r\n\0]/.test(config.password)) throw new Error('INVALID_RPC_CREDENTIALS');
  return async (address, command, timeout = 25_000) => {
    if (!isIPv4(address)) throw new Error('INVALID_RPC_ADDRESS');
    const pending = exec('rpcclient', [
      '--use-kerberos=off', '--client-protection=sign', '-U', config.domain + '/' + config.username,
      '-I', address, '-c', command, address,
    ], { timeout, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024,
      env: { PATH: process.env.PATH, LC_ALL: 'C', PASSWD_FD: '0' } });
    // Samba 直接讀取 stdin 的描述元，密碼不會出現在程序參數、環境或認證檔。
    pending.child.stdin?.on('error', () => {});
    pending.child.stdin?.end(config.password + '\n');
    let output: Awaited<typeof pending>;
    try {
      output = await pending;
    } catch {
      throw new Error('RPC_EXEC_FAILED');
    }
    if (SAMBA_ERROR_STATUS_RE.test(output.stdout + '\n' + output.stderr)) {
      throw new Error('RPC_STATUS_ERROR');
    }
    return output.stdout;
  };
}

export async function resolveVM(hostKey: string, suffix: string) {
  const records = [...new Set(await resolve4(hostKey + '.' + suffix + '.'))];
  if (records.length !== 1 || !isIPv4(records[0])) throw new Error('AMBIGUOUS_DNS');
  return records[0];
}

function aliasMembers(raw: string): string[] {
  return [...new Set(raw.trim().split(/\r?\n/).filter(Boolean).map(line => {
    const match = line.match(ALIAS_SID_PATTERN);
    if (!match) throw new Error('INVALID_ALIAS_RESPONSE');
    return match[1].toUpperCase();
  }))];
}

function parseDomainSid(raw: string) {
  const match = raw.match(DOMAIN_SID_PATTERN);
  if (!match) throw new Error('INVALID_DOMAIN_SID');
  return match[1].toUpperCase();
}

function parseSamDomainSid(raw: string) {
  const match = raw.match(SAM_DOMAIN_SID_PATTERN);
  if (!match) throw new Error('INVALID_LOCAL_SID');
  return match[1].toUpperCase();
}

function scopedUser(server: ServerScan, item: Resolved): Account {
  const parts = item.name.split('\\');
  if (parts.length !== 2) throw new Error('INVALID_RPC_ACCOUNT');
  const local = !item.sid.startsWith(server.adSid + '-') &&
    ((Boolean(server.localSid) && item.sid.startsWith(server.localSid + '-')) ||
      parts[0].toLowerCase() === server.hostKey);
  const namespace = local ? 'local:' + server.hostKey : parts[0];
  return { accountKey: accountKey(namespace, parts[1]), username: parts[1] };
}

export class RdpCollector {
  readonly #dc: string;
  readonly #rpc: RPC;
  readonly #adGroups = new Map<string, Expansion>();

  constructor(dc: string, rpc: RPC) {
    this.#dc = dc;
    this.#rpc = rpc;
  }

  async getDomainSid() {
    return parseDomainSid(await this.#rpc(this.#dc, 'lsaquery'));
  }

  async #run(server: ServerScan, address: string, command: string, timeout = 25_000) {
    const remaining = server.timeout - Date.now();
    if (remaining <= 0) throw new Error('VM_TIMEOUT');
    return this.#rpc(address, command, Math.min(timeout, remaining));
  }

  async #lookUp(server: ServerScan, sids: string[], preferDC: boolean) {
    let missing = [...new Set(sids)].filter(sid => !server.names.has(sid));
    for (const address of new Set(preferDC ? [this.#dc, server.address] : [server.address, this.#dc])) {
      for (let i = 0; i < missing.length && Date.now() < server.timeout; i += 24) {
        const batch = new Set(missing.slice(i, i + 24));
        let response: string;
        try {
          response = await this.#run(server, address, 'lookupsids ' + [...batch].join(' '), 4_000);
        } catch {
          continue;
        }
        for (const line of response.split(/\r?\n/)) {
          const match = line.match(LOOKUP_SID_LINE_PATTERN);
          if (!match) continue;
          const sid = match[1].toUpperCase();
          const type = groupTypes.get(match[3].trim().toUpperCase().replaceAll(' ', '_'));
          if (type && batch.has(sid) && match[2].includes('\\') && !/\\\*unknown\*$/i.test(match[2])) {
            server.names.set(sid, { sid, name: match[2], type });
          }
        }
      }
      missing = missing.filter(sid => !server.names.has(sid));
    }
    return sids.map(sid => server.names.get(sid));
  }

  async #getLocalSid(server: ServerScan): Promise<string> {
    if (/^[a-z0-9_.-]+$/i.test(server.hostKey)) {
      try {
        const sid = parseSamDomainSid(await this.#run(server, server.address, 'lookupdomain ' + server.hostKey));
        if (sid !== server.adSid) return sid;
      } catch { /* 若目標不支援 SAMR lookupdomain，再嘗試 lsaquery。 */ }
    }
    try {
      const sid = parseDomainSid(await this.#run(server, server.address, 'lsaquery'));
      return sid === server.adSid ? '' : sid;
    } catch {
      return '';
    }
  }

  async #resolveDirectPrincipals(server: ServerScan, sids: string[], issuePrefix: string): Promise<Principal[]> {
    const principals: Principal[] = [];
    const resolved = await this.#lookUp(server, sids, false);
    for (const [i, member] of resolved.entries()) {
      if (!member) {
        server.issues.push(issuePrefix + 'UNRESOLVED_DIRECT_SID ' + sids[i]);
        continue;
      }
      const { sid, name, type } = member;
      try {
        principals.push(type === 1
          ? { sid, name, kind: 'USER', user: scopedUser(server, member) }
          : { sid, name, type, kind: 'GROUP' });
      } catch {
        server.issues.push(issuePrefix + 'INVALID_DIRECT_ACCOUNT ' + sid);
      }
    }
    return principals;
  }

  async scan(hostKey: string, address: string, adSid: string): Promise<ServerScan> {
    const server: ServerScan = {
      hostKey, address, localSid: '', adSid, principals: [], adminPrincipals: [], issues: [], names: new Map(),
      timeout: Date.now() + 90_000,
    };
    server.localSid = await this.#getLocalSid(server);
    const sids = aliasMembers(await this.#run(server, address, 'queryaliasmem builtin 0x22b'));
    server.principals = await this.#resolveDirectPrincipals(server, sids, '');
    try {
      const adminSids = aliasMembers(await this.#run(server, address, 'queryaliasmem builtin 0x220'));
      server.adminPrincipals = await this.#resolveDirectPrincipals(server, adminSids, 'ADMIN_');
    } catch {
      server.issues.push('ADMIN_RPC_FAILED');
    }
    return server;
  }

  async #children(server: ServerScan, sid: string, type: number): Promise<string[]> {
    const domain = sid.slice(0, sid.lastIndexOf('-'));
    const rid = sid.slice(domain.length + 1);
    const address = domain === server.adSid ? this.#dc : (server.localSid && domain === server.localSid) ? server.address : null;
    if (!address) throw new Error('UNSUPPORTED_GROUP_DOMAIN');
    if (type === 4) return aliasMembers(await this.#run(server, address, 'queryaliasmem domain ' + rid));
    const output = await this.#run(server, address, 'querygroupmem ' + rid);
    return output.trim().split(/\r?\n/).filter(Boolean).map(line => {
      const match = line.match(/\brid:\s*\[\s*(0x[\da-f]+|\d+)\s*\]/i);
      const childRid = Number(match?.[1]);
      if (!Number.isInteger(childRid) || childRid > 0xffffffff) throw new Error('INVALID_GROUP_RESPONSE');
      return domain + '-' + childRid;
    });
  }

  async expand(server: ServerScan, group: Group): Promise<Expansion> {
    const cached = this.#adGroups.get(group.sid);
    if (cached) return cached;
    let domainOnly = group.sid.startsWith(server.adSid + '-');
    const users = new Map<string, Account>();
    const issues: string[] = [];
    const seen = new Set<string>();
    const queued = new Set([group.sid]);
    const pending = [{ sid: group.sid, type: group.type }];
    for (let cursor = 0; cursor < pending.length; cursor++) {
      const { sid, type } = pending[cursor];
      if (seen.has(sid)) continue;
      if (seen.size >= 300 || users.size >= 20_000 || Date.now() >= server.timeout) {
        issues.push('GROUP_LIMIT ' + group.sid);
        break;
      }
      seen.add(sid);
      let members: string[];
      try {
        members = await this.#children(server, sid, type);
      } catch {
        issues.push('GROUP_RPC_FAILED ' + sid);
        continue;
      }
      if (members.some(member => !member.startsWith(server.adSid + '-'))) domainOnly = false;
      const resolved = await this.#lookUp(server, members, sid.startsWith(server.adSid + '-'));
      for (const [i, member] of resolved.entries()) {
        if (!member) issues.push('UNRESOLVED_GROUP_SID ' + members[i]);
        else if (member.type !== 1) {
          if (!queued.has(member.sid)) {
            queued.add(member.sid);
            pending.push(member);
          }
        }
        else {
          try {
            const user = scopedUser(server, member);
            if (users.size >= 20_000 && !users.has(user.accountKey)) {
              issues.push('GROUP_LIMIT ' + group.sid);
              break;
            }
            users.set(user.accountKey, user);
          } catch {
            issues.push('INVALID_GROUP_ACCOUNT ' + member.sid);
          }
        }
      }
    }
    const result = { users: [...users.values()], issues };
    if (domainOnly && !issues.length) this.#adGroups.set(group.sid, result);
    return result;
  }
}
