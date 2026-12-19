import { accountKey as sourceAccountKey, hostKey } from '../zentera.ts';

export class ArgumentError extends Error {
  readonly field: string;
  constructor(field: string, message = '無效的參數') {
    super(message);
    this.field = field;
  }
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

export function accountKey(value: string, domain: string, field: string) {
  const parts = value.split('\\');
  const namespace = parts.length === 1 ? domain : parts[0];
  const name = parts.length === 1 ? parts[0] : parts[1];
  try {
    if (parts.length > 2 || !/^(?:[a-z0-9_.-]+|local:[a-z0-9-]+)$/i.test(namespace)) throw new Error();
    return sourceAccountKey(namespace, name);
  } catch {
    throw new ArgumentError(field, '請指定有效的完整帳號或已設定網域的短帳號');
  }
}

export function normalizedHost(value: string, suffix: string, field: string) {
  const host = hostKey(value, suffix);
  if (!host) throw new ArgumentError(field, '無效的主機名稱');
  return host;
}

export function revision(value: unknown) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new ArgumentError('snapshot_revision');
  }
  return value.toLowerCase();
}

export const kinds = ['host', 'group', 'member', 'supervisor'] as const;
export const policyStatuses = ['matched', 'mixed', 'orphan', 'empty', 'all'] as const;
export type Normalization = { domain: string; dnsSuffix: string };

export function grantInput(value: unknown, normalization: Normalization) {
  const body = object(value, ['snapshot_revision', 'policy_match_status', 'lookups'], 'body');
  const status = choice(body.policy_match_status === undefined ? 'mixed' : body.policy_match_status, policyStatuses, 'policy_match_status');
  const ids = new Set<string>();
  const lookups = array(body.lookups, 'lookups', (entry, field) => {
    const lookup = object(entry, ['id', 'kind', 'value', 'conditions', 'page', 'page_size'], field);
    const id = lookupId(lookup.id, field + '.id');
    if (ids.has(id)) throw new ArgumentError(field + '.id', '同一批次的 ID 必須唯一');
    ids.add(id);
    const kind = choice(lookup.kind, kinds, field + '.kind');
    const value = identifier(lookup.value, field + '.value');
    const conditions = lookup.conditions === undefined ? {} : object(lookup.conditions, ['groups', 'members'], field + '.conditions');
    const groups = conditions.groups === undefined ? [] : array(conditions.groups, field + '.conditions.groups', identifier).map(key => key.toLowerCase());
    const members = conditions.members === undefined ? [] : array(conditions.members, field + '.conditions.members', (entry, field) => accountKey(identifier(entry, field), normalization.domain, field));
    const key = kind === 'host' ? normalizedHost(value, normalization.dnsSuffix, field + '.value') :
      kind === 'group' ? value.toLowerCase() : accountKey(value, normalization.domain, field + '.value');
    return { id, kind, value: lookup.value as string, key, groups, members, ...pagination(lookup, field + '.') };
  }, 20);
  if (lookups.reduce((sum, item) => sum + item.page_size, 0) > 10_000) throw new ArgumentError('lookups', '批次分頁上限超過 10000');
  return { snapshot_revision: revision(body.snapshot_revision), policy_match_status: status, lookups };
}
