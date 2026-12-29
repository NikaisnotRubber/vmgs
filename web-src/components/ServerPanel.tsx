import { batch, effect, signal } from 'hono/jsx/signal';
import type { ReadonlySignal } from 'hono/jsx/signal';
import { bindInput, bindSelect } from '../signals.ts';
import {
  canEditStatus,
  datasetResetSeq,
  displayValues,
  errorMessage,
  grantKeys,
  rpc,
  runQuery,
  selectedDatasetId,
  unwrap,
} from '../store.ts';
import type { ServerDetailResponse, VmRole, VmRoleAssignment } from '../types.ts';
import { DetailTable } from './DataTable.tsx';
import { CapacitySummary, Inventory } from './Inventory.tsx';
import { runDatasetQuery } from './panel-utils.ts';

function syncGrantRoleFlags(
  grants: Record<string, unknown>[],
  roles: readonly VmRoleAssignment[],
): Record<string, unknown>[] {
  const byUser = new Map(roles.map(item => [item.user_key.toLowerCase(), item.role]));
  return grants.map(grant => {
    const userKey = typeof grant.user_key === 'string' ? grant.user_key.toLowerCase() : '';
    const assigned = userKey ? byUser.get(userKey) : undefined;
    return {
      ...grant,
      is_leader: assigned === 'leader',
      is_deputy: assigned === 'deputy',
    };
  });
}

const roleLabels = { leader: '班長', deputy: '副班長' } satisfies Record<VmRole, string>;

