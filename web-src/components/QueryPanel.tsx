import { batch, signal } from 'hono/jsx/signal';
import type { Signal } from 'hono/jsx/signal';
import { enableTableSelection } from '../table-selection.ts';
import {
  accessPolicyType,
  accountKeys,
  accountRows,
  activeFilterCount,
  api,
  badgeTone,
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
  monoKeys,
  objectClass,
  optionalKeys,
  optionsOpen,
  page,
  pageCount,
  pageSize,
  policyMatchStatus,
  principalSource,
  profileEnabled,
  psField,
  queryStatusText,
  refreshSummary,
  resetQueryForm,
  roleDialogState,
  runQuery,
  selectedDatasetId,
  sortDir,
  source,
  statusDialogAccount,
  targetMatchStatus,
  toggleOptionalColumn,
  totalAccounts,
  visibleCols,
  visibleOptionalCols,
} from '../store.ts';
import type { SearchFieldState } from '../store.ts';
import type { AccountGroupRow, GrantRelation, MatchMode, ProfileData, SourceKind } from '../types.ts';
import { ChevronIcon, DownloadIcon } from './Icons.tsx';

function splitTerms(value: string): string[] {
  return value.split(/[,，\n]/).map(part => part.trim()).filter(Boolean);
}

function mergeTags(existing: string[], additions: string[]): string[] {
  const next = [...existing];
  for (const val of additions) {
    if (!next.some(item => item.toLowerCase() === val.toLowerCase())) next.push(val);
  }
  return next;
}

