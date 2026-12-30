import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type { Pool } from 'pg';
import type { SyncRunRow } from '../api-contract.ts';
import { jobLimits, saveJobLimit } from '../inventory.ts';
import { DEFAULT_SCHEDULE_CRONS, DEFAULT_SCHEDULE_TIMEZONE } from '../schedule.ts';
import {
  accessMemberSchema,
  InvalidRequest,
  jobLimitSchema,
  parseOrThrow,
  positiveIntParamSchema,
  snapshotIdSchema,
  syncChangeTypeSchema,
  syncEntityTypeSchema,
} from '../schemas.ts';
import type { SnapshotResult } from '../snapshot.ts';
import { querySyncChanges, serializeSyncRun } from '../sync-merge.ts';
import { defineHandler, defineMiddleware, jsonInput, localRequest, readSql } from './context.ts';
import type { HttpEnv, HttpHelpers, HttpOptions, SnapshotRunRow } from './context.ts';

type ManualRun = { sessionId: string; result: SnapshotResult | { status: 'RUNNING' | 'FAILED' } };

type SyncRunDbRow = Omit<SyncRunRow, 'started_at' | 'finished_at' | 'scheduled_for'> & {
  scheduled_for: Date | string | null;
  started_at: Date | string;
  finished_at: Date | string | null;
};

const syncChangesPageSchema = positiveIntParamSchema(1, 100_000);
const syncChangesPageSizeSchema = positiveIntParamSchema(50, 200);

async function runSql(pool: Pool, { sql, limit }: Awaited<ReturnType<typeof readSql>>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN READ ONLY');
    const result = await db.query({
      text: 'SELECT * FROM (\n' + sql + '\n) AS result LIMIT $1',
      values: [limit + 1],
      rowMode: 'array',
    });
    const rows = result.rows.slice(0, limit);
    return {
      columns: result.fields.map(field => field.name),
      rows,
      truncated: result.rows.length > limit,
      row_count: rows.length,
      limit,
    };
  } catch {
    throw new InvalidRequest('唯讀查詢失敗，請檢查 SQL 語法、資料表權限或查詢時間');
  } finally {
    db.release(true);
  }
}

type PrefixQuery = { query: { prefix: string } };
const candidateQuery = defineMiddleware<{ in: PrefixQuery; out: PrefixQuery }>(async (c, next) => {
  const prefixes = c.req.queries('prefix');
  if (prefixes?.length !== 1) throw new InvalidRequest('請提供一個帳號前綴');
  c.req.addValidatedData('query', { prefix: prefixes[0].trim() });
  await next();
});

