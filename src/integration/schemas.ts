import * as v from 'valibot';
import { AD_SHORT_ACCOUNT_PATTERN, MAX_BIGINT, plainStrictObject } from '../schemas.ts';

export type SnapshotRevision = string & { readonly __brand: 'SnapshotRevision' };
export type AccountKey = string & { readonly __brand: 'AccountKey' };
export type HostKey = string & { readonly __brand: 'HostKey' };

export const lookupKinds = ['host', 'group', 'member', 'supervisor'] as const;
export type LookupKind = (typeof lookupKinds)[number];
export const policyMatchStatuses = ['matched', 'mixed', 'orphan', 'empty', 'all'] as const;
export type PolicyMatchStatus = (typeof policyMatchStatuses)[number];
export const filterPolicyMatchStatuses = ['matched', 'mixed', 'orphan', 'empty'] as const;
export type FilterPolicyMatchStatus = (typeof filterPolicyMatchStatuses)[number];
export const targetMatchStatuses = ['matched_exact', 'matched_normalized', 'orphan'] as const;
export type TargetMatchStatus = (typeof targetMatchStatuses)[number];
export const directoryKinds = ['account', 'email', 'name'] as const;
export type DirectoryKind = (typeof directoryKinds)[number];
export const accountScopes = ['scan_membership', 'policy_membership'] as const;
export type AccountScope = (typeof accountScopes)[number];
export const serviceAccountScopes = ['snapshot:read', 'directory:read', 'people:read', 'sdp:read'] as const;
export type ServiceAccountScope = (typeof serviceAccountScopes)[number];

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

const paginationCheck = <T extends { page: number; page_size: number }>(item: T) =>
  item.page <= Math.floor(Number.MAX_SAFE_INTEGER / item.page_size);

const boundedArray = <TSchema extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>>(
  item: TSchema,
  max = 253,
) => v.pipe(v.array(item), v.minLength(1), v.maxLength(max));

const nonEmptyIdentifiers = (max = 253) => boundedArray(trimmedIdentifier, max);

const rawFilterValueSchema = v.union([
  v.null(),
  v.literal(''),
  v.pipe(
    v.string(),
    v.check(value => value.length <= 256 && !value.includes('\0') && value.trim().length > 0, '無效的篩選值'),
  ),
]);

const rawFilterArraySchema = boundedArray(rawFilterValueSchema);
const policyMatchStatusFilterSchema = boundedArray(v.pipe(trimmedIdentifier, v.picklist(filterPolicyMatchStatuses)));
const targetMatchStatusFilterSchema = boundedArray(v.pipe(trimmedIdentifier, v.picklist(targetMatchStatuses)));
const requestIdFilterSchema = boundedArray(v.pipe(trimmedIdentifier, v.regex(/^\d+$/, '無效的工單編號')));

const grantConditionsSchema = plainStrictObject({
  groups: v.optional(nonEmptyIdentifiers()),
  members: v.optional(nonEmptyIdentifiers()),
});

const grantLookupItemSchema = v.config(
  v.pipe(
    plainStrictObject({
      id: nonEmptyId,
      kind: v.picklist(lookupKinds),
      value: nonEmptyId,
      conditions: v.optional(grantConditionsSchema),
      page: pageSchema,
      page_size: pageSizeSchema,
    }),
    v.check(paginationCheck, '分頁超出安全範圍'),
  ),
  { abortPipeEarly: true },
);

export const grantLookupsBodySchema = v.config(
  v.pipe(
    plainStrictObject({
      snapshot_revision: uuidSchema,
      policy_match_status: v.optional(v.picklist(policyMatchStatuses), 'mixed'),
      lookups: boundedArray(grantLookupItemSchema, 20),
    }),
    v.check(
      body => new Set(body.lookups.map(item => item.id)).size === body.lookups.length,
      '同一批次的 ID 必須唯一',
    ),
    v.check(
      body => body.lookups.reduce((sum, item) => sum + item.page_size, 0) <= 10_000,
      '批次分頁上限超過 10000',
    ),
  ),
  { abortPipeEarly: true },
);

export const directoryLookupsBodySchema = v.config(
  v.pipe(
    plainStrictObject({
      lookups: boundedArray(
        plainStrictObject({
          id: nonEmptyId,
          kind: v.picklist(directoryKinds),
          value: trimmedIdentifier,
        }),
        20,
      ),
    }),
    v.check(
      body => new Set(body.lookups.map(item => item.id)).size === body.lookups.length,
      '同一批次的 ID 必須唯一',
    ),
  ),
  { abortPipeEarly: true },
);

export const snapshotUsersBodySchema = v.config(
  plainStrictObject({
    snapshot_revision: uuidSchema,
    accounts: nonEmptyIdentifiers(100),
  }),
  { abortPipeEarly: true },
);

export const relationsFiltersSchema = plainStrictObject({
  accounts: v.optional(nonEmptyIdentifiers()),
  hosts: v.optional(nonEmptyIdentifiers()),
  groups: v.optional(nonEmptyIdentifiers()),
  policy_names: v.optional(nonEmptyIdentifiers()),
  object_classes: v.optional(rawFilterArraySchema),
  principal_sources: v.optional(rawFilterArraySchema),
  access_policy_types: v.optional(rawFilterArraySchema),
  policy_statuses: v.optional(rawFilterArraySchema),
  policy_match_statuses: v.optional(policyMatchStatusFilterSchema),
  target_match_statuses: v.optional(targetMatchStatusFilterSchema),
});

