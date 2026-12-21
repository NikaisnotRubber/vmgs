import type { Pool } from 'pg';

export type Profile = { account: string; name: string; firstName: string; lastName: string; email: string; department: string; supervisor: string; bg: string; bu: string };
const profiles = new Map<string, { expires: number; data: Profile; fetchedAt: string; chineseName: string | null }>();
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

export async function directoryProfile(
  pool: Pool,
  snapshot: string,
  name: string,
  domain: string,
  base: URL,
  source = 'snapshot',
  signal?: AbortSignal,
): Promise<Profile | null> {
  if (signal?.aborted) return null;
  const { rows } = await pool.query<{ username: string }>(`SELECT DISTINCT ${source === 'sdp' ? 'account AS username FROM v_sdp_request' : 'username FROM v_vm_user'}
    WHERE snapshot_id=$1 AND user_key=$2`, [snapshot, (
      name.includes('\\') ? name : domain + '\\' + name
    ).toLowerCase()]);
  const account = rows[0]?.username;
  if (!account || (name.includes('\\') && !name.toLowerCase().startsWith(domain.toLowerCase() + '\\'))) return null;
  const result = await lookupDirectory(account, domain, base, signal);
  return result.status === 'ok' ? { ...result.data, account } : null;
}

export async function lookupDirectory(account: string, domain: string, base: URL, signal?: AbortSignal) {
  const url = new URL(base);
  url.searchParams.set('action', account);
  const cacheKey = base.href + '\n' + domain.toLowerCase() + '\n' + account.toLowerCase();
  const cached = profiles.get(cacheKey);
  if (cached && cached.expires > Date.now()) return { status: 'ok' as const, ...cached, cached: true };
  profiles.delete(cacheKey);
  return withDirectorySlot(async () => {
    try {
      const timeout = AbortSignal.timeout(8_000);
      const response = await fetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (!response.ok) {
        await response.body?.cancel();
        return { status: 'unavailable' as const };
      }
      const reader = response.body?.getReader();
      if (!reader) return { status: 'unavailable' as const };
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
            return { status: 'unavailable' as const };
          }
          text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
      } finally { reader.releaseLock(); }
      if (!/<dl\b/i.test(text)) return { status: 'unavailable' as const };
      const fields = new Map<string, string>();
      for (const match of text.matchAll(/<dt\b[^>]*>([\s\S]*?)<\/dt>\s*<dd\b[^>]*>([\s\S]*?)<\/dd>/gi)) {
        const name = htmlText(match[1]);
        const value = htmlText(match[2]);
        if ((['帳號', 'CN', '信箱'].includes(name)) && fields.has(name) && fields.get(name) !== value) return { status: 'unverified' as const };
        if (!fields.has(name)) fields.set(name, value);
      }
      if (fields.get('帳號')?.toLowerCase() !== account.toLowerCase() || !fields.get('CN')) return { status: 'unverified' as const };
      const data = { account, name: fields.get('CN')!, firstName: fields.get('FirstName') ?? fields.get('First Name') ?? '',
        lastName: fields.get('LastName') ?? fields.get('Last Name') ?? '', email: fields.get('信箱') ?? '', department: fields.get('部門') ?? '',
        supervisor: fields.get('主管') ?? '', bg: fields.get('BG') ?? '', bu: fields.get('BU') ?? '' };
      if (profiles.size >= 1000) profiles.delete(profiles.keys().next().value!);
      const cached = { expires: Date.now() + 300_000, data, fetchedAt: new Date().toISOString(), chineseName: fields.get('中文姓名') ?? fields.get('ChineseName') ?? null };
      profiles.set(cacheKey, cached);
      return { status: 'ok' as const, ...cached, cached: false };
    } catch {
      return { status: 'unavailable' as const };
    }
  }, signal).catch(() => ({ status: 'unavailable' as const }));
}
