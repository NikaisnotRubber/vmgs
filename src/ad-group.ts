import { execFile } from 'node:child_process';
import { isIPv4 } from 'node:net';
import { promisify } from 'node:util';
import { rpcPasswordMaxBytes } from './rpc.ts';
import type { Credentials } from './session.ts';

const exec = promisify(execFile);

export interface NetRpcOutput {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export type NetRpcRunner = (args: readonly string[], timeout?: number) => Promise<NetRpcOutput>;

export interface AdGroupConnection {
  readonly domain: string;
  readonly dcIp: string;
  readonly credentials: Credentials;
}

export type AdGroupAction = 'remove' | 'add';
export type AdGroupSyncStatus = 'completed' | 'noop' | 'skipped' | 'partial' | 'failed';

export interface AdGroupSyncResult {
  readonly action: AdGroupAction;
  readonly status: AdGroupSyncStatus;
  readonly account: string;
  readonly changedGroups: readonly string[];
  readonly unchangedGroups: readonly string[];
  readonly missingGroups: readonly string[];
  readonly failedGroups: readonly string[];
  readonly userNotFound: boolean;
  readonly message: string;
}

type SingleGroupOutcome =
  | { readonly kind: 'changed' }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'user_not_found' }
  | { readonly kind: 'group_not_found' }
  | { readonly kind: 'failed'; readonly reason: string };

const SAFE_ACCOUNT_RE = /^[a-z0-9_.-]{1,64}$/i;
const SAFE_GROUP_RE = /^[a-z0-9_.\- $]{1,128}$/i;

/** 從 user_key（例如 domain\alice 或 alice）擷取 AD 短帳號；本機帳號或跨網域帳號回傳 null。 */
export function extractAdUsername(userKey: string, expectedDomain?: string): string | null {
  const trimmed = userKey.trim();
  if (!trimmed || trimmed.toLowerCase().startsWith('local:')) return null;
  const slash = trimmed.indexOf('\\');
  if (slash >= 0) {
    const ns = trimmed.slice(0, slash).trim();
    const user = trimmed.slice(slash + 1).trim();
    if (!ns || !SAFE_ACCOUNT_RE.test(user)) return null;
    if (expectedDomain && ns.toLowerCase() !== expectedDomain.trim().toLowerCase()) return null;
    return user;
  }
  return SAFE_ACCOUNT_RE.test(trimmed) ? trimmed : null;
}

/** 建立透過 Samba `net` 呼叫遠端 AD DC 的執行器，密碼僅由 PASSWD_FD=0 傳入。 */
export function createNetRpc(config: AdGroupConnection): NetRpcRunner {
  if (!/^[a-z0-9_.-]+$/i.test(config.domain) ||
      !SAFE_ACCOUNT_RE.test(config.credentials.username) ||
      !config.credentials.password ||
      Buffer.byteLength(config.credentials.password) > rpcPasswordMaxBytes ||
      /[\r\n\0]/.test(config.credentials.password)) {
    throw new Error('INVALID_RPC_CREDENTIALS');
  }
  if (!isIPv4(config.dcIp)) {
    throw new Error('INVALID_RPC_ADDRESS');
  }

  return async (args, timeout = 25_000): Promise<NetRpcOutput> => {
    const pending = exec('net', [
      '--use-kerberos=off',
      '--client-protection=sign',
      '-U', `${config.domain}/${config.credentials.username}`,
      '-I', config.dcIp,
      ...args,
    ], {
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024,
      env: { PATH: process.env.PATH, LC_ALL: 'C', PASSWD_FD: '0' },
    });
    pending.child.stdin?.on('error', () => {});
    pending.child.stdin?.end(config.credentials.password + '\n');
    try {
      const output = await pending;
      return { ok: true, stdout: output.stdout, stderr: output.stderr };
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; message?: string };
      return {
        ok: false,
        stdout: typeof err.stdout === 'string' ? err.stdout : '',
        stderr: typeof err.stderr === 'string' ? err.stderr : (err.message ?? 'NET_RPC_FAILED'),
      };
    }
  };
}

function classifyOutput(action: AdGroupAction, output: NetRpcOutput): SingleGroupOutcome {
  const combined = `${output.stdout}\n${output.stderr}`;
  if (/\b(?:NT_STATUS_NO_SUCH_USER|NT_STATUS_NONE_MAPPED|WERR_NO_SUCH_USER|WERR_NONE_MAPPED)\b/i.test(combined) ||
      /could not find\s+user|no such user/i.test(combined)) {
    return { kind: 'user_not_found' };
  }
  if (/\b(?:NT_STATUS_NO_SUCH_GROUP|NT_STATUS_NO_SUCH_ALIAS|WERR_NO_SUCH_GROUP|WERR_NO_SUCH_ALIAS)\b/i.test(combined) ||
      /could not find\s+group|no such group/i.test(combined)) {
    return { kind: 'group_not_found' };
  }
  if (action === 'remove' && (
    /\b(?:NT_STATUS_MEMBER_NOT_IN_GROUP|NT_STATUS_MEMBER_NOT_IN_ALIAS|WERR_MEMBER_NOT_IN_GROUP|WERR_MEMBER_NOT_IN_ALIAS)\b/i.test(combined) ||
    /not a member|member not in/i.test(combined)
  )) {
    return { kind: 'unchanged' };
  }
  if (action === 'add' && (
    /\b(?:NT_STATUS_MEMBER_IN_GROUP|NT_STATUS_MEMBER_IN_ALIAS|WERR_MEMBER_IN_GROUP|WERR_MEMBER_IN_ALIAS)\b/i.test(combined) ||
    /already a member|member already in/i.test(combined)
  )) {
    return { kind: 'unchanged' };
  }
  const hasErrorStatus = /\b(?:NT_STATUS_(?!OK\b)[A-Z0-9_]+|WERR_(?!OK\b)[A-Z0-9_]+)\b/.test(combined);
  if (output.ok && !hasErrorStatus) {
    return { kind: 'changed' };
  }
  const code = combined.match(/\b(?:NT_STATUS_[A-Z0-9_]+|WERR_[A-Z0-9_]+)\b/)?.[0] ?? 'NET_RPC_FAILED';
  return { kind: 'failed', reason: code };
}

