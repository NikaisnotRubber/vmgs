import { batch, computed } from 'hono/jsx/signal';
import { BG_OPTIONS } from '../../../src/search-shared.ts';
import { labels, optionalKeys } from '../../format.ts';
import { bindCheck, bindSelect } from '../../signals.ts';
import { refreshSummary, source } from '../../state/dataset.ts';
import {
  activeFilterCount,
  bgFilter,
  columnFilters,
  exportingFormat,
  exportQuery,
  groupField,
  includeItAdmin,
  memberField,
  optionsOpen,
  page,
  pageSize,
  psField,
  resetQueryForm,
  runQuery,
  SNAPSHOT_FILTERS,
  toggleOptionalColumn,
  totalAccounts,
  visibleOptionalCols,
} from '../../state/query.ts';
import { localOperations, sessionStatus } from '../../state/session.ts';
import type { BgOption, SourceKind } from '../../types.ts';
import { ChevronIcon, DownloadIcon } from '../Icons.tsx';
import { commitField, SearchField } from './SearchField.tsx';

const EXPORT_FORMATS: readonly { format: 'csv' | 'xlsx'; label: string }[] = [
  { format: 'csv', label: '匯出 CSV' },
  { format: 'xlsx', label: '匯出 XLSX' },
];

export function QueryForm() {
  const sdpOnly = computed(() => source.value === 'sdp');
  const optionsExpanded = computed(() => String(optionsOpen.value));
  const total = totalAccounts.value;
  const showOptions = optionsOpen.value;
  const activeCount = activeFilterCount.value;
  const exporting = exportingFormat.value;
  const isLocal = localOperations.value;

  const onSubmit = (event: Event) => {
    event.preventDefault();
    batch(() => {
      commitField(memberField, true);
      commitField(psField, true);
      commitField(groupField, true);
      page.value = 1;
    });
    void runQuery();
  };

  return (
    <div class="card filter-card">
      <div class="sr-only"><h2 id="query-title">授權查詢</h2></div>
      <search>
        <form id="query-form" aria-labelledby="query-title" onSubmit={onSubmit}>
          <div class="search-grid">
            <SearchField id="filter-member" label={labels.member_name} placeholder="輸入帳號（Enter／逗號新增多筆）" fieldSignal={memberField} />
            <SearchField id="filter-ps" label={labels.ps_computer_name} placeholder="例如 VM-APP-（Enter／逗號新增）" fieldSignal={psField} />
            <SearchField id="filter-group" label={labels.group_name} placeholder="例如 G-APP-RDP（Enter／逗號新增）" fieldSignal={groupField} />
            <div class="field">
              <label for="filter-bg">BG</label>
              <select
                id="filter-bg"
                class="mono"
                aria-label="依 BG 模糊查詢 Zentera Role"
                value={bgFilter}
                onChange={(event: Event) => {
                  const next = (event.currentTarget as HTMLSelectElement).value as BgOption | '';
                  batch(() => {
                    bgFilter.value = next;
                    page.value = 1;
                  });
                  void runQuery();
                }}
              >
                <option value="">全部</option>
                {BG_OPTIONS.map(option => (
                  <option key={option} value={option}>{option}</option>
                ))}
              </select>
            </div>
            <div class="search-actions">
              <button type="submit" class="btn btn-primary">查詢</button>
              <button type="button" class="btn btn-secondary" onClick={resetQueryForm}>重設</button>
            </div>
          </div>

          <div class="options-bar">
            <div class="options-bar-left">
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                aria-expanded={optionsExpanded}
                onClick={() => { optionsOpen.value = !optionsOpen.peek(); }}
              >
                <ChevronIcon open={showOptions} />
                <span>選項</span>
              </button>
              {activeCount > 0 && (
                <span class="filter-count-pill">{`已啟用 ${activeCount} 項篩選`}</span>
              )}
            </div>

            <div class="options-bar-right">
              {total > 0 && sessionStatus.value?.role !== 'users' && EXPORT_FORMATS.map(({ format, label }) => (
                <button
                  key={format}
                  id={format}
                  type="button"
                  class="btn btn-secondary btn-sm"
                  disabled={exporting === format}
                  onClick={() => void exportQuery(format)}
                >
                  <DownloadIcon />
                  <span>{label}</span>
                </button>
              ))}
            </div>
          </div>

          {showOptions && (
            <div class="advanced-panel">
              <div class="filters">
                {isLocal && (
                  <div class="field" id="source-field">
                    <label for="source">資料來源</label>
                    <select
                      id="source"
                      value={source}
                      onChange={(event: Event) => {
                        const next = (event.currentTarget as HTMLSelectElement).value as SourceKind;
                        batch(() => {
                          source.value = next;
                          columnFilters.value = {};
                          page.value = 1;
                        });
                        void runQuery();
                        void refreshSummary();
                      }}
                    >
                      <option value="all">全部（快照＋SDP 申請）</option>
                      <option value="snapshot">Role／掃描快照</option>
                      <option value="sdp">SDP 申請（未開通）</option>
                    </select>
                  </div>
                )}
                {SNAPSHOT_FILTERS.map(filter => (
                  <div key={filter.id} class="field">
                    <label for={filter.id}>{filter.label}</label>
                    <select id={filter.id} disabled={sdpOnly} {...bindSelect(filter.signal)}>
                      {filter.options.map(([value, label]) => (
                        <option key={value} value={value}>{label}</option>
                      ))}
                    </select>
                  </div>
                ))}
                <div class="field">
                  <label for="page-size">每頁帳號數</label>
                  <select
                    id="page-size"
                    value={pageSize}
                    onChange={(e: Event) => {
                      batch(() => {
                        pageSize.value = (e.currentTarget as HTMLSelectElement).value;
                        page.value = 1;
                      });
                      void runQuery();
                    }}
                  >
                    <option value="25">25</option>
                    <option value="50">50</option>
                    <option value="100">100</option>
                  </select>
                </div>
              </div>

              <label class="check admin-check">
                <input type="checkbox" {...bindCheck(includeItAdmin)} />
                <span>包含 DDP-IT-ADMIN 與 TRA 開頭的 Role</span>
              </label>

              <fieldset id="column-options" class="column-fieldset">
                <legend>顯示其他結果欄位</legend>
                {optionalKeys.map(key => (
                  <label key={key} class="check">
                    <input
                      type="checkbox"
                      id={`column-${key}`}
                      checked={visibleOptionalCols.value.includes(key)}
                      onChange={(e: Event) => toggleOptionalColumn(key, (e.currentTarget as HTMLInputElement).checked)}
                    />
                    <span>{labels[key] ?? key}</span>
                  </label>
                ))}
              </fieldset>
            </div>
          )}
        </form>
      </search>
    </div>
  );
}
