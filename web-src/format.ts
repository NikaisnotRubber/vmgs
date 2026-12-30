import type {
  AccessRole,
  CollectionProgress,
  SnapshotDiagnostics,
  SyncChangeSummary,
  SyncChangeType,
  SyncEntityType,
} from './types.ts';

export const accessLabels: Record<AccessRole, string> = {
  system_admin: 'System admin',
  administrator: 'administrator',
  users: 'users',
};

const grantLabels: Record<string, string> = {
  policy_name: 'Zentera Role',
  ps_computer_name: 'VM Hostname',
  group_name: 'Group Name',
  member_name: 'User(s)',
  user_key: '帳號範圍',
  object_class: '直接成員類型',
  from_role: 'zCenter 角色',
  policy_status: 'Policy 狀態',
  target_server_raw: 'Policy 目標',
  target_match_status: '目標比對',
  policy_match_status: 'Policy 全部目標比對',
  is_leader: '班長',
  is_deputy: '副班長',
  is_admin: 'Administrator',
};

export const labels: Record<string, string> = {
  ...grantLabels,
  hostname: 'VM 主機',
  principal_name: 'RDP 直接成員',
  principal_kind: '直接成員類型',
  sid: 'SID',
  member_count: '成員數',
  role_name: 'zCenter 角色',
  target_count: '目標數',
  policy_count: 'Policy 數',
  server_count: '主機數',
  servers: '主機',
  username: '使用者',
  sdp_request_ids: 'SDP 工單號',
  sdp_updated_at: 'SDP 人員更新時間',
  nb_hostnames: 'NB Hostname',
  status: 'Status',
  loa_start_date: 'LOA Start Date',
  loa_end_date: 'LOA End Date',
  target_server_key: 'server_key',
  request_id: 'SDP 工單號',
  record_source: '資料來源',
  imported_at: '匯入時間',
  account: 'AD Account',
  bg: 'BG',
  bu: 'BU',
  principal_source: 'PrincipalSource',
  access_policy_type: 'Access Role Type',
  policy_id: 'Role ID',
  rdp_id: 'SID',
  group_count: '群組數',
  member_names: 'RPC 展開成員名單',
};

export const displayValues: Record<string, string> = {
  GROUP: '群組',
  USER: '使用者',
  matched: '全部吻合',
  mixed: '部分吻合',
  orphan: '快照中無對應 VM',
  empty: '無目標',
  matched_exact: '原名吻合',
  matched_normalized: '端點 ID 或正規化吻合',
  SUCCESS: '成功',
  FAILED: '失敗',
  PARTIAL: '部分完成',
  SCANNED: '查詢完成',
  RUNNING: '採集中',
};

export const summaryLabels: Record<string, string> = {
  policies: 'Policy',
  servers: 'VM 清單',
  rdp_principals: 'RDP 直接成員',
  authorized_users: '已授權使用者（去重）',
  members: 'Windows RDP 使用者（去重）',
  ad_members: 'AD Windows 使用者',
  local_members: '本機 Windows 帳號（逐機）',
  user_policies: '使用者與 Policy 關聯',
  access_grants: '吻合的授權列',
  orphan_targets: '未對應的 Policy 目標',
  sdp_pairs: 'SDP 申請配對（未開通）',
  sdp_requests: 'SDP 工單',
  sdp_accounts: 'SDP 帳號',
  sdp_vms: 'SDP VM',
  sdp_confirmed_at: '最近確認時間',
  policy_targets: 'Role 目標',
  group_links: '群組成員關聯',
  grant_rows: '聚合關聯列',
  policy_distribution: 'Role 主機掃描覆蓋',
  target_distribution: '本列主機掃描比對',
  object_distribution: 'ObjectClass',
  principal_distribution: 'PrincipalSource',
};

export const phaseLabels: Record<CollectionProgress['phase'], string> = {
  PREPARE: '準備採集',
  INVENTORY: '取得 zCenter VM 清單',
  DOMAIN: '查詢 Windows 網域',
  SCAN: '掃描 Windows RDP 權限',
  SAVE_RDP: '寫入 RDP 直接成員',
  GROUPS: '展開 RDP 群組',
  POLICIES: '取得 zCenter Policy 與 ACL',
  PUBLISH: '儲存並發布快照',
};

export const grantKeys = Object.keys(grantLabels);
export const booleanFlagKeys = new Set(['is_leader', 'is_deputy', 'is_admin']);
const accountKeys = ['member_name', 'sdp_request_ids', 'sdp_updated_at', 'nb_hostnames', 'status', 'loa_start_date', 'loa_end_date'] as const;
export const accountKeySet: ReadonlySet<string> = new Set(accountKeys);
export const fixedKeys = ['member_name', 'ps_computer_name', 'group_name', 'policy_name', 'is_leader', 'is_deputy', 'is_admin', ...accountKeys.slice(1)] as const;
const fixedKeySet: ReadonlySet<string> = new Set(fixedKeys);
export const optionalKeys = [
  ...grantKeys.filter(key => !fixedKeySet.has(key)),
  'target_server_key', 'member_names', 'principal_source', 'target_count',
  'access_policy_type', 'member_count', 'policy_id', 'rdp_id', 'imported_at',
] as const;
export const filterableKeys = new Set([
  'member_name', 'ps_computer_name', 'group_name', 'policy_name',
  'policy_match_status', 'target_match_status', 'target_count',
  'is_leader', 'is_deputy', 'is_admin',
]);
export const monoKeys = new Set([
  'ps_computer_name', 'group_name', 'policy_name', 'user_key',
  'target_server_key', 'rdp_id', 'policy_id', 'request_id',
]);

