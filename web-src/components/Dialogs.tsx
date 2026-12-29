import { batch, computed, effect, signal } from 'hono/jsx/signal';
import type { PropsWithChildren } from 'hono/jsx';
import { bindInput, bindSelect, useDialogController, useIndeterminate } from '../signals.ts';
import {
  buildQueryRecord,
  cellValue,
  columnFilters,
  displayValues,
  errorMessage,
  filterDialogColumn,
  fmt,
  labels,
  loadSDP,
  memberNamesDialogState,
  page,
  refreshSummary,
  roleDialogState,
  rpc,
  runQuery,
  sdpEditRow,
  selectedDatasetId,
  snapshotMessage,
  statusDialogAccount,
  unwrap,
} from '../store.ts';
import type { AccountStatus, FilterValue } from '../types.ts';
import { DataTable } from './DataTable.tsx';

function ModalDialog({
  id,
  titleId,
  title,
  open,
  onClose,
  closedby = 'any',
  isBusy,
  children,
}: PropsWithChildren<{
  id: string;
  titleId: string;
  title: string;
  open: boolean;
  onClose: () => void;
  closedby?: 'any' | 'closerequest';
  isBusy?: () => boolean;
}>) {
  const openSig = computed(() => open);
  const dialogRef = useDialogController(openSig, onClose, closedby);

  return (
    <dialog
      id={id}
      closedby={closedby}
      aria-labelledby={titleId}
      ref={dialogRef}
      onCancel={isBusy ? (event: Event) => { if (isBusy()) event.preventDefault(); } : undefined}
    >
      <h2 id={titleId}>{title}</h2>
      {children}
    </dialog>
  );
}

function CloseDialogFooter() {
  return (
    <form method="dialog" class="actions dialog-actions">
      <button type="submit" class="btn btn-secondary" autofocus>關閉</button>
    </form>
  );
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
    <ModalDialog
      id="role-dialog"
      titleId="role-dialog-title"
      title={state ? `${state.vm} · Zentera Role` : ''}
      open={Boolean(state)}
      onClose={() => { roleDialogState.value = null; }}
    >
      {state && (
        <DataTable
          caption="VM 關聯明細"
          headers={[labels.policy_name, labels.group_name, labels.record_source, labels.request_id, labels.target_match_status, '篩選結果']}
          rows={rows}
        />
      )}
      <CloseDialogFooter />
    </ModalDialog>
  );
}

