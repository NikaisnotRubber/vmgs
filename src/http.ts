import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import ExcelJS from 'exceljs';
import type { Pool } from 'pg';
import { columns, InvalidRequest, memberDetail, memberNames, queryGrants, queryUsers, queryValues, report, searchFilters, serverDetail, summary } from './search.ts';
import { directoryProfile } from './profile.ts';
import { Conflict, editRequest, listRequests, updateUserStatus } from './sdp.ts';
import { rpcPasswordMaxBytes } from './rpc.ts';
import { sessionTtlSeconds } from './session.ts';
import type { Credentials, Session, Sessions } from './session.ts';
import type { CollectionState, SnapshotResult } from './snapshot.ts';

const assets = new Map([
  ['/', ['index.html', 'text/html']], ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']], ['/table-selection.js', ['table-selection.js', 'text/javascript']],
  ['/query.js', ['query.js', 'text/javascript']],
  ['/sdp-ui.js', ['sdp-ui.js', 'text/javascript']],
]);

type Options = {
  operatorToken?: string;
  sqlReader?: Pool;
  profile?: { domain: string; url: URL };
  publicOrigin?: string;
  domain?: string;
  dnsSuffix?: string;
  isCollecting: () => boolean;
  collectionProgress?: () => CollectionState | null;
  collection?: {
    sessions: Sessions;
    verify: (credentials: Credentials) => Promise<void>;
    start: (credentials: Credentials) => Promise<SnapshotResult> | null;
  };
};

type ManualRun = { sessionId: string; result: SnapshotResult | { status: 'RUNNING' | 'FAILED' } };

function httpsOrigin(value?: string) {
  if (!value) return;
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('DDP_PUBLIC_ORIGIN 必須是完整 HTTPS 來源');
  }
  return url.origin;
}

function sameOrigin(req: IncomingMessage, publicOrigin?: string) {
  if (publicOrigin) return req.headers.origin === publicOrigin;
  const host = req.headers.host;
  return Boolean(host && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host) &&
    req.headers.origin === 'http://' + host.toLowerCase());
}

function localRequest(req: IncomingMessage, requireHeader = true) {
  const host = req.headers.host?.toLowerCase();
  const peer = req.socket.remoteAddress;
  return Boolean(peer && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer) && host &&
    /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(host) &&
    (!req.headers.origin || req.headers.origin === 'http://' + host || req.headers.origin === 'https://' + host) &&
    (!requireHeader || req.headers['x-sdp-request'] === '1'));
}

function sessionId(req: IncomingMessage, name: string) {
  for (const cookie of req.headers.cookie?.split(';') ?? []) {
    const pair = cookie.trimStart();
    if (pair.startsWith(name + '=')) {
      const id = pair.slice(name.length + 1);
      return /^[a-z0-9_-]{43}$/i.test(id) ? id : undefined;
    }
  }
}