const datetime = new Intl.DateTimeFormat('zh-TW', {
  dateStyle: 'short',
  timeStyle: 'short',
  timeZone: 'Asia/Taipei',
  hourCycle: 'h23',
});

const exportDatetime = new Intl.DateTimeFormat('sv-SE', {
  dateStyle: 'short',
  timeStyle: 'medium',
  timeZone: 'Asia/Taipei',
});

export function fmt(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number' && !(value instanceof Date)) return '';
  return value ? datetime.format(new Date(value)) : '';
}

export function formatCount(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return value.toLocaleString('zh-TW');
  return value == null ? '-' : String(value);
}

export function formatExportTimestamp(date = new Date()): string {
  return exportDatetime.format(date).replace(/\D/g, '');
}

export function cellValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

export function readField(record: object, key: string): unknown {
  return Object.hasOwn(record, key) ? (record as Record<string, unknown>)[key] : undefined;
}

export function entriesOf<K extends string, V>(record: Record<K, V>): [K, V][] {
  return Object.entries(record) as [K, V][];
}

export function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function formatDiagnostics(info: SnapshotDiagnostics | undefined): string {
  if (!info) return '';
  if (info.error) return info.error;
  const online = info.scannedScope === 'ONLINE';
  const counts: [string, number | undefined][] = [
    [online ? '在線 VM' : '清單中的 VM', info.candidateVms],
    ...(online ? [['離線', info.offlineVms] as [string, number | undefined]] : []),
    ['查詢失敗', info.failedVms],
    ['成員部分完成', info.incompleteVms],
    ['略過無效主機', info.rejectedVms],
  ];
  return counts.map(([title, count]) => `${title} ${count ?? 0}`).join(' · ');
}

export const syncEntityLabels: Record<SyncEntityType, string> = {
  grant: '有效授權',
  vm: 'VM 主機',
  policy: 'Zentera Role',
  policy_target: 'Policy 目標',
  rdp_principal: 'RDP 直接成員',
  user: '使用者帳號',
};

export const syncChangeLabels: Record<SyncChangeType, string> = {
  added: '新增',
  updated: '更新',
  removed: '移除',
};

const SUMMARY_ENTITY_LABELS = [
  ['grants', '授權'],
  ['vms', 'VM'],
  ['policies', 'Role'],
] as const;

export function formatChangeSummary(summary: SyncChangeSummary | undefined): string {
  if (!summary) return '-';
  if (summary.migrated) return '歷史紀錄';
  if (summary.initial_sync) {
    const grants = summary.grants?.added ?? 0;
    return grants ? `初次建立快照（有效授權 ${formatCount(grants)} 筆）` : '初次建立快照';
  }
  if (!summary.total_changes) return '無變更';
  const parts: string[] = [];
  for (const [key, label] of SUMMARY_ENTITY_LABELS) {
    const c = summary[key];
    if (c && (c.added || c.updated || c.removed)) {
      parts.push(`${label} +${c.added} / ~${c.updated} / -${c.removed}`);
    }
  }
  parts.push(`總異動 ${formatCount(summary.total_changes)} 筆`);
  if (summary.details_truncated) parts.push('明細已截斷');
  return parts.join(' · ');
}

export function formatChangeDiff(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): string {
  if (!before && !after) return '-';
  if (!before || !after) {
    return Object.entries(after ?? before!)
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k, v]) => `${labels[k] ?? k}: ${cellValue(v)}`)
      .join(' · ') || '-';
  }
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const diffs: string[] = [];
  for (const key of keys) {
    const prev = cellValue(before[key]);
    const next = cellValue(after[key]);
    if (prev !== next) {
      diffs.push(`${labels[key] ?? key}: ${prev || '(空)'} → ${next || '(空)'}`);
    }
  }
  return diffs.join(' · ') || '內容已更新';
}

export type BadgeTone = 'ok' | 'warn' | 'danger' | 'muted';

export function badgeTone(value: string | null | undefined): BadgeTone | '' {
  switch (value) {
    case 'matched':
    case 'matched_exact':
    case 'Active':
    case 'SUCCESS':
    case 'SCANNED':
    case 'added':
      return 'ok';
    case 'mixed':
    case 'matched_normalized':
    case 'Pending':
    case 'PARTIAL':
    case 'sdp_request':
    case 'updated':
      return 'warn';
    case 'orphan':
    case 'empty':
    case 'FAILED':
    case 'removed':
      return 'danger';
    case 'Inactive':
      return 'muted';
    default:
      return '';
  }
}
