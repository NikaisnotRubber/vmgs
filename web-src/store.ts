import { batch, computed, signal } from 'hono/jsx/signal';
import type { Signal } from 'hono/jsx/signal';
import {
  errorMessage,
  fixedKeys,
  formatDiagnostics,
  formatExportTimestamp,
  optionalKeys,
} from './format.ts';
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
  SourceKind,
  StatusResponse,
  SummaryData,
} from './types.ts';

export * from './format.ts';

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

const emptySearchField = (): SearchFieldState => ({ text: '', mode: 'like', tags: [] });

export const memberField = signal<SearchFieldState>(emptySearchField());
export const psField = signal<SearchFieldState>(emptySearchField());
export const groupField = signal<SearchFieldState>(emptySearchField());

export const source = signal<SourceKind>('snapshot');
export const objectClass = signal('');
export const principalSource = signal('ActiveDirectory');
export const accessPolicyType = signal('Remote Desktop Access');
export const policyMatchStatus = signal('mixed');
export const targetMatchStatus = signal('matched_exact');
export const pageSize = signal('25');
export const includeItAdmin = signal(false);
export const optionsOpen = signal(false);

export interface SnapshotFilterSpec {
  readonly id: string;
  readonly label: string;
  readonly param: string;
  readonly signal: Signal<string>;
  readonly defaultValue: string;
  readonly options: readonly (readonly [string, string])[];
}

export const SNAPSHOT_FILTERS: readonly SnapshotFilterSpec[] = [
  {
    id: 'object-class',
    label: 'RDP 直接成員類型',
    param: 'object_class',
    signal: objectClass,
    defaultValue: '',
    options: [['', '全部'], ['GROUP', '群組'], ['USER', '使用者']],
  },
  {
    id: 'principal-source',
    label: 'PrincipalSource',
    param: 'principal_source',
    signal: principalSource,
    defaultValue: 'ActiveDirectory',
    options: [['', '全部'], ['ActiveDirectory', 'ActiveDirectory'], ['Local', 'Local']],
  },
  {
    id: 'access-role-type',
    label: 'Access Role Type',
    param: 'access_policy_type',
    signal: accessPolicyType,
    defaultValue: 'Remote Desktop Access',
    options: [['', '全部'], ['Remote Desktop Access', 'Remote Desktop Access'], ['Overlay Network Access', 'Overlay Network Access']],
  },
  {
    id: 'policy-status',
    label: 'Policy 全部目標比對',
    param: 'policy_match_status',
    signal: policyMatchStatus,
    defaultValue: 'mixed',
    options: [['', '全部'], ['matched', '全部吻合'], ['mixed', '至少一個吻合'], ['orphan', '全無吻合'], ['empty', '無目標']],
  },
  {
    id: 'target-status',
    label: '目標比對',
    param: 'target_match_status',
    signal: targetMatchStatus,
    defaultValue: 'matched_exact',
    options: [['', '全部'], ['matched_exact', '原名吻合'], ['matched_normalized', '端點 ID 或正規化吻合'], ['orphan', '快照中無對應 VM']],
  },
];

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
  for (const field of [memberField, psField, groupField]) {
    if (field.value.text.trim() || field.value.tags.length) count++;
  }
  if (source.value !== 'sdp') {
    for (const filter of SNAPSHOT_FILTERS) {
      if (filter.signal.value) count++;
    }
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

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const payload = (await response.json()) as { error?: unknown };
    if (typeof payload?.error === 'string' && payload.error) return payload.error;
  } catch { /* 非 JSON 回應（例如 502／504 代理頁面）改用狀態碼回退訊息。 */ }
  return `${fallback}（HTTP ${response.status}）`;
}

async function apiFetch(
  path: string,
  params?: URLSearchParams,
  options?: RequestInit,
): Promise<{ response: Response; abortSignal: AbortSignal | undefined }> {
  const needsSession = path !== '/api/session' && path !== '/api/session/login';
  const abortSignal = needsSession ? explorerRequests?.signal : undefined;
  if (needsSession && !abortSignal) throw new Error(EXPIRED_SESSION);
  const requestSignal = abortSignal && options?.signal ? AbortSignal.any([abortSignal, options.signal]) : abortSignal;
  const headers = new Headers(options?.headers);
  if (localOperations.value) headers.set('X-SDP-Request', '1');
  const response = await fetch(path + (params?.size ? '?' + params : ''), {
    ...options,
    headers,
    credentials: 'same-origin',
    signal: requestSignal,
  });
  abortSignal?.throwIfAborted();
  if (response.status === 401 && needsSession) {
    showLogin(EXPIRED_SESSION);
    throw new Error(EXPIRED_SESSION);
  }
  return { response, abortSignal };
}

