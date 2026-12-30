import { batch, effect, signal } from 'hono/jsx/signal';
import { bindInput } from '../signals.ts';
import { rpc, unwrap } from '../api.ts';
import { grantKeys } from '../format.ts';
import { datasetResetSeq } from '../state/dataset.ts';
import { localOperations, profileEnabled } from '../state/session.ts';
import type { MemberDetailResponse } from '../types.ts';
import { DetailTable } from './DataTable.tsx';
import { runDatasetQuery } from './panel-utils.ts';

export function MemberPanel() {
  const memberKey = signal('');
  const memberStatus = signal('');
  const memberProfileStatus = signal('');
  const memberBusy = signal(false);
  const memberData = signal<MemberDetailResponse | null>(null);

  effect(() => {
    void datasetResetSeq.value;
    batch(() => {
      memberStatus.value = '';
      memberProfileStatus.value = '';
      memberData.value = null;
    });
  });

  const onSubmit = (event: Event) => {
    event.preventDefault();
    const key = memberKey.peek().trim();
    if (!key) return;
    void runDatasetQuery(
      { busy: memberBusy, status: memberStatus, data: memberData },
      '查詢失敗',
      async (dataset, isCurrent) => {
        const data = await unwrap(rpc.api.member.$get({ query: { dataset, key } }), '查詢失敗');
        if (!isCurrent()) return;
        const vmCount = new Set(data.windows_memberships.map(row => row.host_key)).size;
        batch(() => {
          memberStatus.value = `Windows RDP 成員關聯共 ${vmCount} 台 VM；吻合授權證據 ${data.server_count} 台`;
          memberData.value = data;
        });
        if (profileEnabled.peek() && localOperations.peek()) {
          memberProfileStatus.value = '正在查詢人員目錄';
          const { users } = await unwrap(
            rpc.api.snapshot.users.$post({ json: { dataset, accounts: [key] } }),
            '查詢失敗',
          );
          if (!isCurrent()) return;
          const profile = users[key];
          memberProfileStatus.value = profile
            ? [profile.name, profile.email, profile.bg, profile.bu, profile.department].filter(Boolean).join(' · ')
            : '人員目錄目前沒有可顯示的資料';
        }
      },
      () => { memberProfileStatus.value = ''; },
    );
  };

  const data = memberData.value;
  const profileMsg = memberProfileStatus.value;

  return (
    <section id="member" class="card" aria-labelledby="member-title">
      <h2 id="member-title">使用者</h2>
      <search>
        <form class="actions form-end" id="member-form" aria-labelledby="member-title" onSubmit={onSubmit}>
          <div class="field field-wide">
            <label for="account">使用者帳號</label>
            <input
              id="account"
              class="mono"
              type="search"
              required
              maxLength={256}
              {...bindInput(memberKey)}
            />
          </div>
          <button type="submit" class="btn btn-primary" disabled={memberBusy}>查詢使用者</button>
        </form>
      </search>
      <p id="member-status" role="status">{memberStatus}</p>
      {profileMsg && <p id="profile-status" role="status" class="mono">{profileMsg}</p>}
      {data && (
        <div id="member-data" class="tables">
          <DetailTable caption="吻合的 Policy 與 Windows 授權" keys={grantKeys} records={data.rows} />
          <DetailTable caption="Windows RDP 成員關聯" keys={['hostname', 'principal_name', 'principal_kind', 'username', 'user_key']} records={data.windows_memberships} />
        </div>
      )}
    </section>
  );
}
