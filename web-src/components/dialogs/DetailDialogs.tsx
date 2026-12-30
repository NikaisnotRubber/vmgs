import { batch, effect, signal } from 'hono/jsx/signal';
import { rpc, unwrap } from '../../api.ts';
import { cellValue, displayValues, errorMessage, labels } from '../../format.ts';
import { selectedDatasetId } from '../../state/dataset.ts';
import { memberNamesDialogState, roleDialogState } from '../../state/dialogs.ts';
import { DataTable } from '../DataTable.tsx';
import { CloseDialogFooter, ModalDialog } from './ModalDialog.tsx';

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
