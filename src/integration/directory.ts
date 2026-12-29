import { lookupDirectory } from '../profile.ts';
import { AD_NAME_PATTERN, AD_SHORT_ACCOUNT_PATTERN } from '../schemas.ts';
import type { DirectoryLookupsBody } from './schemas.ts';

export type DirectoryProfileDto = {
  adName: string;
  cn: string;
  chineseName: string | null;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  department: string | null;
  supervisor: string | null;
  bg: string | null;
  bu: string | null;
};

export type DirectoryLookupOutcome =
  | {
      id: string;
      status: 'ok';
      account_key: string;
      profile: DirectoryProfileDto;
      fetched_at: string;
      cached: boolean;
      error: null;
    }
  | {
      id: string;
      status: 'unverified';
      account_key: null;
      profile: null;
      fetched_at: null;
      cached: false;
      error: { code: 'IDENTITY_UNVERIFIED'; retryable: false };
    }
  | {
      id: string;
      status: 'unavailable';
      account_key: null;
      profile: null;
      fetched_at: null;
      cached: false;
      error: { code: 'DIRECTORY_UNAVAILABLE'; retryable: true };
    };

export async function directoryLookups(
  input: DirectoryLookupsBody['lookups'],
  options?: { domain: string; url: URL },
  requestSignal?: AbortSignal,
): Promise<{ ttl_seconds: 300; results: DirectoryLookupOutcome[] }> {
  const timeout = AbortSignal.timeout(35_000);
  const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
  const results: DirectoryLookupOutcome[] = await Promise.all(input.map(async (item): Promise<DirectoryLookupOutcome> => {
    const unverified = (): DirectoryLookupOutcome => ({
      id: item.id, status: 'unverified', profile: null, account_key: null, fetched_at: null, cached: false,
      error: { code: 'IDENTITY_UNVERIFIED', retryable: false },
    });
    const unavailable = (): DirectoryLookupOutcome => ({
      id: item.id, status: 'unavailable', profile: null, account_key: null, fetched_at: null, cached: false,
      error: { code: 'DIRECTORY_UNAVAILABLE', retryable: true },
    });
    if (!options || !AD_NAME_PATTERN.test(options.domain)) return unavailable();
    if (item.kind === 'name') return unverified();
    const value = item.value;
    const account = item.kind === 'email' ? value.split('@')[0] : value.includes('\\') ? value.split('\\')[1] : value;
    if (!AD_SHORT_ACCOUNT_PATTERN.test(account) ||
      (item.kind === 'account' && value.includes('\\') && value.toLowerCase() !== (options.domain + '\\' + account).toLowerCase()) ||
      (item.kind === 'email' && !/^[^@\s]+@[^@\s]+$/.test(value))) return unverified();
    const result = await lookupDirectory(account, options.domain, options.url, signal);
    if (result.status === 'unavailable') return unavailable();
    if (result.status === 'unverified') return unverified();
    const data = result.data;
    if (item.kind === 'email' && data.email.toLowerCase() !== value.toLowerCase()) return unverified();
    return {
      id: item.id, status: 'ok', account_key: (options.domain + '\\' + account).toLowerCase(),
      profile: {
        adName: data.account, cn: data.name, chineseName: result.chineseName, firstName: data.firstName || null,
        lastName: data.lastName || null, email: data.email || null, department: data.department || null,
        supervisor: data.supervisor || null, bg: data.bg || null, bu: data.bu || null,
      },
      fetched_at: result.fetchedAt, cached: result.cached, error: null,
    };
  }));
  return { ttl_seconds: 300, results };
}
