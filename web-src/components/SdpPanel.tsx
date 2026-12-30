import { computed } from 'hono/jsx/signal';
import { cellValue, fmt, labels } from '../format.ts';
import { sdpEditRow } from '../state/dialogs.ts';
import { loadSDP, sdpProfiles, sdpRows, sdpStatusText } from '../state/sdp.ts';
import { DataTable } from './DataTable.tsx';
import { ReloadIcon } from './Icons.tsx';

const SDP_FIELDS = ['request_id', 'account', 'bg', 'bu', 'group_name', 'hostname', 'policy_name', 'nb_hostnames', 'updated_at', 'imported_at'] as const;
const SDP_HEADERS = [
  '操作',
  ...SDP_FIELDS.map(key => labels[key] || (key === 'updated_at' ? '人員更新時間' : key)),
  'AD Name', 'FirstName', 'LastName', 'Mail',
];

const sdpTableRows = computed(() => {
  const profiles = sdpProfiles.value;
  return sdpRows.value.map(row => {
    const profile = profiles[row.user_key];
    return [
      '',
      ...SDP_FIELDS.map(key => {
        const value = row[key];
        if (Array.isArray(value)) return value.join(', ');
        if (key === 'updated_at' || key === 'imported_at') return fmt(value);
        return cellValue(value);
      }),
      profile?.name ?? '',
      profile?.firstName ?? '',
      profile?.lastName ?? '',
      profile?.email ?? '',
    ];
  });
});

export function SdpPanel() {
  const rows = sdpRows.value;

  return (
    <section id="sdp" class="card" aria-labelledby="sdp-title">
      <div class="section-title">
        <h2 id="sdp-title">SDP 申請（未開通）</h2>
        <button type="button" id="sdp-reload" class="btn btn-secondary btn-sm" onClick={() => void loadSDP()}>
          <ReloadIcon />
          <span>重新載入</span>
        </button>
      </div>
      <p class="banner-warn">SDP 申請代表待開通配對，尚未寫入 Windows 或 zCenter 授權。</p>
      <p id="sdp-status" role="status">{sdpStatusText}</p>
      <div class="tables" id="sdp-data">
        <DataTable
          caption="已確認的待開通配對"
          headers={SDP_HEADERS}
          rows={sdpTableRows.value}
          actionRender={index => {
            const row = rows[index];
            return (
              <button
                type="button"
                class="btn btn-secondary btn-xs"
                aria-label={row ? `編輯工單 ${row.request_id} ${row.account}` : '編輯'}
                onClick={() => { if (row) sdpEditRow.value = row; }}
              >
                編輯
              </button>
            );
          }}
        />
      </div>
    </section>
  );
}
