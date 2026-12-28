import { batch, computed, signal } from 'hono/jsx/signal';
import type { Signal } from 'hono/jsx/signal';
import { SEARCH_TERM_DELIMITER } from '../../src/search-shared.ts';
import { bindCheck, bindSelect } from '../signals.ts';
import { bindTableSelection } from '../table-selection.ts';
import {
  accountKeys,
  accountRows,
  activeFilterCount,
  badgeTone,
  BG_OPTIONS,
  bgFilter,
  booleanFlagKeys,
  canEditStatus,
  cellValue,
  columnFilters,
  displayValues,
  enqueueProfileLookup,
  exportQuery,
  exportingFormat,
  filterDialogColumn,
  filterableKeys,
  fmt,
  groupField,
  includeItAdmin,
  labels,
  localOperations,
  memberField,
  memberNamesDialogState,
  mergeSearchTerms,
  monoKeys,
  optionalKeys,
  optionsOpen,
  page,
  pageCount,
  pageSize,
  profileEnabled,
  psField,
  queryStatusText,
  refreshSummary,
  resetQueryForm,
  roleDialogState,
  rpc,
  runQuery,
  selectedDatasetId,
  sessionStatus,
  SNAPSHOT_FILTERS,
  sortDir,
  source,
  splitSearchTerms,
  statusDialogAccount,
  toggleOptionalColumn,
  totalAccounts,
  unwrap,
  visibleCols,
  visibleOptionalCols,
} from '../store.ts';
import type { SearchFieldState } from '../store.ts';
import type { AccountGroupRow, BgOption, GrantRelation, MatchMode, ProfileData, SourceKind } from '../types.ts';
import { StatusBadge } from './DataTable.tsx';
import { ChevronIcon, DownloadIcon } from './Icons.tsx';

const EXPORT_FORMATS: readonly { format: 'csv' | 'xlsx'; label: string }[] = [
  { format: 'csv', label: '匯出 CSV' },
  { format: 'xlsx', label: '匯出 XLSX' },
];
let memberNamesKey = 0;

function splitInputToTags(cur: SearchFieldState, rawText: string, all = false): SearchFieldState {
  const parts = rawText.split(SEARCH_TERM_DELIMITER);
  const tail = all ? '' : (parts.pop() ?? '');
  return { ...cur, text: tail, tags: mergeSearchTerms(cur.tags, splitSearchTerms(parts.join(','))) };
}

function commitField(fieldSignal: Signal<SearchFieldState>, all = false) {
  const cur = fieldSignal.peek();
  if (!cur.text.trim() && !SEARCH_TERM_DELIMITER.test(cur.text)) return;
  fieldSignal.value = splitInputToTags(cur, cur.text, all);
}

