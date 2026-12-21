import { batch, effect, signal } from 'hono/jsx/signal';
import {
  api,
  buildQueryParams,
  cellValue,
  columnFilters,
  displayValues,
  filterDialogColumn,
  fmt,
  labels,
  loadSDP,
  memberNamesDialogState,
  page,
  postJson,
  refreshSummary,
  roleDialogState,
  runQuery,
  sdpEditRow,
  selectedDatasetId,
  snapshotMessage,
  statusDialogAccount,
} from '../store.ts';
import type { AccountStatus, UpdateUserStatusResponse } from '../types.ts';
import { DataTable } from './DataTable.tsx';

function useModalRef(isOpen: boolean, onClosed: () => void) {
  return (dialog: HTMLDialogElement | null) => {
    if (!dialog) return;
    if (isOpen && !dialog.open) dialog.showModal();
    else if (!isOpen && dialog.open) dialog.close();
    const handleClose = () => onClosed();
    dialog.addEventListener('close', handleClose);
    return () => dialog.removeEventListener('close', handleClose);
  };
}

export function RoleDialog() {
  const state = roleDialogState.value;
  const rows = state
    ? state.relations.map(row => [
      row.policy_name,
      row.group_name,
      row.record_source === 'sdp_request' ? 'SDP 申請（未開通）' : 'Role／掃描快照',
      row.request_id,
      row.target_match_status ? (displayValues[row.target_match_status] ?? row.target_match_status) : '',
      row.matched ? '命中' : 'Role 未命中',
    ].map(cellValue))
    : [];

  return (
    <dialog
      id="role-dialog"
      closedby="any"
      aria-labelledby="role-dialog-title"
      ref={useModalRef(Boolean(state), () => { roleDialogState.value = null; })}
    >
      <h2 id="role-dialog-title">{state ? `${state.vm} · Zentera Role` : ''}</h2>
      {state && (
        <DataTable
          caption="VM 關聯明細"
          headers={[labels.policy_name, labels.group_name, labels.record_source, labels.request_id, labels.target_match_status, '篩選結果']}
          rows={rows}
        />
      )}
      <form method="dialog" class="actions dialog-actions">
        <button type="submit" class="btn btn-secondary" autofocus>關閉</button>
      </form>
    </dialog>
  );
}

const filterSearch = signal('');
const filterStatus = signal('');
const filterLoading = signal(false);
const filterCandidates = signal<(string | number | null)[]>([]);
const filterSelected = signal<Set<string | number | null>>(new Set());
const filterMode = signal<'include' | 'exclude'>('exclude');
let filterReqSeq = 0;

