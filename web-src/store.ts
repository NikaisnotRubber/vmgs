import { batch, computed, signal } from 'hono/jsx/signal';
import type { Signal } from 'hono/jsx/signal';
import {
  abortSessionScope,
  configureApiClient,
  EXPIRED_SESSION,
  getSessionSignal,
  readResponseError,
  rpc,
  startSessionScope,
  unwrap,
} from './api.ts';
import {
  errorMessage,
  fixedKeys,
  formatDiagnostics,
  formatExportTimestamp,
  optionalKeys,
} from './format.ts';
import { BG_OPTIONS, mergeSearchTerms, splitSearchTerms } from '../src/search-shared.ts';
import type {
  AccountGroupRow,
  BgOption,
  CollectionProgress,
  ColumnFilter,
  DatasetRow,
  GrantRelation,
  MatchMode,
  PanelId,
  ProfileData,
  SdpRequestRow,
  SessionStatus,
  SourceKind,
  SummaryData,
} from './types.ts';

export * from './format.ts';
export { BG_OPTIONS, mergeSearchTerms, splitSearchTerms } from '../src/search-shared.ts';
export { EXPIRED_SESSION, getSessionSignal as getExplorerSignal, rpc, unwrap } from './api.ts';

// --- Core Session & Navigation Signals ---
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
export const bgFilter = signal<BgOption | ''>('');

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
  ...fixedKeys.filter(key => sessionStatus.value?.role !== 'users' ||
    !['sdp_request_ids', 'sdp_updated_at', 'nb_hostnames', 'loa_start_date', 'loa_end_date'].includes(key)),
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
  if (bgFilter.value) count++;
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

// --- Request Versions & Serialized Profile Queue ---
let queryVersion = 0;
let statusVersion = 0;
let summaryVersion = 0;
let sdpVersion = 0;
let profileQueue: Promise<unknown> = Promise.resolve();

export function enqueueProfileLookup<T>(work: () => Promise<T>): Promise<T> {
  const next = profileQueue.then(work, work);
  profileQueue = next.catch(() => {});
  return next;
}

configureApiClient({
  isLocalOperations: () => localOperations.peek(),
  onUnauthorized: () => showLogin(EXPIRED_SESSION),
});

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
  bgFilter.value = '';
}

function clearQueryResults(message: string) {
  queryStatusText.value = message;
  accountRows.value = [];
  totalAccounts.value = 0;
  pageCount.value = 1;
}

export function showLogin(message = '') {
  abortSessionScope();
  ++queryVersion;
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
    source.value = 'snapshot';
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
      const data = await unwrap(
        rpc.api.status.$get({ query: { progress: '1' } }, { init: { signal: AbortSignal.timeout(8000) } }),
      );
      if (!('progress' in data)) throw new Error('缺少採集進度');
      const { progress, now } = data;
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
  const signalScope = startSessionScope();
  batch(() => {
    sessionStatus.value = session;
    sessionView.value = 'explorer';
    activePanel.value = 'query';
    collectionProgress.value = null;
    logoutStatusText.value = '';
  });
  void refreshStatus().then(() => { if (!signalScope.aborted) return loadDatasets(); });
  if (session.required) void pollCollection(signalScope);
}

export async function loadSession() {
  sessionView.value = 'checking';
  try {
    const session = await unwrap(rpc.api.session.$get());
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
      unwrap(rpc.api.status.$get()),
      unwrap(rpc.api.session.$get()),
    ]);
    if (version !== statusVersion) return;
    if (session.required && !session.username) {
      showLogin(EXPIRED_SESSION);
      return;
    }
    if (!('runs' in data)) throw new Error('缺少採集紀錄');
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
      scheduleStatusText.value = session.role === 'users'
        ? '僅可查看採集狀態，操作採集與排程需要管理員權限。'
        : [schedule, owner].filter(Boolean).join(' · ');
      if (session.role !== 'system_admin' && (activePanel.value === 'access' || activePanel.value === 'limits')) activePanel.value = 'query';
      if (!data.sqlEnabled && activePanel.value === 'sql') activePanel.value = 'query';
      if (!localOperations.value && activePanel.value === 'sdp') activePanel.value = 'query';
    });
  } catch (error) {
    if (version === statusVersion) {
      scheduleStatusText.value = errorMessage(error, '無法取得狀態');
    }
  }
}