function SearchField({
  id,
  label,
  placeholder,
  fieldSignal,
}: {
  id: string;
  label: string;
  placeholder: string;
  fieldSignal: Signal<SearchFieldState>;
}) {
  const cur = fieldSignal.value;

  const onModeChange = (event: Event) => {
    const nextMode = (event.currentTarget as HTMLSelectElement).value as MatchMode;
    fieldSignal.value = { ...fieldSignal.peek(), mode: nextMode };
  };

  const onInput = (event: Event) => {
    const input = event.currentTarget as HTMLInputElement;
    const prev = fieldSignal.peek();
    const isComposing = (event as InputEvent).isComposing;
    fieldSignal.value = !isComposing && SEARCH_TERM_DELIMITER.test(input.value)
      ? splitInputToTags(prev, input.value)
      : { ...prev, text: input.value };
  };

  const onPaste = (event: ClipboardEvent) => {
    const prev = fieldSignal.peek();
    const text = event.clipboardData?.getData('text');
    if (!text || !SEARCH_TERM_DELIMITER.test(text)) return;
    event.preventDefault();
    const input = event.currentTarget as HTMLInputElement;
    const start = input.selectionStart ?? prev.text.length;
    const end = input.selectionEnd ?? prev.text.length;
    const combined = prev.text.slice(0, start) + text + prev.text.slice(end);
    fieldSignal.value = { ...prev, text: '', tags: mergeSearchTerms(prev.tags, splitSearchTerms(combined)) };
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      if (event.isComposing) {
        event.preventDefault();
        return;
      }
      const prev = fieldSignal.peek();
      if (prev.text.trim()) {
        event.preventDefault();
        fieldSignal.value = splitInputToTags(prev, prev.text, true);
      }
      return;
    }
    if (event.key === 'Backspace') {
      const prev = fieldSignal.peek();
      if (!prev.text && prev.tags.length) {
        fieldSignal.value = { ...prev, tags: prev.tags.slice(0, -1) };
      }
    }
  };

  const removeTag = (target: string) => {
    const prev = fieldSignal.peek();
    fieldSignal.value = { ...prev, tags: prev.tags.filter(item => item !== target) };
  };

  return (
    <div class="field search-field">
      <label for={id}>{label}</label>
      <div class="input-combo">
        <select
          class={`mode-select${cur.mode === 'exact' ? ' mode-select-active' : ''}`}
          aria-label={`${label}比對模式`}
          value={cur.mode}
          onChange={onModeChange}
        >
          <option value="like">模糊</option>
          <option value="exact">精確</option>
        </select>
        {cur.tags.map(tag => (
          <span key={tag} class="chip mono">
            <span>{tag}</span>
            <button type="button" class="chip-remove" aria-label={`移除 ${tag}`} onClick={() => removeTag(tag)}>
              ×
            </button>
          </span>
        ))}
        <input
          id={id}
          type="text"
          class="combo-input mono"
          maxLength={8000}
          spellCheck={false}
          placeholder={cur.tags.length ? '按 Enter 或逗號繼續新增…' : placeholder}
          value={cur.text}
          onInput={onInput}
          onCompositionEnd={() => commitField(fieldSignal)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
      </div>
    </div>
  );
}

function ProfileDisclosure({ account }: { account: AccountGroupRow }) {
  const open = signal(false);
  const state = signal<'idle' | 'queued' | 'loading' | 'loaded' | 'error'>('idle');
  const profile = signal<ProfileData | null>(null);

  const load = () => {
    if (!profileEnabled.peek() || state.peek() === 'queued' || state.peek() === 'loading' || state.peek() === 'loaded') return;
    state.value = 'queued';
    const dataset = selectedDatasetId.peek();
    void enqueueProfileLookup(async () => {
      if (!open.peek() || dataset !== selectedDatasetId.peek()) {
        state.value = 'idle';
        return;
      }
      state.value = 'loading';
      try {
        const isSnapshot = account.relations.some(row => row.record_source === 'snapshot');
        const payload = { json: { dataset, accounts: [account.user_key] } };
        const { users } = await unwrap(
          isSnapshot ? rpc.api.snapshot.users.$post(payload) : rpc.api.sdp.users.$post(payload),
        );
        if (dataset !== selectedDatasetId.peek()) return;
        const found = users[account.user_key];
        if (!found) throw new Error('人員資料暫不可用。');
        batch(() => {
          profile.value = found;
          state.value = 'loaded';
        });
      } catch {
        if (dataset === selectedDatasetId.peek()) state.value = 'error';
      }
    });
  };

  const onToggle = (event: Event) => {
    const details = event.currentTarget as HTMLDetailsElement;
    open.value = details.open;
    if (details.open) load();
  };

  const p = profile.value;
  const st = state.value;

  return (
    <details class="profile" onToggle={onToggle}>
      <summary>人員資料</summary>
      <div role="status" class="profile-card">
        {st === 'queued' && <p class="muted-text">等待查詢…</p>}
        {st === 'loading' && <p class="muted-text">正在查詢人員資料…</p>}
        {(st === 'idle' || st === 'loaded' || st === 'error') && (
          <dl>
            <dt>AD Name</dt><dd class="mono">{p?.name || '-'}</dd>
            <dt>FirstName</dt><dd>{p?.firstName || '-'}</dd>
            <dt>LastName</dt><dd>{p?.lastName || '-'}</dd>
            <dt>Mail</dt><dd class="mono">{p?.email || '-'}</dd>
            <dt>來源 BG</dt><dd class="mono">{p?.bg || account.source_bg || '-'}</dd>
            <dt>來源 BU</dt><dd class="mono">{p?.bu || account.source_bu || '-'}</dd>
            <dt>NB Hostname</dt><dd class="mono">{account.nb_hostnames?.join(', ') || '-'}</dd>
          </dl>
        )}
        {st === 'error' && (
          <div class="profile-retry">
            <span>人員資料暫不可用。</span>
            <button type="button" class="btn btn-secondary btn-xs" onClick={load}>重試</button>
          </div>
        )}
      </div>
    </details>
  );
}

