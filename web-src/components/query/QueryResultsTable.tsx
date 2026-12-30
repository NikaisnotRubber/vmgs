import { batch, computed, signal } from 'hono/jsx/signal';
import { rpc, unwrap } from '../../api.ts';
import {
  accountKeySet,
  badgeTone,
  booleanFlagKeys,
  cellValue,
  displayValues,
  filterableKeys,
  fmt,
  labels,
  monoKeys,
} from '../../format.ts';
import { selectedDatasetId } from '../../state/dataset.ts';
import {
  filterDialogColumn,
  memberNamesDialogState,
  roleDialogState,
  statusDialogAccount,
} from '../../state/dialogs.ts';
import {
  accountRows,
  columnFilters,
  enqueueProfileLookup,
  page,
  pageCount,
  queryStatusText,
  runQuery,
  sortDir,
  totalAccounts,
  visibleCols,
} from '../../state/query.ts';
import { canEditStatus, localOperations, profileEnabled } from '../../state/session.ts';
import { bindTableSelection } from '../../table-selection.ts';
import type { AccountGroupRow, GrantRelation, ProfileData } from '../../types.ts';
import { FlagCell, StatusBadge } from '../DataTable.tsx';

let memberNamesKey = 0;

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
      <div class="profile-card">
        {st === 'queued' && <p class="muted-text" role="status">等待查詢…</p>}
        {st === 'loading' && <p class="muted-text" role="status">正在查詢人員資料…</p>}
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
          <div class="profile-retry" role="status">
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
  hasSdp: boolean;
  distinctRoleCount: number;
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
      let unmatched = true;
      let hasSdp = false;
      const roleNames = new Set<string | null>();
      for (const rel of rels) {
        if (rel.matched) unmatched = false;
        if (rel.record_source === 'sdp_request') hasSdp = true;
        roleNames.add(rel.policy_name);
      }
      const vmDisplay = rels[0].ps_computer_name ?? rels[0].target_server_raw ?? '';
      const combined = (k: string) =>
        [...new Set(rels.map(r => readField(r, k)).filter(v => v != null))].map(v => displayValues[String(v)] ?? String(v)).join(', ');
      const cellTexts = keys.map(k => {
        if (accountKeySet.has(k)) {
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
        hasSdp,
        distinctRoleCount: roleNames.size,
        isFirstForAccount: first,
        accountVmCount: vms.size,
        cellTexts,
      });
      first = false;
    }
  }
  return { rows, copyRows };
}

const groupedQueryModel = computed(() => buildGroupedRows(accountRows.value, visibleCols.value));

function singleRawValue(relations: GrantRelation[], key: 'policy_match_status' | 'target_match_status' | 'record_source'): string | null {
  const uniq = [...new Set(relations.map(r => r[key]).filter(v => v != null))];
  return uniq.length === 1 ? String(uniq[0]) : null;
}

export function QueryResultsTable() {
  const keys = visibleCols.value;
  const { rows: groupedRows } = groupedQueryModel.value;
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

  const tableRef = bindTableSelection(() => groupedQueryModel.value.copyRows);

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
                    if (accountKeySet.has(key)) {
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
                        item.relations
                          .filter((rel): rel is GrantRelation & { rdp_id: string; vm_id: string } => Boolean(rel.rdp_id && rel.vm_id))
                          .map(rel => [rel.rdp_id, rel] as const),
                      ).values()];
                      return (
                        <td key={key} class={classes}>
                          {principals.length ? (
                            <div class="inline-actions">
                              {principals.map(p => (
                                <button
                                  key={p.rdp_id}
                                  type="button"
                                  class="btn btn-secondary btn-xs"
                                  onClick={() => {
                                    memberNamesDialogState.value = { vmId: p.vm_id, rdpId: p.rdp_id, key: ++memberNamesKey };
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

                    if (key === 'policy_name' && (item.relations.length > 1 || item.hasSdp)) {
                      return (
                        <td key={key} class={classes} title={text || undefined}>
                          <button
                            type="button"
                            class={`btn btn-xs ${item.hasSdp ? 'btn-warn-soft' : 'btn-secondary'}`}
                            onClick={() => { roleDialogState.value = { vm: item.vmDisplay, relations: item.relations }; }}
                          >
                            {item.distinctRoleCount > 1 ? `${item.distinctRoleCount} 項 Role` : `${text} · 明細`}
                          </button>
                        </td>
                      );
                    }

                    if (booleanFlagKeys.has(key)) {
                      return <FlagCell key={key} value={text} className={item.unmatched ? 'unmatched' : ''} />;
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
