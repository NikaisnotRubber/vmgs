import { batch, computed, signal } from 'hono/jsx/signal';
import type { Signal } from 'hono/jsx/signal';
import { getSessionSignal, readResponseError, rpc, unwrap } from '../api.ts';
import { errorMessage, fixedKeys, formatExportTimestamp, optionalKeys } from '../format.ts';
import { readStorage, writeStorage } from '../storage.ts';
import { mergeSearchTerms, splitSearchTerms } from '../../src/search-shared.ts';
import type { AccountGroupRow, BgOption, ColumnFilter, MatchMode } from '../types.ts';
import {
  datasets,
  onDatasetChanged,
  onDatasetLoaded,
  onDatasetLoadError,
  selectedDatasetId,
  source,
} from './dataset.ts';
import { onSessionReset, sessionStatus } from './session.ts';

export interface SearchFieldState {
  text: string;
  mode: MatchMode;
  tags: string[];
}

const emptySearchField = (): SearchFieldState => ({ text: '', mode: 'like', tags: [] });

const memberField = signal<SearchFieldState>(emptySearchField());
const psField = signal<SearchFieldState>(emptySearchField());
const groupField = signal<SearchFieldState>(emptySearchField());
export const bgFilter = signal<BgOption | ''>('');

export const SEARCH_FIELDS = [
  { key: 'member', id: 'filter-member', labelKey: 'member_name', placeholder: '輸入帳號（Enter／逗號新增多筆）', signal: memberField },
  { key: 'ps', id: 'filter-ps', labelKey: 'ps_computer_name', placeholder: '例如 VM-APP-（Enter／逗號新增）', signal: psField },
  { key: 'group', id: 'filter-group', labelKey: 'group_name', placeholder: '例如 G-APP-RDP（Enter／逗號新增）', signal: groupField },
] as const;

const objectClass = signal('');
const principalSource = signal('ActiveDirectory');
const accessPolicyType = signal('Remote Desktop Access');
const policyMatchStatus = signal('mixed');
const targetMatchStatus = signal('matched_exact');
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
  return optionalKeys.filter(key => readStorage('vmgs.column.' + key) === '1');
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
  for (const spec of SEARCH_FIELDS) {
    if (spec.signal.value.text.trim() || spec.signal.value.tags.length) count++;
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

let queryVersion = 0;
let profileQueue: Promise<unknown> = Promise.resolve();

export function enqueueProfileLookup<T>(work: () => Promise<T>): Promise<T> {
  const next = profileQueue.then(work, work);
  profileQueue = next.catch(() => {});
  return next;
}

function resetSearchFields() {
  for (const spec of SEARCH_FIELDS) spec.signal.value = emptySearchField();
  bgFilter.value = '';
}

function clearQueryResults(message: string) {
  queryStatusText.value = message;
  accountRows.value = [];
  totalAccounts.value = 0;
  pageCount.value = 1;
}

onSessionReset(() => {
  ++queryVersion;
  clearQueryResults('');
  page.value = 1;
  columnFilters.value = {};
  sortDir.value = 'asc';
  resetSearchFields();
});

onDatasetChanged(selected => {
  page.value = 1;
  columnFilters.value = {};
  if (selected && !selected.diagnostics?.principalSourceRecorded) principalSource.value = '';
});

onDatasetLoaded(() => runQuery());

onDatasetLoadError(message => {
  queryStatusText.value = message;
});

export function buildQueryRecord(): Record<string, string> {
  const query: Record<string, string> = {};
  if (selectedDatasetId.value) query.dataset = selectedDatasetId.value;
  for (const spec of SEARCH_FIELDS) {
    const field = spec.signal.value;
    const terms = mergeSearchTerms(field.tags, splitSearchTerms(field.text));
    if (terms.length) query[spec.key] = terms.join(',');
    query[spec.key + '_mode'] = field.mode;
  }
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
      const message = await readResponseError(response, '匯出失敗');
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
  writeStorage('vmgs.column.' + key, checked ? '1' : '0');
  const current = visibleOptionalCols.value;
  visibleOptionalCols.value = checked
    ? (current.includes(key) ? current : [...current, key])
    : current.filter(item => item !== key);
}