export function FilterDialog() {
  const filterSearch = signal('');
  const filterStatus = signal('');
  const filterLoading = signal(false);
  const filterCandidates = signal<FilterValue[]>([]);
  const filterSelected = signal<Set<FilterValue>>(new Set());
  const filterMode = signal<'include' | 'exclude'>('exclude');

  const indeterminateSig = computed(() => {
    const size = filterSelected.value.size;
    return size > 0 && size < filterCandidates.value.length;
  });
  const selectAllRef = useIndeterminate(indeterminateSig);

  effect(() => {
    const activeCol = filterDialogColumn.value;
    if (!activeCol) {
      batch(() => {
        filterSearch.value = '';
        filterCandidates.value = [];
        filterSelected.value = new Set();
        filterStatus.value = '';
        filterLoading.value = false;
      });
      return;
    }
    const controller = new AbortController();
    batch(() => {
      filterSearch.value = '';
      filterCandidates.value = [];
      filterSelected.value = new Set();
      filterStatus.value = '載入欄位值…';
      filterLoading.value = true;
      filterMode.value = columnFilters.peek()[activeCol] && 'include' in columnFilters.peek()[activeCol] ? 'include' : 'exclude';
    });
    const query = { ...buildQueryRecord(), column: activeCol };
    void unwrap(rpc.api.query.values.$get({ query }, { init: { signal: controller.signal } }), '載入失敗')
      .then(data => {
        if (controller.signal.aborted || filterDialogColumn.peek() !== activeCol) return;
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
        if (!controller.signal.aborted && filterDialogColumn.peek() === activeCol) {
          batch(() => {
            filterStatus.value = errorMessage(error, '載入失敗');
            filterLoading.value = false;
          });
        }
      });
    return () => controller.abort();
  });

  const col = filterDialogColumn.value;
  const candidates = filterCandidates.value;
  const selected = filterSelected.value;
  const needle = filterSearch.value.toLowerCase();
  const allChecked = candidates.length > 0 && selected.size === candidates.length;

  const formatOption = (value: FilterValue) =>
    value === null ? (col === 'is_admin' ? '未知' : '（無資料）') : value === '' ? '（空字串）' : typeof value === 'boolean' ? (value ? '✓（是）' : '（否）') : String(value);

  const toggleAll = (checked: boolean) => {
    batch(() => {
      filterMode.value = checked ? 'exclude' : 'include';
      filterSelected.value = new Set(checked ? candidates : []);
    });
  };

  const toggleItem = (value: FilterValue, checked: boolean) => {
    const next = new Set(filterSelected.peek());
    if (checked) next.add(value);
    else next.delete(value);
    filterSelected.value = next;
  };

  const close = () => { filterDialogColumn.value = null; };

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
    <ModalDialog
      id="filter-dialog"
      titleId="filter-dialog-title"
      title={col ? `篩選 ${labels[col] ?? col}` : ''}
      open={Boolean(col)}
      onClose={close}
    >
      <form
        onSubmit={(event: Event) => {
          event.preventDefault();
          if (!filterLoading.peek()) apply('apply');
        }}
      >
        <div class="field">
          <label for="filter-values-search">搜尋欄位值</label>
          <input
            id="filter-values-search"
            type="search"
            autofocus
            {...bindInput(filterSearch)}
          />
        </div>
        <p id="filter-status" role="status">{filterStatus}</p>
        <label class="check">
          <input
            id="filter-all"
            type="checkbox"
            disabled={filterLoading}
            checked={allChecked}
            ref={selectAllRef}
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
          <button type="button" class="btn btn-secondary" onClick={close}>取消</button>
          <button type="submit" class="btn btn-primary" disabled={filterLoading}>套用</button>
        </div>
      </form>
    </ModalDialog>
  );
}

export function MemberNamesDialog() {
  const memberNamesStatus = signal('');
  const memberNamesText = signal('');

  effect(() => {
    const current = memberNamesDialogState.value;
    if (!current) {
      batch(() => {
        memberNamesStatus.value = '';
        memberNamesText.value = '';
      });
      return;
    }
    const controller = new AbortController();
    batch(() => {
      memberNamesStatus.value = '載入中…';
      memberNamesText.value = '';
    });
    void unwrap(
      rpc.api.query['name-list'].$get(
        { query: { dataset: selectedDatasetId.peek(), vm_id: current.vmId, rdp_id: current.rdpId } },
        { init: { signal: controller.signal } },
      ),
      '載入失敗',
    )
      .then(result => {
        if (!controller.signal.aborted && memberNamesDialogState.peek()) {
          batch(() => {
            memberNamesText.value = result.value;
            memberNamesStatus.value = '';
          });
        }
      })
      .catch(error => {
        if (!controller.signal.aborted && memberNamesDialogState.peek()) {
          memberNamesStatus.value = errorMessage(error, '載入失敗');
        }
      });
    return () => controller.abort();
  });

  const req = memberNamesDialogState.value;

  return (
    <ModalDialog
      id="member-names-dialog"
      titleId="member-names-title"
      title="RPC 展開成員名單"
      open={Boolean(req)}
      onClose={() => { memberNamesDialogState.value = null; }}
    >
      <p id="member-names-status" role="status">{memberNamesStatus}</p>
      <textarea id="member-names-value" class="mono" aria-label="RPC 展開成員名單" rows={8} readOnly value={memberNamesText} />
      <CloseDialogFooter />
    </ModalDialog>
  );
}