export function FilterDialog() {
  const col = filterDialogColumn.value;

  effect(() => {
    const activeCol = filterDialogColumn.value;
    if (!activeCol) return;
    const req = ++filterReqSeq;
    batch(() => {
      filterSearch.value = '';
      filterCandidates.value = [];
      filterSelected.value = new Set();
      filterStatus.value = '載入欄位值…';
      filterLoading.value = true;
      filterMode.value = columnFilters.peek()[activeCol] && 'include' in columnFilters.peek()[activeCol] ? 'include' : 'exclude';
    });
    const params = buildQueryParams();
    params.set('column', activeCol);
    void api<{ values: (string | number | null)[] }>('/api/query/values', params)
      .then(data => {
        if (req !== filterReqSeq || filterDialogColumn.peek() !== activeCol) return;
        const prev = columnFilters.peek()[activeCol];
        const selected = new Set(data.values.filter(v =>
          prev && 'include' in prev ? prev.include.includes(v) : !(prev && 'exclude' in prev && prev.exclude.includes(v)),
        ));
        batch(() => {
          filterCandidates.value = data.values;
          filterSelected.value = selected;
          filterStatus.value = data.values.length ? '' : '沒有符合的欄位值';
          filterLoading.value = false;
        });
      })
      .catch(error => {
        if (req === filterReqSeq && filterDialogColumn.peek() === activeCol) {
          batch(() => {
            filterStatus.value = error instanceof Error ? error.message : '載入失敗';
            filterLoading.value = false;
          });
        }
      });
  });

  const candidates = filterCandidates.value;
  const selected = filterSelected.value;
  const needle = filterSearch.value.toLowerCase();
  const loading = filterLoading.value;
  const allChecked = candidates.length > 0 && selected.size === candidates.length;
  const indeterminate = selected.size > 0 && selected.size < candidates.length;

  const formatOption = (value: string | number | null) =>
    value === null ? '（無資料）' : value === '' ? '（空字串）' : String(value);

  const toggleAll = (checked: boolean) => {
    batch(() => {
      filterMode.value = checked ? 'exclude' : 'include';
      filterSelected.value = new Set(checked ? candidates : []);
    });
  };

  const toggleItem = (value: string | number | null, checked: boolean) => {
    const next = new Set(filterSelected.peek());
    if (checked) next.add(value);
    else next.delete(value);
    filterSelected.value = next;
  };

  const apply = (action: 'apply' | 'clear') => {
    if (!col) return;
    const nextFilters = { ...columnFilters.peek() };
    const mode = filterMode.peek();
    const curSelected = filterSelected.peek();
    const curCandidates = filterCandidates.peek();
    if (action === 'clear' || (mode === 'exclude' && curSelected.size === curCandidates.length)) {
      delete nextFilters[col];
    } else if (mode === 'include') {
      nextFilters[col] = { include: curCandidates.filter(v => curSelected.has(v)) };
    } else {
      nextFilters[col] = { exclude: curCandidates.filter(v => !curSelected.has(v)) };
    }
    batch(() => {
      columnFilters.value = nextFilters;
      page.value = 1;
      filterDialogColumn.value = null;
    });
    void runQuery();
  };

  return (
    <dialog
      id="filter-dialog"
      closedby="any"
      aria-labelledby="filter-dialog-title"
      ref={useModalRef(Boolean(col), () => { filterDialogColumn.value = null; })}
    >
      <h2 id="filter-dialog-title">{col ? `篩選 ${labels[col] ?? col}` : ''}</h2>
      <div class="field">
        <label for="filter-values-search">搜尋欄位值</label>
        <input
          id="filter-values-search"
          type="search"
          value={filterSearch.value}
          onInput={(e: Event) => { filterSearch.value = (e.currentTarget as HTMLInputElement).value; }}
          autofocus
        />
      </div>
      <p id="filter-status" role="status">{filterStatus}</p>
      <label class="check">
        <input
          id="filter-all"
          type="checkbox"
          disabled={loading}
          checked={allChecked}
          ref={(el: HTMLInputElement | null) => { if (el) el.indeterminate = indeterminate; }}
          onChange={(e: Event) => toggleAll((e.currentTarget as HTMLInputElement).checked)}
        />
        <span>全選</span>
      </label>
      <div id="filter-values" class="filter-values">
        {candidates.map((value, idx) => {
          const text = formatOption(value);
          const hidden = needle ? !text.toLowerCase().includes(needle) : false;
          return (
            <label key={idx} class="check" hidden={hidden}>
              <input
                type="checkbox"
                checked={selected.has(value)}
                onChange={(e: Event) => toggleItem(value, (e.currentTarget as HTMLInputElement).checked)}
              />
              <span>{text}</span>
            </label>
          );
        })}
      </div>
      <div class="actions dialog-actions">
        {col && Object.hasOwn(columnFilters.value, col) && (
          <button type="button" class="btn btn-secondary" onClick={() => apply('clear')}>清除篩選</button>
        )}
        <button type="button" class="btn btn-secondary" commandfor="filter-dialog" command="close">取消</button>
        <button type="button" class="btn btn-primary" disabled={loading} onClick={() => apply('apply')}>套用</button>
      </div>
    </dialog>
  );
}

const memberNamesStatus = signal('');
const memberNamesText = signal('');
let memberNamesSeq = 0;

