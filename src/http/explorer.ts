import { Hono } from 'hono';
import type { Pool } from 'pg';
import * as v from 'valibot';
import { syncResult } from '../ad-group.ts';
import type { AdGroupSyncResult } from '../api-contract.ts';
import { streamCsvExport, streamXlsxExport } from '../export.ts';
import { serverInventory } from '../inventory.ts';
import { directoryProfile, directoryProfiles } from '../profile.ts';
import {
  directoryBatchBodySchema,
  lookupKeySchema,
  parseOrThrow,
  sdpEditBodySchema,
  serverRoleUpdateSchema,
  snapshotIdSchema,
  userStatusBodySchema,
} from '../schemas.ts';
import { editRequest, listRequests, updateUserStatus } from '../sdp.ts';
import {
  memberDetail,
  memberNames,
  openGrantExport,
  queryGrants,
  queryUsers,
  queryValues,
  report,
  searchFilters,
  serverDetail,
  summary,
  updateServerRole,
} from '../search.ts';
import { defineMiddleware, jsonInput, requireLookupKey, selectedSnapshot } from './context.ts';
import type { HttpEnv, HttpHelpers, HttpOptions } from './context.ts';

const inventorySchema = v.object({ dataset: snapshotIdSchema, focus: v.optional(lookupKeySchema) });
type InventoryQuery = { query: v.InferOutput<typeof inventorySchema> };
const inventoryQuery = defineMiddleware<{ in: InventoryQuery; out: InventoryQuery }>(async (c, next) => {
  c.req.addValidatedData('query', parseOrThrow(inventorySchema, c.req.query(), '無效的盤點條件'));
  await next();
});

