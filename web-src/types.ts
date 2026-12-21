export type PanelId = 'query' | 'server' | 'member' | 'reports' | 'sql' | 'status' | 'sdp';
export type MatchMode = 'like' | 'exact' | 'multi';
export type SourceKind = 'all' | 'snapshot' | 'sdp';
export type AccountStatus = 'Active' | 'Inactive' | 'Pending';

export interface SessionStatus {
  required: boolean;
  username: string | null;
  scheduleOwner: string | null;
  ownsSchedule: boolean;
}

export interface SnapshotDiagnostics {
  error?: string;
  scannedScope?: string;
  principalSourceRecorded?: boolean;
  candidateVms?: number;
  offlineVms?: number;
  failedVms?: number;
  incompleteVms?: number;
  rejectedVms?: number;
}

export interface DatasetRow {
  id: string;
  scheduled_for: string | null;
  started_at: string;
  finished_at: string | null;
  status: string;
  diagnostics: SnapshotDiagnostics;
}

export interface StatusResponse {
  runs: DatasetRow[];
  collecting: boolean;
  scheduleEnabled: boolean;
  scheduleReady: boolean;
  scheduleCrons?: string[];
  scheduleTimezone?: string;
  manualEnabled: boolean;
  sqlEnabled: boolean;
  profileEnabled: boolean;
  localOperations: boolean;
  canEditStatus?: boolean;
}

export interface AdGroupSyncResult {
  action: 'remove' | 'add';
  status: 'completed' | 'noop' | 'skipped' | 'partial' | 'failed';
  account: string;
  changedGroups: string[];
  unchangedGroups: string[];
  missingGroups: string[];
  failedGroups: string[];
  userNotFound: boolean;
  message: string;
}

export interface UpdateUserStatusResponse {
  ok: true;
  status: AccountStatus;
  loa_start_date: string | null;
  loa_end_date: string | null;
  version: number;
  ad_sync: AdGroupSyncResult | null;
}

export interface CollectionProgress {
  phase: 'PREPARE' | 'INVENTORY' | 'DOMAIN' | 'SCAN' | 'SAVE_RDP' | 'GROUPS' | 'POLICIES' | 'PUBLISH';
  status: 'RUNNING' | 'BUSY' | 'EXISTS' | 'SUCCESS' | 'PARTIAL' | 'FAILED';
  counts?: { processed: number; total: number; problems: number };
  snapshotId?: string;
  startedAt: number;
  phaseStartedAt: number;
  updatedAt: number;
}

export interface GrantRelation {
  policy_name: string | null;
  ps_computer_name: string | null;
  group_name: string | null;
  member_name: string | null;
  user_key: string;
  object_class: string | null;
  from_role: string | null;
  policy_status: string | null;
  target_server_raw: string | null;
  target_match_status: string | null;
  policy_match_status: string | null;
  target_server_key: string | null;
  record_source: 'snapshot' | 'sdp_request';
  request_id: string | null;
  imported_at: string | null;
  principal_source: string | null;
  access_policy_type: string | null;
  target_count: number | null;
  member_count: number | null;
  policy_id: string | null;
  rdp_id: string | null;
  vm_id: string | null;
  resolved_vm_key: string | null;
  matched: boolean;
  [key: string]: string | number | boolean | null | undefined;
}

export interface AccountGroupRow {
  user_key: string;
  member_name: string | null;
  relations: GrantRelation[];
  status?: AccountStatus;
  loa_start_date?: string | null;
  loa_end_date?: string | null;
  sdp_request_ids?: string[] | null;
  sdp_updated_at?: string | null;
  nb_hostnames?: string[] | null;
  source_bg?: string | null;
  source_bu?: string | null;
  [key: string]: unknown;
}

export interface QueryUsersResponse {
  rows: AccountGroupRow[];
  total: number;
  page: number;
  page_size: number;
  page_count: number;
}

export interface ProfileData {
  account: string;
  name: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  department?: string;
  supervisor?: string;
  bg?: string;
  bu?: string;
}

export type ColumnFilter =
  | { include: (string | number | null)[] }
  | { exclude: (string | number | null)[] };

export type SummaryData = Record<string, string | number | null | Record<string, number>>;

export interface ServerDetailResponse {
  key: string;
  vm: { vm_id: string; hostname: string; host_key: string; scan_status: string; issues: string[] } | null;
  entries: Record<string, unknown>[];
  grants: Record<string, unknown>[];
  members: Record<string, unknown>[];
  targets: Record<string, unknown>[];
  member_count?: number;
  policy_count?: number;
}

export interface MemberDetailResponse {
  key: string;
  rows: Record<string, unknown>[];
  server_count: number;
  servers: (string | null)[];
  windows_memberships: (Record<string, unknown> & { host_key?: string })[];
}

export interface SdpEditMeta {
  match_id: string;
  version: number;
  user_version: number;
}

export interface SdpRequestRow {
  request_id: string;
  user_key: string;
  account: string;
  bg: string;
  bu: string;
  hostname: string;
  host_key: string;
  policy_name: string;
  group_name: string;
  nb_hostnames: string[];
  updated_at: string;
  imported_at: string;
  edit: SdpEditMeta;
  [key: string]: unknown;
}