export function StatusDialog() {
  const statusDraftValue = signal<AccountStatus>('Active');
  const statusDraftStartDate = signal('');
  const statusDraftEndDate = signal('');
  const statusMessage = signal('');
  const statusSaving = signal(false);

  effect(() => {
    const target = statusDialogAccount.value;
    if (!target) return;
    batch(() => {
      statusDraftValue.value = target.status ?? 'Active';
      statusDraftStartDate.value = target.loa_start_date ?? '';
      statusDraftEndDate.value = target.loa_end_date ?? '';
      statusMessage.value = '';
      statusSaving.value = false;
    });
  });

  const account = statusDialogAccount.value;
  const val = statusDraftValue.value;
  const expected = account?.status ?? 'Active';
  const initStart = account?.loa_start_date ?? '';
  const initEnd = account?.loa_end_date ?? '';
  const saveDisabled = computed(() => {
    if (statusSaving.value) return true;
    const cur = statusDraftValue.value;
    return expected === cur &&
      (cur === 'Active' || (statusDraftStartDate.value === initStart && statusDraftEndDate.value === initEnd));
  });

  const close = () => {
    if (!statusSaving.peek()) statusDialogAccount.value = null;
  };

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
    batch(() => {
      statusSaving.value = true;
      statusMessage.value = '儲存中…';
    });
    try {
      const result = await unwrap(
        rpc.api.snapshot['user-status'].$post({
          json: {
            dataset: selectedDatasetId.peek(),
            account: account.user_key,
            expected_status: expected,
            status: nextStatus,
            loa_start_date: nextStatus === 'Active' ? '' : startDate,
            loa_end_date: nextStatus === 'Active' ? '' : endDate,
          },
        }),
        '儲存失敗',
      );
      if (result.ad_sync?.message) {
        snapshotMessage.value = `${account.member_name ?? account.user_key}：${result.ad_sync.message}`;
      }
      statusDialogAccount.value = null;
      await runQuery();
    } catch (error) {
      statusMessage.value = errorMessage(error, '儲存失敗');
    } finally {
      statusSaving.value = false;
    }
  };

  return (
    <ModalDialog
      id="status-dialog"
      titleId="status-dialog-title"
      title={account ? `變更 ${account.member_name ?? account.user_key} 狀態` : ''}
      open={Boolean(account)}
      closedby="closerequest"
      onClose={close}
      isBusy={() => statusSaving.peek()}
    >
      <form id="user-status-form" onSubmit={onSubmit}>
        <div class="field">
          <label for="user-status-value">Status</label>
          <select id="user-status-value" disabled={statusSaving} {...bindSelect(statusDraftValue)}>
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
                max={statusDraftEndDate}
                disabled={statusSaving}
                {...bindInput(statusDraftStartDate)}
              />
              <small class="hint">未設定或日期 ≤ 今天時將立即移除 AD 群組；未來日期於每日 00:00 與服務重啟時觸發。</small>
            </div>
            <div class="field" id="user-loa-end-field">
              <label for="user-loa-end-date">LOA End Date（{expected === 'Active' && val === 'Pending' ? '必填' : '選填'}，台北日期）</label>
              <input
                type="date"
                id="user-loa-end-date"
                min={statusDraftStartDate}
                disabled={statusSaving}
                required={expected === 'Active' && val === 'Pending'}
                {...bindInput(statusDraftEndDate)}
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
          <button type="button" id="user-status-cancel" class="btn btn-secondary" disabled={statusSaving} onClick={close}>取消</button>
          <button type="submit" id="user-status-save" class="btn btn-primary" disabled={saveDisabled}>儲存</button>
        </div>
      </form>
    </ModalDialog>
  );
}

type SdpFieldKey = 'account' | 'bg' | 'bu' | 'nb_hostnames' | 'vm' | 'group_name' | 'policy_name';
interface SdpFieldSpec {
  readonly id: string;
  readonly key: SdpFieldKey;
  readonly label: string;
  readonly required?: boolean;
  readonly maxLength?: number;
}

const SDP_FIELD_GROUPS: readonly { legend: string; fields: readonly SdpFieldSpec[] }[] = [
  {
    legend: '帳號與組織',
    fields: [
      { id: 'sdp-account', key: 'account', label: 'AD Account', required: true, maxLength: 64 },
      { id: 'sdp-bg', key: 'bg', label: 'BG', maxLength: 256 },
      { id: 'sdp-bu', key: 'bu', label: 'BU', maxLength: 256 },
      { id: 'sdp-nb', key: 'nb_hostnames', label: 'NB Hostname（以 / 分隔）' },
    ],
  },
  {
    legend: '連線配對',
    fields: [
      { id: 'sdp-vm', key: 'vm', label: 'VM Hostname', required: true, maxLength: 256 },
      { id: 'sdp-group', key: 'group_name', label: 'Group Name', required: true, maxLength: 256 },
      { id: 'sdp-policy', key: 'policy_name', label: 'Policy Name', required: true, maxLength: 256 },
    ],
  },
];

