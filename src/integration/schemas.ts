import * as v from 'valibot';
import { AD_SHORT_ACCOUNT_PATTERN, MAX_BIGINT, plainStrictObject } from '../schemas.ts';

export type AccountKey = string & { readonly __brand: 'AccountKey' };
export type HostKey = string & { readonly __brand: 'HostKey' };

const lookupKinds = ['host', 'group', 'member', 'supervisor'] as const;
const policyMatchStatuses = ['matched', 'mixed', 'orphan', 'empty'] as const;
const targetMatchStatuses = ['matched_exact', 'matched_normalized', 'orphan'] as const;
const directoryKinds = ['account', 'email', 'name'] as const;
const accountScopes = ['scan_membership', 'policy_membership'] as const;
const serviceAccountScopes = ['snapshot:read', 'directory:read', 'people:read', 'sdp:read'] as const;
export type ServiceAccountScope = (typeof serviceAccountScopes)[number];

const nonEmptyId = v.pipe(
  v.string(),
  v.check(value => value.trim().length > 0 && value.length <= 256 && !value.includes('\0'), '無效的識別值'),
);

const trimmedIdentifier = v.pipe(nonEmptyId, v.trim());

const uuidSchema = v.pipe(
  v.string(),
  v.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, '無效的 snapshot_revision'),
  v.toLowerCase(),
  v.brand('SnapshotRevision'),
);
export type SnapshotRevision = v.InferOutput<typeof uuidSchema>;

const positiveInteger = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const pagination = v.object({
  page: v.optional(positiveInteger, 1),
  page_size: v.optional(v.pipe(positiveInteger, v.maxValue(1000)), 200),
});
export type Pagination = v.InferOutput<typeof pagination>;

const paginationCheck = <T extends Pagination>({ page, page_size }: T) =>
  page <= Math.floor(Number.MAX_SAFE_INTEGER / page_size);

const boundedArray = <TSchema extends v.GenericSchema>(
  item: TSchema,
  max = 253,
) => v.pipe(v.array(item), v.minLength(1), v.maxLength(max));

const identifierFilter = v.optional(boundedArray(trimmedIdentifier));

const rawFilterValueSchema = v.union([
  v.null(),
  v.literal(''),
  v.pipe(
    v.string(),
    v.check(value => value.length <= 256 && !value.includes('\0') && value.trim().length > 0, '無效的篩選值'),
  ),
]);

const rawFilterArraySchema = boundedArray(rawFilterValueSchema);
const policyMatchStatusFilterSchema = boundedArray(v.pipe(trimmedIdentifier, v.picklist(policyMatchStatuses)));
const targetMatchStatusFilterSchema = boundedArray(v.pipe(trimmedIdentifier, v.picklist(targetMatchStatuses)));
const requestIdFilterSchema = boundedArray(v.pipe(trimmedIdentifier, v.regex(/^\d+$/, '無效的工單編號')));

const grantConditionsSchema = plainStrictObject({
  groups: identifierFilter,
  members: identifierFilter,
});

const grantLookupItemSchema = v.config(
  v.pipe(
    plainStrictObject({
      id: nonEmptyId,
      kind: v.picklist(lookupKinds),
      value: nonEmptyId,
      conditions: v.optional(grantConditionsSchema),
      ...pagination.entries,
    }),
    v.check(paginationCheck, '分頁超出安全範圍'),
  ),
  { abortPipeEarly: true },
);

export const grantLookupsBodySchema = v.config(
  v.pipe(
    plainStrictObject({
      snapshot_revision: uuidSchema,
      policy_match_status: v.optional(v.picklist([...policyMatchStatuses, 'all']), 'mixed'),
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
    accounts: boundedArray(trimmedIdentifier, 100),
  }),
  { abortPipeEarly: true },
);

const membershipIdentifiers = {
  accounts: identifierFilter,
  hosts: identifierFilter,
  groups: identifierFilter,
};

const principalFilters = {
  object_classes: v.optional(rawFilterArraySchema),
  principal_sources: v.optional(rawFilterArraySchema),
};

const policyFilters = {
  access_policy_types: v.optional(rawFilterArraySchema),
  policy_statuses: v.optional(rawFilterArraySchema),
  policy_match_statuses: v.optional(policyMatchStatusFilterSchema),
  target_match_statuses: v.optional(targetMatchStatusFilterSchema),
};

const searchOptions = {
  ...pagination.entries,
  include_raw: v.optional(v.boolean(), false),
};

const policySearchOptions = {
  ...searchOptions,
  include_admin_roles: v.optional(v.boolean(), true),
};

const relationsFiltersSchema = plainStrictObject({
  ...membershipIdentifiers,
  policy_names: identifierFilter,
  ...principalFilters,
  ...policyFilters,
});

export const relationsBodySchema = v.config(
  v.pipe(
    plainStrictObject({
      snapshot_revision: uuidSchema,
      filters: v.optional(relationsFiltersSchema, {}),
      ...policySearchOptions,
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

const membershipsFiltersSchema = plainStrictObject({
  ...membershipIdentifiers,
  ...principalFilters,
  has_policy: v.optional(v.boolean()),
});

export const membershipsBodySchema = v.config(
  v.pipe(
    plainStrictObject({
      snapshot_revision: uuidSchema,
      filters: v.optional(membershipsFiltersSchema, {}),
      ...searchOptions,
    }),
    v.check(paginationCheck, '分頁超出安全範圍'),
  ),
  { abortPipeEarly: true },
);

const policyTargetsFiltersSchema = plainStrictObject({
  policy_names: identifierFilter,
  hosts: identifierFilter,
  ...policyFilters,
});

export const policyTargetsBodySchema = v.config(
  v.pipe(
    plainStrictObject({
      snapshot_revision: uuidSchema,
      filters: v.optional(policyTargetsFiltersSchema, {}),
      ...policySearchOptions,
    }),
    v.check(paginationCheck, '分頁超出安全範圍'),
  ),
  { abortPipeEarly: true },
);

const sdpRequestsFiltersSchema = v.config(
  v.pipe(
    plainStrictObject({
      request_ids: v.optional(requestIdFilterSchema),
      ...membershipIdentifiers,
      policy_names: identifierFilter,
      bgs: identifierFilter,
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
