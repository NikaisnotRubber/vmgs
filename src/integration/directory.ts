import { lookupDirectory } from '../profile.ts';
import { array, choice, identifier, lookupId, object, ArgumentError } from './validation.ts';

export function directoryInput(input: unknown) {
  const body = object(input, ['lookups'], 'body');
  const ids = new Set<string>();
  return array(body.lookups, 'lookups', (value, field) => {
    const item = object(value, ['id', 'kind', 'value'], field);
    const id = lookupId(item.id, field + '.id');
    if (ids.has(id)) throw new ArgumentError(field + '.id');
    ids.add(id);
    return { id, kind: choice(item.kind, ['account','email','name'], field + '.kind'), value: identifier(item.value, field + '.value') };
  }, 20);
}

export async function directoryLookups(input: ReturnType<typeof directoryInput>, options?: { domain: string; url: URL }) {
  const signal = AbortSignal.timeout(35_000);
  const results = await Promise.all(input.map(async item => {
    const failure = (status: 'unverified' | 'unavailable') => ({
      id: item.id, status, profile: null, account_key: null, fetched_at: null, cached: false,
      error: { code: status === 'unverified' ? 'IDENTITY_UNVERIFIED' : 'DIRECTORY_UNAVAILABLE', retryable: status === 'unavailable' },
    });
    if (!options || !/^[a-z0-9_.-]+$/i.test(options.domain)) return failure('unavailable');
    if (item.kind === 'name') return failure('unverified');
    const value = item.value;
    const account = item.kind === 'email' ? value.split('@')[0] : value.includes('\\') ? value.split('\\')[1] : value;
    if (!/^[a-z0-9_.-]{1,64}$/i.test(account) ||
      (item.kind === 'account' && value.includes('\\') && value.toLowerCase() !== (options.domain + '\\' + account).toLowerCase()) ||
      (item.kind === 'email' && !/^[^@\s]+@[^@\s]+$/.test(value))) return failure('unverified');
    const result = await lookupDirectory(account, options.domain, options.url, signal);
    if (result.status !== 'ok') return failure(result.status);
    const data = result.data;
    if (item.kind === 'email' && data.email.toLowerCase() !== value.toLowerCase()) return failure('unverified');
    return {
      id: item.id, status: 'ok', account_key: (options.domain + '\\' + account).toLowerCase(),
      profile: { adName: data.account, cn: data.name, chineseName: result.chineseName, firstName: data.firstName || null,
        lastName: data.lastName || null, email: data.email || null, department: data.department || null,
        supervisor: data.supervisor || null, bg: data.bg || null, bu: data.bu || null },
      fetched_at: result.fetchedAt, cached: result.cached, error: null,
    };
  }));
  return { ttl_seconds: 300, results };
}
