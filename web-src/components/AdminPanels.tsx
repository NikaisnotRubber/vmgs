import { batch, effect, signal } from 'hono/jsx/signal';
import type { Signal } from 'hono/jsx/signal';
import { bindInput, bindSelect } from '../signals.ts';
import {
  canEditStatus,
  cellValue,
  collectionProgress,
  datasetResetSeq,
  displayValues,
  errorMessage,
  fmt,
  formatDiagnostics,
  getExplorerSignal,
  grantKeys,
  labels,
  loadDatasets,
  loadSDP,
  localOperations,
  manualEnabled,
  phaseLabels,
  profileEnabled,
  refreshStatus,
  rpc,
  scheduleEnabled,
  scheduleReady,
  scheduleStatusText,
  sdpEditRow,
  sdpProfiles,
  sdpRows,
  sdpStatusText,
  selectedDatasetId,
  statusRuns,
  summaryData,
  summaryLabels,
  unwrap,
} from '../store.ts';
import type { MemberDetailResponse, ReportType, ServerDetailResponse, VmRole, VmRoleAssignment } from '../types.ts';
import { DataTable, DetailTable } from './DataTable.tsx';
import { ReloadIcon } from './Icons.tsx';

async function runDatasetQuery<T>(
  state: { busy: Signal<boolean>; status: Signal<string>; data: Signal<T | null> },
  fallbackError: string,
  work: (dataset: string, isCurrent: () => boolean) => Promise<void>,
  onStart?: () => void,
) {
  const seq = datasetResetSeq.peek();
  const dataset = selectedDatasetId.peek();
  const isCurrent = () => seq === datasetResetSeq.peek();
  batch(() => {
    state.busy.value = true;
    state.status.value = '正在查詢';
    state.data.value = null;
    onStart?.();
  });
  try {
    await work(dataset, isCurrent);
  } catch (error) {
    if (isCurrent()) state.status.value = errorMessage(error, fallbackError);
  } finally {
    state.busy.value = false;
  }
}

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

