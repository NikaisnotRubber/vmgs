import * as v from 'valibot';

export type SnapshotId = string & { readonly __brand: 'SnapshotId' };
export type SnapshotRevision = string & { readonly __brand: 'SnapshotRevision' };
export type AccountKey = string & { readonly __brand: 'AccountKey' };
export type HostKey = string & { readonly __brand: 'HostKey' };

export const lookupKinds = ['host', 'group', 'member', 'supervisor'] as const;
export type LookupKind = (typeof lookupKinds)[number];
export const policyMatchStatuses = ['matched', 'mixed', 'orphan', 'empty', 'all'] as const;
export type PolicyMatchStatus = (typeof policyMatchStatuses)[number];
export const directoryKinds = ['account', 'email', 'name'] as const;
export type DirectoryKind = (typeof directoryKinds)[number];

const nonEmptyId = v.pipe(
  v.string(),
  v.check(value => value.trim().length > 0 && value.length <= 256 && !value.includes('\0'), '無效的識別值'),
);

const trimmedIdentifier = v.pipe(
  nonEmptyId,
  v.transform(value => value.trim()),
);

export const uuidSchema = v.pipe(
  v.string(),
  v.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, '無效的 snapshot_revision'),
  v.transform(value => value.toLowerCase() as SnapshotRevision),
);

const pageSizeSchema = v.optional(
  v.pipe(
    v.number(),
    v.safeInteger(),
    v.minValue(1),
    v.maxValue(1000),
  ),
  200,
);

const pageSchema = v.optional(
  v.pipe(
    v.number(),
    v.safeInteger(),
    v.minValue(1),
  ),
  1,
);

const nonEmptyIdentifiers = (max = 253) =>
  v.pipe(v.array(trimmedIdentifier), v.minLength(1), v.maxLength(max));

const grantConditionsSchema = v.strictObject({
  groups: v.optional(nonEmptyIdentifiers()),
  members: v.optional(nonEmptyIdentifiers()),
});

const grantLookupItemSchema = v.pipe(
  v.strictObject({
    id: nonEmptyId,
    kind: v.picklist(lookupKinds),
    value: nonEmptyId,
    conditions: v.optional(grantConditionsSchema),
    page: pageSchema,
    page_size: pageSizeSchema,
  }),
  v.check(
    item => item.page <= Math.floor(Number.MAX_SAFE_INTEGER / item.page_size),
    '分頁超出安全範圍',
  ),
);

export const grantLookupsBodySchema = v.pipe(
  v.strictObject({
    snapshot_revision: uuidSchema,
    policy_match_status: v.optional(v.picklist(policyMatchStatuses), 'mixed'),
    lookups: v.pipe(v.array(grantLookupItemSchema), v.minLength(1), v.maxLength(20)),
  }),
  v.check(
    body => new Set(body.lookups.map(item => item.id)).size === body.lookups.length,
    '同一批次的 ID 必須唯一',
  ),
  v.check(
    body => body.lookups.reduce((sum, item) => sum + item.page_size, 0) <= 10_000,
    '批次分頁上限超過 10000',
  ),
);

export const directoryLookupsBodySchema = v.pipe(
  v.strictObject({
    lookups: v.pipe(
      v.array(
        v.strictObject({
          id: nonEmptyId,
          kind: v.picklist(directoryKinds),
          value: trimmedIdentifier,
        }),
      ),
      v.minLength(1),
      v.maxLength(20),
    ),
  }),
  v.check(
    body => new Set(body.lookups.map(item => item.id)).size === body.lookups.length,
    '同一批次的 ID 必須唯一',
  ),
);

export const snapshotUsersBodySchema = v.strictObject({
  snapshot_revision: uuidSchema,
  accounts: nonEmptyIdentifiers(100),
});

export type GrantLookupsBody = v.InferOutput<typeof grantLookupsBodySchema>;
export type DirectoryLookupsBody = v.InferOutput<typeof directoryLookupsBodySchema>;
export type SnapshotUsersBody = v.InferOutput<typeof snapshotUsersBodySchema>;

export function formatValibotPath(path?: readonly { key: unknown }[]): string {
  if (!path?.length) return 'body';
  let result = '';
  for (const segment of path) {
    if (typeof segment.key === 'number') result += `[${segment.key}]`;
    else if (typeof segment.key === 'string') result += result ? `.${segment.key}` : segment.key;
  }
  return result || 'body';
}
