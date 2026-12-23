import assert from 'node:assert/strict';
import test from 'node:test';
import { DetailedError, hc, parseResponse } from 'hono/client';
import type { ExtractSchema } from 'hono/types';
import { testClient } from 'hono/testing';
import { batch, computed, effect, signal } from 'hono/jsx/signal';
import type { Pool } from 'pg';
import type { GuiApiApp, GuiApiSchema } from '../src/api-contract.ts';
import { createApp } from '../src/http.ts';
import type { AppType } from '../src/http.ts';
import { bindCheck, bindInput, bindSelect } from '../web-src/signals.ts';

// 編譯期契約保護：確保 `src/http.ts` 的鏈式路由覆蓋前端共享契約 `GuiApiSchema` 的每一條路徑。
type BackendSchema = ExtractSchema<AppType>;
type MissingContractRoutes = Exclude<keyof GuiApiSchema, keyof BackendSchema>;
const _assertNoMissingRoutes: MissingContractRoutes extends never ? true : never = true;
void _assertNoMissingRoutes;

test('Hono v5 testClient + hc + parseResponse communicate with chained GUI API routes and surface DetailedError', async () => {
  const pool = {
    query: async (sql: string) => {
      if (sql === 'SELECT 1') return { rows: [{ '?column?': 1 }] };
      return { rows: [] };
    },
  } as unknown as Pool;

  const app = createApp(pool, {
    isCollecting: () => false,
    collectionProgress: () => ({
      phase: 'SCAN',
      status: 'RUNNING',
      startedAt: 100,
      phaseStartedAt: 120,
      updatedAt: 150,
      counts: { processed: 2, total: 5, problems: 0 },
    }),
  });

  const client = testClient(app, { peer: '127.0.0.1' });

  const health = await parseResponse(client.api.health.$get());
  assert.deepEqual(health, { ok: true });

  const session = await parseResponse(client.api.session.$get());
  assert.deepEqual(session, {
    required: false,
    username: null,
    scheduleOwner: null,
    ownsSchedule: false,
  });

  const datasets = await parseResponse(client.api.datasets.$get());
  assert.deepEqual(datasets, { datasets: [] });

  const status = await parseResponse(client.api.status.$get());
  assert.equal('runs' in status, true);
  if ('runs' in status) {
    assert.deepEqual(status.runs, []);
    assert.equal(status.collecting, false);
    assert.equal(status.scheduleEnabled, false);
  }

  const guiRpc = hc<GuiApiApp>('http://localhost', {
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve(app.request(input, init, { peer: '127.0.0.1' })),
  });
  const progressRes = await parseResponse(guiRpc.api.status.$get({ query: { progress: '1' } }));
  assert.equal('progress' in progressRes && progressRes.progress?.phase, 'SCAN');

  // 驗證未匹配路徑經 app.notFound 回傳 404 JSON，且 parseResponse 拋出 DetailedError。
  await assert.rejects(
    () => parseResponse(client.api.snapshot.collect[':jobId'].$get({ param: { jobId: 'missing' } })),
    (error: unknown) => {
      assert(error instanceof DetailedError);
      assert.equal(error.statusCode, 404);
      const data = (error.detail as { data?: { error?: string } })?.data;
      assert.equal(data?.error, '找不到這次手動採集，請查看採集紀錄');
      return true;
    },
  );
});

test('Hono v5 signal binding helpers update signals reactively and batch cleanly', () => {
  const text = signal('');
  const choice = signal<'a' | 'b'>('a');
  const flag = signal(false);
  const summary = computed(() => `${text.value}:${choice.value}:${flag.value}`);

  const snapshots: string[] = [];
  const dispose = effect(() => {
    snapshots.push(summary.value);
  });

  const inputProps = bindInput(text);
  const selectProps = bindSelect(choice);
  const checkProps = bindCheck(flag);

  assert.equal(inputProps.value, text);
  assert.equal(selectProps.value, choice);
  assert.equal(checkProps.checked, flag);

  batch(() => {
    inputProps.onInput({ currentTarget: { value: 'alice' } } as unknown as Event);
    selectProps.onChange({ currentTarget: { value: 'b' } } as unknown as Event);
    checkProps.onChange({ currentTarget: { checked: true } } as unknown as Event);
  });

  dispose();
  assert.deepEqual(snapshots, [':a:false', 'alice:b:true']);
});