interface GroupedRowModel {
  account: AccountGroupRow;
  relations: GrantRelation[];
  vmDisplay: string;
  unmatched: boolean;
  isFirstForAccount: boolean;
  accountVmCount: number;
  cellTexts: string[];
}

function readField(record: object, key: string): unknown {
  return Object.hasOwn(record, key) ? (record as Record<string, unknown>)[key] : undefined;
}

function buildGroupedRows(accounts: AccountGroupRow[], keys: string[]): { rows: GroupedRowModel[]; copyRows: string[][] } {
  const rows: GroupedRowModel[] = [];
  const copyRows: string[][] = [];
  for (const account of accounts) {
    const vms = new Map<string, GrantRelation[]>();
    for (const rel of account.relations) {
      const vmKey = rel.resolved_vm_key ?? rel.target_server_key ?? rel.ps_computer_name?.toLowerCase() ?? '';
      let bucket = vms.get(vmKey);
      if (!bucket) {
        bucket = [];
        vms.set(vmKey, bucket);
      }
      bucket.push(rel);
    }
    let first = true;
    for (const rels of vms.values()) {
      const unmatched = rels.every(r => !r.matched);
      const vmDisplay = rels[0].ps_computer_name ?? rels[0].target_server_raw ?? '';
      const combined = (k: string) =>
        [...new Set(rels.map(r => readField(r, k)).filter(v => v != null))].map(v => displayValues[String(v)] ?? String(v)).join(', ');
      const cellTexts = keys.map(k => {
        if ((accountKeys as readonly string[]).includes(k)) {
          const val = readField(account, k);
          if (Array.isArray(val)) return val.join(', ');
          if (k === 'sdp_updated_at') return fmt(val);
          return cellValue(val);
        }
        if (k === 'ps_computer_name') return vmDisplay;
        if (k === 'imported_at') return [...new Set(rels.map(item => fmt(item.imported_at)).filter(Boolean))].join(', ');
        if (booleanFlagKeys.has(k)) {
          if (rels.some(r => readField(r, k) === true)) return '✓';
          return k === 'is_admin' && rels.some(r => r.is_admin == null) ? '未知' : '';
        }
        return combined(k);
      });
      copyRows.push(cellTexts);
      rows.push({
        account,
        relations: rels,
        vmDisplay,
        unmatched,
        isFirstForAccount: first,
        accountVmCount: vms.size,
        cellTexts,
      });
      first = false;
    }
  }
  return { rows, copyRows };
}

function singleRawValue(relations: GrantRelation[], key: 'policy_match_status' | 'target_match_status' | 'record_source'): string | null {
  const uniq = [...new Set(relations.map(r => r[key]).filter(v => v != null))];
  return uniq.length === 1 ? String(uniq[0]) : null;
}

