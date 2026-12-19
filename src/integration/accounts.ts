import { createHash, timingSafeEqual } from 'node:crypto';
import { array, bool, choice, identifier, object } from './validation.ts';

const scopes = ['snapshot:read', 'directory:read', 'people:read', 'sdp:read'] as const;
export type Scope = typeof scopes[number];
export type ServiceAccount = {
  id: string;
  digest: Buffer;
  scopes: Set<Scope>;
  datasets: Set<string>;
  expiresAt: number;
  revoked: boolean;
};

export function serviceAccounts(config?: string): ServiceAccount[] {
  if (!config) return [];
  try {
    const accounts = array(JSON.parse(config), 'accounts', (entry, field) => {
      const item = object(entry, ['id','token_sha256','scopes','datasets','expires_at','revoked'], field);
      const id = identifier(item.id, field + '.id');
      const digest = identifier(item.token_sha256, field + '.token_sha256');
      if (!/^[a-z0-9_.-]{1,64}$/i.test(id) || !/^[a-f0-9]{64}$/i.test(digest)) throw new Error();
      if (!Array.isArray(item.datasets) || item.datasets.some(name => typeof name !== 'string' || !/^snapshot-[1-9]\d{0,18}$/.test(name) || BigInt(name.slice(9)) > 9223372036854775807n)) throw new Error();
      const expiresAt = Date.parse(identifier(item.expires_at, field + '.expires_at'));
      if (!Number.isFinite(expiresAt)) throw new Error();
      return { id, digest: Buffer.from(digest,'hex'), scopes: new Set(array(item.scopes, field + '.scopes', (value, field) => choice(value, scopes, field),4)),
        datasets: new Set<string>(item.datasets), expiresAt, revoked: bool(item.revoked,false,field + '.revoked') };
    }, 100);
    if (new Set(accounts.map(account => account.id)).size !== accounts.length ||
        new Set(accounts.map(account => account.digest.toString('hex'))).size !== accounts.length) throw new Error();
    return accounts;
  } catch {
    throw new Error('DDP_INTEGRATION_ACCOUNTS 的服務帳號設定無效');
  }
}

export function authenticate(header: string | null, accounts: ServiceAccount[]) {
  if (!header || !/^Bearer [A-Za-z0-9._~+\/-]+=*$/i.test(header) || header.length > 1024) return;
  const digest = createHash('sha256').update(header.slice(7)).digest();
  let matched: ServiceAccount | undefined;
  for (const account of accounts) {
    if (timingSafeEqual(digest, account.digest) && !account.revoked && account.expiresAt > Date.now()) matched = account;
  }
  return matched;
}
