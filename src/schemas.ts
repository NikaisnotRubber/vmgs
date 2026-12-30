import * as v from 'valibot';
import type {
  AccessRole,
  AccountStatus,
  SourceKind,
  SyncChangeType,
  SyncEntityType,
  VmRole,
} from './api-contract.ts';
import { rpcPasswordMaxBytes } from './samba.ts';
import { BG_OPTIONS } from './search-shared.ts';
import type { Credentials } from './session.ts';

export const MAX_BIGINT = 9223372036854775807n;
export const AD_NAME_PATTERN = /^[a-z0-9_.-]+$/i;
export const AD_SHORT_ACCOUNT_PATTERN = /^[a-z0-9_.-]{1,64}$/i;
export const LOOPBACK_PEERS: ReadonlySet<string> = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
export const LOCALHOST_HOST_PATTERN = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;

export function isNonNegativeBigIntString(value: string): boolean {
  return /^\d{1,19}$/.test(value) && BigInt(value) <= MAX_BIGINT;
}

export function excludeAdminPolicySql(alias?: string): string {
  const column = alias ? `${alias}.policy_name` : 'policy_name';
  return `upper(${column}) <> 'DDP-IT-ADMIN' AND upper(${column}) NOT LIKE 'TRA%'`;
}

/** 以 UTF-8 位元組上限串流讀取 ReadableStream；超過上限時立即取消並回傳 null。 */
export async function readLimitedUtf8(body: ReadableStream<Uint8Array> | null, limit: number): Promise<string | null> {
  if (!body) return '';
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let data = '';
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        return null;
      }
      data += decoder.decode(value, { stream: true });
    }
    return data + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

export class InvalidRequest extends Error {}

function rejectArray<TSchema extends v.GenericSchema>(schema: TSchema): TSchema {
  const originalRun = schema['~run'].bind(schema);
  return Object.assign(schema, {
    '~run'(dataset: v.UnknownDataset, config: v.Config<v.BaseIssue<unknown>>) {
      if (Array.isArray(dataset.value)) return originalRun({ value: null }, config);
      return originalRun(dataset, config);
    },
  });
}

export function plainObject<const TEntries extends v.ObjectEntries, const TMessage extends v.ErrorMessage<v.ObjectIssue> | undefined = undefined>(
  entries: TEntries,
  message?: TMessage,
) {
  return rejectArray(v.object(entries, message));
}

export function plainStrictObject<const TEntries extends v.ObjectEntries, const TMessage extends v.ErrorMessage<v.StrictObjectIssue> | undefined = undefined>(
  entries: TEntries,
  message?: TMessage,
) {
  return rejectArray(v.strictObject(entries, message));
}

export function parseOrThrow<TSchema extends v.GenericSchema>(
  schema: TSchema,
  input: unknown,
  fallbackMessage: string,
): v.InferOutput<TSchema> {
  const result = v.safeParse(schema, input, { abortPipeEarly: true });
  if (result.success) return result.output;
  throw new InvalidRequest(result.issues[0]?.message || fallbackMessage);
}

const dataSources = ['snapshot', 'all', 'sdp'] as const satisfies readonly SourceKind[];
const matchModes = ['like', 'exact', 'multi'] as const;
const accountStatuses = ['Active', 'Inactive', 'Pending'] as const satisfies readonly AccountStatus[];
const accessRoles = ['system_admin', 'administrator', 'users'] as const satisfies readonly AccessRole[];
const vmRoles = ['leader', 'deputy'] as const satisfies readonly VmRole[];
const syncEntityTypes = ['vm', 'user', 'policy', 'policy_target', 'rdp_principal', 'grant'] as const satisfies readonly SyncEntityType[];
const syncChangeTypes = ['added', 'updated', 'removed'] as const satisfies readonly SyncChangeType[];

export type { AccountStatus, VmRole };

const safeString = (maxLength: number, message: string) =>
  v.pipe(
    v.string(message),
    v.maxLength(maxLength, message),
    v.check(value => !value.includes('\0'), message),
  );

const boundedInt = (min: number, max: number, message: string) =>
  v.pipe(
    v.number(message),
    v.safeInteger(message),
    v.minValue(min, message),
    v.maxValue(max, message),
  );

export const snapshotIdSchema = v.pipe(
  v.string('無效的快照 ID'),
  v.check(isNonNegativeBigIntString, '無效的快照 ID'),
);

export const syncEntityTypeSchema = v.picklist(syncEntityTypes, '無效的變更實體類型');
export const syncChangeTypeSchema = v.picklist(syncChangeTypes, '無效的變更類型');

export const credentialsSchema: v.GenericSchema<unknown, Credentials> = plainObject({
  username: v.pipe(
    v.string('請輸入有效的 AD 短帳號與密碼'),
    v.regex(AD_SHORT_ACCOUNT_PATTERN, '請輸入有效的 AD 短帳號與密碼'),
  ),
  password: v.pipe(
    v.string('請輸入有效的 AD 短帳號與密碼'),
    v.nonEmpty('請輸入有效的 AD 短帳號與密碼'),
    v.check(
      value => Buffer.byteLength(value) <= rpcPasswordMaxBytes && !/[\r\n\0]/.test(value),
      '請輸入有效的 AD 短帳號與密碼',
    ),
  ),
}, '請輸入有效的 AD 短帳號與密碼');