function QueryForm() {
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
                <span class="filter-count-pill" role="status">{`已啟用 ${activeCount} 項篩選`}</span>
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

function QueryResultsTable() {
  const keys = visibleCols.value;
  const accounts = accountRows.value;
  const { rows: groupedRows, copyRows } = buildGroupedRows(accounts, keys);
  const filters = columnFilters.value;
  const currentSort = sortDir.value;
  const currentPage = page.value;
  const maxPage = pageCount.value;
  const total = totalAccounts.value;
  const isLocal = localOperations.value;
  const statusEditable = canEditStatus.value;

  const toggleSort = () => {
    batch(() => {
      sortDir.value = sortDir.peek() === 'asc' ? 'desc' : 'asc';
      page.value = 1;
    });
    void runQuery();
  };

  const goToPage = (nextPage: number) => {
    page.value = nextPage;
    void runQuery();
  };

  const tableRef = bindTableSelection(() => copyRows);

  return (
    <div class="card table-card">
        <div class="table-region" role="region" aria-labelledby="query-caption" tabIndex={0}>
          <table id="query-table" ref={tableRef}>
            <caption id="query-caption">Policy 與 Windows RDP 授權</caption>
            <thead>
              <tr>
                {keys.map(key => {
                  const isFiltered = Object.hasOwn(filters, key);
                  return (
                    <th
                      key={key}
                      scope="col"
                      aria-sort={key === 'member_name' ? (currentSort === 'asc' ? 'ascending' : 'descending') : undefined}
                    >
                      <div class="th-inner">
                        {key === 'member_name' ? (
                          <button
                            type="button"
                            class="sort-btn"
                            aria-description="可排序"
                            onClick={toggleSort}
                          >
                            <span>{labels[key]}</span>
                            <span class="sort-icon" aria-hidden="true" />
                          </button>
                        ) : (
                          <span class="th-label">{labels[key] ?? key}</span>
                        )}
                        {filterableKeys.has(key) && (
                          <button
                            type="button"
                            class={`filter-btn${isFiltered ? ' filter-btn-active' : ''}`}
                            data-column={key}
                            aria-label={`${labels[key]}${isFiltered ? ' 已套用篩選' : ' 篩選'}`}
                            onClick={() => { filterDialogColumn.value = key; }}
                          >
                            {isFiltered ? '已篩選' : '篩選'}
                          </button>
                        )}
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {!groupedRows.length ? (
                <tr>
                  <td colSpan={Math.max(1, keys.length)} class="empty-cell">沒有資料</td>
                </tr>
              ) : (
                groupedRows.map((item, rIdx) => (
                  <tr key={`${item.account.user_key}-${rIdx}`} class={item.unmatched ? 'row-unmatched' : undefined}>
                    {keys.map((key, cIdx) => {
                      const text = item.cellTexts[cIdx];
                      if ((accountKeys as readonly string[]).includes(key)) {
                        if (!item.isFirstForAccount) return null;
                        if (key === 'member_name') {
                          return (
                            <th
                              key={key}
                              scope="row"
                              rowSpan={item.accountVmCount}
                              class="account-cell"
                              title={item.account.user_key}
                            >
                              <div class="account-head">
                                <span class="mono account-name">{text || '-'}</span>
                                <span class="account-vm-count">{`${item.accountVmCount} 台 VM 關聯`}</span>
                              </div>
                              {isLocal && <ProfileDisclosure account={item.account} />}
                            </th>
                          );
                        }
                        if (key === 'status' && item.account.status) {
                          const tone = badgeTone(item.account.status);
                          return (
                            <td key={key} rowSpan={item.accountVmCount} class="account-meta">
                              {statusEditable ? (
                                <button
                                  type="button"
                                  class={`badge badge-${tone || 'muted'} badge-btn mono`}
                                  onClick={() => { statusDialogAccount.value = item.account; }}
                                >
                                  {item.account.status}
                                </button>
                              ) : (
                                <StatusBadge raw={item.account.status} fallbackTone="muted" className="mono" />
                              )}
                            </td>
                          );
                        }
                        return (
                          <td
                            key={key}
                            rowSpan={item.accountVmCount}
                            class={`account-meta${key === 'sdp_request_ids' || key === 'nb_hostnames' ? ' mono' : ''}`}
                            title={text || undefined}
                          >
                            {text || '-'}
                          </td>
                        );
                      }

                      const classes = [
                        item.unmatched ? 'unmatched' : '',
                        monoKeys.has(key) ? 'mono' : '',
                      ].filter(Boolean).join(' ') || undefined;

                      if (key === 'member_names') {
                        const principals = [...new Map(
                          item.relations.filter(rel => rel.rdp_id && rel.vm_id).map(rel => [rel.rdp_id!, rel]),
                        ).values()];
                        return (
                          <td key={key} class={classes}>
                            {principals.length ? (
                              <div class="inline-actions">
                                {principals.map(p => (
                                  <button
                                    key={p.rdp_id!}
                                    type="button"
                                    class="btn btn-secondary btn-xs"
                                    onClick={() => {
                                      memberNamesDialogState.value = { vmId: p.vm_id!, rdpId: p.rdp_id!, key: ++memberNamesKey };
                                    }}
                                  >
                                    查看成員名單
                                  </button>
                                ))}
                              </div>
                            ) : '-'}
                          </td>
                        );
                      }

                      if (key === 'policy_name' && (item.relations.length > 1 || item.relations.some(r => r.record_source === 'sdp_request'))) {
                        const distinctRoles = new Set(item.relations.map(r => r.policy_name)).size;
                        const hasSdp = item.relations.some(r => r.record_source === 'sdp_request');
                        return (
                          <td key={key} class={classes} title={text || undefined}>
                            <button
                              type="button"
                              class={`btn btn-xs ${hasSdp ? 'btn-warn-soft' : 'btn-secondary'}`}
                              onClick={() => { roleDialogState.value = { vm: item.vmDisplay, relations: item.relations }; }}
                            >
                              {distinctRoles > 1 ? `${distinctRoles} 項 Role` : `${text} · 明細`}
                            </button>
                          </td>
                        );
                      }

                      if (booleanFlagKeys.has(key)) {
                        const flagClasses = ['flag-cell', item.unmatched ? 'unmatched' : ''].filter(Boolean).join(' ');
                        return (
                          <td key={key} class={flagClasses} aria-label={text === '未知' ? text : text ? '是' : '否'}>
                            {text === '未知' ? text : text ? <span class="flag-check" aria-hidden="true">✓</span> : ''}
                          </td>
                        );
                      }

                      const rawSingle = (key === 'policy_match_status' || key === 'target_match_status' || key === 'record_source')
                        ? singleRawValue(item.relations, key)
                        : null;

                      return (
                        <td key={key} class={classes} title={text || undefined}>
                          <StatusBadge raw={rawSingle} label={text} />
                          {key === 'ps_computer_name' && item.unmatched && (
                            <span class="badge badge-muted unmatched-tag">Role 未命中</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <footer class="pagination-bar">
          <div class="pagination-info">
            <p id="query-status" role="status">{queryStatusText}</p>
            <span class="copy-hint">拖曳或 Shift+方向鍵選取儲存格以複製至 Excel</span>
          </div>
          {total > 0 && (
            <div class="actions" id="pagination-actions">
              <button id="first" type="button" class="btn btn-secondary btn-sm" disabled={currentPage <= 1} onClick={() => goToPage(1)}>首頁</button>
              <button id="previous" type="button" class="btn btn-secondary btn-sm" disabled={currentPage <= 1} onClick={() => goToPage(currentPage - 1)}>上一頁</button>
              <span class="page-indicator mono">{`${currentPage} / ${maxPage}`}</span>
              <button id="next" type="button" class="btn btn-secondary btn-sm" disabled={currentPage >= maxPage} onClick={() => goToPage(currentPage + 1)}>下一頁</button>
              <button id="last" type="button" class="btn btn-secondary btn-sm" disabled={currentPage >= maxPage} onClick={() => goToPage(maxPage)}>末頁</button>
            </div>
          )}
      </footer>
    </div>
  );
}

export function QueryPanel() {
  return (
    <section id="query" class="panel-stack" aria-labelledby="query-title">
      <QueryForm />
      <QueryResultsTable />
    </section>
  );
}
