import type { QueryClient } from './db.ts';

export type Profile = { account: string; name: string; firstName: string; lastName: string; email: string; department: string; supervisor: string; bg: string; bu: string };
type CachedProfile = { expires: number; data: Profile; fetchedAt: string; chineseName: string | null };
type DirectoryLookupResult =
  | ({ status: 'ok'; cached: boolean } & CachedProfile)
  | { status: 'unverified' }
  | { status: 'unavailable' };

const profiles = new Map<string, CachedProfile>();
const inFlight = new Map<string, Promise<DirectoryLookupResult>>();
let active = 0;
const waiters: (() => void)[] = [];

async function withDirectorySlot<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (active >= 4) {
    await new Promise<void>((resolve, reject) => {
      const ready = () => { signal?.removeEventListener('abort', aborted); resolve(); };
      const aborted = () => {
        const index = waiters.indexOf(ready);
        if (index >= 0) waiters.splice(index, 1);
        reject(signal?.reason);
      };
      waiters.push(ready);
      signal?.addEventListener('abort', aborted, { once: true });
    });
  } else active++;
  try { return await work(); }
  finally {
    const next = waiters.shift();
    if (next) next();
    else active--;
  }
}

function htmlText(fragment: string) {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return fragment.replace(/<[^>]*>/g, ' ').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, body: string) => {
    if (!body.startsWith('#')) return entities[body.toLowerCase()] ?? match;
    const hex = body[1].toLowerCase() === 'x';
    const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : match;
  }).replace(/\s+/g, ' ').trim();
}

function normalizeDirectoryKey(name: string, domain: string): string | null {
  const lowerDomain = domain.toLowerCase();
  if (name.includes('\\')) {
    const lower = name.toLowerCase();
    return lower.startsWith(lowerDomain + '\\') ? lower : null;
  }
  return `${lowerDomain}\\${name.toLowerCase()}`;
}

export async function directoryProfile(
  pool: QueryClient,
  snapshot: string,
  name: string,
  domain: string,
  base: URL,
  source: 'snapshot' | 'sdp' = 'snapshot',
  signal?: AbortSignal,
): Promise<Profile | null> {
  if (signal?.aborted) return null;
  const userKey = normalizeDirectoryKey(name, domain);
  if (!userKey) return null;
  const { rows } = await pool.query<{ username: string }>(`SELECT DISTINCT ${source === 'sdp' ? 'account AS username FROM v_sdp_request' : 'username FROM v_vm_user'}
    WHERE snapshot_id=$1 AND user_key=$2`, [snapshot, userKey]);
  const account = rows[0]?.username;
  if (!account) return null;
  const result = await lookupDirectory(account, domain, base, signal);
  return result.status === 'ok' ? { ...result.data, account } : null;
}

/** 批次查詢人員目錄：以單次 PostgreSQL ANY 查詢驗證來源歸屬，並由 4 併發信號量與 in-flight 去重執行上游請求。 */
export async function directoryProfiles(
  pool: QueryClient,
  snapshot: string,
  names: readonly string[],
  domain: string,
  base: URL,
  source: 'snapshot' | 'sdp' = 'snapshot',
  signal?: AbortSignal,
): Promise<Record<string, Profile | null>> {
  const uniqueNames = [...new Set(names)];
  const result: Record<string, Profile | null> = Object.fromEntries(uniqueNames.map(name => [name, null]));
  if (!uniqueNames.length || signal?.aborted) return result;

  const keyByName = new Map<string, string>();
  const queryKeys = new Set<string>();
  for (const name of uniqueNames) {
    const userKey = normalizeDirectoryKey(name, domain);
    if (userKey) {
      keyByName.set(name, userKey);
      queryKeys.add(userKey);
    }
  }
  if (!queryKeys.size) return result;

  const sqlText = source === 'sdp'
    ? 'SELECT DISTINCT user_key, account AS username FROM v_sdp_request WHERE snapshot_id=$1 AND user_key=ANY($2::text[])'
    : 'SELECT DISTINCT user_key, username FROM v_vm_user WHERE snapshot_id=$1 AND user_key=ANY($2::text[])';
  const { rows } = await pool.query<{ user_key: string; username: string }>(sqlText, [snapshot, [...queryKeys]]);
  const usernameByKey = new Map<string, string>();
  for (const row of rows) {
    if (!usernameByKey.has(row.user_key)) usernameByKey.set(row.user_key, row.username);
  }

  await Promise.all(uniqueNames.map(async name => {
    if (signal?.aborted) return;
    const userKey = keyByName.get(name);
    const account = userKey ? usernameByKey.get(userKey) : undefined;
    if (!account) return;
    const lookup = await lookupDirectory(account, domain, base, signal);
    result[name] = lookup.status === 'ok' ? { ...lookup.data, account } : null;
  }));
  return result;
}

