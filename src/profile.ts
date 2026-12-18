import type { Pool } from 'pg';

type Profile = { account: string; name: string; firstName: string; lastName: string; email: string; department: string; supervisor: string; bg: string; bu: string };
const profiles = new Map<string, { expires: number; data: Profile }>();

function htmlText(fragment: string) {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return fragment.replace(/<[^>]*>/g, ' ').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, body: string) => {
    if (!body.startsWith('#')) return entities[body.toLowerCase()] ?? match;
    const hex = body[1].toLowerCase() === 'x';
    const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : match;
  }).replace(/\s+/g, ' ').trim();
}

export async function directoryProfile(pool: Pool, snapshot: string, name: string, domain: string, base: URL, source = 'snapshot'): Promise<Profile | null> {
  const { rows } = await pool.query<{ username: string }>(`SELECT DISTINCT ${source === 'sdp' ? 'account AS username FROM v_sdp_request' : 'username FROM v_vm_user'}
    WHERE snapshot_id=$1 AND user_key=$2`, [snapshot, (
      name.includes('\\') ? name : domain + '\\' + name
    ).toLowerCase()]);
  const account = rows[0]?.username;
  if (!account || (name.includes('\\') && !name.toLowerCase().startsWith(domain.toLowerCase() + '\\'))) return null;
  const url = new URL(base);
  url.searchParams.set('action', account);
  const cacheKey = url.href + '\n' + domain.toLowerCase();
  const cached = profiles.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.data;
  profiles.delete(cacheKey);
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8_000) });
    if (!response.ok) return null;
    const text = await response.text();
    if (text.length > 1_000_000 || !/<dl\b/i.test(text)) return null;
    const fields = new Map<string, string>();
    for (const match of text.matchAll(/<dt\b[^>]*>([\s\S]*?)<\/dt>\s*<dd\b[^>]*>([\s\S]*?)<\/dd>/gi)) {
      const name = htmlText(match[1]);
      const value = htmlText(match[2]);
      if ((name === '帳號' || name === 'CN') && fields.has(name) && fields.get(name) !== value) return null;
      if (!fields.has(name)) fields.set(name, value);
    }
    if (fields.get('帳號')?.toLowerCase() !== account.toLowerCase() || !fields.get('CN')) return null;
    const data = { account, name: fields.get('CN')!, firstName: fields.get('FirstName') ?? fields.get('First Name') ?? '',
      lastName: fields.get('LastName') ?? fields.get('Last Name') ?? '', email: fields.get('信箱') ?? '', department: fields.get('部門') ?? '',
      supervisor: fields.get('主管') ?? '', bg: fields.get('BG') ?? '', bu: fields.get('BU') ?? '' };
    if (profiles.size >= 1000) profiles.delete(profiles.keys().next().value!);
    profiles.set(cacheKey, { expires: Date.now() + 300_000, data });
    return data;
  } catch {
    return null;
  }
}