function setSessionCookie(res: ServerResponse, name: string, secure: boolean, id?: string) {
  const maxAge = id ? sessionTtlSeconds : 0;
  res.setHeader('Set-Cookie', `${name}=${id ?? ''}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);
}

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function bearer(req: IncomingMessage, token?: string) {
  const supplied = req.headers.authorization;
  if (!token || !supplied?.startsWith('Bearer ')) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(supplied.slice(7)), digest(token));
}

async function readBody(req: IncomingMessage, limit: number, malformed: string, tooLong: string) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new InvalidRequest(malformed);
  }
  let data = '';
  req.setEncoding('utf8');
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    data += chunk;
    if (data.length > limit) {
      req.resume();
      throw new InvalidRequest(tooLong);
    }
  }
  return data;
}

async function readCredentials(req: IncomingMessage): Promise<Credentials> {
  const data = await readBody(req, 4_096, '登入資料格式須為 JSON', '登入資料過長');
  try {
    const { username, password } = JSON.parse(data);
    if (typeof username === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(username) &&
        typeof password === 'string' && password && Buffer.byteLength(password) <= rpcPasswordMaxBytes && !/[\r\n\0]/.test(password)) {
      return { username, password };
    }
  } catch { /* 無效 JSON 與無效欄位採用同一個回應。 */ }
  throw new InvalidRequest('請輸入有效的 AD 短帳號與密碼');
}

async function readSql(req: IncomingMessage) {
  const data = await readBody(req, 16_000, '查詢格式須為 JSON', 'SQL 查詢過長');
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed !== 'object' || parsed === null || !('sql' in parsed) || typeof parsed.sql !== 'string' ||
        !/^\s*(SELECT|WITH)\b/i.test(parsed.sql)) throw new Error();
    const limit = 'limit' in parsed ? parsed.limit : 500;
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 5000) throw new InvalidRequest('最大列數須為 1 至 5000');
    return {sql: parsed.sql.trim().replace(/;$/, ''), limit};
  } catch (error) {
    if (error instanceof InvalidRequest) throw error;
    throw new InvalidRequest('請輸入一段 SELECT 或 WITH 查詢');
  }
}

async function readJson(req: IncomingMessage) {
  const data = await readBody(req, 64_000, '操作資料須為 JSON', '操作資料過長');
  try {
    const body = JSON.parse(data);
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch { /* 同一錯誤回應。 */ }
  throw new InvalidRequest('無效的操作資料');
}

async function selectedSnapshot(pool: Pool, current: unknown) {
  if (current != null && (typeof current !== 'string' || !/^\d{1,19}$/.test(current) || BigInt(current) > 9223372036854775807n)) {
    throw new InvalidRequest('無效的快照 ID');
  }
  return (await pool.query<{ id: string }>(`SELECT id FROM snapshots
    WHERE status IN ('SUCCESS', 'PARTIAL') AND ($1::bigint IS NULL OR id=$1)
    ORDER BY id DESC LIMIT 1`, [current ?? null])).rows[0]?.id;
}

async function runSql(pool: Pool, {sql, limit}: Awaited<ReturnType<typeof readSql>>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN READ ONLY');
    const result = await db.query({
      text: 'SELECT * FROM (\n' + sql + '\n) AS result LIMIT $1',
      values: [limit + 1],
      rowMode: 'array',
    });
    const rows = result.rows.slice(0, limit);
    return { columns: result.fields.map(field => field.name), rows, truncated: result.rows.length > limit, row_count: rows.length, limit };
  } catch {
    throw new InvalidRequest('唯讀查詢失敗，請檢查 SQL 語法、資料表權限或查詢時間');
  } finally {
    db.release(true);
  }
}

function csv(value: unknown) {
  const text = value instanceof Date ? value.toISOString() : String(value ?? '');
  const safe = /^\s*[=+@-]|^[\t\r\n]/.test(text) ? "'" + text : text;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function createApp(pool: Pool, options: Options) {
  const collection = options.collection;
  const sessions = collection?.sessions;
  const origin = collection ? httpsOrigin(options.publicOrigin) : undefined;
  const secure = Boolean(origin);
  const cookie = secure ? '__Host-ddp_session' : 'ddp_session';
  const manualRuns = new Map<string, ManualRun>();
  const attemptsByAccount = new Map<string, number>();
  let attempts = 0;
  let windowEnds = 0;
  let pendingLogins = 0;

  function sessionStatus(session?: Session) {
    const owner = session ? sessions?.schedule() : undefined;
    return {
      required: Boolean(sessions), username: session?.credentials.username ?? null,
      scheduleOwner: owner?.credentials.username ?? null, ownsSchedule: Boolean(owner && owner.id === session?.id),
    };
  }

  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const { pathname, searchParams: params } = url;
      if (!['GET', 'POST'].includes(req.method ?? '')) return json(res, 405, { error: '不支援此方法' });

      const id = sessions ? sessionId(req, cookie) : undefined;
      const session = sessions?.get(id);
      if (req.method === 'GET' && pathname === '/api/session') return json(res, 200, sessionStatus(session));
      if (collection && req.method === 'POST' && pathname.startsWith('/api/')) {
        if (!sameOrigin(req, origin)) return json(res, 403, { error: '請透過設定的服務網址操作' });
        if (pathname === '/api/session/login') {
          const credentials = await readCredentials(req);
          const account = credentials.username.toLowerCase();
          const now = Date.now();
          if (now >= windowEnds) {
            windowEnds = now + 60_000;
            attempts = 0;
            attemptsByAccount.clear();
          }
          const accountAttempts = attemptsByAccount.get(account) ?? 0;
          if (attempts >= 60 || accountAttempts >= 5 || pendingLogins >= 4) {
            return json(res, 429, { error: '登入嘗試過於頻繁，請稍後再試' });
          }
          attempts++;
          attemptsByAccount.set(account, accountAttempts + 1);
          pendingLogins++;
          try {
            await collection.verify(credentials);
          } catch {
            return json(res, 401, { error: '無法驗證 AD 登入，請確認帳密或聯絡管理員' });
          } finally {
            pendingLogins--;
          }
          const authenticated = collection.sessions.create(credentials, id);
          if (!authenticated) return json(res, 503, { error: '工作階段已達上限，請稍後再試' });
          setSessionCookie(res, cookie, secure, authenticated.id);
          return json(res, 200, sessionStatus(authenticated));
        }
        if (pathname === '/api/session/logout') {
          collection.sessions.remove(id);
          setSessionCookie(res, cookie, secure);
          return json(res, 200, { ok: true });
        }
      }
      if (collection && !session && pathname.startsWith('/api/') &&
          (pathname !== '/api/health' || req.method !== 'GET')) {
        return json(res, 401, { error: '請先登入 AD' });
      }

      if (req.method === 'POST') {
        if (['/api/snapshot/user-status', '/api/snapshot/users', '/api/sdp/users', '/api/sdp/requests/edit'].includes(pathname)) {
          if (!localRequest(req) || !req.headers.origin) return json(res, 403, { error: '請透過本機服務網址操作' });
          const body = await readJson(req);
          if (typeof body.dataset !== 'string') throw new InvalidRequest('請指定快照');
          const snapshot = await selectedSnapshot(pool, body.dataset);
          if (!snapshot) return json(res, 404, { error: '目前無法查詢所選快照' });
          if (pathname === '/api/snapshot/user-status') return json(res, 200,
            await updateUserStatus(pool, snapshot, body.account, body.status, body.expected_status, body.reinstated_time));
          if (pathname === '/api/sdp/requests/edit') return json(res, 200,
            await editRequest(pool, snapshot, body.edit, body.fields, options.domain || options.profile?.domain || '', options.dnsSuffix || ''));
          const accounts: unknown = body.accounts;
          if (!Array.isArray(accounts) || accounts.length > 100 || accounts.some(account => typeof account !== 'string' || account.length > 256 || account.includes('\0'))) {
            throw new InvalidRequest('無效的人員查詢帳號');
          }
          const profiles: (readonly [string, Awaited<ReturnType<typeof directoryProfile>>])[] = [];
          const unique = [...new Set<string>(accounts)];
          for (let offset = 0; offset < unique.length; offset += 4) {
            profiles.push(...await Promise.all(unique.slice(offset, offset + 4).map(async account => [account,
              options.profile ? await directoryProfile(pool, snapshot, account, options.profile.domain, options.profile.url,
                pathname === '/api/sdp/users' ? 'sdp' : 'snapshot') : null] as const)));
          }
          return json(res, 200, { users: Object.fromEntries(profiles), ttlSeconds: 300 });
        }
        if (pathname === '/api/session/schedule' && collection && session) {
          if (!bearer(req, options.operatorToken)) return json(res, 403, { error: '操作權杖無效' });
          if (!collection.sessions.assignSchedule(session.id)) return json(res, 409, { error: '排程已由其他工作階段授權' });
          return json(res, 200, sessionStatus(session));
        }
        if (pathname === '/api/snapshot/collect' && collection && session) {
          if (!bearer(req, options.operatorToken)) return json(res, 403, { error: '操作權杖無效' });
          const run = collection.start(session.credentials);
          if (!run) return json(res, 409, { error: '正在採集快照' });
          const jobId = randomUUID();
          const job: ManualRun = { sessionId: session.id, result: { status: 'RUNNING' } };
          manualRuns.set(jobId, job);
          if (manualRuns.size > 25) {
            const oldest = manualRuns.keys().next().value;
            if (oldest) manualRuns.delete(oldest);
          }
          void run.then(result => { job.result = result; }).catch(() => {
            console.error('無法儲存手動採集快照');
            job.result = { status: 'FAILED' };
          });
          return json(res, 202, { accepted: true, jobId });
        }
        if (pathname === '/api/sql' && options.sqlReader) {
          if (!bearer(req, options.operatorToken)) return json(res, 403, { error: '操作權杖無效' });
          return json(res, 200, await runSql(options.sqlReader, await readSql(req)));
        }
        return json(res, 404, { error: '找不到此功能' });
      }

      const asset = assets.get(pathname);
      if (asset) {
        const [file, type] = asset;
        const body = await readFile(new URL('../web/' + file, import.meta.url));
        res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
        return res.end(body);
      }
      if (pathname === '/api/health') {
        await pool.query('SELECT 1');
        return json(res, 200, { ok: true });
      }
      if (pathname.startsWith('/api/snapshot/collect/')) {
        const job = manualRuns.get(pathname.slice('/api/snapshot/collect/'.length));
        return job && job.sessionId === session?.id ? json(res, 200, job.result) :
          json(res, 404, { error: '找不到這次手動採集，請查看採集紀錄' });
      }
      if (pathname === '/api/datasets' || pathname === '/api/status') {
        const status = pathname === '/api/status';
        if (status && params.get('progress') === '1') {
          return json(res, 200, { progress: options.collectionProgress?.() ?? null, now: Date.now() });
        }
        const { rows } = await pool.query(`SELECT id, scheduled_for, started_at, finished_at, status, diagnostics
          FROM snapshots ${status ? '' : "WHERE status IN ('SUCCESS', 'PARTIAL')"}
          ORDER BY id DESC LIMIT ${status ? 25 : 500}`);
        return json(res, 200, status ? {
          runs: rows, collecting: options.isCollecting(), scheduleEnabled: Boolean(collection),
          scheduleReady: Boolean(sessions?.schedule()), manualEnabled: Boolean(collection && options.operatorToken),
          sqlEnabled: Boolean(options.sqlReader && options.operatorToken), profileEnabled: Boolean(options.profile),
          localOperations: localRequest(req, false),
        } : { datasets: rows });
      }

      const paths = ['/api/query', '/api/query/values', '/api/query/name-list', '/api/summary', '/api/server', '/api/member', '/api/member-profile', '/api/sdp/requests',
        '/api/export.csv', '/api/export.xlsx', '/api/reports/orphans', '/api/reports/no_target', '/api/reports/multi_server_members'];
      if (!paths.includes(pathname)) return json(res, 404, { error: '找不到此功能' });
      const source = params.get('source') || 'snapshot';
      if (!['snapshot', 'all', 'sdp'].includes(source)) throw new InvalidRequest('無效的資料來源');
      const local = localRequest(req);
      if ((source !== 'snapshot' || pathname.startsWith('/api/sdp/')) && !local) return json(res, 403, { error: '請透過本機服務網址操作' });
      const snapshot = await selectedSnapshot(pool, params.get('dataset'));
      if (!snapshot) return json(res, 404, { error: '目前無法查詢所選快照' });

      if (pathname === '/api/query') {
        const filters = searchFilters(params);
        return json(res, 200, await (params.get('view') === 'users' ? queryUsers(pool, snapshot, filters, local) : queryGrants(pool, snapshot, filters)));
      }
      if (pathname === '/api/query/values') return json(res, 200, await queryValues(pool, snapshot, params));
      if (pathname === '/api/query/name-list') return json(res, 200, await memberNames(pool, snapshot, params.get('vm_id') || '', params.get('rdp_id') || ''));
      if (pathname === '/api/summary') return json(res, 200, await summary(pool, snapshot, source !== 'snapshot'));
      if (pathname === '/api/sdp/requests') return json(res, 200, await listRequests(pool, snapshot));
      if (pathname.startsWith('/api/reports/')) return json(res, 200, { rows: await report(pool, snapshot, pathname.split('/').at(-1)!) });
      if (pathname.startsWith('/api/export.')) {
        const filters = searchFilters(params);
        const { rows } = await queryGrants(pool, snapshot, filters, true);
        if (pathname.endsWith('.csv')) {
          res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="access_grant.csv"' });
          const lines = [columns.map(csv).join(','), ...rows.map(row => columns.map(key => csv(row[key])).join(','))];
          return res.end('\ufeff' + lines.join('\r\n') + '\r\n');
        }
        res.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': 'attachment; filename="access_grant.xlsx"' });
        const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res });
        const sheet = workbook.addWorksheet('access_grant');
        sheet.columns = columns.map(key => ({ header: key, width: Math.max(18, key.length + 2) }));
        for (const row of rows) sheet.addRow(columns.map(key => row[key] ?? '')).commit();
        await workbook.commit();
        return;
      }
      const key = params.get('key')?.trim();
      if (!key || key.length > 256 || key.includes('\0')) throw new InvalidRequest('請輸入有效的主機名稱或使用者帳號');
      if (pathname === '/api/server') return json(res, 200, await serverDetail(pool, snapshot, key));
      if (pathname === '/api/member') return json(res, 200, await memberDetail(pool, snapshot, key));
      const profile = options.profile ? await directoryProfile(pool, snapshot, key, options.profile.domain, options.profile.url) : null;
      // 舊反查 API 維持既有欄位契約，新增的人員欄位由本機專用 API 提供。
      if (!profile) return json(res, 200, { profile: null });
      const { firstName: _firstName, lastName: _lastName, ...legacyProfile } = profile;
      return json(res, 200, { profile: legacyProfile });
    } catch (error) {
      if (res.headersSent) return res.destroy();
      if (error instanceof InvalidRequest) return json(res, 400, { error: error.message });
      if (error instanceof Conflict) return json(res, 409, { error: error.message });
      console.error('HTTP 請求失敗', error instanceof Error ? error.name : 'UnknownError',
        typeof error === 'object' && error && 'code' in error ? error.code : '');
      return json(res, 500, { error: '服務暫時無法完成請求' });
    }
  });
}
