import type { AccessRole, AccessOverview, AccessMember } from './api-contract.ts';
import type { QueryClient } from './db.ts';
import { AD_SHORT_ACCOUNT_PATTERN, InvalidRequest } from './schemas.ts';

/** 僅在設定的 AD 網域內授權。登入帳號和環境變數均使用短帳號。 */
export function createAccess(db: QueryClient, domain: string, initialAdmin = '') {
  domain = domain.toLowerCase();
  const owner = initialAdmin.trim().toLowerCase();
  if (owner && !AD_SHORT_ACCOUNT_PATTERN.test(owner)) throw new Error('DDP_SYSTEM_ADMIN 須為 AD 短帳號');

  async function roleOf(username: string): Promise<AccessRole> {
    const key = username.toLowerCase();
    if (owner && key === owner) return 'system_admin';
    const result = await db.query<{ role: AccessRole }>(
      'SELECT role FROM app_access_roles WHERE domain=$1 AND username=$2', [domain, key],
    );
    return result.rows[0]?.role ?? 'users';
  }

  async function overview(): Promise<AccessOverview> {
    const result = await db.query<AccessMember>(
      'SELECT username, role FROM app_access_roles WHERE domain=$1 AND username<>$2 ORDER BY username',
      [domain, owner],
    );
    const members = result.rows;
    if (owner) members.unshift({ username: owner, role: 'system_admin' });
    return { domain, owner, members };
  }

  async function candidates(prefix: string) {
    if (prefix && !AD_SHORT_ACCOUNT_PATTERN.test(prefix)) throw new InvalidRequest('請輸入 AD 短帳號開頭');
    // 不列出其他網域、本機帳號或不能用來登入的名稱。以最新已發布的快照提供建議，登入仍由 AD 驗證。
    const result = await db.query<{ username: string }>(
      "SELECT lower(username) AS username FROM users WHERE snapshot_id = " +
      "(SELECT id FROM snapshots WHERE status IN ('SUCCESS','PARTIAL') ORDER BY id DESC LIMIT 1) " +
      "AND account_key = $1 || lower(username) AND starts_with(account_key, $2) " +
      "AND username ~ '^[a-zA-Z0-9_.-]{1,64}$' ORDER BY account_key LIMIT 30",
      [domain + '\\', domain + '\\' + prefix.toLowerCase()],
    );
    return { usernames: result.rows.map(row => row.username) };
  }

  async function assign(actor: string, { username, role }: AccessMember) {
    const key = username.toLowerCase();
    if (key === owner || key === actor.toLowerCase()) throw new InvalidRequest('不可變更部署管理員或自己的權限');
    if (!owner && role !== 'system_admin') throw new InvalidRequest('請先設定 DDP_SYSTEM_ADMIN，避免失去管理權');
    if (role === 'users') {
      await db.query('DELETE FROM app_access_roles WHERE domain=$1 AND username=$2', [domain, key]);
    } else {
      await db.query(
        'INSERT INTO app_access_roles (domain, username, role, updated_by) VALUES ($1,$2,$3,$4) ' +
        'ON CONFLICT (domain,username) DO UPDATE SET role=excluded.role, updated_by=excluded.updated_by, updated_at=clock_timestamp()',
        [domain, key, role, actor.toLowerCase()],
      );
    }
    return { username: key, role };
  }

  return { roleOf, overview, candidates, assign };
}