function pruneProfileCache(now: number): void {
  if (profiles.size < 1000) return;
  for (const [key, entry] of profiles) {
    if (entry.expires <= now) profiles.delete(key);
  }
  if (profiles.size >= 1000) {
    const oldest = profiles.keys().next().value;
    if (oldest !== undefined) profiles.delete(oldest);
  }
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined, fallback: T): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(fallback);
  return new Promise<T>(resolve => {
    const onAbort = () => resolve(fallback);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      () => { signal.removeEventListener('abort', onAbort); resolve(fallback); },
    );
  });
}

export async function lookupDirectory(
  account: string,
  domain: string,
  base: URL,
  signal?: AbortSignal,
): Promise<DirectoryLookupResult> {
  if (signal?.aborted) return { status: 'unavailable' };
  const url = new URL(base);
  url.searchParams.set('action', account);
  const cacheKey = base.href + '\n' + domain.toLowerCase() + '\n' + account.toLowerCase();
  const now = Date.now();
  const cached = profiles.get(cacheKey);
  if (cached && cached.expires > now) return { status: 'ok', ...cached, cached: true };
  if (cached) profiles.delete(cacheKey);

  const existing = inFlight.get(cacheKey);
  if (existing) {
    return raceWithSignal(existing, signal, { status: 'unavailable' });
  }

  const pending: Promise<DirectoryLookupResult> = withDirectorySlot(async (): Promise<DirectoryLookupResult> => {
    try {
      const timeout = AbortSignal.timeout(8_000);
      const response = await fetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (!response.ok) {
        await response.body?.cancel();
        return { status: 'unavailable' };
      }
      const reader = response.body?.getReader();
      if (!reader) return { status: 'unavailable' };
      let text = '';
      let bytes = 0;
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.length;
          if (bytes > 1_000_000) {
            await reader.cancel();
            return { status: 'unavailable' };
          }
          text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
      } finally { reader.releaseLock(); }
      if (!/<dl\b/i.test(text)) return { status: 'unavailable' };
      const fields = new Map<string, string>();
      for (const match of text.matchAll(/<dt\b[^>]*>([\s\S]*?)<\/dt>\s*<dd\b[^>]*>([\s\S]*?)<\/dd>/gi)) {
        const name = htmlText(match[1]);
        const value = htmlText(match[2]);
        if ((['帳號', 'CN', '信箱'].includes(name)) && fields.has(name) && fields.get(name) !== value) return { status: 'unverified' };
        if (!fields.has(name)) fields.set(name, value);
      }
      const cn = fields.get('CN');
      if (fields.get('帳號')?.toLowerCase() !== account.toLowerCase() || !cn) return { status: 'unverified' };
      const data: Profile = {
        account, name: cn, firstName: fields.get('FirstName') ?? fields.get('First Name') ?? '',
        lastName: fields.get('LastName') ?? fields.get('Last Name') ?? '', email: fields.get('信箱') ?? '', department: fields.get('部門') ?? '',
        supervisor: fields.get('主管') ?? '', bg: fields.get('BG') ?? '', bu: fields.get('BU') ?? '',
      };
      const doneAt = Date.now();
      pruneProfileCache(doneAt);
      const entry: CachedProfile = {
        expires: doneAt + 300_000,
        data,
        fetchedAt: new Date(doneAt).toISOString(),
        chineseName: fields.get('中文姓名') ?? fields.get('ChineseName') ?? null,
      };
      profiles.set(cacheKey, entry);
      return { status: 'ok', ...entry, cached: false };
    } catch {
      return { status: 'unavailable' };
    }
  }, signal)
    .catch((): DirectoryLookupResult => ({ status: 'unavailable' }))
    .finally(() => { inFlight.delete(cacheKey); });

  inFlight.set(cacheKey, pending);
  return pending;
}