export const relationsBodySchema = v.config(
  v.pipe(
    plainStrictObject({
      snapshot_revision: uuidSchema,
      filters: v.optional(relationsFiltersSchema, {}),
      page: pageSchema,
      page_size: pageSizeSchema,
      include_raw: v.optional(v.boolean(), false),
      include_admin_roles: v.optional(v.boolean(), true),
      account_scope: v.optional(v.picklist(accountScopes), 'scan_membership'),
    }),
    v.check(paginationCheck, '分頁超出安全範圍'),
    v.forward(
      v.check(
        body => body.account_scope !== 'policy_membership' || Boolean(body.filters.accounts?.length),
        'policy_membership 必須指定 filters.accounts',
      ),
      ['filters', 'accounts'],
    ),
  ),
  { abortPipeEarly: true },
);

export const membershipsFiltersSchema = plainStrictObject({
  accounts: v.optional(nonEmptyIdentifiers()),
  hosts: v.optional(nonEmptyIdentifiers()),
  groups: v.optional(nonEmptyIdentifiers()),
  object_classes: v.optional(rawFilterArraySchema),
  principal_sources: v.optional(rawFilterArraySchema),
  has_policy: v.optional(v.boolean()),
});

export const membershipsBodySchema = v.config(
  v.pipe(
    plainStrictObject({
      snapshot_revision: uuidSchema,
      filters: v.optional(membershipsFiltersSchema, {}),
      page: pageSchema,
      page_size: pageSizeSchema,
      include_raw: v.optional(v.boolean(), false),
    }),
    v.check(paginationCheck, '分頁超出安全範圍'),
  ),
  { abortPipeEarly: true },
);

export const policyTargetsFiltersSchema = plainStrictObject({
  policy_names: v.optional(nonEmptyIdentifiers()),
  hosts: v.optional(nonEmptyIdentifiers()),
  access_policy_types: v.optional(rawFilterArraySchema),
  policy_statuses: v.optional(rawFilterArraySchema),
  policy_match_statuses: v.optional(policyMatchStatusFilterSchema),
  target_match_statuses: v.optional(targetMatchStatusFilterSchema),
});

export const policyTargetsBodySchema = v.config(
  v.pipe(
    plainStrictObject({
      snapshot_revision: uuidSchema,
      filters: v.optional(policyTargetsFiltersSchema, {}),
      page: pageSchema,
      page_size: pageSizeSchema,
      include_raw: v.optional(v.boolean(), false),
      include_admin_roles: v.optional(v.boolean(), true),
    }),
    v.check(paginationCheck, '分頁超出安全範圍'),
  ),
  { abortPipeEarly: true },
);

export const sdpRequestsFiltersSchema = v.config(
  v.pipe(
    plainStrictObject({
      request_ids: v.optional(requestIdFilterSchema),
      accounts: v.optional(nonEmptyIdentifiers()),
      hosts: v.optional(nonEmptyIdentifiers()),
      groups: v.optional(nonEmptyIdentifiers()),
      policy_names: v.optional(nonEmptyIdentifiers()),
      bgs: v.optional(nonEmptyIdentifiers()),
    }),
    v.check(filters => Object.keys(filters).length > 0, '至少須指定一項篩選條件'),
  ),
  { abortPipeEarly: true },
);

export const sdpRequestsBodySchema = v.config(
  plainStrictObject({
    snapshot_revision: uuidSchema,
    filters: sdpRequestsFiltersSchema,
  }),
  { abortPipeEarly: true },
);

const datasetNameSchema = v.pipe(
  v.string(),
  v.check(name => /^snapshot-[1-9]\d{0,18}$/.test(name) && BigInt(name.slice(9)) <= MAX_BIGINT),
);

const serviceAccountItemSchema = plainStrictObject({
  id: v.pipe(trimmedIdentifier, v.regex(AD_SHORT_ACCOUNT_PATTERN)),
  token_sha256: v.pipe(trimmedIdentifier, v.regex(/^[a-f0-9]{64}$/i)),
  scopes: boundedArray(v.picklist(serviceAccountScopes), 4),
  datasets: v.array(datasetNameSchema),
  expires_at: v.pipe(
    trimmedIdentifier,
    v.transform(value => Date.parse(value)),
    v.check(ms => Number.isFinite(ms)),
  ),
  revoked: v.optional(v.boolean(), false),
});

export const serviceAccountsConfigSchema = v.pipe(
  boundedArray(serviceAccountItemSchema, 100),
  v.check(accounts => new Set(accounts.map(item => item.id)).size === accounts.length),
  v.check(accounts => new Set(accounts.map(item => item.token_sha256.toLowerCase())).size === accounts.length),
);

export type GrantLookupsBody = v.InferOutput<typeof grantLookupsBodySchema>;
export type DirectoryLookupsBody = v.InferOutput<typeof directoryLookupsBodySchema>;
export type SnapshotUsersBody = v.InferOutput<typeof snapshotUsersBodySchema>;
export type RelationsBody = v.InferOutput<typeof relationsBodySchema>;
export type MembershipsBody = v.InferOutput<typeof membershipsBodySchema>;
export type PolicyTargetsBody = v.InferOutput<typeof policyTargetsBodySchema>;
export type SdpRequestsBody = v.InferOutput<typeof sdpRequestsBodySchema>;

export function formatValibotPath(path?: ReadonlyArray<PropertyKey | { readonly key: unknown }>): string {
  if (!path?.length) return 'body';
  let result = '';
  for (const segment of path) {
    const key = typeof segment === 'object' && segment !== null ? segment.key : segment;
    if (typeof key === 'number') result += `[${key}]`;
    else if (typeof key === 'string') result += result ? `.${key}` : key;
  }
  return result || 'body';
}