export function SdpEditDialog() {
  const fields = {
    account: signal(''),
    bg: signal(''),
    bu: signal(''),
    nb_hostnames: signal(''),
    vm: signal(''),
    group_name: signal(''),
    policy_name: signal(''),
  };
  const sdpEditMsg = signal('');
  const sdpEditSaving = signal(false);

  effect(() => {
    const target = sdpEditRow.value;
    if (!target) return;
    batch(() => {
      fields.account.value = target.account || '';
      fields.bg.value = target.bg || '';
      fields.bu.value = target.bu || '';
      fields.nb_hostnames.value = target.nb_hostnames.join(' / ');
      fields.vm.value = target.hostname || '';
      fields.group_name.value = target.group_name || '';
      fields.policy_name.value = target.policy_name || '';
      sdpEditMsg.value = '';
      sdpEditSaving.value = false;
    });
  });

  const row = sdpEditRow.value;
  const close = () => {
    if (!sdpEditSaving.peek()) sdpEditRow.value = null;
  };

  const onSubmit = async (event: Event) => {
    event.preventDefault();
    if (!row) return;
    batch(() => {
      sdpEditSaving.value = true;
      sdpEditMsg.value = '儲存中…';
    });
    try {
      await unwrap(
        rpc.api.sdp.requests.edit.$post({
          json: {
            dataset: selectedDatasetId.peek(),
            edit: row.edit,
            fields: {
              account: fields.account.peek(),
              bg: fields.bg.peek(),
              bu: fields.bu.peek(),
              vm: fields.vm.peek(),
              group_name: fields.group_name.peek(),
              policy_name: fields.policy_name.peek(),
              nb_hostnames: fields.nb_hostnames.peek().split('/').map(v => v.trim()).filter(Boolean),
            },
          },
        }),
        '儲存失敗',
      );
      sdpEditRow.value = null;
      await Promise.all([loadSDP(), runQuery(), refreshSummary()]);
    } catch (error) {
      sdpEditMsg.value = errorMessage(error, '儲存失敗');
    } finally {
      sdpEditSaving.value = false;
    }
  };

  return (
    <ModalDialog
      id="sdp-edit-dialog"
      titleId="sdp-edit-title"
      title="編輯 SDP 申請"
      open={Boolean(row)}
      closedby="closerequest"
      onClose={close}
      isBusy={() => sdpEditSaving.peek()}
    >
      <p id="sdp-edit-info" class="mono muted-text">
        {row ? `工單 ${row.request_id} · 匯入時間 ${fmt(row.imported_at)}` : ''}
      </p>
      <form id="sdp-edit-form" onSubmit={onSubmit}>
        <div class="filters">
          {SDP_FIELD_GROUPS.map(group => (
            <fieldset key={group.legend}>
              <legend>{group.legend}</legend>
              {group.fields.map(spec => (
                <div key={spec.id} class="field">
                  <label for={spec.id}>{spec.label}</label>
                  <input
                    id={spec.id}
                    class="mono"
                    required={spec.required}
                    maxLength={spec.maxLength}
                    disabled={sdpEditSaving}
                    {...bindInput(fields[spec.key])}
                  />
                </div>
              ))}
            </fieldset>
          ))}
        </div>
        <p id="sdp-edit-message" role="status">{sdpEditMsg}</p>
        <div class="actions dialog-actions">
          <button type="button" id="sdp-edit-cancel" class="btn btn-secondary" disabled={sdpEditSaving} onClick={close}>取消</button>
          <button type="submit" id="sdp-edit-save" class="btn btn-primary" disabled={sdpEditSaving}>儲存</button>
        </div>
      </form>
    </ModalDialog>
  );
}
