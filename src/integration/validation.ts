import * as v from 'valibot';
import { accountKey as sourceAccountKey, hostKey } from '../zentera.ts';
import {
  directoryLookupsBodySchema,
  formatValibotPath,
  grantLookupsBodySchema,
  lookupKinds,
  policyMatchStatuses,
  uuidSchema,
} from './schemas.ts';
import type { AccountKey, HostKey, SnapshotRevision } from './schemas.ts';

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
  const result = v.safeParse(schema, input);
  if (result.success) return result.output;
  const issue = result.issues[0];
  const field = formatValibotPath(issue.path);
  throw new ArgumentError(field, issue.message || '無效的參數');
}

export function object(value: unknown, allowed: readonly string[], field: string) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new ArgumentError(field);
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new ArgumentError(field + '.' + key, '未知欄位');
  }
  return record;
}

export function identifier(value: unknown, field: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || value.includes('\0')) throw new ArgumentError(field);
  return value.trim();
}

export function lookupId(value: unknown, field: string) {
  identifier(value, field);
  return value as string;
}

export function choice<T extends string>(value: unknown, choices: readonly T[], field: string): T {
  if (typeof value !== 'string' || !choices.includes(value as T)) throw new ArgumentError(field);
  return value as T;
}

export function bool(value: unknown, fallback: boolean, field: string) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new ArgumentError(field);
  return value;
}

export function array<T>(value: unknown, field: string, item: (value: unknown, field: string) => T, max = 253): T[] {
  if (!Array.isArray(value) || !value.length || value.length > max) throw new ArgumentError(field);
  return value.map((entry, i) => item(entry, field + '[' + i + ']'));
}

function integer(value: unknown, fallback: number, max: number, field: string) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) throw new ArgumentError(field);
  return value;
}

export function pagination(body: Record<string, unknown>, prefix = '') {
  const page_size = integer(body.page_size, 200, 1000, prefix + 'page_size');
  const page = integer(body.page, 1, Math.floor(Number.MAX_SAFE_INTEGER / page_size), prefix + 'page');
  return { page, page_size, offset: (page - 1) * page_size };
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

export function revision(value: unknown): SnapshotRevision {
  const parsed = v.safeParse(uuidSchema, value);
  if (!parsed.success) throw new ArgumentError('snapshot_revision');
  return parsed.output;
}

export const kinds = lookupKinds;
export const policyStatuses = policyMatchStatuses;
export type Normalization = { domain: string; dnsSuffix: string };

export function directoryLookupsInput(value: unknown) {
  return parseSchema(directoryLookupsBodySchema, value).lookups;
}

export function grantInput(value: unknown, normalization: Normalization) {
  const parsed = parseSchema(grantLookupsBodySchema, value);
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