export const sqlConsoleBodySchema = plainObject({
  sql: v.pipe(
    v.string('請輸入一段 SELECT 或 WITH 查詢'),
    v.regex(/^\s*(SELECT|WITH)\b/i, '請輸入一段 SELECT 或 WITH 查詢'),
    v.trim(),
    v.transform(value => value.replace(/;$/, '')),
  ),
  limit: v.optional(boundedInt(1, 5000, '最大列數須為 1 至 5000'), 500),
}, '請輸入一段 SELECT 或 WITH 查詢');

export const directoryAccountsSchema = v.pipe(
  v.array(safeString(256, '無效的人員查詢帳號'), '無效的人員查詢帳號'),
  v.maxLength(100, '無效的人員查詢帳號'),
);

export const directoryBatchBodySchema = plainObject({
  dataset: snapshotIdSchema,
  accounts: directoryAccountsSchema,
}, '無效的操作資料');

export const lookupKeySchema = v.pipe(
  safeString(256, '請輸入有效的主機名稱或使用者帳號'),
  v.trim(),
  v.nonEmpty('請輸入有效的主機名稱或使用者帳號'),
);

export const dataSourceSchema = v.picklist(dataSources, '無效的資料來源');
export const matchModeSchema = v.picklist(matchModes, '無效的比對模式');
export const bgOptionSchema = v.picklist(BG_OPTIONS, '無效的 BG 選項');

const memberListId = v.pipe(
  safeString(256, '無效的成員清單識別資料'),
  v.nonEmpty('無效的成員清單識別資料'),
);
export const memberNamesParamsSchema = plainObject(
  { vm: memberListId, sid: memberListId },
  '無效的成員清單識別資料',
);

const invalidFilter = '無效的欄位篩選';

function columnFilter<T extends v.GenericSchema>(item: T, limit = 10_000) {
  const values = v.pipe(v.array(item, invalidFilter), v.maxLength(limit, invalidFilter));
  return v.optional(v.union([
    plainStrictObject({ include: values }, invalidFilter),
    plainStrictObject({ exclude: values }, invalidFilter),
  ], invalidFilter));
}

const textFilter = columnFilter(v.nullable(v.pipe(
  v.string(invalidFilter),
  v.check(value => !value.includes('\0'), invalidFilter),
)));
const countFilter = columnFilter(v.nullable(boundedInt(0, 2147483647, invalidFilter)));
const booleanFilter = columnFilter(v.boolean(invalidFilter), 4);

export const columnFiltersSchema = plainStrictObject({
  member_name: textFilter,
  ps_computer_name: textFilter,
  group_name: textFilter,
  policy_name: textFilter,
  policy_match_status: textFilter,
  target_match_status: textFilter,
  record_source: textFilter,
  target_count: countFilter,
  is_leader: booleanFilter,
  is_deputy: booleanFilter,
  is_admin: columnFilter(v.nullable(v.boolean(invalidFilter)), 4),
}, invalidFilter);

export const filterColumnSchema = v.keyof(columnFiltersSchema, invalidFilter);
export type FilterColumn = v.InferOutput<typeof filterColumnSchema>;
export const filterColumns: readonly FilterColumn[] = filterColumnSchema.options;

const pageRangeError = '分頁參數超出範圍';
export const positiveIntParamSchema = (fallback: number, max: number) =>
  v.pipe(
    v.nullish(v.string(pageRangeError), ''),
    v.check(value => value === '' || /^\d+$/.test(value), pageRangeError),
    v.transform(value => (value ? Number(value) : fallback)),
    boundedInt(1, max, pageRangeError),
  );

function sdpTextField(name: string, required = true) {
  const invalid = '請輸入有效的 ' + name;
  const base = v.pipe(
    v.string(invalid),
    v.maxLength(256, invalid),
    v.check(value => !/[\u0000-\u001f]/.test(value), invalid),
    v.trim(),
  );
  return required ? v.pipe(base, v.nonEmpty(invalid)) : base;
}

export const sdpEditMetaSchema = plainObject(
  {
    match_id: v.pipe(
      v.string('無效的編輯識別資料'),
      v.check(isNonNegativeBigIntString, '無效的編輯識別資料'),
    ),
    version: v.pipe(v.number('無效的編輯識別資料'), v.safeInteger('無效的編輯識別資料')),
    user_version: v.pipe(v.number('無效的編輯識別資料'), v.safeInteger('無效的編輯識別資料')),
  },
  '無效的編輯識別資料',
);

