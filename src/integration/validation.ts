import * as v from 'valibot';
import { accountKey as sourceAccountKey, hostKey } from '../zentera.ts';
import { formatValibotPath, grantLookupsBodySchema } from './schemas.ts';
import type { AccountKey, GrantLookupsBody, HostKey } from './schemas.ts';

export class ArgumentError extends Error {
  readonly field: string;
  constructor(field: string, message = '無效的參數') {
    super(message);
    this.field = field;
  }
}

export function parseSchema<TSchema extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>>(
  schema: TSchema,
  input: unknown,
): v.InferOutput<TSchema> {
  const result = v.safeParse(schema, input, { abortPipeEarly: true });
  if (result.success) return result.output;
  const issue = result.issues[0];
  throw new ArgumentError(formatValibotPath(issue.path), issue.message || '無效的參數');
}

export function accountKey(value: string, domain: string, field: string): AccountKey {
  const parts = value.split('\\');
  const namespace = parts.length === 1 ? domain : parts[0];
  const name = parts.length === 1 ? parts[0] : parts[1];
  try {
    if (parts.length > 2 || !/^(?:[a-z0-9_.-]+|local:[a-z0-9-]+)$/i.test(namespace)) throw new Error();
    return sourceAccountKey(namespace, name) as AccountKey;
  } catch {
    throw new ArgumentError(field, '請指定有效的完整帳號或已設定網域的短帳號');
  }
}

export function normalizedHost(value: string, suffix: string, field: string): HostKey {
  const host = hostKey(value, suffix);
  if (!host) throw new ArgumentError(field, '無效的主機名稱');
  return host as HostKey;
}

export type Normalization = { domain: string; dnsSuffix: string };

export function normalizeGrantLookups(parsed: GrantLookupsBody, normalization: Normalization) {
  const lookups = parsed.lookups.map((lookup, index) => {
    const field = `lookups[${index}]`;
    const trimmed = lookup.value.trim();
    const groups = (lookup.conditions?.groups ?? []).map(group => group.toLowerCase());
    const members = (lookup.conditions?.members ?? []).map((member, mIndex) =>
      accountKey(member, normalization.domain, `${field}.conditions.members[${mIndex}]`));
    let key: string;
    switch (lookup.kind) {
      case 'host':
        key = normalizedHost(trimmed, normalization.dnsSuffix, `${field}.value`);
        break;
      case 'group':
        key = trimmed.toLowerCase();
        break;
      case 'member':
      case 'supervisor':
        key = accountKey(trimmed, normalization.domain, `${field}.value`);
        break;
      default: {
        const _exhaustive: never = lookup.kind;
        throw new ArgumentError(`${field}.kind`, String(_exhaustive));
      }
    }
    return {
      id: lookup.id,
      kind: lookup.kind,
      value: lookup.value,
      key,
      groups,
      members,
      page: lookup.page,
      page_size: lookup.page_size,
      offset: (lookup.page - 1) * lookup.page_size,
    };
  });
  return { snapshot_revision: parsed.snapshot_revision, policy_match_status: parsed.policy_match_status, lookups };
}

export function grantInput(value: unknown, normalization: Normalization) {
  return normalizeGrantLookups(parseSchema(grantLookupsBodySchema, value), normalization);
}