export function buildQueryRecord(): Record<string, string> {
  const query: Record<string, string> = {};
  if (selectedDatasetId.value) query.dataset = selectedDatasetId.value;
  const addSearch = (key: string, field: SearchFieldState) => {
    const terms = mergeSearchTerms(field.tags, splitSearchTerms(field.text));
    if (terms.length) query[key] = terms.join(',');
    query[key + '_mode'] = field.mode;
  };
  addSearch('member', memberField.value);
  addSearch('ps', psField.value);
  addSearch('group', groupField.value);
  if (bgFilter.value) query.bg = bgFilter.value;
  query.source = source.value;
  if (source.value !== 'sdp') {
    for (const filter of SNAPSHOT_FILTERS) {
      if (filter.signal.value) query[filter.param] = filter.signal.value;
    }
  }
  query.page_size = pageSize.value;
  if (includeItAdmin.value) query.include_it_admin = '1';
  if (Object.keys(columnFilters.value).length) query.filters = JSON.stringify(columnFilters.value);
  query.sort = 'member_name';
  query.dir = sortDir.value;
  return query;
}

export async function runQuery() {
  const version = ++queryVersion;
  if (!selectedDatasetId.value) {
    batch(() => clearQueryResults('目前沒有已完成的快照'));
    return;
  }
  queryStatusText.value = '正在查詢';
  const query = {
    ...buildQueryRecord(),
    view: 'users',
    page: String(page.value),
  };
  try {
    const data = await unwrap(rpc.api.query.$get({ query }));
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

export async function refreshSummary() {
  const request = ++summaryVersion;
  const id = selectedDatasetId.value;
  const currentSource = source.value;
  const isCurrent = () => request === summaryVersion && currentSource === source.peek() && id === selectedDatasetId.peek();
  summaryData.value = null;
  if (!id) return;
  try {
    const data = await unwrap(rpc.api.summary.$get({ query: { dataset: id, source: currentSource } }));
    if (isCurrent()) summaryData.value = data;
  } catch (error) {
    if (isCurrent()) snapshotMessage.value = errorMessage(error, '無法載入摘要');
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
    const { rows } = await unwrap(rpc.api.sdp.requests.$get({ query: { dataset } }));
    if (version !== sdpVersion || dataset !== selectedDatasetId.value) return;
    batch(() => {
      sdpRows.value = rows;
      sdpStatusText.value = `共 ${rows.length} 筆申請配對`;
    });
    if (profileEnabled.value && rows.length) {
      const accounts = [...new Set(rows.map(row => row.user_key))];
      let missing = 0;
      for (let offset = 0; offset < accounts.length; offset += 100) {
        const { users } = await unwrap(rpc.api.sdp.users.$post({
          json: { dataset, accounts: accounts.slice(offset, offset + 100) },
        }));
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
    refreshSummary(),
    ...(activePanel.value === 'sdp' ? [loadSDP()] : []),
  ]);
}

export async function loadDatasets(preferredId = selectedDatasetId.value) {
  const abortSignal = getSessionSignal();
  try {
    const { datasets: list } = await unwrap(rpc.api.datasets.$get());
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
  const sessionSignal = getSessionSignal();
  exportingFormat.value = format;
  try {
    const query = buildQueryRecord();
    const response = format === 'csv'
      ? await rpc.api['export.csv'].$get({ query })
      : await rpc.api['export.xlsx'].$get({ query });
    if (!response.ok) {
      const message = await readResponseError(response as unknown as Response, '匯出失敗');
      sessionSignal?.throwIfAborted();
      throw new Error(message);
    }
    const blob = await response.blob();
    sessionSignal?.throwIfAborted();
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
