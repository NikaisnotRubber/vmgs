import { batch, computed, signal } from 'hono/jsx/signal';
import type {
  AccountGroupRow,
  CollectionProgress,
  ColumnFilter,
  DatasetRow,
  GrantRelation,
  MatchMode,
  PanelId,
  ProfileData,
  QueryUsersResponse,
  SdpRequestRow,
  SessionStatus,
  SnapshotDiagnostics,
  SourceKind,
  StatusResponse,
  SummaryData,
} from './types.ts';

export const grantLabels: Record<string, string> = {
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
  members: 'Windows 使用者',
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
export const accountKeys = ['member_name', 'sdp_request_ids', 'sdp_updated_at', 'nb_hostnames', 'status', 'loa_start_date', 'loa_end_date'] as const;
export const fixedKeys = ['member_name', 'ps_computer_name', 'group_name', 'policy_name', ...accountKeys.slice(1)] as const;
export const optionalKeys = [
  ...grantKeys.filter(key => !(fixedKeys as readonly string[]).includes(key)),
  'target_server_key', 'member_names', 'principal_source', 'target_count',
  'access_policy_type', 'member_count', 'policy_id', 'rdp_id', 'imported_at',
] as const;
export const filterableKeys = new Set([
  'member_name', 'ps_computer_name', 'group_name', 'policy_name',
  'policy_match_status', 'target_match_status', 'target_count',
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

export function fmt(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number' && !(value instanceof Date)) return '';
  return value ? datetime.format(new Date(value)) : '';
}

export function cellValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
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

export function badgeTone(value: string | null | undefined): 'ok' | 'warn' | 'danger' | 'muted' | '' {
  switch (value) {
    case 'matched':
    case 'matched_exact':
    case 'Active':
    case 'SUCCESS':
    case 'SCANNED':
      return 'ok';
    case 'mixed':
    case 'matched_normalized':
    case 'Pending':
    case 'PARTIAL':
    case 'sdp_request':
      return 'warn';
    case 'orphan':
    case 'empty':
    case 'FAILED':
      return 'danger';
    case 'Inactive':
      return 'muted';
    default:
      return '';
  }
}

// --- Core Session & Navigation Signals ---
export const EXPIRED_SESSION = '登入工作階段已失效，請重新登入';
export const sessionView = signal<'checking' | 'error' | 'login' | 'explorer'>('checking');
export const sessionStatus = signal<SessionStatus | null>(null);
export const loginStatusText = signal('');
export const logoutStatusText = signal('');
export const snapshotMessage = signal('');
export const activePanel = signal<PanelId>('query');

// --- Dataset & Service Capability Signals ---
export const datasets = signal<DatasetRow[]>([]);
export const selectedDatasetId = signal('');
export const localOperations = signal(false);
export const canEditStatus = signal(false);
export const profileEnabled = signal(false);
export const sqlEnabled = signal(false);
export const manualEnabled = signal(false);
export const scheduleEnabled = signal(false);
export const scheduleReady = signal(false);
export const statusRuns = signal<DatasetRow[]>([]);
export const scheduleStatusText = signal('');
export const summaryData = signal<SummaryData | null>(null);
export const collectionProgress = signal<{ progress: CollectionProgress | null; now: number; error: string } | null>(null);

export const sdpPairsCount = computed<number | null>(() => {
  const data = summaryData.value;
  if (!data || typeof data.sdp_pairs !== 'number') return null;
  return data.sdp_pairs;
});

// --- Search & Query Signals ---
export interface SearchFieldState {
  text: string;
  mode: MatchMode;
  tags: string[];
}

export const memberField = signal<SearchFieldState>({ text: '', mode: 'like', tags: [] });
export const psField = signal<SearchFieldState>({ text: '', mode: 'like', tags: [] });
export const groupField = signal<SearchFieldState>({ text: '', mode: 'like', tags: [] });

export const source = signal<SourceKind>('snapshot');
export const objectClass = signal('');
export const principalSource = signal('ActiveDirectory');
export const accessPolicyType = signal('Remote Desktop Access');
export const policyMatchStatus = signal('mixed');
export const targetMatchStatus = signal('matched_exact');
export const pageSize = signal('25');
export const includeItAdmin = signal(false);
export const optionsOpen = signal(false);

function readInitialColumns(): string[] {
  const checked: string[] = [];
  for (const key of optionalKeys) {
    try {
      if (localStorage.getItem('vmgs.column.' + key) === '1') checked.push(key);
    } catch { /* ignore storage errors */ }
  }
  return checked;
}

export const visibleOptionalCols = signal<string[]>(readInitialColumns());
export const visibleCols = computed<string[]>(() => [
  ...fixedKeys,
  ...optionalKeys.filter(key => visibleOptionalCols.value.includes(key)),
]);

export const columnFilters = signal<Record<string, ColumnFilter>>({});
export const sortDir = signal<'asc' | 'desc'>('asc');
export const page = signal(1);
export const pageCount = signal(1);
export const totalAccounts = signal(0);
export const accountRows = signal<AccountGroupRow[]>([]);
export const queryStatusText = signal('');
export const exportingFormat = signal<'csv' | 'xlsx' | null>(null);

export const activeFilterCount = computed(() => {
  let count = Object.keys(columnFilters.value).length;
  if (memberField.value.text.trim() || memberField.value.tags.length) count++;
  if (psField.value.text.trim() || psField.value.tags.length) count++;
  if (groupField.value.text.trim() || groupField.value.tags.length) count++;
  if (source.value !== 'sdp') {
    if (objectClass.value) count++;
    if (principalSource.value) count++;
    if (accessPolicyType.value) count++;
    if (policyMatchStatus.value) count++;
    if (targetMatchStatus.value) count++;
  }
  if (includeItAdmin.value) count++;
  return count;
});

// --- Dialog Signals ---
export const roleDialogState = signal<{ vm: string; relations: GrantRelation[] } | null>(null);
export const filterDialogColumn = signal<string | null>(null);
export const memberNamesDialogState = signal<{ vmId: string; rdpId: string; key: number } | null>(null);
export const statusDialogAccount = signal<AccountGroupRow | null>(null);
export const sdpEditRow = signal<SdpRequestRow | null>(null);

// --- SDP Panel Signals ---
export const sdpRows = signal<SdpRequestRow[]>([]);
export const sdpProfiles = signal<Record<string, ProfileData | null>>({});
export const sdpStatusText = signal('');

// --- Dataset Reset Signal (invalidates secondary panels on dataset change) ---
export const datasetResetSeq = signal(0);

// --- Request Lifecycle & Versions ---
let explorerRequests: AbortController | null = null;
let queryVersion = 0;
let datasetVersion = 0;
let statusVersion = 0;
let summaryVersion = 0;
let sdpVersion = 0;
let profileQueue: Promise<unknown> = Promise.resolve();

export function getExplorerSignal(): AbortSignal | undefined {
  return explorerRequests?.signal;
}

export function enqueueProfileLookup<T>(work: () => Promise<T>): Promise<T> {
  const next = profileQueue.then(work, work);
  profileQueue = next.catch(() => {});
  return next;
}

export async function api<T = unknown>(path: string, params?: URLSearchParams, options?: RequestInit): Promise<T> {
  const needsSession = path !== '/api/session' && path !== '/api/session/login';
  const signal = needsSession ? explorerRequests?.signal : undefined;
  if (needsSession && !signal) throw new Error(EXPIRED_SESSION);
  const requestSignal = signal && options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
  const headers = new Headers(options?.headers);
  if (localOperations.value) headers.set('X-SDP-Request', '1');
  const response = await fetch(path + (params?.size ? '?' + params : ''), {
    ...options,
    headers,
    credentials: 'same-origin',
    signal: requestSignal,
  });
  signal?.throwIfAborted();
  if (response.status === 401 && needsSession) {
    showLogin(EXPIRED_SESSION);
    throw new Error(EXPIRED_SESSION);
  }
  const data = (await response.json()) as T & { error?: string };
  signal?.throwIfAborted();
  if (!response.ok) throw new Error(data.error ?? '請求失敗');
  return data;
}

export function postJson<T = unknown>(path: string, body: unknown): Promise<T> {
  return api<T>(path, undefined, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function showLogin(message = '') {
  if (explorerRequests) {
    explorerRequests.abort();
    explorerRequests = null;
  }
  ++queryVersion;
  ++datasetVersion;
  ++statusVersion;
  ++summaryVersion;
  ++sdpVersion;
  batch(() => {
    sessionStatus.value = null;
    sessionView.value = 'login';
    loginStatusText.value = message;
    logoutStatusText.value = '';
    snapshotMessage.value = '';
    datasets.value = [];
    selectedDatasetId.value = '';
    localOperations.value = false;
    canEditStatus.value = false;
    profileEnabled.value = false;
    sqlEnabled.value = false;
    manualEnabled.value = false;
    scheduleEnabled.value = false;
    scheduleReady.value = false;
    statusRuns.value = [];
    summaryData.value = null;
    collectionProgress.value = null;
    accountRows.value = [];
    totalAccounts.value = 0;
    page.value = 1;
    pageCount.value = 1;
    columnFilters.value = {};
    sortDir.value = 'asc';
    memberField.value = { text: '', mode: 'like', tags: [] };
    psField.value = { text: '', mode: 'like', tags: [] };
    groupField.value = { text: '', mode: 'like', tags: [] };
    roleDialogState.value = null;
    filterDialogColumn.value = null;
    memberNamesDialogState.value = null;
    statusDialogAccount.value = null;
    sdpEditRow.value = null;
    sdpRows.value = [];
    sdpProfiles.value = {};
    sdpStatusText.value = '';
    datasetResetSeq.value += 1;
  });
}

function waitWhileHidden(signal: AbortSignal): Promise<void> {
  if (!document.hidden) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      document.removeEventListener('visibilitychange', onVisible);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const onVisible = () => { if (!document.hidden) done(); };
    document.addEventListener('visibilitychange', onVisible);
    signal.addEventListener('abort', done, { once: true });
  });
}

async function pollCollection(signal: AbortSignal) {
  let lastRun: CollectionProgress | null = null;
  while (!signal.aborted) {
    await waitWhileHidden(signal);
    if (signal.aborted) return;
    try {
      const { progress, now } = await api<{ progress: CollectionProgress | null; now: number }>(
        '/api/status',
        new URLSearchParams({ progress: '1' }),
        { signal: AbortSignal.timeout(8000) },
      );
      if (signal.aborted) return;
      collectionProgress.value = progress ? { progress, now, error: '' } : null;
      const finished = Boolean(progress && progress.status !== 'RUNNING');
      if (lastRun?.status === 'RUNNING' && (finished || lastRun.startedAt !== progress?.startedAt)) {
        void refreshStatus();
      }
      lastRun = progress;
    } catch {
      if (signal.aborted) return;
      collectionProgress.value = { progress: null, now: Date.now(), error: '暫時無法取得採集進度，正在重新連線' };
    }
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { signal.removeEventListener('abort', done); resolve(); }, 3000);
      const done = () => { clearTimeout(timer); resolve(); };
      signal.addEventListener('abort', done, { once: true });
    });
  }
}

