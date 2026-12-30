import { batch, effect, signal } from 'hono/jsx/signal';
import { rpc, unwrap } from '../../api.ts';
import { errorMessage, fmt } from '../../format.ts';
import { bindInput } from '../../signals.ts';
import { refreshSummary, selectedDatasetId } from '../../state/dataset.ts';
import { sdpEditRow } from '../../state/dialogs.ts';
import { runQuery } from '../../state/query.ts';
import { loadSDP } from '../../state/sdp.ts';
import { ModalDialog } from './ModalDialog.tsx';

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
      batch(() => {
        sdpEditSaving.value = false;
        sdpEditRow.value = null;
      });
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
