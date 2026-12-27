import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { testClient } from 'hono/testing';
import { readResponseError, unwrap } from '../web-src/api.ts';

test('RPC 與下載顯示相同的錯誤訊息，無有效訊息時保留 HTTP 狀態碼', async () => {
  const app = new Hono().get('/:route', c => {
    switch (c.req.param('route')) {
      case 'denied': return c.json({ error: '操作權杖無效' }, 403);
      case 'empty': return c.json({ error: '' }, 400);
      default: return c.text('Bad Gateway', 502);
    }
  });
  const client = testClient(app);
  for (const [route, message] of [
    ['denied', '操作權杖無效'],
    ['empty', '操作失敗（HTTP 400）'],
    ['proxy', '操作失敗（HTTP 502）'],
  ] as const) {
    await assert.rejects(unwrap(client[':route'].$get({ param: { route } }), '操作失敗'), { message });
    assert.equal(await readResponseError(await app.request('/' + route), '操作失敗'), message);
  }
});