export function showExplorer(session: SessionStatus) {
  explorerRequests = new AbortController();
  batch(() => {
    sessionStatus.value = session;
    sessionView.value = 'explorer';
    activePanel.value = 'query';
    collectionProgress.value = null;
    logoutStatusText.value = '';
  });
  void refreshStatus().then(() => { if (explorerRequests) return loadDatasets(); });
  if (session.required) void pollCollection(explorerRequests.signal);
}

export async function loadSession() {
  sessionView.value = 'checking';
  try {
    const session = await api<SessionStatus>('/api/session');
    if (session.required && !session.username) showLogin();
    else showExplorer(session);
  } catch {
    sessionView.value = 'error';
  }
}

export async function refreshStatus() {
  const version = ++statusVersion;
  try {
    const [data, session] = await Promise.all([
      api<StatusResponse>('/api/status'),
      api<SessionStatus>('/api/session'),
    ]);
    if (version !== statusVersion) return;
    if (session.required && !session.username) {
      showLogin(EXPIRED_SESSION);
      return;
    }
    batch(() => {
      sessionStatus.value = session;
      profileEnabled.value = data.profileEnabled;
      if (localOperations.value !== Boolean(data.localOperations)) {
        localOperations.value = Boolean(data.localOperations);
        source.value = localOperations.value ? 'all' : 'snapshot';
      }
      canEditStatus.value = Boolean(data.canEditStatus ?? data.localOperations);
      scheduleEnabled.value = data.scheduleEnabled;
      scheduleReady.value = data.scheduleReady;
      manualEnabled.value = data.manualEnabled;
      sqlEnabled.value = data.sqlEnabled;
      statusRuns.value = data.runs;
      const cronSummary = data.scheduleCrons?.length
        ? `排程 ${data.scheduleCrons.join('、')}（${data.scheduleTimezone ?? 'Asia/Taipei'}）`
        : '未設定排程 Cron';
      const schedule = data.scheduleReady ? cronSummary
        : data.scheduleEnabled ? `排程等待操作員授權登入（${cronSummary}）` : '自動採集已停用';
      const owner = session.ownsSchedule ? '本次登入已授權排程'
        : session.scheduleOwner ? `排程帳號 ${session.scheduleOwner}` : '';
      scheduleStatusText.value = [schedule, owner].filter(Boolean).join(' · ');
      if (!data.sqlEnabled && activePanel.value === 'sql') activePanel.value = 'query';
      if (!localOperations.value && activePanel.value === 'sdp') activePanel.value = 'query';
    });
  } catch (error) {
    if (version === statusVersion) {
      scheduleStatusText.value = error instanceof Error ? error.message : '無法取得狀態';
    }
  }
}