function normalizeGroups(groups: readonly string[]): string[] {
  const unique = new Map<string, string>();
  for (const raw of groups) {
    const trimmed = raw.trim();
    if (!trimmed || !SAFE_GROUP_RE.test(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (!unique.has(key)) unique.set(key, trimmed);
  }
  return [...unique.values()];
}

async function runGroupSync(
  action: AdGroupAction,
  runner: NetRpcRunner,
  username: string,
  groups: readonly string[],
): Promise<AdGroupSyncResult> {
  const account = username.trim();
  if (!SAFE_ACCOUNT_RE.test(account)) {
    return {
      action,
      status: 'skipped',
      account,
      changedGroups: [],
      unchangedGroups: [],
      missingGroups: [],
      failedGroups: [],
      userNotFound: false,
      message: `帳號格式不適用於 AD 群組${action === 'remove' ? '移除' : '恢復'}`,
    };
  }

  const targetGroups = normalizeGroups(groups);
  if (!targetGroups.length) {
    return {
      action,
      status: 'skipped',
      account,
      changedGroups: [],
      unchangedGroups: [],
      missingGroups: [],
      failedGroups: [],
      userNotFound: false,
      message: '未設定受管 AD 群組，已略過同步',
    };
  }

  const subcommand = action === 'remove' ? 'delmem' : 'addmem';
  const changedGroups: string[] = [];
  const unchangedGroups: string[] = [];
  const missingGroups: string[] = [];
  const failedGroups: string[] = [];
  let userNotFound = false;

  for (const group of targetGroups) {
    const output = await runner(['rpc', 'group', subcommand, group, account]);
    const outcome = classifyOutput(action, output);
    switch (outcome.kind) {
      case 'changed':
        changedGroups.push(group);
        break;
      case 'unchanged':
        unchangedGroups.push(group);
        break;
      case 'group_not_found':
        missingGroups.push(group);
        break;
      case 'user_not_found':
        userNotFound = true;
        break;
      case 'failed':
        failedGroups.push(group);
        break;
      default: {
        const _exhaustive: never = outcome;
        throw new Error(`Unhandled outcome: ${String(_exhaustive)}`);
      }
    }
    if (userNotFound) break;
  }

  if (userNotFound) {
    return {
      action,
      status: 'noop',
      account,
      changedGroups,
      unchangedGroups,
      missingGroups,
      failedGroups,
      userNotFound: true,
      message: `AD 網域中查無帳號 ${account}，未異動任何群組`,
    };
  }

  if (failedGroups.length > 0 && changedGroups.length === 0) {
    return {
      action,
      status: 'failed',
      account,
      changedGroups,
      unchangedGroups,
      missingGroups,
      failedGroups,
      userNotFound: false,
      message: `AD 群組${action === 'remove' ? '移除' : '恢復'}失敗（${failedGroups.join(', ')}），請確認 DC 連線與帳號權限`,
    };
  }

  if (failedGroups.length > 0) {
    return {
      action,
      status: 'partial',
      account,
      changedGroups,
      unchangedGroups,
      missingGroups,
      failedGroups,
      userNotFound: false,
      message: action === 'remove'
        ? `已從 ${changedGroups.join(', ')} 移除；下列群組失敗：${failedGroups.join(', ')}`
        : `已加回 ${changedGroups.join(', ')}；下列群組失敗：${failedGroups.join(', ')}`,
    };
  }

  if (changedGroups.length === 0) {
    return {
      action,
      status: 'noop',
      account,
      changedGroups,
      unchangedGroups,
      missingGroups,
      failedGroups,
      userNotFound: false,
      message: action === 'remove'
        ? `帳號 ${account} 未屬於任何受管 AD 群組，無需移除`
        : `帳號 ${account} 已在目標 AD 群組中，無需重複加入`,
    };
  }

  return {
    action,
    status: 'completed',
    account,
    changedGroups,
    unchangedGroups,
    missingGroups,
    failedGroups,
    userNotFound: false,
    message: action === 'remove'
      ? `已從 AD 群組移除：${changedGroups.join(', ')}`
      : `已恢復 AD 群組權限：${changedGroups.join(', ')}`,
  };
}

/** 對應 Remove_AD_User：將指定 AD 帳號自受管群組移除（具備冪等性，不在群組或查無帳號回傳提示不拋錯）。 */
export function removeAdUser(
  runner: NetRpcRunner,
  username: string,
  groups: readonly string[],
): Promise<AdGroupSyncResult> {
  return runGroupSync('remove', runner, username, groups);
}

/** 對應 Add_AD_User：將指定 AD 帳號加回目標群組（具備冪等性，已在群組回傳提示不拋錯）。 */
export function addAdUser(
  runner: NetRpcRunner,
  username: string,
  groups: readonly string[],
): Promise<AdGroupSyncResult> {
  return runGroupSync('add', runner, username, groups);
}

/** 依台北時區取得日期字串 YYYY-MM-DD。 */
export function taipeiDateString(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const map = new Map(parts.map(p => [p.type, p.value]));
  return `${map.get('year')}-${map.get('month')}-${map.get('day')}`;
}