export function MemberNamesDialog() {
  const req = memberNamesDialogState.value;

  effect(() => {
    const current = memberNamesDialogState.value;
    if (!current) return;
    const seq = ++memberNamesSeq;
    batch(() => {
      memberNamesStatus.value = '載入中…';
      memberNamesText.value = '';
    });
    const params = new URLSearchParams({ dataset: selectedDatasetId.peek(), vm_id: current.vmId, rdp_id: current.rdpId });
    void api<{ value: string }>('/api/query/name-list', params)
      .then(result => {
        if (seq === memberNamesSeq && memberNamesDialogState.peek()) {
          batch(() => {
            memberNamesText.value = result.value;
            memberNamesStatus.value = '';
          });
        }
      })
      .catch(error => {
        if (seq === memberNamesSeq && memberNamesDialogState.peek()) {
          memberNamesStatus.value = error instanceof Error ? error.message : '載入失敗';
        }
      });
  });

  return (
    <dialog
      id="member-names-dialog"
      closedby="any"
      aria-labelledby="member-names-title"
      ref={useModalRef(Boolean(req), () => { memberNamesDialogState.value = null; })}
    >
      <h2 id="member-names-title">RPC 展開成員名單</h2>
      <p id="member-names-status" role="status">{memberNamesStatus}</p>
      <textarea id="member-names-value" class="mono" aria-label="RPC 展開成員名單" rows={8} readOnly value={memberNamesText.value} />
      <form method="dialog" class="actions dialog-actions">
        <button type="submit" class="btn btn-secondary" autofocus>關閉</button>
      </form>
    </dialog>
  );
}

const statusDraftValue = signal<AccountStatus>('Active');
const statusDraftStartDate = signal('');
const statusDraftEndDate = signal('');
const statusInitialStartDate = signal('');
const statusInitialEndDate = signal('');
const statusMessage = signal('');
const statusSaving = signal(false);

