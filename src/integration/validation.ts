import { MAX_BIGINT } from '../schemas.ts';
import { accountKey as sourceAccountKey, hostKey } from '../zentera.ts';
import type { AccountKey, GrantLookupsBody, HostKey } from './schemas.ts';

export class ArgumentError extends Error {
  readonly field: string;
  constructor(field: string, message = '無效的參數') {
    super(message);
    this.field = field;
  }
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

const DATASET_NAME_RE = /^snapshot-([1-9]\d{0,18})$/;

/** 解析 `snapshot-<id>` 名稱並回傳快照 ID；格式無效或超過 BIGINT 上限時回傳 null。 */
export function parseDatasetName(name: string): string | null {
  const match = DATASET_NAME_RE.exec(name);
  if (!match) return null;
  return BigInt(match[1]) <= MAX_BIGINT ? match[1] : null;
}

export type Normalization = { domain: string; dnsSuffix: string };

export function normalizeGrantLookups(parsed: GrantLookupsBody, normalization: Normalization) {
  return parsed.lookups.map((lookup, index) => {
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
    };
  });
}