/** 授權查詢、摘要、報表、匯出、伺服器／成員反查、幹部指派與 SDP 申請路由。 */
export function createExplorerApp(pool: Pool, options: HttpOptions, helpers: HttpHelpers) {
  const { domain, canOperate, requireLocalPost, requireStatusEdit, withSnapshotGet } = helpers;

  const lookupBatch = (source: 'snapshot' | 'sdp') => async (
    snapshot: string,
    accounts: string[],
    signal: AbortSignal,
  ) => {
    const users = options.profile
      ? await directoryProfiles(pool, snapshot, accounts, options.profile.domain, options.profile.url, source, signal)
      : Object.fromEntries([...new Set(accounts)].map(account => [account, null]));
    return { users, ttlSeconds: 300 };
  };
  const lookupSnapshotUsers = lookupBatch('snapshot');
  const lookupSdpUsers = lookupBatch('sdp');

  return new Hono<HttpEnv>()
    .post('/api/snapshot/user-status', requireStatusEdit, jsonInput(userStatusBodySchema, '無效的帳號狀態'), async c => {
      const body = c.req.valid('json');
      const snapshot = await selectedSnapshot(pool, body.dataset);
      if (!snapshot) return c.json({ error: '目前無法查詢所選快照' }, 404);
      const session = c.get('session');
      const adGroups = options.adGroups;
      const addUser = adGroups?.addUser;
      const onDeactivate = adGroups && session
        ? (userKey: string) => adGroups.removeUser(session.credentials, userKey)
        : async (userKey: string): Promise<AdGroupSyncResult> =>
          syncResult('remove', 'skipped', userKey, '目前未啟用 AD 連線，已儲存狀態並略過 AD 群組移除');
      const onActivate = addUser && session
        ? (userKey: string, groups: readonly string[]) => addUser(session.credentials, userKey, groups)
        : async (userKey: string): Promise<AdGroupSyncResult> =>
          syncResult('add', 'skipped', userKey, '目前未啟用 AD 連線，已儲存狀態並略過 AD 群組恢復');
      return c.json(await updateUserStatus(
        pool, snapshot, body.account, body.status, body.expected_status, body.loa_end_date,
        {
          loaStartDate: body.loa_start_date,
          onDeactivate,
          onActivate,
          defaultGroups: adGroups?.defaultGroups,
        },
      ), 200);
    })
    .post('/api/sdp/requests/edit', requireLocalPost, jsonInput(sdpEditBodySchema, '無效的編輯識別資料'), async c => {
      const body = c.req.valid('json');
      const snapshot = await selectedSnapshot(pool, body.dataset);
      if (!snapshot) return c.json({ error: '目前無法查詢所選快照' }, 404);
      return c.json(await editRequest(pool, snapshot, body.edit, body.fields, domain, options.dnsSuffix || ''), 200);
    })
    .post('/api/snapshot/users', requireLocalPost, jsonInput(directoryBatchBodySchema), async c => {
      const body = c.req.valid('json');
      const snapshot = await selectedSnapshot(pool, body.dataset);
      if (!snapshot) return c.json({ error: '目前無法查詢所選快照' }, 404);
      return c.json(await lookupSnapshotUsers(snapshot, body.accounts, c.req.raw.signal), 200);
    })
    .post('/api/sdp/users', requireLocalPost, jsonInput(directoryBatchBodySchema), async c => {
      const body = c.req.valid('json');
      const snapshot = await selectedSnapshot(pool, body.dataset);
      if (!snapshot) return c.json({ error: '目前無法查詢所選快照' }, 404);
      return c.json(await lookupSdpUsers(snapshot, body.accounts, c.req.raw.signal), 200);
    })
    .get('/api/query', withSnapshotGet(async (c, ctx) => {
      const filters = searchFilters(ctx.params);
      return c.json(await (ctx.params.get('view') === 'users'
        ? queryUsers(pool, ctx.snapshot, filters, ctx.local, canOperate(c))
        : queryGrants(pool, ctx.snapshot, filters)), 200);
    }))
    .get('/api/query/values', withSnapshotGet(async (c, ctx) =>
      c.json(await queryValues(pool, ctx.snapshot, ctx.params), 200),
    ))
    .get('/api/query/name-list', withSnapshotGet(async (c, ctx) =>
      c.json(await memberNames(pool, ctx.snapshot, ctx.params.get('vm_id') || '', ctx.params.get('rdp_id') || ''), 200),
    ))
    .get('/api/summary', withSnapshotGet(async (c, ctx) =>
      c.json(await summary(pool, ctx.snapshot, ctx.source !== 'snapshot'), 200),
    ))
    .get('/api/sdp/requests', withSnapshotGet(async (c, ctx) =>
      c.json(await listRequests(pool, ctx.snapshot), 200),
    true))
    .get('/api/reports/orphans', withSnapshotGet(async (c, ctx) =>
      c.json({ rows: await report(pool, ctx.snapshot, 'orphans') }, 200),
    ))
    .get('/api/reports/no_target', withSnapshotGet(async (c, ctx) =>
      c.json({ rows: await report(pool, ctx.snapshot, 'no_target') }, 200),
    ))
    .get('/api/reports/multi_server_members', withSnapshotGet(async (c, ctx) =>
      c.json({ rows: await report(pool, ctx.snapshot, 'multi_server_members') }, 200),
    ))
    .get('/api/export.csv', withSnapshotGet(async (c, ctx) => {
      const exporter = await openGrantExport(pool, ctx.snapshot, searchFilters(ctx.params));
      return streamCsvExport(c, exporter, ctx.local ? options : {});
    }))
    .get('/api/export.xlsx', withSnapshotGet(async (c, ctx) => {
      const exporter = await openGrantExport(pool, ctx.snapshot, searchFilters(ctx.params));
      return streamXlsxExport(c, exporter, ctx.local ? options : {});
    }))
    .get('/api/server/inventory', inventoryQuery, async c => {
      const query = c.req.valid('query');
      if ((c.req.query('source') ?? 'snapshot') !== 'snapshot') return c.json({ error: '盤點僅支援快照' }, 403);
      const snapshot = await selectedSnapshot(pool, query.dataset);
      if (!snapshot) return c.json({ error: '目前無法查詢所選快照' }, 404);
      return c.json(await serverInventory(pool, snapshot, query.focus?.toLowerCase() ?? null), 200);
    })
    .get('/api/server', withSnapshotGet(async (c, ctx) =>
      c.json(await serverDetail(pool, ctx.snapshot, requireLookupKey(ctx.params)), 200),
    ))
    .post('/api/server/roles', requireStatusEdit, jsonInput(serverRoleUpdateSchema), async c => {
      const body = c.req.valid('json');
      const snapshot = await selectedSnapshot(pool, body.dataset);
      if (!snapshot) return c.json({ error: '目前無法查詢所選快照' }, 404);
      return c.json(await updateServerRole(pool, snapshot, body, domain), 200);
    })
    .get('/api/member', withSnapshotGet(async (c, ctx) =>
      c.json(await memberDetail(pool, ctx.snapshot, requireLookupKey(ctx.params)), 200),
    ))
    .get('/api/member-profile', withSnapshotGet(async (c, ctx) => {
      const key = requireLookupKey(ctx.params);
      const profile = options.profile
        ? await directoryProfile(pool, ctx.snapshot, key, options.profile.domain, options.profile.url, 'snapshot', c.req.raw.signal)
        : null;
      // 舊反查 API 維持既有欄位契約，新增的人員欄位由本機專用 API 提供。
      if (!profile) return c.json({ profile: null }, 200);
      const { firstName: _firstName, lastName: _lastName, ...legacyProfile } = profile;
      return c.json({ profile: legacyProfile }, 200);
    }));
}
