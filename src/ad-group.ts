import { assertSambaAddress, assertSambaCredentials, runSambaCommand, SAMBA_ERROR_STATUS_RE } from './samba.ts';
import { AD_SHORT_ACCOUNT_PATTERN } from './schemas.ts';
import type { Credentials } from './session.ts';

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

export function syncResult(
  action: AdGroupAction,
  status: AdGroupSyncStatus,
  account: string,
  message: string,
  extra?: Partial<Pick<AdGroupSyncResult, 'changedGroups' | 'unchangedGroups' | 'missingGroups' | 'failedGroups' | 'userNotFound'>>,
): AdGroupSyncResult {
  return {
    action,
    status,
    account,
    changedGroups: extra?.changedGroups ?? [],
    unchangedGroups: extra?.unchangedGroups ?? [],
    missingGroups: extra?.missingGroups ?? [],
    failedGroups: extra?.failedGroups ?? [],
    userNotFound: extra?.userNotFound ?? false,
    message,
  };
}

type SingleGroupOutcome =
  | { readonly kind: 'changed' }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'user_not_found' }
  | { readonly kind: 'group_not_found' }
  | { readonly kind: 'failed'; readonly reason: string };

const SAFE_GROUP_RE = /^[a-z0-9_.\- $]{1,128}$/i;

/** 從 user_key（例如 domain\alice 或 alice）擷取 AD 短帳號；本機帳號或跨網域帳號回傳 null。 */
export function extractAdUsername(userKey: string, expectedDomain?: string): string | null {
  const trimmed = userKey.trim();
  if (!trimmed || trimmed.toLowerCase().startsWith('local:')) return null;
  const slash = trimmed.indexOf('\\');
  if (slash >= 0) {
    const ns = trimmed.slice(0, slash).trim();
    const user = trimmed.slice(slash + 1).trim();
    if (!ns || !AD_SHORT_ACCOUNT_PATTERN.test(user)) return null;
    if (expectedDomain && ns.toLowerCase() !== expectedDomain.trim().toLowerCase()) return null;
    return user;
  }
  return AD_SHORT_ACCOUNT_PATTERN.test(trimmed) ? trimmed : null;
}

/** 建立透過 Samba `net` 呼叫遠端 AD DC 的執行器，密碼僅由 PASSWD_FD=0 傳入。 */
export function createNetRpc(config: AdGroupConnection): NetRpcRunner {
  const creds = { domain: config.domain, ...config.credentials };
  assertSambaCredentials(creds);
  assertSambaAddress(config.dcIp);

  return async (args, timeout = 25_000): Promise<NetRpcOutput> => {
    try {
      const output = await runSambaCommand({
        binary: 'net',
        credentials: creds,
        address: config.dcIp,
        args,
        timeout,
        maxBuffer: 4 * 1024 * 1024,
      });
      return { ok: true, stdout: output.stdout, stderr: output.stderr };
    } catch (error: unknown) {
      const err = error && typeof error === 'object' ? error : null;
      const stdout = err && 'stdout' in err && typeof err.stdout === 'string' ? err.stdout : '';
      const stderr = err && 'stderr' in err && typeof err.stderr === 'string'
        ? err.stderr
        : (err && 'message' in err && typeof err.message === 'string' ? err.message : 'NET_RPC_FAILED');
      return { ok: false, stdout, stderr };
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
  const errorCode = combined.match(SAMBA_ERROR_STATUS_RE)?.[0];
  if (output.ok && !errorCode) {
    return { kind: 'changed' };
  }
  return { kind: 'failed', reason: errorCode ?? 'NET_RPC_FAILED' };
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
  if (!AD_SHORT_ACCOUNT_PATTERN.test(account)) {
    return syncResult(action, 'skipped', account, `帳號格式不適用於 AD 群組${action === 'remove' ? '移除' : '恢復'}`);
  }

  const targetGroups = normalizeGroups(groups);
  if (!targetGroups.length) {
    return syncResult(action, 'skipped', account, '未設定受管 AD 群組，已略過同步');
  }

  const subcommand = action === 'remove' ? 'delmem' : 'addmem';
  const changedGroups: string[] = [];
  const unchangedGroups: string[] = [];
  const missingGroups: string[] = [];
  const failedGroups: string[] = [];
  let userNotFound = false;

  const recordOutcome = (group: string, outcome: SingleGroupOutcome) => {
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
  };

  // 先執行首個群組以保留 userNotFound 短路效果，其餘群組以受控併發（3）加速 DC RPC 同步。
  const firstGroup = targetGroups[0];
  recordOutcome(firstGroup, classifyOutput(action, await runner(['rpc', 'group', subcommand, firstGroup, account])));
  if (!userNotFound && targetGroups.length > 1) {
    const remaining = targetGroups.slice(1);
    const outcomes = new Array<SingleGroupOutcome>(remaining.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < remaining.length && !userNotFound) {
        const idx = cursor++;
        const outcome = classifyOutput(action, await runner(['rpc', 'group', subcommand, remaining[idx], account]));
        outcomes[idx] = outcome;
        if (outcome.kind === 'user_not_found') userNotFound = true;
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, remaining.length) }, worker));
    for (let i = 0; i < remaining.length; i++) {
      if (outcomes[i]) recordOutcome(remaining[i], outcomes[i]);
    }
  }

  const groupsDetail = { changedGroups, unchangedGroups, missingGroups, failedGroups };

  if (userNotFound) {
    return syncResult(action, 'noop', account, `AD 網域中查無帳號 ${account}，未異動任何群組`, {
      ...groupsDetail,
      userNotFound: true,
    });
  }

  if (failedGroups.length > 0 && changedGroups.length === 0) {
    return syncResult(
      action,
      'failed',
      account,
      `AD 群組${action === 'remove' ? '移除' : '恢復'}失敗（${failedGroups.join(', ')}），請確認 DC 連線與帳號權限`,
      groupsDetail,
    );
  }

  if (failedGroups.length > 0) {
    return syncResult(
      action,
      'partial',
      account,
      action === 'remove'
        ? `已從 ${changedGroups.join(', ')} 移除；下列群組失敗：${failedGroups.join(', ')}`
        : `已加回 ${changedGroups.join(', ')}；下列群組失敗：${failedGroups.join(', ')}`,
      groupsDetail,
    );
  }

  if (changedGroups.length === 0) {
    return syncResult(
      action,
      'noop',
      account,
      action === 'remove'
        ? `帳號 ${account} 未屬於任何受管 AD 群組，無需移除`
        : `帳號 ${account} 已在目標 AD 群組中，無需重複加入`,
      groupsDetail,
    );
  }

  return syncResult(
    action,
    'completed',
    account,
    action === 'remove'
      ? `已從 AD 群組移除：${changedGroups.join(', ')}`
      : `已恢復 AD 群組權限：${changedGroups.join(', ')}`,
    groupsDetail,
  );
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

const taipeiDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Taipei',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** 依台北時區取得日期字串 YYYY-MM-DD。 */
export function taipeiDateString(date: Date): string {
  return taipeiDateFormatter.format(date);
}