function commitField(fieldSignal: Signal<SearchFieldState>, all = false) {
  const cur = fieldSignal.peek();
  if (cur.mode !== 'multi') return;
  const parts = cur.text.split(/[,，\n]/);
  const tail = all ? '' : (parts.pop() ?? '');
  const tags = mergeTags(cur.tags, splitTerms(parts.join(',')));
  fieldSignal.value = { ...cur, text: tail, tags };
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
    const prev = fieldSignal.peek();
    if (nextMode === 'multi') {
      fieldSignal.value = {
        mode: 'multi',
        tags: mergeTags(prev.tags, splitTerms(prev.text)),
        text: '',
      };
    } else {
      fieldSignal.value = {
        mode: nextMode,
        tags: [],
        text: [...prev.tags, prev.text].filter(Boolean).join(','),
      };
    }
  };

  const onInput = (event: Event) => {
    const input = event.currentTarget as HTMLInputElement;
    const prev = fieldSignal.peek();
    const isComposing = (event as InputEvent).isComposing;
    if (prev.mode === 'multi' && !isComposing && /[,，\n]/.test(input.value)) {
      const parts = input.value.split(/[,，\n]/);
      const tail = parts.pop() ?? '';
      fieldSignal.value = { ...prev, text: tail, tags: mergeTags(prev.tags, splitTerms(parts.join(','))) };
    } else {
      fieldSignal.value = { ...prev, text: input.value };
    }
  };

  const onPaste = (event: ClipboardEvent) => {
    const prev = fieldSignal.peek();
    const text = event.clipboardData?.getData('text');
    if (prev.mode !== 'multi' || !text || !/[,，\n]/.test(text)) return;
    event.preventDefault();
    const input = event.currentTarget as HTMLInputElement;
    const start = input.selectionStart ?? prev.text.length;
    const end = input.selectionEnd ?? prev.text.length;
    const combined = prev.text.slice(0, start) + text + prev.text.slice(end);
    fieldSignal.value = { ...prev, text: '', tags: mergeTags(prev.tags, splitTerms(combined)) };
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
          class={`mode-select${cur.mode === 'multi' ? ' mode-select-active' : ''}`}
          aria-label={`${label}比對模式`}
          value={cur.mode}
          onChange={onModeChange}
        >
          <option value="like">模糊</option>
          <option value="exact">精確</option>
          <option value="multi">多值</option>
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
          placeholder={cur.mode === 'multi' ? '逗號分隔，可貼上多筆' : placeholder}
          value={cur.text}
          onInput={onInput}
          onCompositionEnd={() => commitField(fieldSignal)}
          onKeyDown={(event: KeyboardEvent) => {
            if (event.key === 'Enter' && event.isComposing) event.preventDefault();
          }}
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
        const path = account.relations.some(row => row.record_source === 'snapshot') ? '/api/snapshot/users' : '/api/sdp/users';
        const { users } = await api<{ users: Record<string, ProfileData | null> }>(path, undefined, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dataset, accounts: [account.user_key] }),
        });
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
        [...new Set(rels.map(r => r[k]).filter(v => v != null))].map(v => displayValues[String(v)] ?? String(v)).join(', ');
      const cellTexts = keys.map(k => {
        if ((accountKeys as readonly string[]).includes(k)) {
          const val = account[k];
          if (Array.isArray(val)) return val.join(', ');
          if (k === 'sdp_updated_at' || k === 'reinstated_time') return fmt(val);
          return cellValue(val);
        }
        if (k === 'ps_computer_name') return vmDisplay;
        if (k === 'imported_at') return [...new Set(rels.map(item => fmt(item.imported_at)).filter(Boolean))].join(', ');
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

function singleRawValue(relations: GrantRelation[], key: string): string | null {
  const uniq = [...new Set(relations.map(r => r[key]).filter(v => v != null))];
  return uniq.length === 1 ? String(uniq[0]) : null;
}

export function QueryPanel() {
  const keys = visibleCols.value;
  const accounts = accountRows.value;
  const { rows: groupedRows, copyRows } = buildGroupedRows(accounts, keys);
  const filters = columnFilters.value;
  const currentSort = sortDir.value;
  const currentPage = page.value;
  const maxPage = pageCount.value;
  const total = totalAccounts.value;
  const sdpOnly = source.value === 'sdp';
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

  const attachSelection = (table: HTMLTableElement | null) => {
    if (!table || !copyRows.length) return;
    return enableTableSelection(table, copyRows);
  };

  let memberNamesKey = 0;

  return (
    <section id="query" class="panel-stack" aria-labelledby="query-title">
      <div class="card filter-card">
        <div class="sr-only"><h2 id="query-title">授權查詢</h2></div>
        <search>
          <form id="query-form" aria-labelledby="query-title" onSubmit={onSubmit}>
            <div class="search-grid">
              <SearchField id="filter-member" label={labels.member_name} placeholder="輸入帳號…" fieldSignal={memberField} />
              <SearchField id="filter-ps" label={labels.ps_computer_name} placeholder="例如 VM-APP-" fieldSignal={psField} />
              <SearchField id="filter-group" label={labels.group_name} placeholder="例如 G-APP-RDP" fieldSignal={groupField} />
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
                  aria-expanded={String(showOptions)}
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
                {total > 0 && (
                  <>
                    <button
                      id="csv"
                      type="button"
                      class="btn btn-secondary btn-sm"
                      disabled={exporting === 'csv'}
                      onClick={() => void exportQuery('csv')}
                    >
                      <DownloadIcon />
                      <span>匯出 CSV</span>
                    </button>
                    <button
                      id="xlsx"
                      type="button"
                      class="btn btn-secondary btn-sm"
                      disabled={exporting === 'xlsx'}
                      onClick={() => void exportQuery('xlsx')}
                    >
                      <DownloadIcon />
                      <span>匯出 XLSX</span>
                    </button>
                  </>
                )}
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
                        value={source.value}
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
                  <div class="field">
                    <label for="object-class">RDP 直接成員類型</label>
                    <select
                      id="object-class"
                      disabled={sdpOnly}
                      value={objectClass.value}
                      onChange={(e: Event) => { objectClass.value = (e.currentTarget as HTMLSelectElement).value; }}
                    >
                      <option value="">全部</option>
                      <option value="GROUP">群組</option>
                      <option value="USER">使用者</option>
                    </select>
                  </div>
                  <div class="field">
                    <label for="principal-source">PrincipalSource</label>
                    <select
                      id="principal-source"
                      disabled={sdpOnly}
                      value={principalSource.value}
                      onChange={(e: Event) => { principalSource.value = (e.currentTarget as HTMLSelectElement).value; }}
                    >
                      <option value="">全部</option>
                      <option value="ActiveDirectory">ActiveDirectory</option>
                      <option value="Local">Local</option>
                    </select>
                  </div>
                  <div class="field">
                    <label for="access-role-type">Access Role Type</label>
                    <select
                      id="access-role-type"
                      disabled={sdpOnly}
                      value={accessPolicyType.value}
                      onChange={(e: Event) => { accessPolicyType.value = (e.currentTarget as HTMLSelectElement).value; }}
                    >
                      <option value="">全部</option>
                      <option value="Remote Desktop Access">Remote Desktop Access</option>
                      <option value="Overlay Network Access">Overlay Network Access</option>
                    </select>
                  </div>
                  <div class="field">
                    <label for="policy-status">Policy 全部目標比對</label>
                    <select
                      id="policy-status"
                      disabled={sdpOnly}
                      value={policyMatchStatus.value}
                      onChange={(e: Event) => { policyMatchStatus.value = (e.currentTarget as HTMLSelectElement).value; }}
                    >
                      <option value="">全部</option>
                      <option value="matched">全部吻合</option>
                      <option value="mixed">至少一個吻合</option>
                      <option value="orphan">全無吻合</option>
                      <option value="empty">無目標</option>
                    </select>
                  </div>
                  <div class="field">
                    <label for="target-status">目標比對</label>
                    <select
                      id="target-status"
                      disabled={sdpOnly}
                      value={targetMatchStatus.value}
                      onChange={(e: Event) => { targetMatchStatus.value = (e.currentTarget as HTMLSelectElement).value; }}
                    >
                      <option value="">全部</option>
                      <option value="matched_exact">原名吻合</option>
                      <option value="matched_normalized">端點 ID 或正規化吻合</option>
                      <option value="orphan">快照中無對應 VM</option>
                    </select>
                  </div>
                  <div class="field">
                    <label for="page-size">每頁帳號數</label>
                    <select
                      id="page-size"
                      value={pageSize.value}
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
                  <input
                    type="checkbox"
                    checked={includeItAdmin.value}
                    onChange={(e: Event) => { includeItAdmin.value = (e.currentTarget as HTMLInputElement).checked; }}
                  />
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

      <div class="card table-card">
        <div class="table-region" role="region" aria-labelledby="query-caption" tabIndex={0}>
          <table id="query-table" ref={attachSelection}>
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
                              {isLocal ? (
                                <button
                                  type="button"
                                  class={`badge badge-${tone || 'muted'} badge-btn mono`}
                                  onClick={() => { statusDialogAccount.value = item.account; }}
                                >
                                  {item.account.status}
                                </button>
                              ) : (
                                <span class={`badge badge-${tone || 'muted'} mono`}>{item.account.status}</span>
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

                      const rawSingle = (key === 'policy_match_status' || key === 'target_match_status' || key === 'record_source')
                        ? singleRawValue(item.relations, key)
                        : null;
                      const tone = rawSingle ? badgeTone(rawSingle) : '';

                      return (
                        <td key={key} class={classes} title={text || undefined}>
                          {tone && text ? (
                            <span class={`badge badge-${tone}`}>{text}</span>
                          ) : (
                            <span>{text || '-'}</span>
                          )}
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
    </section>
  );
}
