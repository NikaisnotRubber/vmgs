import * as v from 'valibot';
import { rpcPasswordMaxBytes } from './rpc.ts';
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

export class InvalidRequest extends Error {}

export function rejectArray<TSchema extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>>(schema: TSchema): TSchema {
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

export function parseOrThrow<TSchema extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>>(
  schema: TSchema,
  input: unknown,
  fallbackMessage: string,
): v.InferOutput<TSchema> {
  const result = v.safeParse(schema, input, { abortPipeEarly: true });
  if (result.success) return result.output;
  throw new InvalidRequest(result.issues[0]?.message || fallbackMessage);
}

export const dataSources = ['snapshot', 'all', 'sdp'] as const;
export type DataSource = (typeof dataSources)[number];

export const matchModes = ['like', 'exact', 'multi'] as const;
export type MatchMode = (typeof matchModes)[number];

export const accountStatuses = ['Active', 'Inactive', 'Pending'] as const;
export type AccountStatus = (typeof accountStatuses)[number];

export const filterColumns = [
  'member_name',
  'ps_computer_name',
  'group_name',
  'policy_name',
  'policy_match_status',
  'target_match_status',
  'record_source',
  'target_count',
  'is_leader',
  'is_deputy',
  'is_admin',
] as const;
export type FilterColumn = (typeof filterColumns)[number];

const safeString = (maxLength: number, message: string) =>
  v.pipe(
    v.string(message),
    v.check(value => value.length <= maxLength && !value.includes('\0'), message),
  );

export const snapshotIdSchema = v.pipe(
  v.string('無效的快照 ID'),
  v.check(isNonNegativeBigIntString, '無效的快照 ID'),
);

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
    v.transform(value => value.trim().replace(/;$/, '')),
  ),
  limit: v.optional(
    v.pipe(
      v.number('最大列數須為 1 至 5000'),
      v.safeInteger('最大列數須為 1 至 5000'),
      v.minValue(1, '最大列數須為 1 至 5000'),
      v.maxValue(5000, '最大列數須為 1 至 5000'),
    ),
    500,
  ),
}, '請輸入一段 SELECT 或 WITH 查詢');

export const directoryAccountsSchema = v.pipe(
  v.array(safeString(256, '無效的人員查詢帳號'), '無效的人員查詢帳號'),
  v.maxLength(100, '無效的人員查詢帳號'),
);

export const lookupKeySchema = v.pipe(
  v.string('請輸入有效的主機名稱或使用者帳號'),
  v.transform(value => value.trim()),
  v.check(
    value => value.length > 0 && value.length <= 256 && !value.includes('\0'),
    '請輸入有效的主機名稱或使用者帳號',
  ),
);

export const dataSourceSchema = v.picklist(dataSources, '無效的資料來源');

export const matchModeSchema = v.picklist(matchModes, '無效的比對模式');

export const bgOptionSchema = v.picklist(BG_OPTIONS, '無效的 BG 選項');

export const memberNamesParamsSchema = v.object({
  vm: v.pipe(
    v.string('無效的成員清單識別資料'),
    v.nonEmpty('無效的成員清單識別資料'),
    v.check(value => value.length <= 256 && !value.includes('\0'), '無效的成員清單識別資料'),
  ),
  sid: v.pipe(
    v.string('無效的成員清單識別資料'),
    v.nonEmpty('無效的成員清單識別資料'),
    v.check(value => value.length <= 256 && !value.includes('\0'), '無效的成員清單識別資料'),
  ),
});

const stringFilterValuesSchema = v.pipe(
  v.array(
    v.nullable(
      v.pipe(
        v.string('無效的欄位篩選'),
        v.check(value => !value.includes('\0'), '無效的欄位篩選'),
      ),
    ),
    '無效的欄位篩選',
  ),
  v.maxLength(10_000, '無效的欄位篩選'),
);

const targetCountFilterValuesSchema = v.pipe(
  v.array(
    v.nullable(
      v.pipe(
        v.number('無效的欄位篩選'),
        v.safeInteger('無效的欄位篩選'),
        v.minValue(0, '無效的欄位篩選'),
        v.maxValue(2147483647, '無效的欄位篩選'),
      ),
    ),
    '無效的欄位篩選',
  ),
  v.maxLength(10_000, '無效的欄位篩選'),
);