export const sdpEditFieldsSchema = plainObject(
  {
    account: v.pipe(
      sdpTextField('AD Account'),
      v.regex(AD_SHORT_ACCOUNT_PATTERN, '無效的 AD 帳號'),
    ),
    bg: sdpTextField('BG', false),
    bu: sdpTextField('BU', false),
    vm: sdpTextField('VM Hostname'),
    policy_name: sdpTextField('Policy Name'),
    group_name: sdpTextField('Group Name'),
    nb_hostnames: v.pipe(
      v.array(sdpTextField('NB Hostname'), '無效的 NB Hostname 清單'),
      v.maxLength(100, '無效的 NB Hostname 清單'),
    ),
  },
  '無效的編輯識別資料',
);

export const sdpEditBodySchema = plainObject({
  dataset: snapshotIdSchema,
  edit: sdpEditMetaSchema,
  fields: sdpEditFieldsSchema,
}, '無效的編輯識別資料');

const ISO_CALENDAR_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export const isoCalendarDateSchema = v.config(
  v.pipe(
    v.string('請輸入有效的日期（YYYY-MM-DD）'),
    v.trim(),
    v.check(value => {
      const match = ISO_CALENDAR_DATE_PATTERN.exec(value);
      if (!match) return false;
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      const check = new Date(Date.UTC(year, month - 1, day));
      return check.getUTCFullYear() === year &&
        check.getUTCMonth() + 1 === month &&
        check.getUTCDate() === day;
    }, '請輸入有效的日期（YYYY-MM-DD）'),
  ),
  { abortPipeEarly: true },
);

export type ParsedLoaDate =
  | { readonly kind: 'preserve' }
  | { readonly kind: 'clear' }
  | { readonly kind: 'set'; readonly value: string };

/** 解析 YYYY-MM-DD 日曆日期；省略／null 保留原值，空字串清除。 */
export function loaDateInputSchema(label = 'LOA 日期') {
  const invalid = `請輸入有效的 ${label}（YYYY-MM-DD）`;
  return v.union(
    [
      v.pipe(v.union([v.undefined(), v.null()]), v.transform((): ParsedLoaDate => ({ kind: 'preserve' }))),
      v.pipe(
        v.string(invalid),
        v.trim(),
        v.transform((value): ParsedLoaDate => (value === '' ? { kind: 'clear' } : { kind: 'set', value })),
        v.check(
          parsed => parsed.kind !== 'set' || v.safeParse(isoCalendarDateSchema, parsed.value).success,
          invalid,
        ),
      ),
    ],
    invalid,
  );
}

const accountStatusSchema = v.picklist(accountStatuses, '無效的帳號狀態');

export const userStatusInputSchema = plainObject({
  account: sdpTextField('帳號鍵'),
  status: accountStatusSchema,
  expected: v.nullish(accountStatusSchema),
  loaStartDate: loaDateInputSchema('LOA Start Date'),
  loaEndDate: loaDateInputSchema('LOA End Date'),
}, '無效的帳號狀態');

export const userStatusBodySchema = plainObject({
  dataset: snapshotIdSchema,
  account: sdpTextField('帳號鍵'),
  status: accountStatusSchema,
  expected_status: v.nullish(accountStatusSchema),
  loa_start_date: v.nullish(v.string('請輸入有效的 LOA Start Date（YYYY-MM-DD）')),
  loa_end_date: v.nullish(v.string('請輸入有效的 LOA End Date（YYYY-MM-DD）')),
}, '無效的帳號狀態');

export const accessMemberSchema = plainStrictObject({
  username: v.pipe(
    v.string('請輸入有效的 AD 短帳號'),
    v.trim(),
    v.regex(AD_SHORT_ACCOUNT_PATTERN, '請輸入有效的 AD 短帳號'),
  ),
  role: v.picklist(accessRoles, '無效的系統角色'),
}, '無效的權限設定');

export const JOB_CODE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/i;
const limitError = '人數上限須為 1 至 2147483647 的整數';
export const jobLimitSchema = plainStrictObject({
  job: v.pipe(v.string('請填寫職系'), v.trim(), v.maxLength(64, '職系過長'), v.regex(JOB_CODE, '職系限英數字，可用連字號分隔'), v.toUpperCase()),
  user_limit: v.nullable(boundedInt(1, 2147483647, limitError)),
}, '無效的職系上限設定');

export const serverRoleUpdateSchema = plainObject({
  dataset: snapshotIdSchema,
  host_key: v.pipe(
    v.string('無效的 VM 主機識別碼'),
    v.trim(),
    v.regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i, '無效的 VM 主機識別碼'),
    v.toLowerCase(),
  ),
  user_key: sdpTextField('使用者帳號'),
  role: v.nullable(v.picklist(vmRoles, '無效的幹部角色')),
}, '無效的 VM 幹部設定資料');

export type SqlConsoleBody = v.InferOutput<typeof sqlConsoleBodySchema>;
export type ColumnFilters = v.InferOutput<typeof columnFiltersSchema>;
export type SdpEditFields = v.InferOutput<typeof sdpEditFieldsSchema>;
export type ServerRoleUpdateInput = v.InferOutput<typeof serverRoleUpdateSchema>;