export function buildQueryParams(): URLSearchParams {
  const params = new URLSearchParams();
  if (selectedDatasetId.value) params.set('dataset', selectedDatasetId.value);
  const addSearch = (key: string, field: SearchFieldState) => {
    const value = field.mode === 'multi'
      ? [...field.tags, field.text].map(v => v.trim()).filter(Boolean).join(',')
      : field.text.trim();
    if (value) params.set(key, value);
    params.set(key + '_mode', field.mode);
  };
  addSearch('member', memberField.value);
  addSearch('ps', psField.value);
  addSearch('group', groupField.value);
  params.set('source', source.value);
  if (source.value !== 'sdp') {
    if (objectClass.value) params.set('object_class', objectClass.value);
    if (principalSource.value) params.set('principal_source', principalSource.value);
    if (accessPolicyType.value) params.set('access_policy_type', accessPolicyType.value);
    if (policyMatchStatus.value) params.set('policy_match_status', policyMatchStatus.value);
    if (targetMatchStatus.value) params.set('target_match_status', targetMatchStatus.value);
  }
  params.set('page_size', pageSize.value);
  if (includeItAdmin.value) params.set('include_it_admin', '1');
  if (Object.keys(columnFilters.value).length) params.set('filters', JSON.stringify(columnFilters.value));
  params.set('sort', 'member_name');
  params.set('dir', sortDir.value);
  return params;
}

