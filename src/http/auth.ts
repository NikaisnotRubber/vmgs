import { Hono } from 'hono';
import type { Pool } from 'pg';
import { defineHandler, readCredentials, setSessionCookie } from './context.ts';
import type { HttpEnv, HttpHelpers } from './context.ts';

/** 健康檢查、AD 登入（含速率限制與併發上限）、登出與工作階段查詢路由。 */
export function createAuthApp(pool: Pool, helpers: HttpHelpers) {
  const { collection, access, cookie, secure, sessionStatus } = helpers;
  const attemptsByAccount = new Map<string, number>();
  let attempts = 0;
  let windowEnds = 0;
  let pendingLogins = 0;

  return new Hono<HttpEnv>()
    .get('/api/session', defineHandler(c => c.json(sessionStatus(c.get('session'), c.get('role')), 200)))
    .get('/api/health', defineHandler(async c => {
      await pool.query('SELECT 1');
      return c.json({ ok: true as const }, 200);
    }))
    .post('/api/session/login', defineHandler(async c => {
      if (!collection) return c.json({ error: '找不到此功能' }, 404);
      const credentials = await readCredentials(c.req.raw);
      const account = credentials.username.toLowerCase();
      const now = Date.now();
      if (now >= windowEnds) {
        windowEnds = now + 60_000;
        attempts = 0;
        attemptsByAccount.clear();
      }
      const accountAttempts = attemptsByAccount.get(account) ?? 0;
      if (attempts >= 60 || accountAttempts >= 5 || pendingLogins >= 4) {
        return c.json({ error: '登入嘗試過於頻繁，請稍後再試' }, 429);
      }
      attempts++;
      attemptsByAccount.set(account, accountAttempts + 1);
      pendingLogins++;
      try {
        await collection.verify(credentials);
      } catch {
        return c.json({ error: '無法驗證 AD 登入，請確認帳密或聯絡管理員' }, 401);
      } finally {
        pendingLogins--;
      }
      const role = await access.roleOf(credentials.username);
      const authenticated = collection.sessions.create(credentials, c.get('sessionId'));
      if (!authenticated) return c.json({ error: '工作階段已達上限，請稍後再試' }, 503);
      setSessionCookie(c, cookie, secure, authenticated.id);
      return c.json(sessionStatus(authenticated, role), 200);
    }))
    .post('/api/session/logout', defineHandler(c => {
      if (!collection) return c.json({ error: '找不到此功能' }, 404);
      collection.sessions.remove(c.get('sessionId'));
      setSessionCookie(c, cookie, secure);
      return c.json({ ok: true as const }, 200);
    }));
}
