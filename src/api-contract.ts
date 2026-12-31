/**
 * 前後端共用的 GUI API 型別與 Hono RPC 契約（純型別、零 Node/DB 相依）。
 * `src/http.ts` 以型別相容性檢查對齊此契約，`web-src/api.ts` 透過 `hono/client` 的 `hc<GuiApiApp>` 取得端對端型別安全。
 */
import type { HonoBase } from 'hono/hono-base';
import type { BlankEnv } from 'hono/types';
import type { BgOption } from './search-shared.ts';

export type { BgOption };
export type MatchMode = 'like' | 'exact';
export type SourceKind = 'all' | 'snapshot' | 'sdp';
export type AccountStatus = 'Active' | 'Inactive' | 'Pending';
export type ReportType = 'orphans' | 'no_target' | 'multi_server_members';

export type AccessRole = 'system_admin' | 'administrator' | 'users';
export interface AccessMember {
  username: string;
  role: AccessRole;
}
export interface AccessOverview {
  domain: string;
  owner: string;
  members: AccessMember[];
}

export interface SessionStatus {
  role: AccessRole | null;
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

export type SyncEntityType = 'vm' | 'user' | 'policy' | 'policy_target' | 'rdp_principal' | 'grant';
export type SyncChangeType = 'added' | 'updated' | 'removed';

export interface EntityChangeCounts {
  added: number;
  updated: number;
  removed: number;
}

export interface EdgeChangeCounts {
  added: number;
  removed: number;
}

/** 一次完整合併的原始證據異動。授權交集為衍生結果，另行統計。 */
export interface EvidenceChanges {
  vms: EntityChangeCounts;
  users: EntityChangeCounts;
  rdp_principals: EntityChangeCounts;
  rdp_group_users: EdgeChangeCounts;
  vm_admin_principals: EntityChangeCounts;
  vm_admin_group_users: EdgeChangeCounts;
  policies: EntityChangeCounts;
  policy_targets: EntityChangeCounts;
  user_policies: EdgeChangeCounts;
}

export interface SyncChangeSummary extends Partial<EvidenceChanges> {
  initial_sync?: boolean;
  migrated?: boolean;
  details_truncated?: boolean;
  total_changes: number;
  grants?: EntityChangeCounts;
}

export interface DatasetRow {
  id: string;
  scheduled_for: string | null;
  started_at: string;
  finished_at: string | null;
  status: string;
  diagnostics: SnapshotDiagnostics;
}

export interface SyncRunRow extends DatasetRow {
  snapshot_id: string | null;
  revision: string | null;
  change_summary: SyncChangeSummary;
}

export interface SyncChangeRecord {
  id: string;
  run_id: string;
  entity_type: SyncEntityType;
  change_type: SyncChangeType;
  entity_key: string;
  display_name: string;
  before_data: Record<string, unknown> | null;
  after_data: Record<string, unknown> | null;
  created_at: string;
}

export interface SyncChangesResponse {
  run: SyncRunRow | null;
  rows: SyncChangeRecord[];
  total: number;
  page: number;
  page_size: number;
  page_count: number;
}

export interface StatusResponse {
  runs: SyncRunRow[];
  collecting: boolean;
  scheduleEnabled: boolean;
  scheduleReady: boolean;
  scheduleCrons: string[];
  scheduleTimezone: string;
  manualEnabled: boolean;
  sqlEnabled: boolean;
  profileEnabled: boolean;
  localOperations: boolean;
  canEditStatus: boolean;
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

export interface CollectionProgressResponse {
  progress: CollectionProgress | null;
  now: number;
}

export interface AdGroupSyncResult {
  readonly action: 'remove' | 'add';
  readonly status: 'completed' | 'noop' | 'skipped' | 'partial' | 'failed';
  readonly account: string;
  readonly changedGroups: readonly string[];
  readonly unchangedGroups: readonly string[];
  readonly missingGroups: readonly string[];
  readonly failedGroups: readonly string[];
  readonly userNotFound: boolean;
  readonly message: string;
}

export interface UpdateUserStatusRequest {
  dataset: string;
  account: string;
  expected_status: AccountStatus;
  status: AccountStatus;
  loa_start_date: string;
  loa_end_date: string;
}

export interface UpdateUserStatusResponse {
  readonly ok: true;
  readonly status: AccountStatus;
  readonly loa_start_date: string | null;
  readonly loa_end_date: string | null;
  readonly version: number;
  readonly ad_sync: AdGroupSyncResult | null;
}

export interface GrantRecord {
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
  is_leader: boolean;
  is_deputy: boolean;
  is_admin: boolean | null;
}

export interface GrantRelation extends GrantRecord {
  matched: boolean;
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
  firstName: string;
  lastName: string;
  email: string;
  department: string;
  supervisor: string;
  bg: string;
  bu: string;
}

export interface DirectoryBatchRequest {
  dataset: string;
  accounts: string[];
}

export interface DirectoryBatchResponse {
  users: Record<string, ProfileData | null>;
  ttlSeconds: number;
}

export type FilterValue = string | number | boolean | null;

export type ColumnFilter =
  | { include: FilterValue[] }
  | { exclude: FilterValue[] };

export interface SnapshotSummaryData {
  policies: number;
  servers: number;
  rdp_principals: number;
  authorized_users: number;
  members: number;
  ad_members: number;
  local_members: number;
  user_policies: number;
  access_grants: number;
  orphan_targets: number;
  policy_targets: number;
  group_links: number;
  grant_rows: number;
  policy_distribution: Record<string, number>;
  target_distribution: Record<string, number>;
  object_distribution: Record<string, number>;
  principal_distribution: Record<string, number>;
}

export interface SdpSummaryFields {
  sdp_pairs?: number;
  sdp_requests?: number;
  sdp_accounts?: number;
  sdp_vms?: number;
  sdp_confirmed_at?: string | null;
}

export type SummaryData = SnapshotSummaryData & SdpSummaryFields;

export type VmRole = 'leader' | 'deputy';

export interface VmRoleAssignment {
  user_key: string;
  username: string;
  role: VmRole;
  updated_at: string;
}

export interface VmAdminMember {
  principal_name: string;
  principal_kind: string;
  principal_source: string | null;
  username: string;
  user_key: string;
}

export interface ServerPrincipalEntry {
  principal_name: string;
  principal_kind: string;
  principal_source: string | null;
  sid: string;
  member_count: number;
}

export interface ServerMemberEntry {
  principal_name: string;
  principal_kind: string;
  username: string;
  user_key: string;
}

export interface ServerTargetEntry {
  policy_id: string;
  policy_name: string;
  role_name: string;
  target_server_raw: string;
  target_match_status: string;
}

export interface MemberWindowMembership {
  hostname: string;
  host_key: string;
  principal_name: string;
  principal_kind: string;
  username: string;
  user_key: string;
}

export interface UpdateServerRoleRequest {
  dataset: string;
  host_key: string;
  user_key: string;
  role: VmRole | null;
}

export interface UpdateServerRoleResponse {
  ok: true;
  host_key: string;
  roles: VmRoleAssignment[];
}

/** null 表示沿用預設值，寫入 null 可移除職系覆寫。 */
export interface JobLimit {
  job: string;
  user_limit: number | null;
}

export interface JobLimitsResponse {
  default_limit: number;
  rows: JobLimit[];
}

export type VmJob = { job: string | null; tied: false } | { job: null; tied: true };

export type VmCapacity = VmJob & {
  access_count: number;
  user_limit: number;
  uses_default: boolean;
  ratio: number;
} & ({ state: 'available' | 'unverified' | 'full'; excess: 0 } | { state: 'overloaded'; excess: number });

export interface InventoryRow {
  host_key: string;
  hostname: string;
  scan_status: string;
  capacity: VmCapacity;
  shared_count: number;
  similarity: number;
}

export interface ServerDetailResponse {
  key: string;
  capacity: VmCapacity | null;
  vm: { vm_id: string; hostname: string; host_key: string; scan_status: string; admin_scan_complete: boolean; issues: string[] } | null;
  entries: ServerPrincipalEntry[];
  grants: GrantRecord[];
  members: ServerMemberEntry[];
  admins: VmAdminMember[];
  roles: VmRoleAssignment[];
  targets: ServerTargetEntry[];
  member_count?: number;
  admin_count?: number;
  policy_count?: number;
}

export interface MemberDetailResponse {
  key: string;
  rows: GrantRecord[];
  server_count: number;
  servers: (string | null)[];
  windows_memberships: MemberWindowMembership[];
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
}

export interface SdpEditFieldsInput {
  account: string;
  bg: string;
  bu: string;
  vm: string;
  group_name: string;
  policy_name: string;
  nb_hostnames: string[];
}

export interface SdpEditRequest {
  dataset: string;
  edit: SdpEditMeta;
  fields: SdpEditFieldsInput;
}

export interface SqlQueryResponse {
  columns: string[];
  rows: unknown[][];
  truncated: boolean;
  row_count: number;
  limit: number;
}

export interface ManualRunStatusResponse {
  status: string;
  id?: string;
}

export interface OrphanReportRow {
  server_key: string;
  target_server_raw: string;
  target_count: number;
  policy_count: number;
}

export interface NoTargetReportRow {
  policy_name: string;
  role_name: string;
  policy_status: string;
}

export interface MultiServerMemberReportRow {
  member_name: string;
  user_key: string;
  server_count: number;
  group_count: number;
  servers: string;
}

export interface ReportRowByType {
  orphans: OrphanReportRow;
  no_target: NoTargetReportRow;
  multi_server_members: MultiServerMemberReportRow;
}

export interface ReportRowsResponse<T extends ReportType = ReportType> {
  rows: ReportRowByType[T][];
}

export interface ApiErrorResponse {
  error: string;
}

type JsonEndpoint<TInput, TOutput, TStatus extends number = 200> = {
  input: TInput;
  output: TOutput;
  outputFormat: 'json';
  status: TStatus;
};

type StreamEndpoint<TInput> = {
  input: TInput;
  output: unknown;
  outputFormat: 'body';
  status: 200;
};

/** 供 `hono/client` `hc<GuiApiApp>` 推導的 GUI API 路由表契約。 */
export type GuiApiSchema = {
  '/api/access': {
    $get: JsonEndpoint<{}, AccessOverview>;
    $post: JsonEndpoint<{ json: AccessMember }, AccessMember>;
  };
  '/api/access/candidates': {
    $get: JsonEndpoint<{ query: { prefix: string } }, { usernames: string[] }>;
  };
  '/api/health': {
    $get: JsonEndpoint<{}, { ok: true }>;
  };
  '/api/session': {
    $get: JsonEndpoint<{}, SessionStatus>;
  };
  '/api/session/login': {
    $post: JsonEndpoint<{ json: { username: string; password: string } }, SessionStatus>;
  };
  '/api/session/logout': {
    $post: JsonEndpoint<{}, { ok: true }>;
  };
  '/api/session/schedule': {
    $post: JsonEndpoint<{ json: Record<string, never> }, SessionStatus>;
  };
  '/api/snapshot/collect': {
    $post: JsonEndpoint<{ json: Record<string, never> }, { accepted: true; jobId: string }, 202>;
  };
  '/api/snapshot/collect/:jobId': {
    $get: JsonEndpoint<{ param: { jobId: string } }, ManualRunStatusResponse>;
  };
  '/api/snapshot/user-status': {
    $post: JsonEndpoint<{ json: UpdateUserStatusRequest }, UpdateUserStatusResponse>;
  };
  '/api/snapshot/users': {
    $post: JsonEndpoint<{ json: DirectoryBatchRequest }, DirectoryBatchResponse>;
  };
  '/api/sdp/users': {
    $post: JsonEndpoint<{ json: DirectoryBatchRequest }, DirectoryBatchResponse>;
  };
  '/api/sdp/requests': {
    $get: JsonEndpoint<{ query: { dataset: string } }, { rows: SdpRequestRow[] }>;
  };
  '/api/sdp/requests/edit': {
    $post: JsonEndpoint<{ json: SdpEditRequest }, { ok: true }>;
  };
  '/api/sql': {
    $post: JsonEndpoint<{ json: { sql: string; limit: number } }, SqlQueryResponse>;
  };
  '/api/datasets': {
    $get: JsonEndpoint<{}, { datasets: DatasetRow[] }>;
  };
  '/api/status': {
    $get: JsonEndpoint<{ query?: { progress?: '1' } }, StatusResponse | CollectionProgressResponse>;
  };
  '/api/sync/changes': {
    $get: JsonEndpoint<{
      query?: {
        run_id?: string;
        entity_type?: SyncEntityType;
        change_type?: SyncChangeType;
        page?: string;
        page_size?: string;
      };
    }, SyncChangesResponse>;
  };
  '/api/query': {
    $get: JsonEndpoint<{ query: Record<string, string> }, QueryUsersResponse>;
  };
  '/api/query/values': {
    $get: JsonEndpoint<{ query: Record<string, string> }, { values: FilterValue[] }>;
  };
  '/api/query/name-list': {
    $get: JsonEndpoint<{ query: { dataset: string; vm_id: string; rdp_id: string } }, { value: string }>;
  };
  '/api/summary': {
    $get: JsonEndpoint<{ query: { dataset: string; source: SourceKind } }, SummaryData>;
  };
  '/api/reports/orphans': {
    $get: JsonEndpoint<{ query: { dataset: string } }, ReportRowsResponse<'orphans'>>;
  };
  '/api/reports/no_target': {
    $get: JsonEndpoint<{ query: { dataset: string } }, ReportRowsResponse<'no_target'>>;
  };
  '/api/reports/multi_server_members': {
    $get: JsonEndpoint<{ query: { dataset: string } }, ReportRowsResponse<'multi_server_members'>>;
  };
  '/api/export.csv': {
    $get: StreamEndpoint<{ query: Record<string, string> }>;
  };
  '/api/export.xlsx': {
    $get: StreamEndpoint<{ query: Record<string, string> }>;
  };
  '/api/server': {
    $get: JsonEndpoint<{ query: { dataset: string; key: string } }, ServerDetailResponse>;
  };
  '/api/server/inventory': {
    $get: JsonEndpoint<{ query: { dataset: string; focus?: string } }, { rows: InventoryRow[] }>;
  };
  '/api/job-limits': {
    $get: JsonEndpoint<{}, JobLimitsResponse>;
    $post: JsonEndpoint<{ json: JobLimit }, JobLimit>;
  };
  '/api/server/roles': {
    $post: JsonEndpoint<{ json: UpdateServerRoleRequest }, UpdateServerRoleResponse>;
  };
  '/api/member': {
    $get: JsonEndpoint<{ query: { dataset: string; key: string } }, MemberDetailResponse>;
  };
};

export type GuiApiApp = HonoBase<BlankEnv, GuiApiSchema, '/'>;