export function StatusDialog() {
  const account = statusDialogAccount.value;

  effect(() => {
    const target = statusDialogAccount.value;
    if (!target) return;
    const initStart = target.loa_start_date ?? '';
    const initEnd = target.loa_end_date ?? '';
    batch(() => {
      statusDraftValue.value = target.status ?? 'Active';
      statusDraftStartDate.value = initStart;
      statusDraftEndDate.value = initEnd;
      statusInitialStartDate.value = initStart;
      statusInitialEndDate.value = initEnd;
      statusMessage.value = '';
      statusSaving.value = false;
    });
  });

  const val = statusDraftValue.value;
  const draftStart = statusDraftStartDate.value;
  const draftEnd = statusDraftEndDate.value;
  const saving = statusSaving.value;
  const expected = account?.status ?? 'Active';
  const unchanged = expected === val &&
    draftStart === statusInitialStartDate.value &&
    draftEnd === statusInitialEndDate.value;

  const onSubmit = async (event: Event) => {
    event.preventDefault();
    if (!account) return;
    const nextStatus = statusDraftValue.peek();
    const startDate = statusDraftStartDate.peek();
    const endDate = statusDraftEndDate.peek();
    if (nextStatus !== 'Active' && startDate && endDate && startDate > endDate) {
      statusMessage.value = 'LOA Start Date 不可晚於 LOA End Date';
      return;
    }
    statusSaving.value = true;
    statusMessage.value = '儲存中…';
    try {
      const result = await postJson<UpdateUserStatusResponse>('/api/snapshot/user-status', {
        dataset: selectedDatasetId.peek(),
        account: account.user_key,
        expected_status: expected,
        status: nextStatus,
        loa_start_date: nextStatus === 'Active' ? '' : startDate,
        loa_end_date: nextStatus === 'Active' ? '' : endDate,
      });
      snapshotMessage.value = result.ad_sync?.message
        ? `${account.member_name ?? account.user_key}：${result.ad_sync.message}`
        : '';
      statusDialogAccount.value = null;
      await runQuery();
    } catch (error) {
      statusMessage.value = error instanceof Error ? error.message : '儲存失敗';
    } finally {
      statusSaving.value = false;
    }
  };

  return (
    <dialog
      id="status-dialog"
      closedby="closerequest"
      aria-labelledby="status-dialog-title"
      ref={useModalRef(Boolean(account), () => { statusDialogAccount.value = null; })}
      onCancel={(event: Event) => { if (statusSaving.peek()) event.preventDefault(); }}
    >
      <h2 id="status-dialog-title">{account ? `變更 ${account.member_name ?? account.user_key} 狀態` : ''}</h2>
      <form id="user-status-form" onSubmit={onSubmit}>
        <div class="field">
          <label for="user-status-value">Status</label>
          <select
            id="user-status-value"
            disabled={saving}
            value={val}
            onChange={(e: Event) => { statusDraftValue.value = (e.currentTarget as HTMLSelectElement).value as AccountStatus; }}
          >
            <option value="Active">Active</option>
            <option value="Inactive">Inactive</option>
            <option value="Pending">Pending</option>
          </select>
        </div>
        {val !== 'Active' ? (
          <>
            <div class="field" id="user-loa-start-field">
              <label for="user-loa-start-date">LOA Start Date（選填，台北日期）</label>
              <input
                type="date"
                id="user-loa-start-date"
                disabled={saving}
                value={draftStart}
                onInput={(e: Event) => { statusDraftStartDate.value = (e.currentTarget as HTMLInputElement).value; }}
              />
              <small class="hint">未設定或日期 ≤ 今天時將立即移除 AD 群組；未來日期於每日 00:00 與服務重啟時觸發。</small>
            </div>
            <div class="field" id="user-loa-end-field">
              <label for="user-loa-end-date">LOA End Date（台北日期）</label>
              <input
                type="date"
                id="user-loa-end-date"
                disabled={saving}
                required={expected === 'Active' && val === 'Pending'}
                value={draftEnd}
                onInput={(e: Event) => { statusDraftEndDate.value = (e.currentTarget as HTMLInputElement).value; }}
              />
              <small class="hint">到期當日 00:00 或服務重啟時自動加回 AD 群組並切回 Active。</small>
            </div>
          </>
        ) : (
          expected !== 'Active' && (
            <p class="hint">切回 Active 後將立即觸發 AD 群組恢復，並清空 LOA Start Date、LOA End Date 與已移除群組紀錄。</p>
          )
        )}
        <p id="user-status-message" role="status">{statusMessage}</p>
        <div class="actions dialog-actions">
          <button type="button" id="user-status-cancel" class="btn btn-secondary" disabled={saving} commandfor="status-dialog" command="close">取消</button>
          <button type="submit" id="user-status-save" class="btn btn-primary" disabled={saving || unchanged}>儲存</button>
        </div>
      </form>
    </dialog>
  );
}

const sdpForm = signal({ account: '', bg: '', bu: '', nb_hostnames: '', vm: '', group_name: '', policy_name: '' });
const sdpEditMsg = signal('');
const sdpEditSaving = signal(false);