const columnFilterEntry = <T extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>>(valuesSchema: T) =>
  v.union(
    [
      plainStrictObject({ include: valuesSchema }, '無效的欄位篩選'),
      plainStrictObject({ exclude: valuesSchema }, '無效的欄位篩選'),
    ],
    '無效的欄位篩選',
  );

const booleanFilterValuesSchema = v.pipe(
  v.array(v.boolean('無效的欄位篩選'), '無效的欄位篩選'),
  v.maxLength(4, '無效的欄位篩選'),
);

export const columnFiltersSchema = plainStrictObject(
  {
    member_name: v.optional(columnFilterEntry(stringFilterValuesSchema)),
    ps_computer_name: v.optional(columnFilterEntry(stringFilterValuesSchema)),
    group_name: v.optional(columnFilterEntry(stringFilterValuesSchema)),
    policy_name: v.optional(columnFilterEntry(stringFilterValuesSchema)),
    policy_match_status: v.optional(columnFilterEntry(stringFilterValuesSchema)),
    target_match_status: v.optional(columnFilterEntry(stringFilterValuesSchema)),
    record_source: v.optional(columnFilterEntry(stringFilterValuesSchema)),
    target_count: v.optional(columnFilterEntry(targetCountFilterValuesSchema)),
    is_leader: v.optional(columnFilterEntry(booleanFilterValuesSchema)),
    is_deputy: v.optional(columnFilterEntry(booleanFilterValuesSchema)),
    is_admin: v.optional(columnFilterEntry(booleanFilterValuesSchema)),
  },
  '無效的欄位篩選',
);

export const positiveIntParamSchema = (fallback: number, max: number) =>
  v.pipe(
    v.nullish(v.string(), ''),
    v.transform(value => (value ? Number(value) : fallback)),
    v.number('分頁參數超出範圍'),
    v.safeInteger('分頁參數超出範圍'),
    v.minValue(1, '分頁參數超出範圍'),
    v.maxValue(max, '分頁參數超出範圍'),
  );

export const sdpTextField = (name: string, required = true) =>
  v.pipe(
    v.string('請輸入有效的 ' + name),
    v.check(
      value => value.length <= 256 && !/[\u0000-\u001f]/.test(value) && (!required || value.trim().length > 0),
      '請輸入有效的 ' + name,
    ),
    v.transform(value => value.trim()),
  );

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

const ISO_CALENDAR_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export const isoCalendarDateSchema = v.config(
  v.pipe(
    v.string('請輸入有效的日期（YYYY-MM-DD）'),
    v.trim(),
    v.regex(ISO_CALENDAR_DATE_PATTERN, '請輸入有效的日期（YYYY-MM-DD）'),
    v.check(value => {
      const match = value.match(ISO_CALENDAR_DATE_PATTERN);
      if (!match) return false;
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      if (month < 1 || month > 12 || day < 1 || day > 31) return false;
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

export const userStatusInputSchema = v.object({
  account: sdpTextField('帳號鍵'),
  status: v.picklist(accountStatuses, '無效的帳號狀態'),
  expected: v.nullish(v.picklist(accountStatuses, '無效的帳號狀態')),
  loaStartDate: loaDateInputSchema('LOA Start Date'),
  loaEndDate: loaDateInputSchema('LOA End Date'),
});

export const vmRoles = ['leader', 'deputy'] as const;
export type VmRole = (typeof vmRoles)[number];

export const vmRoleSchema = v.picklist(vmRoles, '無效的幹部角色');

export const serverRoleUpdateSchema = plainObject({
  dataset: snapshotIdSchema,
  host_key: v.pipe(
    v.string('無效的 VM 主機識別碼'),
    v.trim(),
    v.check(
      value => value.length > 0 && value.length <= 63 && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(value),
      '無效的 VM 主機識別碼',
    ),
    v.transform(value => value.toLowerCase()),
  ),
  user_key: sdpTextField('使用者帳號'),
  role: v.nullable(vmRoleSchema),
}, '無效的 VM 幹部設定資料');

export type SqlConsoleBody = v.InferOutput<typeof sqlConsoleBodySchema>;
export type ColumnFilters = v.InferOutput<typeof columnFiltersSchema>;
export type SdpEditMeta = v.InferOutput<typeof sdpEditMetaSchema>;
export type SdpEditFields = v.InferOutput<typeof sdpEditFieldsSchema>;
export type UserStatusInput = v.InferOutput<typeof userStatusInputSchema>;
export type ServerRoleUpdateInput = v.InferOutput<typeof serverRoleUpdateSchema>;