export function ServerPanel({ limitRevision }: { limitRevision: ReadonlySignal<number> }) {
  const inventory = signal(false);
  const serverKey = signal('');
  const serverStatus = signal('');
  const serverBusy = signal(false);
  const serverData = signal<ServerDetailResponse | null>(null);
  const roleAccount = signal('');
  const roleKind = signal<VmRole>('leader');
  const roleBusy = signal(false);
  const roleMessage = signal('');

  effect(() => {
    void datasetResetSeq.value;
    batch(() => {
      serverStatus.value = '';
      serverData.value = null;
      roleAccount.value = '';
      roleMessage.value = '';
    });
  });

  const onSubmit = (event: Event) => {
    event.preventDefault();
    lookup(serverKey.peek().trim());
  };

  function lookup(key: string) {
    if (!key) return;
    batch(() => {
      serverKey.value = key;
      inventory.value = false;
      roleMessage.value = '';
    });
    void runDatasetQuery(
      { busy: serverBusy, status: serverStatus, data: serverData },
      '查詢失敗',
      async (dataset, isCurrent) => {
        const data = await unwrap(rpc.api.server.$get({ query: { dataset, key } }), '查詢失敗');
        if (!isCurrent()) return;
        if (!data.vm) {
          serverStatus.value = '找不到 VM';
          return;
        }
        const statusLabel = `${displayValues[data.vm.scan_status] ?? data.vm.scan_status} · ${data.entries.length} 組授權項 · ${data.member_count ?? 0} 位 Windows 成員 · ${data.admin_count ?? 0} 位 Administrator${data.vm.admin_scan_complete ? '' : '（採集不完整）'} · ${data.policy_count ?? 0} 項 Role`;
        batch(() => {
          serverStatus.value = data.vm?.issues.length ? `${statusLabel} · ${data.vm.issues.join('、')}` : statusLabel;
          serverData.value = data;
        });
      },
    );
  }

  const saveRole = async (userKey: string, role: VmRole | null) => {
    const current = serverData.peek();
    const vm = current?.vm;
    const trimmed = userKey.trim();
    if (!current || !vm || !trimmed || roleBusy.peek()) return;
    batch(() => {
      roleBusy.value = true;
      roleMessage.value = '';
    });
    try {
      const res = await unwrap(
        rpc.api.server.roles.$post({
          json: {
            dataset: selectedDatasetId.peek(),
            host_key: vm.host_key,
            user_key: trimmed,
            role,
          },
        }),
        '更新 VM 幹部失敗',
      );
      void runQuery();
      if (serverData.peek() !== current) return;
      batch(() => {
        serverData.value = {
          ...current,
          roles: res.roles,
          grants: syncGrantRoleFlags(current.grants, res.roles),
        };
        if (role !== null) roleAccount.value = '';
        roleMessage.value = role === null
          ? '已移除幹部指派'
          : `已指派為${roleLabels[role]}`;
      });
    } catch (error) {
      if (serverData.peek() === current) roleMessage.value = errorMessage(error, '更新 VM 幹部失敗');
    } finally {
      roleBusy.value = false;
    }
  };

  const data = serverData.value;
  const editable = canEditStatus.value;
  const showInventory = inventory.value;

  function roleGroup(role: VmRole) {
    const members = data?.roles.filter(item => item.role === role) ?? [];
    const other = role === 'leader' ? 'deputy' : 'leader';
    return (
      <div class="server-role-group">
        <span class="server-role-label">{roleLabels[role]}</span>
        <div class="role-chip-list">
          {members.length ? members.map(item => (
            <span key={item.user_key} class="role-chip mono" title={item.user_key}>
              <span>{item.username}</span>
              {editable && (
                <>
                  <button
                    type="button"
                    class="btn btn-secondary btn-xs"
                    disabled={roleBusy}
                    onClick={() => void saveRole(item.user_key, other)}
                  >
                    改{roleLabels[other]}
                  </button>
                  <button
                    type="button"
                    class="chip-remove"
                    aria-label={`移除${roleLabels[role]} ${item.username}`}
                    disabled={roleBusy}
                    onClick={() => void saveRole(item.user_key, null)}
                  >
                    ×
                  </button>
                </>
              )}
            </span>
          )) : <span class="muted-text">尚未指派</span>}
        </div>
      </div>
    );
  }

  const candidateAccounts = data
    ? [...new Map([
      ...data.members
        .filter((row): row is { user_key: string; username?: string } => typeof row.user_key === 'string')
        .map(row => [row.user_key, typeof row.username === 'string' ? row.username : row.user_key] as const),
      ...data.admins.map(row => [row.user_key, row.username] as const),
    ]).entries()]
    : [];

  return (
    <section id="server" class="card" aria-labelledby="server-title">
      <div class="section-title">
        <h2 id="server-title">伺服器</h2>
        <div class="actions">
          <button
            type="button"
            class={'btn ' + (showInventory ? 'btn-secondary' : 'btn-primary')}
            aria-pressed={String(!showInventory)}
            onClick={() => { inventory.value = false; }}
          >
            單機查詢
          </button>
          <button
            type="button"
            class={'btn ' + (showInventory ? 'btn-primary' : 'btn-secondary')}
            aria-pressed={String(showInventory)}
            disabled={serverBusy}
            onClick={() => { inventory.value = true; }}
          >
            VM 盤點
          </button>
        </div>
      </div>
      {showInventory && (
        <Inventory
          key={datasetResetSeq.value}
          dataset={selectedDatasetId.value}
          limitRevision={limitRevision}
          open={lookup}
        />
      )}
      <search hidden={inventory}>
        <form class="actions form-end" id="server-form" aria-labelledby="server-title" onSubmit={onSubmit}>
          <div class="field field-wide">
            <label for="hostname">VM 主機名稱</label>
            <input
              id="hostname"
              class="mono"
              type="search"
              required
              maxLength={256}
              {...bindInput(serverKey)}
            />
          </div>
          <button type="submit" class="btn btn-primary" disabled={serverBusy}>查詢伺服器</button>
        </form>
      </search>
      <p id="server-status" role="status" hidden={inventory}>{serverStatus}</p>
      {!showInventory && data?.vm && (
        <div id="server-data" class="tables">
          {data.capacity && <CapacitySummary capacity={data.capacity} />}
          <div class="server-roles-card" aria-labelledby="server-roles-heading">
            <h3 id="server-roles-heading" class="server-roles-title">VM 幹部（班長／副班長）</h3>
            <div class="server-roles-groups">
              {roleGroup('leader')}
              {roleGroup('deputy')}
            </div>
            {editable && (
              <form
                class="actions form-end server-role-form"
                onSubmit={(e: Event) => {
                  e.preventDefault();
                  void saveRole(roleAccount.peek(), roleKind.peek());
                }}
              >
                <div class="field field-wide">
                  <label for="server-role-account">指派帳號（可從本機成員挑選或手動輸入 AD 帳號）</label>
                  <input
                    id="server-role-account"
                    class="mono"
                    type="text"
                    list="server-role-candidates"
                    placeholder="例如 SCOTT.CHUANG 或 DOMAIN\\SCOTT.CHUANG"
                    maxLength={256}
                    required
                    {...bindInput(roleAccount)}
                  />
                  <datalist id="server-role-candidates">
                    {candidateAccounts.map(([userKey, username]) => (
                      <option key={userKey} value={userKey}>{username}</option>
                    ))}
                  </datalist>
                </div>
                <div class="field">
                  <label for="server-role-kind">角色</label>
                  <select id="server-role-kind" {...bindSelect(roleKind)}>
                    <option value="leader">{roleLabels.leader}</option>
                    <option value="deputy">{roleLabels.deputy}</option>
                  </select>
                </div>
                <button type="submit" class="btn btn-primary btn-sm" disabled={roleBusy}>新增／更新</button>
              </form>
            )}
            <p class="muted-text" role="status">{roleMessage}</p>
          </div>
          <DetailTable caption="Windows RDP 直接成員" keys={['principal_name', 'principal_kind', 'principal_source', 'member_count', 'sid']} records={data.entries} />
          <DetailTable caption="Windows RDP 成員" keys={['principal_name', 'principal_kind', 'username', 'user_key']} records={data.members} />
          <DetailTable caption="Windows Administrators 成員" keys={['principal_name', 'principal_kind', 'principal_source', 'username', 'user_key']} records={data.admins} />
          <DetailTable caption="以這台 VM 為目標的 Policy" keys={['policy_name', 'role_name', 'target_server_raw', 'target_match_status']} records={data.targets} />
          <DetailTable caption="吻合的 Policy 與 Windows 授權" keys={grantKeys} records={data.grants} />
        </div>
      )}
    </section>
  );
}