// --- Server Panel ---
export function ServerPanel() {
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
    const key = serverKey.peek().trim();
    if (!key) return;
    roleMessage.value = '';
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
        const statusLabel = `${displayValues[data.vm.scan_status] ?? data.vm.scan_status} · ${data.entries.length} 組授權項 · ${data.member_count ?? 0} 位 Windows 成員 · ${data.admin_count ?? 0} 位 Administrator · ${data.policy_count ?? 0} 項 Role`;
        serverStatus.value = data.vm.issues.length ? `${statusLabel} · ${data.vm.issues.join('、')}` : statusLabel;
        serverData.value = data;
      },
    );
  };

  const saveRole = async (userKey: string, role: VmRole | null) => {
    const current = serverData.peek();
    const vm = current?.vm;
    const trimmed = userKey.trim();
    if (!current || !vm || !trimmed || roleBusy.peek()) return;
    roleBusy.value = true;
    roleMessage.value = '';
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
      batch(() => {
        serverData.value = {
          ...current,
          roles: res.roles,
          grants: syncGrantRoleFlags(current.grants, res.roles),
        };
        if (role !== null) roleAccount.value = '';
        roleMessage.value = role === null
          ? '已移除幹部指派'
          : `已指派為${role === 'leader' ? '班長' : '副班長'}`;
      });
    } catch (error) {
      roleMessage.value = errorMessage(error, '更新 VM 幹部失敗');
    } finally {
      roleBusy.value = false;
    }
  };

  const data = serverData.value;
  const editable = canEditStatus.value;
  const leaders = data ? data.roles.filter(item => item.role === 'leader') : [];
  const deputies = data ? data.roles.filter(item => item.role === 'deputy') : [];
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
      <h2 id="server-title">伺服器</h2>
      <search>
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
      <p id="server-status" role="status">{serverStatus}</p>
      {data?.vm && (
        <div id="server-data" class="tables">
          <div class="server-roles-card" aria-labelledby="server-roles-heading">
            <h3 id="server-roles-heading" class="server-roles-title">VM 幹部（班長／副班長）</h3>
            <div class="server-roles-groups">
              <div class="server-role-group">
                <span class="server-role-label">班長</span>
                <div class="role-chip-list">
                  {leaders.length ? leaders.map(item => (
                    <span key={item.user_key} class="role-chip mono" title={item.user_key}>
                      <span>{item.username}</span>
                      {editable && (
                        <>
                          <button
                            type="button"
                            class="btn btn-secondary btn-xs"
                            disabled={roleBusy}
                            onClick={() => void saveRole(item.user_key, 'deputy')}
                          >
                            改副班長
                          </button>
                          <button
                            type="button"
                            class="chip-remove"
                            aria-label={`移除班長 ${item.username}`}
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
              <div class="server-role-group">
                <span class="server-role-label">副班長</span>
                <div class="role-chip-list">
                  {deputies.length ? deputies.map(item => (
                    <span key={item.user_key} class="role-chip mono" title={item.user_key}>
                      <span>{item.username}</span>
                      {editable && (
                        <>
                          <button
                            type="button"
                            class="btn btn-secondary btn-xs"
                            disabled={roleBusy}
                            onClick={() => void saveRole(item.user_key, 'leader')}
                          >
                            改班長
                          </button>
                          <button
                            type="button"
                            class="chip-remove"
                            aria-label={`移除副班長 ${item.username}`}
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
                    <option value="leader">班長</option>
                    <option value="deputy">副班長</option>
                  </select>
                </div>
                <button type="submit" class="btn btn-primary btn-sm" disabled={roleBusy}>新增／更新</button>
              </form>
            )}
            {roleMessage.value && <p class="muted-text" role="status">{roleMessage}</p>}
          </div>
          <DetailTable caption="Windows RDP 直接成員" keys={['principal_name', 'principal_kind', 'principal_source', 'member_count', 'sid']} records={data.entries} />
          <DetailTable caption="Windows RDP 成員" keys={['principal_name', 'principal_kind', 'username', 'user_key']} records={data.members} />
          <DetailTable caption="Windows Administrators 成員" keys={['principal_name', 'principal_kind', 'principal_source', 'username', 'user_key']} records={data.admins.map(item => ({ ...item }))} />
          <DetailTable caption="以這台 VM 為目標的 Policy" keys={['policy_name', 'role_name', 'target_server_raw', 'target_match_status']} records={data.targets} />
          <DetailTable caption="吻合的 Policy 與 Windows 授權" keys={grantKeys} records={data.grants} />
        </div>
      )}
    </section>
  );
}

// --- Member Panel ---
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
        memberStatus.value = `Windows RDP 成員關聯共 ${vmCount} 台 VM；吻合授權證據 ${data.server_count} 台`;
        memberData.value = data;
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

// --- Reports Panel ---
const REPORT_META: Record<ReportType, { title: string; cols: string[] }> = {
  orphans: { title: '未對應的 Policy 目標', cols: ['server_key', 'target_server_raw', 'target_count', 'policy_count'] },
  no_target: { title: '無目標 Policy', cols: ['policy_name', 'role_name', 'policy_status'] },
  multi_server_members: { title: '多台 VM 的 Windows RDP 成員', cols: ['member_name', 'user_key', 'server_count', 'group_count', 'servers'] },
};

function fetchReport(type: ReportType, dataset: string) {
  switch (type) {
    case 'orphans':
      return unwrap(rpc.api.reports.orphans.$get({ query: { dataset } }), '產生報表失敗');
    case 'no_target':
      return unwrap(rpc.api.reports.no_target.$get({ query: { dataset } }), '產生報表失敗');
    case 'multi_server_members':
      return unwrap(rpc.api.reports.multi_server_members.$get({ query: { dataset } }), '產生報表失敗');
  }
}

export function ReportsPanel() {
  const reportType = signal<ReportType>('orphans');
  const reportStatus = signal('');
  const reportBusy = signal(false);
  const reportResult = signal<{ type: ReportType; rows: Record<string, unknown>[] } | null>(null);

  effect(() => {
    void datasetResetSeq.value;
    batch(() => {
      reportStatus.value = '';
      reportResult.value = null;
    });
  });

  const onSubmit = (event: Event) => {
    event.preventDefault();
    const type = reportType.peek();
    void runDatasetQuery(
      { busy: reportBusy, status: reportStatus, data: reportResult },
      '產生報表失敗',
      async (dataset, isCurrent) => {
        const data = await fetchReport(type, dataset);
        if (!isCurrent()) return;
        reportStatus.value = `共 ${data.rows.length} 筆`;
        reportResult.value = { type, rows: data.rows };
      },
    );
  };

  const result = reportResult.value;

  return (
    <section id="reports" class="card" aria-labelledby="reports-title">
      <h2 id="reports-title">報表</h2>
      <form class="actions form-end" id="reports-form" aria-labelledby="reports-title" onSubmit={onSubmit}>
        <div class="field field-wide">
          <label for="report-type">報表類型</label>
          <select id="report-type" {...bindSelect(reportType)}>
            {(Object.entries(REPORT_META) as [ReportType, { title: string }][]).map(([value, meta]) => (
              <option key={value} value={value}>{meta.title}</option>
            ))}
          </select>
        </div>
        <button type="submit" class="btn btn-primary" disabled={reportBusy}>產生報表</button>
      </form>
      <p id="reports-status" role="status">{reportStatus}</p>
      {result && (
        <div id="reports-data" class="tables">
          <DetailTable caption={REPORT_META[result.type].title} keys={REPORT_META[result.type].cols} records={result.rows} />
        </div>
      )}
    </section>
  );
}

// --- Status Panel ---
function CollectionProgressCard() {
  const progressInfo = collectionProgress.value;
  if (!progressInfo) return null;

  let progressStage = '';
  let progressTime = '';
  let showBar = false;
  let barValue = 0;
  let barMax = 1;
  if (progressInfo.error) {
    progressStage = progressInfo.error;
  } else if (progressInfo.progress) {
    const p = progressInfo.progress;
    const finished = p.status !== 'RUNNING';
    const phase = phaseLabels[p.phase] ?? p.phase;
    if (finished) {
      progressStage = p.status === 'FAILED'
        ? `${phase} · 採集失敗，請查看${p.snapshotId ? '採集紀錄' : '服務日誌'}`
        : p.snapshotId ? `快照 #${p.snapshotId} · ${displayValues[p.status] ?? p.status}`
          : p.status === 'BUSY' ? '已有另一筆採集正在執行' : '此排程時段已有採集紀錄';
      progressTime = `總耗時 ${Math.floor((p.updatedAt - p.startedAt) / 1000)} 秒`;
    } else {
      progressStage = phase + (p.counts
        ? ` · 已處理 ${p.counts.processed} / ${p.counts.total}${p.counts.problems ? ` · ${p.counts.problems} 項有問題` : ''}`
        : '');
      if (p.counts?.total) {
        showBar = true;
        barMax = p.counts.total;
        barValue = p.counts.processed;
      }
      const wait = Math.floor((progressInfo.now - p.updatedAt) / 1000);
      progressTime = `已耗時 ${Math.floor((progressInfo.now - p.startedAt) / 1000)} 秒 · 本階段 ${Math.floor((progressInfo.now - p.phaseStartedAt) / 1000)} 秒${wait >= 30 ? ` · 此階段已有 ${wait} 秒未回報新進度` : ''}`;
    }
  }

  return (
    <div id="collection-progress" class="progress-card">
      <p id="collection-stage" role="status">{progressStage}</p>
      {showBar && <progress id="collection-bar" aria-labelledby="collection-stage" max={barMax} value={barValue} />}
      {progressTime && <p id="collection-time" class="mono muted-text">{progressTime}</p>}
    </div>
  );
}

export function StatusPanel() {
  const collectToken = signal('');
  const collectStatus = signal('');
  const collectBusy = signal(false);

  const runs = statusRuns.value;
  const summary = summaryData.value;
  const canManual = manualEnabled.value;
  const canSchedule = scheduleEnabled.value;
  const isScheduleReady = scheduleReady.value;

  const submitOperator = async (mode: 'collect' | 'schedule') => {
    const token = collectToken.peek();
    if (!token) return;
    collectToken.value = '';
    collectBusy.value = true;
    const signalAbort = getExplorerSignal();
    try {
      const headers = { Authorization: 'Bearer ' + token };
      if (mode === 'schedule') {
        await unwrap(rpc.api.session.schedule.$post({ json: {} }, { headers }), '操作失敗');
        collectStatus.value = '已授權目前登入供排程採集';
        await refreshStatus();
        return;
      }
      const { jobId } = await unwrap(rpc.api.snapshot.collect.$post({ json: {} }, { headers }), '操作失敗');
      collectStatus.value = '採集已啟動';
      void refreshStatus();
      let run: { status: string; id?: string };
      do {
        await new Promise(resolve => setTimeout(resolve, 2000));
        signalAbort?.throwIfAborted();
        run = await unwrap(rpc.api.snapshot.collect[':jobId'].$get({ param: { jobId } }), '操作失敗');
      } while (run.status === 'RUNNING');
      if (run.status === 'SUCCESS' || run.status === 'PARTIAL') {
        collectStatus.value = '';
        await loadDatasets(run.id);
      } else {
        collectStatus.value = run.status === 'BUSY' ? '已有另一筆採集正在執行' : '手動採集失敗，請查看採集紀錄';
      }
      if (!signalAbort?.aborted) await refreshStatus();
    } catch (error) {
      if (!signalAbort?.aborted) collectStatus.value = errorMessage(error, '操作失敗');
    } finally {
      if (!signalAbort?.aborted) collectBusy.value = false;
    }
  };

  return (
    <section id="status" class="card" aria-labelledby="status-title">
      <div class="section-title">
        <h2 id="status-title">採集狀態</h2>
        <button id="refresh-status" type="button" class="btn btn-secondary btn-sm" onClick={() => void refreshStatus()}>
          <ReloadIcon />
          <span>更新狀態</span>
        </button>
      </div>
      <p id="schedule-status" role="status">{scheduleStatusText}</p>

      {canManual && (
        <form
          class="actions form-end"
          id="collect-form"
          aria-labelledby="status-title"
          onSubmit={(e: Event) => { e.preventDefault(); void submitOperator('collect'); }}
        >
          <div class="field">
            <label for="collect-token">操作權杖</label>
            <input
              id="collect-token"
              type="password"
              autoComplete="off"
              required
              {...bindInput(collectToken)}
            />
          </div>
          <button type="submit" class="btn btn-primary" disabled={collectBusy}>立即採集快照</button>
          {canSchedule && !isScheduleReady && (
            <button
              id="authorize-schedule"
              type="button"
              class="btn btn-secondary"
              disabled={collectBusy}
              onClick={() => void submitOperator('schedule')}
            >
              授權本次登入供排程採集
            </button>
          )}
        </form>
      )}
      {canSchedule && !canManual && <p id="collect-help">請先在部署設定填入 DDP_OPERATOR_TOKEN。</p>}
      <p id="collect-status" role="status">{collectStatus}</p>

      <CollectionProgressCard />

      {summary && (
        <dl id="summary" class="summary-grid">
          {Object.entries(summary).map(([key, value]) => (
            <div key={key} class="summary-tile">
              <dt>{summaryLabels[key] ?? key}</dt>
              <dd class="mono">
                {value && typeof value === 'object' ? (
                  Object.entries(value).map(([name, count]) => (
                    <div key={name}>{`${displayValues[name] || name}：${count}`}</div>
                  ))
                ) : (
                  key === 'sdp_confirmed_at' ? (fmt(value) || '尚未匯入') : String(value ?? '-')
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}

      <div id="runs" class="tables">
        <DataTable
          caption="最近採集紀錄"
          headers={['排程時段', '開始時間', '完成時間', '狀態', '採集結果']}
          rawKeys={['scheduled_for', 'started_at', 'finished_at', 'status', 'diagnostics']}
          rawRows={runs.map(run => [undefined, undefined, undefined, run.status, undefined])}
          rows={runs.map(run => [
            fmt(run.scheduled_for) || '手動',
            fmt(run.started_at),
            fmt(run.finished_at),
            displayValues[run.status] ?? run.status,
            formatDiagnostics(run.diagnostics),
          ])}
        />
      </div>
    </section>
  );
}

// --- SQL Panel ---
const DEFAULT_SQL = 'SELECT * FROM v_access_grant LIMIT 100';

export function SqlPanel() {
  const lastAutoSql = signal(DEFAULT_SQL);
  const sqlStatement = signal(DEFAULT_SQL);
  const sqlToken = signal('');
  const sqlLimit = signal('200');
  const sqlStatus = signal('');
  const sqlBusy = signal(false);
  const sqlResult = signal<{ columns: string[]; rows: string[][] } | null>(null);

  effect(() => {
    const id = selectedDatasetId.value;
    if (!/^\d+$/.test(id)) return;
    const next = `SELECT * FROM v_access_grant WHERE snapshot_id = ${id} LIMIT 20`;
    if (sqlStatement.peek() === lastAutoSql.peek()) {
      sqlStatement.value = next;
    }
    lastAutoSql.value = next;
  });

  const run = async (event?: Event) => {
    event?.preventDefault();
    sqlBusy.value = true;
    try {
      const data = await unwrap(
        rpc.api.sql.$post(
          { json: { sql: sqlStatement.peek(), limit: Number(sqlLimit.peek()) } },
          { headers: { Authorization: 'Bearer ' + sqlToken.peek() } },
        ),
        '查詢失敗',
      );
      sqlResult.value = { columns: data.columns, rows: data.rows.map(row => row.map(cellValue)) };
      sqlStatus.value = `回傳 ${data.row_count} 列（上限 ${data.limit}）${data.truncated ? '，尚有更多結果' : ''}`;
    } catch (error) {
      sqlStatus.value = errorMessage(error, '查詢失敗');
    } finally {
      sqlBusy.value = false;
    }
  };

  const result = sqlResult.value;

  return (
    <section id="sql" class="card" aria-labelledby="sql-title">
      <h2 id="sql-title">唯讀 SQL</h2>
      <form id="sql-form" aria-labelledby="sql-title" onSubmit={run}>
        <div class="field">
          <label for="statement">SQL</label>
          <textarea
            id="statement"
            class="mono"
            rows={4}
            maxLength={16000}
            required
            {...bindInput(sqlStatement)}
            onKeyDown={(e: KeyboardEvent) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !sqlBusy.peek()) {
                e.preventDefault();
                void run();
              }
            }}
          />
        </div>
        <div class="actions form-end">
          <div class="field">
            <label for="sql-token">操作權杖</label>
            <input
              id="sql-token"
              type="password"
              required
              {...bindInput(sqlToken)}
            />
          </div>
          <div class="field">
            <label for="sql-limit">最大列數</label>
            <input
              id="sql-limit"
              type="number"
              min={1}
              max={5000}
              required
              {...bindInput(sqlLimit)}
            />
          </div>
          <button type="submit" class="btn btn-primary" disabled={sqlBusy}>執行查詢</button>
        </div>
      </form>
      <p id="sql-status" role="status">{sqlStatus}</p>
      {result && (
        <div id="sql-data" class="tables">
          <DataTable caption="SQL 結果" headers={result.columns} rows={result.rows} />
        </div>
      )}
    </section>
  );
}

// --- SDP Panel ---
const SDP_FIELDS = ['request_id', 'account', 'bg', 'bu', 'group_name', 'hostname', 'policy_name', 'nb_hostnames', 'updated_at', 'imported_at'] as const;

export function SdpPanel() {
  const rows = sdpRows.value;
  const profiles = sdpProfiles.value;
  const headers = [
    '操作',
    ...SDP_FIELDS.map(key => labels[key] || (key === 'updated_at' ? '人員更新時間' : key)),
    'AD Name', 'FirstName', 'LastName', 'Mail',
  ];
  const tableRows = rows.map(row => {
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
          headers={headers}
          rows={tableRows}
          actionRender={index => (
            <button
              type="button"
              class="btn btn-secondary btn-xs"
              onClick={() => { sdpEditRow.value = rows[index]; }}
            >
              編輯
            </button>
          )}
        />
      </div>
    </section>
  );
}
