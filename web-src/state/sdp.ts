import { batch, signal } from 'hono/jsx/signal';
import { createRequestScope, rpc, unwrap } from '../api.ts';
import { errorMessage } from '../format.ts';
import type { ProfileData, SdpRequestRow } from '../types.ts';
import { onDatasetChanged, onDatasetLoaded, selectedDatasetId } from './dataset.ts';
import { activePanel, localOperations, onSessionReset, profileEnabled } from './session.ts';

export const sdpRows = signal<SdpRequestRow[]>([]);
export const sdpProfiles = signal<Record<string, ProfileData | null>>({});
export const sdpStatusText = signal('');

const sdpRequest = createRequestScope();

function clearSDP() {
  sdpRequest.abort();
  sdpRows.value = [];
  sdpProfiles.value = {};
  sdpStatusText.value = '';
}

onSessionReset(clearSDP);
onDatasetChanged(clearSDP);

onDatasetLoaded(() => (activePanel.peek() === 'sdp' ? loadSDP() : Promise.resolve()));

export async function loadSDP() {
  const signal = sdpRequest.start();
  const options = { init: { signal } };
  const dataset = selectedDatasetId.value;
  batch(() => {
    sdpRows.value = [];
    sdpProfiles.value = {};
  });
  if (!dataset || !localOperations.value) {
    sdpStatusText.value = '目前沒有可查詢的快照';
    return;
  }
  sdpStatusText.value = '載入申請…';
  try {
    const { rows } = await unwrap(rpc.api.sdp.requests.$get({ query: { dataset } }, options));
    if (signal.aborted) return;
    batch(() => {
      sdpRows.value = rows;
      sdpStatusText.value = `共 ${rows.length} 筆申請配對`;
    });
    if (profileEnabled.value && rows.length) {
      const accounts = [...new Set(rows.map(row => row.user_key))];
      let missing = 0;
      for (let offset = 0; offset < accounts.length; offset += 100) {
        const { users } = await unwrap(rpc.api.sdp.users.$post({
          json: { dataset, accounts: accounts.slice(offset, offset + 100) },
        }, options));
        if (signal.aborted) return;
        const merged = { ...sdpProfiles.value, ...users };
        for (const key of Object.keys(users)) if (!users[key]) missing++;
        sdpProfiles.value = merged;
      }
      if (missing) sdpStatusText.value = `共 ${rows.length} 筆申請配對，部分人員資料暫不可用，可重新載入。`;
    }
  } catch (error) {
    if (!signal.aborted) sdpStatusText.value = errorMessage(error, '載入失敗');
  }
}