export function SdpEditDialog() {
  const row = sdpEditRow.value;

  effect(() => {
    const target = sdpEditRow.value;
    if (!target) return;
    batch(() => {
      sdpForm.value = {
        account: target.account || '',
        bg: target.bg || '',
        bu: target.bu || '',
        nb_hostnames: target.nb_hostnames.join(' / '),
        vm: target.hostname || '',
        group_name: target.group_name || '',
        policy_name: target.policy_name || '',
      };
      sdpEditMsg.value = '';
      sdpEditSaving.value = false;
    });
  });

  const form = sdpForm.value;
  const saving = sdpEditSaving.value;
  const patch = (key: keyof typeof form, value: string) => {
    sdpForm.value = { ...sdpForm.peek(), [key]: value };
  };

  const onSubmit = async (event: Event) => {
    event.preventDefault();
    if (!row) return;
    sdpEditSaving.value = true;
    sdpEditMsg.value = '儲存中…';
    try {
      const cur = sdpForm.peek();
      await postJson('/api/sdp/requests/edit', {
        dataset: selectedDatasetId.peek(),
        edit: row.edit,
        fields: {
          account: cur.account,
          bg: cur.bg,
          bu: cur.bu,
          vm: cur.vm,
          group_name: cur.group_name,
          policy_name: cur.policy_name,
          nb_hostnames: cur.nb_hostnames.split('/').map(v => v.trim()).filter(Boolean),
        },
      });
      sdpEditRow.value = null;
      await Promise.all([loadSDP(), runQuery(), refreshSummary()]);
    } catch (error) {
      sdpEditMsg.value = error instanceof Error ? error.message : '儲存失敗';
    } finally {
      sdpEditSaving.value = false;
    }
  };

  return (
    <dialog
      id="sdp-edit-dialog"
      closedby="closerequest"
      aria-labelledby="sdp-edit-title"
      ref={useModalRef(Boolean(row), () => { sdpEditRow.value = null; })}
      onCancel={(event: Event) => { if (sdpEditSaving.peek()) event.preventDefault(); }}
    >
      <h2 id="sdp-edit-title">編輯 SDP 申請</h2>
      <p id="sdp-edit-info" class="mono muted-text">
        {row ? `工單 ${row.request_id} · 匯入時間 ${fmt(row.imported_at)}` : ''}
      </p>
      <form id="sdp-edit-form" onSubmit={onSubmit}>
        <div class="filters">
          <fieldset>
            <legend>帳號與組織</legend>
            <div class="field">
              <label for="sdp-account">AD Account</label>
              <input id="sdp-account" class="mono" required maxLength={64} disabled={saving} value={form.account} onInput={(e: Event) => patch('account', (e.currentTarget as HTMLInputElement).value)} />
            </div>
            <div class="field">
              <label for="sdp-bg">BG</label>
              <input id="sdp-bg" class="mono" maxLength={256} disabled={saving} value={form.bg} onInput={(e: Event) => patch('bg', (e.currentTarget as HTMLInputElement).value)} />
            </div>
            <div class="field">
              <label for="sdp-bu">BU</label>
              <input id="sdp-bu" class="mono" maxLength={256} disabled={saving} value={form.bu} onInput={(e: Event) => patch('bu', (e.currentTarget as HTMLInputElement).value)} />
            </div>
            <div class="field">
              <label for="sdp-nb">NB Hostname（以 / 分隔）</label>
              <input id="sdp-nb" class="mono" disabled={saving} value={form.nb_hostnames} onInput={(e: Event) => patch('nb_hostnames', (e.currentTarget as HTMLInputElement).value)} />
            </div>
          </fieldset>
          <fieldset>
            <legend>連線配對</legend>
            <div class="field">
              <label for="sdp-vm">VM Hostname</label>
              <input id="sdp-vm" class="mono" required maxLength={256} disabled={saving} value={form.vm} onInput={(e: Event) => patch('vm', (e.currentTarget as HTMLInputElement).value)} />
            </div>
            <div class="field">
              <label for="sdp-group">Group Name</label>
              <input id="sdp-group" class="mono" required maxLength={256} disabled={saving} value={form.group_name} onInput={(e: Event) => patch('group_name', (e.currentTarget as HTMLInputElement).value)} />
            </div>
            <div class="field">
              <label for="sdp-policy">Policy Name</label>
              <input id="sdp-policy" class="mono" required maxLength={256} disabled={saving} value={form.policy_name} onInput={(e: Event) => patch('policy_name', (e.currentTarget as HTMLInputElement).value)} />
            </div>
          </fieldset>
        </div>
        <p id="sdp-edit-message" role="status">{sdpEditMsg}</p>
        <div class="actions dialog-actions">
          <button type="button" id="sdp-edit-cancel" class="btn btn-secondary" disabled={saving} commandfor="sdp-edit-dialog" command="close">取消</button>
          <button type="submit" id="sdp-edit-save" class="btn btn-primary" disabled={saving}>儲存</button>
        </div>
      </form>
    </dialog>
  );
}