export async function api<T = unknown>(path: string, params?: URLSearchParams, options?: RequestInit): Promise<T> {
  const { response, abortSignal } = await apiFetch(path, params, options);
  if (!response.ok) {
    const message = await readErrorMessage(response, '請求失敗');
    abortSignal?.throwIfAborted();
    throw new Error(message);
  }
  const data = (await response.json()) as T;
  abortSignal?.throwIfAborted();
  return data;
}

export function postJson<T = unknown>(
  path: string,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Promise<T> {
  return api<T>(path, undefined, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
  });
}

function closeAllDialogs() {
  roleDialogState.value = null;
  filterDialogColumn.value = null;
  memberNamesDialogState.value = null;
  statusDialogAccount.value = null;
  sdpEditRow.value = null;
}

function resetSearchFields() {
  memberField.value = emptySearchField();
  psField.value = emptySearchField();
  groupField.value = emptySearchField();
}

function clearQueryResults(message: string) {
  queryStatusText.value = message;
  accountRows.value = [];
  totalAccounts.value = 0;
  pageCount.value = 1;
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
    clearQueryResults('');
    page.value = 1;
    columnFilters.value = {};
    sortDir.value = 'asc';
    resetSearchFields();
    closeAllDialogs();
    sdpRows.value = [];
    sdpProfiles.value = {};
    sdpStatusText.value = '';
    datasetResetSeq.value += 1;
  });
}

function waitWhileHidden(abortSignal: AbortSignal): Promise<void> {
  if (!document.hidden) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      document.removeEventListener('visibilitychange', onVisible);
      abortSignal.removeEventListener('abort', done);
      resolve();
    };
    const onVisible = () => { if (!document.hidden) done(); };
    document.addEventListener('visibilitychange', onVisible);
    abortSignal.addEventListener('abort', done, { once: true });
  });
}

async function pollCollection(abortSignal: AbortSignal) {
  let lastRun: CollectionProgress | null = null;
  while (!abortSignal.aborted) {
    await waitWhileHidden(abortSignal);
    if (abortSignal.aborted) return;
    try {
      const { progress, now } = await api<{ progress: CollectionProgress | null; now: number }>(
        '/api/status',
        new URLSearchParams({ progress: '1' }),
        { signal: AbortSignal.timeout(8000) },
      );
      if (abortSignal.aborted) return;
      collectionProgress.value = progress ? { progress, now, error: '' } : null;
      const finished = Boolean(progress && progress.status !== 'RUNNING');
      if (lastRun?.status === 'RUNNING' && (finished || lastRun.startedAt !== progress?.startedAt)) {
        void refreshStatus();
      }
      lastRun = progress;
    } catch {
      if (abortSignal.aborted) return;
      collectionProgress.value = { progress: null, now: Date.now(), error: '暫時無法取得採集進度，正在重新連線' };
    }
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { abortSignal.removeEventListener('abort', done); resolve(); }, 3000);
      const done = () => { clearTimeout(timer); resolve(); };
      abortSignal.addEventListener('abort', done, { once: true });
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
      scheduleStatusText.value = errorMessage(error, '無法取得狀態');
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
    for (const filter of SNAPSHOT_FILTERS) {
      if (filter.signal.value) params.set(filter.param, filter.signal.value);
    }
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
    batch(() => clearQueryResults('目前沒有已完成的快照'));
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
    batch(() => clearQueryResults(errorMessage(error, '查詢失敗')));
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
      snapshotMessage.value = errorMessage(error, '無法載入摘要');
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
    if (version === sdpVersion) sdpStatusText.value = errorMessage(error, '載入失敗');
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
    closeAllDialogs();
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
  const abortSignal = explorerRequests?.signal;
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
    if (!abortSignal?.aborted) {
      queryStatusText.value = errorMessage(error, '無法載入快照清單');
    }
  }
}

export async function exportQuery(format: 'csv' | 'xlsx') {
  const snapshot = selectedDatasetId.value;
  const sessionSignal = explorerRequests?.signal;
  exportingFormat.value = format;
  try {
    const { response, abortSignal } = await apiFetch(`/api/export.${format}`, buildQueryParams());
    if (!response.ok) {
      const message = await readErrorMessage(response, '匯出失敗');
      abortSignal?.throwIfAborted();
      throw new Error(message);
    }
    const blob = await response.blob();
    abortSignal?.throwIfAborted();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `vmgs_${snapshot}_${formatExportTimestamp()}.${format}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    if (!sessionSignal?.aborted) {
      queryStatusText.value = errorMessage(error, '匯出失敗');
    }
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
    resetSearchFields();
    for (const filter of SNAPSHOT_FILTERS) {
      filter.signal.value = filter.param === 'principal_source' && selected && !selected.diagnostics?.principalSourceRecorded
        ? ''
        : filter.defaultValue;
    }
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