export async function runQuery() {
  const version = ++queryVersion;
  if (!selectedDatasetId.value) {
    batch(() => {
      queryStatusText.value = '目前沒有已完成的快照';
      accountRows.value = [];
      totalAccounts.value = 0;
      pageCount.value = 1;
    });
    return;
  }
  queryStatusText.value = '正在查詢';
  const params = buildQueryParams();
  params.set('view', 'users');
  params.set('page', String(page.value));
  try {
    const data = await api<QueryUsersResponse>('/api/query', params);
    if (version !== queryVersion) return;
    batch(() => {
      accountRows.value = data.rows;
      totalAccounts.value = data.total;
      pageCount.value = data.page_count;
      queryStatusText.value = data.total
        ? `共 ${data.total.toLocaleString('zh-TW')} 個帳號（第 ${data.page} / ${data.page_count} 頁，每頁 ${data.page_size} 個帳號）`
        : '沒有符合條件的資料';
    });
  } catch (error) {
    if (version !== queryVersion) return;
    batch(() => {
      queryStatusText.value = error instanceof Error ? error.message : '查詢失敗';
      accountRows.value = [];
      totalAccounts.value = 0;
      pageCount.value = 1;
    });
  }
}

export async function refreshSummary(version = datasetVersion) {
  const request = ++summaryVersion;
  const id = selectedDatasetId.value;
  const currentSource = source.value;
  summaryData.value = null;
  if (!id) return;
  try {
    const data = await api<SummaryData>('/api/summary', new URLSearchParams({ dataset: id, source: currentSource }));
    if (request !== summaryVersion || version !== datasetVersion || currentSource !== source.value) return;
    summaryData.value = data;
  } catch (error) {
    if (version === datasetVersion) {
      snapshotMessage.value = error instanceof Error ? error.message : '無法載入摘要';
    }
  }
}

export async function loadSDP() {
  const version = ++sdpVersion;
  const dataset = selectedDatasetId.value;
  batch(() => {
    sdpRows.value = [];
    sdpProfiles.value = {};
  });
  if (!dataset || !localOperations.value) {
    sdpStatusText.value = '目前沒有可查詢的快照';
    return;
  }
  sdpStatusText.value = '載入申請…';
  try {
    const { rows } = await api<{ rows: SdpRequestRow[] }>('/api/sdp/requests', new URLSearchParams({ dataset }));
    if (version !== sdpVersion || dataset !== selectedDatasetId.value) return;
    batch(() => {
      sdpRows.value = rows;
      sdpStatusText.value = `共 ${rows.length} 筆申請配對`;
    });
    if (profileEnabled.value && rows.length) {
      const accounts = [...new Set(rows.map(row => row.user_key))];
      let missing = 0;
      for (let offset = 0; offset < accounts.length; offset += 100) {
        const { users } = await postJson<{ users: Record<string, ProfileData | null> }>('/api/sdp/users', {
          dataset,
          accounts: accounts.slice(offset, offset + 100),
        });
        if (version !== sdpVersion || dataset !== selectedDatasetId.value) return;
        const merged = { ...sdpProfiles.value, ...users };
        for (const key of Object.keys(users)) if (!users[key]) missing++;
        sdpProfiles.value = merged;
      }
      if (missing) sdpStatusText.value = `共 ${rows.length} 筆申請配對，部分人員資料暫不可用，可重新載入。`;
    }
  } catch (error) {
    if (version === sdpVersion) sdpStatusText.value = error instanceof Error ? error.message : '載入失敗';
  }
}

