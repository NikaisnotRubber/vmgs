import { createHash, timingSafeEqual } from 'node:crypto';
import * as v from 'valibot';
import { serviceAccountsConfigSchema } from './schemas.ts';
import type { ServiceAccountScope } from './schemas.ts';

export type Scope = ServiceAccountScope;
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
    const raw: unknown = JSON.parse(config);
    const parsed = v.parse(serviceAccountsConfigSchema, raw);
    return parsed.map(item => ({
      id: item.id,
      digest: Buffer.from(item.token_sha256, 'hex'),
      scopes: new Set(item.scopes),
      datasets: new Set(item.datasets),
      expiresAt: item.expires_at,
      revoked: item.revoked,
    }));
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