/** 系統管理、權限、職系上限、手動／排程採集、唯讀 SQL、單一即時快照與同步變更紀錄路由。 */
export function createAdminApp(pool: Pool, options: HttpOptions, helpers: HttpHelpers) {
  const { collection, sessions, access, canOperate, sessionStatus, requireOperator, requireSystemAdmin } = helpers;
  const manualRuns = new Map<string, ManualRun>();

  return new Hono<HttpEnv>()
    .get('/api/job-limits', requireSystemAdmin, async c => c.json(await jobLimits(pool), 200))
    .post('/api/job-limits', requireSystemAdmin, jsonInput(jobLimitSchema), async c =>
      c.json(await saveJobLimit(pool, c.req.valid('json')), 200))
    .get('/api/access', requireSystemAdmin, async c => c.json(await access.overview(), 200))
    .get('/api/access/candidates', requireSystemAdmin, candidateQuery, async c =>
      c.json(await access.candidates(c.req.valid('query').prefix), 200))
    .post('/api/access', requireSystemAdmin, jsonInput(accessMemberSchema), async c => {
      const session = c.get('session');
      if (!session || !sessions) return c.json({ error: '僅限 System admin 操作' }, 403);
      const member = await access.assign(session.credentials.username, c.req.valid('json'));
      sessions.revokeAccount(member.username);
      return c.json(member, 200);
    })
    .post('/api/session/schedule', defineHandler(requireOperator, c => {
      const session = c.get('session');
      if (!collection || !session) return c.json({ error: '找不到此功能' }, 404);
      if (!collection.sessions.assignSchedule(session.id)) return c.json({ error: '排程已由其他工作階段授權' }, 409);
      options.adGroups?.onScheduleAssigned?.();
      return c.json(sessionStatus(session, c.get('role')), 200);
    }))
    .post('/api/snapshot/collect', defineHandler(requireOperator, c => {
      const session = c.get('session');
      if (!collection || !session) return c.json({ error: '找不到此功能' }, 404);
      const run = collection.start(session.credentials);
      if (!run) return c.json({ error: '正在採集快照' }, 409);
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
      return c.json({ accepted: true as const, jobId }, 202);
    }))
    .get('/api/snapshot/collect/:jobId', c => {
      const job = manualRuns.get(c.req.param('jobId'));
      return job && job.sessionId === c.get('session')?.id
        ? c.json(job.result, 200)
        : c.json({ error: '找不到這次手動採集，請查看採集紀錄' }, 404);
    })
    .post('/api/sql', defineHandler(requireOperator, async c => {
      if (!options.sqlReader) return c.json({ error: '找不到此功能' }, 404);
      return c.json(await runSql(options.sqlReader, await readSql(c.req.raw)), 200);
    }))
    .get('/api/datasets', defineHandler(async c => {
      // 僅回傳單一即時快照。
      const { rows } = await pool.query<SnapshotRunRow>(`SELECT id, scheduled_for, started_at, finished_at, status, diagnostics
        FROM snapshots WHERE status IN ('SUCCESS', 'PARTIAL') ORDER BY is_live DESC, id DESC LIMIT 1`);
      return c.json({ datasets: rows }, 200);
    }))
    .get('/api/status', defineHandler(async c => {
      if (c.req.query('progress') === '1') {
        return c.json({ progress: options.collectionProgress?.() ?? null, now: Date.now() }, 200);
      }
      const { rows } = await pool.query<SyncRunDbRow>(
        `SELECT id, snapshot_id, scheduled_for, started_at, finished_at, status, revision, diagnostics, change_summary
         FROM sync_runs ORDER BY id DESC LIMIT 25`,
      );
      const canManage = canOperate(c);
      const local = canManage && localRequest(c.req.raw, c.env?.peer, false);
      return c.json({
        runs: rows.map(serializeSyncRun),
        collecting: options.isCollecting(),
        scheduleEnabled: Boolean(canManage && collection && options.operatorToken),
        scheduleReady: Boolean(canManage && sessions?.schedule()),
        manualEnabled: Boolean(canManage && collection && options.operatorToken),
        scheduleCrons: [...(options.schedule?.crons ?? DEFAULT_SCHEDULE_CRONS)],
        scheduleTimezone: options.schedule?.timezone ?? DEFAULT_SCHEDULE_TIMEZONE,
        sqlEnabled: Boolean(canManage && options.sqlReader && options.operatorToken),
        profileEnabled: Boolean(local && options.profile),
        localOperations: local,
        canEditStatus: collection ? canManage : local,
      }, 200);
    }))
    .get('/api/sync/changes', defineHandler(async c => {
      const rawRunId = c.req.query('run_id')?.trim();
      const rawEntity = c.req.query('entity_type')?.trim();
      const rawChange = c.req.query('change_type')?.trim();
      const runId = rawRunId ? parseOrThrow(snapshotIdSchema, rawRunId, '無效的同步紀錄 ID') : undefined;
      const entityType = rawEntity ? parseOrThrow(syncEntityTypeSchema, rawEntity, '無效的變更實體類型') : undefined;
      const changeType = rawChange ? parseOrThrow(syncChangeTypeSchema, rawChange, '無效的變更類型') : undefined;
      const page = parseOrThrow(syncChangesPageSchema, c.req.query('page') ?? null, '分頁參數超出範圍');
      const pageSize = parseOrThrow(syncChangesPageSizeSchema, c.req.query('page_size') ?? null, '分頁參數超出範圍');
      return c.json(await querySyncChanges(pool, { runId, entityType, changeType, page, pageSize }), 200);
    }));
}