export async function changeDataset(id: string) {
  const version = ++datasetVersion;
  const selected = datasets.value.find(item => String(item.id) === id);
  try { if (id) localStorage.setItem('vmgs.dataset', id); } catch { /* ignore */ }
  const notes: string[] = [];
  if (selected && selected.diagnostics?.scannedScope !== 'ONLINE') notes.push('這份快照尚未篩選在線狀態。');
  if (selected?.status === 'PARTIAL') notes.push('這份快照僅完成部分 VM 或成員查詢。' + formatDiagnostics(selected.diagnostics));
  batch(() => {
    selectedDatasetId.value = id;
    page.value = 1;
    columnFilters.value = {};
    roleDialogState.value = null;
    filterDialogColumn.value = null;
    memberNamesDialogState.value = null;
    statusDialogAccount.value = null;
    sdpEditRow.value = null;
    if (selected && !selected.diagnostics?.principalSourceRecorded) principalSource.value = '';
    snapshotMessage.value = notes.join(' ');
    datasetResetSeq.value += 1;
  });
  await Promise.all([
    runQuery(),
    refreshSummary(version),
    ...(activePanel.value === 'sdp' ? [loadSDP()] : []),
  ]);
}

export async function loadDatasets(preferredId = selectedDatasetId.value) {
  const signal = explorerRequests?.signal;
  try {
    const { datasets: list } = await api<{ datasets: DatasetRow[] }>('/api/datasets');
    let nextId = preferredId;
    if (!nextId) {
      try { nextId = localStorage.getItem('vmgs.dataset') ?? ''; } catch { /* ignore */ }
    }
    if (!list.some(row => String(row.id) === nextId)) nextId = list[0] ? String(list[0].id) : '';
    datasets.value = list;
    await changeDataset(nextId);
  } catch (error) {
    if (!signal?.aborted) {
      queryStatusText.value = error instanceof Error ? error.message : '無法載入快照清單';
    }
  }
}

export async function exportQuery(format: 'csv' | 'xlsx') {
  const snapshot = selectedDatasetId.value;
  exportingFormat.value = format;
  try {
    const headers: Record<string, string> = localOperations.value ? { 'X-SDP-Request': '1' } : {};
    const response = await fetch(`/api/export.${format}?${buildQueryParams()}`, {
      headers,
      credentials: 'same-origin',
      signal: getExplorerSignal(),
    });
    if (!response.ok) {
      const payload = (await response.json()) as { error?: string };
      throw new Error(payload.error || '匯出失敗');
    }
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url;
    const time = new Intl.DateTimeFormat('sv-SE', {
      dateStyle: 'short',
      timeStyle: 'medium',
      timeZone: 'Asia/Taipei',
    }).format(new Date()).replace(/\D/g, '');
    link.download = `vmgs_${snapshot}_${time}.${format}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    queryStatusText.value = error instanceof Error ? error.message : '匯出失敗';
  } finally {
    exportingFormat.value = null;
  }
}

export function resetQueryForm() {
  const selected = datasets.value.find(item => String(item.id) === selectedDatasetId.value);
  batch(() => {
    page.value = 1;
    columnFilters.value = {};
    sortDir.value = 'asc';
    memberField.value = { text: '', mode: 'like', tags: [] };
    psField.value = { text: '', mode: 'like', tags: [] };
    groupField.value = { text: '', mode: 'like', tags: [] };
    objectClass.value = '';
    principalSource.value = selected && !selected.diagnostics?.principalSourceRecorded ? '' : 'ActiveDirectory';
    accessPolicyType.value = 'Remote Desktop Access';
    policyMatchStatus.value = 'mixed';
    targetMatchStatus.value = 'matched_exact';
    includeItAdmin.value = false;
  });
  void runQuery();
}

export function toggleOptionalColumn(key: string, checked: boolean) {
  try { localStorage.setItem('vmgs.column.' + key, checked ? '1' : '0'); } catch { /* ignore */ }
  const current = visibleOptionalCols.value;
  visibleOptionalCols.value = checked
    ? (current.includes(key) ? current : [...current, key])
    : current.filter(item => item !== key);
}
