'use strict';

const get = id => document.getElementById(id);
const grantLabels = {
  policy_name: 'Zentera Role', ps_computer_name: 'VM Hostname', group_name: 'Group Name', member_name: 'User(s)',
  user_key: '帳號範圍', object_class: '直接成員類型', from_role: 'zCenter 角色', policy_status: 'Policy 狀態',
  target_server_raw: 'Policy 目標', target_match_status: '目標比對', policy_match_status: 'Policy 全部目標比對',
};
const labels = {
  ...grantLabels,
  hostname: 'VM 主機', principal_name: 'RDP 直接成員', principal_kind: '直接成員類型', sid: 'SID',
  member_count: '成員數', role_name: 'zCenter 角色', target_count: '目標數', policy_count: 'Policy 數',
  server_count: '主機數', servers: '主機', username: '使用者',
  sdp_request_ids: 'SDP 工單號', sdp_updated_at: 'SDP 人員更新時間', nb_hostnames: 'NB Hostname',
  status: 'Status', reinstated_time: 'Reinstated time', target_server_key: 'server_key', request_id: 'SDP 工單號',
  record_source: '資料來源', imported_at: '匯入時間', account: 'AD Account', bg: 'BG', bu: 'BU',
  principal_source: 'PrincipalSource', access_policy_type: 'Access Role Type', policy_id: 'Role ID', rdp_id: 'SID',
  group_count: '群組數', member_names: 'RPC 展開成員名單',
};
const values = {
  GROUP: '群組', USER: '使用者', matched: '全部吻合', mixed: '部分吻合', orphan: '快照中無對應 VM',
  empty: '無目標', matched_exact: '原名吻合', matched_normalized: '端點 ID 或正規化吻合',
  SUCCESS: '成功', FAILED: '失敗', PARTIAL: '部分完成', SCANNED: '查詢完成', RUNNING: '採集中',
};
const summaryLabels = {
  policies: 'Policy', servers: 'VM 清單', rdp_principals: 'RDP 直接成員', members: 'Windows 使用者',
  user_policies: '使用者與 Policy 關聯', access_grants: '吻合的授權列', orphan_targets: '未對應的 Policy 目標',
  sdp_pairs: 'SDP 申請配對（未開通）', sdp_requests: 'SDP 工單', sdp_accounts: 'SDP 帳號', sdp_vms: 'SDP VM', sdp_confirmed_at: '最近確認時間',
  policy_targets: 'Role 目標', group_links: '群組成員關聯', grant_rows: '聚合關聯列', policy_distribution: 'Role 主機掃描覆蓋',
  target_distribution: '本列主機掃描比對', object_distribution: 'ObjectClass', principal_distribution: 'PrincipalSource',
};
const grantKeys = Object.keys(grantLabels);
const selects = new WeakMap();
const datetime = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Taipei', hourCycle: 'h23' });
const defaultSort = 'member_name';
const state = { page: 1, sort: defaultSort, dir: 'asc', filters: {}, pageCount: 1, datasets: [], profileEnabled: false, localOperations: false };
let queryVersion = 0;
let datasetVersion = 0;
let statusVersion = 0;
let summaryVersion = 0;
let activePanel = 'query';
let explorerRequests = null;
const expiredSession = '登入工作階段已失效，請重新登入';

function element(tag, text) {
  const target = document.createElement(tag);
  if (text !== undefined) target.textContent = text;
  return target;
}

function cellValue(value) {
  if (value === null || value === undefined) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function rowValues(rows, keys) {
  return rows.map(row => keys.map(key =>
    ['object_class', 'principal_kind', 'target_match_status', 'policy_match_status'].includes(key) ?
      (values[row[key]] ?? cellValue(row[key])) : cellValue(row[key])));
}

function renderBody(table, rows) {
  selects.get(table)?.();
  selects.delete(table);
  const fragment = document.createDocumentFragment();
  if (!rows.length) {
    const tr = element('tr');
    const cell = element('td', '沒有資料');
    cell.colSpan = Math.max(1, table.tHead.rows[0].cells.length);
    cell.className = 'empty-cell';
    tr.append(cell);
    fragment.append(tr);
  }
  for (const row of rows) {
    const tr = element('tr');
    for (const value of row) {
      const td = element('td', value);
      if (value) td.title = value;
      tr.append(td);
    }
    fragment.append(tr);
  }
  table.tBodies[0].replaceChildren(fragment);
  if (rows.length && rows[0].length) selects.set(table, enableTableSelection(table, rows));
}

function appendTable(target, caption, headers, rows) {
  const wrapper = element('div');
  wrapper.className = 'table-region';
  wrapper.tabIndex = 0;
  wrapper.setAttribute('role', 'region');
  wrapper.setAttribute('aria-label', caption);
  const table = element('table');
  table.createCaption().textContent = caption;
  const header = table.createTHead().insertRow();
  for (const title of headers) {
    const th = element('th', title);
    th.scope = 'col';
    header.append(th);
  }
  table.createTBody();
  wrapper.append(table);
  target.append(wrapper);
  renderBody(table, rows);
}

function detailTable(target, caption, keys, rows) {
  appendTable(target, caption, keys.map(key => labels[key] ?? key), rowValues(rows, keys));
}

async function api(path, params, options) {
  const needsSession = path !== '/api/session' && path !== '/api/session/login';
  const signal = needsSession ? explorerRequests?.signal : undefined;
  if (needsSession && !signal) throw new Error(expiredSession);
  const requestSignal = signal && options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
  const headers = new Headers(options?.headers);
  if (state.localOperations) headers.set('X-SDP-Request', '1');
  const response = await fetch(path + (params?.size ? '?' + params : ''), { ...options, headers, credentials: 'same-origin', signal: requestSignal });
  signal?.throwIfAborted();
  if (response.status === 401 && needsSession) {
    showLogin(expiredSession);
    throw new Error(expiredSession);
  }
  const data = await response.json();
  signal?.throwIfAborted();
  if (!response.ok) throw new Error(data.error ?? '請求失敗');
  return data;
}

function showLogin(message = '') {
  const explorer = get('explorer');
  for (const id of ['explorer', 'explorer-nav', 'snapshot-controls']) get(id).hidden = true;
  if (explorerRequests) {
    explorerRequests.abort();
    explorerRequests = null;
    ++queryVersion;
    ++datasetVersion;
    ++statusVersion;
    get('dataset').replaceChildren();
    get('dataset').disabled = true;
    Object.assign(state, { page: 1, sort: defaultSort, dir: 'asc', filters: {}, pageCount: 1, datasets: [], profileEnabled: false, localOperations: false });
    for (const multi of multiInputs.values()) multi.reset();
    currentRows = [];
    for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close('cancel');
    const table = get('query-table');
    renderBody(table, []);
    for (const th of table.tHead.rows[0].cells) th.removeAttribute('aria-sort');
    for (const id of pageButtons) get(id).disabled = true;
    for (const id of ['csv', 'xlsx']) {
      get(id).hidden = true;
      get(id).removeAttribute('href');
    }
    for (const form of explorer.querySelectorAll('form')) {
      form.reset();
      for (const button of form.querySelectorAll('button:disabled')) button.disabled = false;
    }
    for (const id of ['server-data', 'member-data', 'reports-data', 'sql-data', 'runs', 'summary',
      'query-status', 'server-status', 'member-status', 'profile-status', 'reports-status',
      'sql-status', 'schedule-status', 'collect-status', 'snapshot-message', 'logout-status', 'session-user', 'sdp-status', 'sdp-data', 'top-summary']) {
      get(id).replaceChildren();
    }
    for (const id of ['sql', 'sql-link', 'sdp', 'sdp-link', 'source-field', 'collect-form', 'collect-help', 'profile-status', 'snapshot-message', 'logout-status']) {
      get(id).hidden = true;
    }
  }
  get('session-gate').hidden = false;
  get('session-check-status').hidden = get('retry-session').hidden = true;
  get('sign-in').hidden = false;
  get('login-status').textContent = message;
  get('login-username').focus();
}

function showExplorer(session) {
  explorerRequests = new AbortController();
  get('session-gate').hidden = true;
  get('session-user').textContent = session.username ?? '';
  get('session-user').hidden = get('logout').hidden = !session.username;
  get('logout').disabled = false;
  for (const id of ['explorer', 'explorer-nav', 'snapshot-controls']) get(id).hidden = false;
  showPanel('query');
  void refreshStatus().then(() => { if (explorerRequests) return loadDatasets(); });
  get('collection-progress').hidden = true;
  if (session.required) void pollCollection(explorerRequests.signal);
}

const phases = {
  PREPARE: '準備採集', INVENTORY: '取得 zCenter VM 清單', DOMAIN: '查詢 Windows 網域',
  SCAN: '掃描 Windows RDP 權限', SAVE_RDP: '寫入 RDP 直接成員',
  GROUPS: '展開 RDP 群組', POLICIES: '取得 zCenter Policy 與 ACL', PUBLISH: '儲存並發布快照',
};

async function pollCollection(signal) {
  const panel = get('collection-progress');
  const label = get('collection-stage');
  const bar = get('collection-bar');
  const time = get('collection-time');
  let lastRun;
  while (!signal.aborted) {
    try {
      const { progress, now } = await api('/api/status', new URLSearchParams({ progress: '1' }),
        { signal: AbortSignal.timeout(8000) });
      if (signal.aborted) return;
      const finished = progress && progress.status !== 'RUNNING';
      const counts = progress?.counts;
      const phase = phases[progress?.phase];
      panel.hidden = !progress;
      bar.hidden = !progress || finished || !counts?.total;
      time.textContent = '';
      if (progress) {
        let message;
        if (finished) {
          message = progress.status === 'FAILED'
            ? phase + ' · 採集失敗，請查看' + (progress.snapshotId ? '採集紀錄' : '服務日誌')
            : progress.snapshotId ? '快照 #' + progress.snapshotId + ' · ' + values[progress.status]
              : progress.status === 'BUSY' ? '已有另一筆採集正在執行' : '此排程時段已有採集紀錄';
          time.textContent = '總耗時 ' + Math.floor((progress.updatedAt - progress.startedAt) / 1000) + ' 秒';
        } else {
          message = phase;
          if (counts) message += ' · 已處理 ' + counts.processed + ' / ' + counts.total +
            (counts.problems ? ' · ' + counts.problems + ' 項有問題' : '');
          if (!bar.hidden) {
            bar.max = counts.total;
            bar.value = counts.processed;
          }
          const wait = Math.floor((now - progress.updatedAt) / 1000);
          time.textContent = '已耗時 ' + Math.floor((now - progress.startedAt) / 1000) + ' 秒' +
            ' · 本階段 ' + Math.floor((now - progress.phaseStartedAt) / 1000) + ' 秒' +
            (wait >= 30 ? ' · 此階段已有 ' + wait + ' 秒未回報新進度' : '');
        }
        if (label.textContent !== message) label.textContent = message;
      }
      if (lastRun?.status === 'RUNNING' && (finished || lastRun.startedAt !== progress?.startedAt)) {
        void refreshStatus();
      }
      lastRun = progress;
    } catch {
      if (signal.aborted) return;
      panel.hidden = false;
      bar.hidden = true;
      time.textContent = '';
      const message = '暫時無法取得採集進度，正在重新連線';
      if (label.textContent !== message) label.textContent = message;
    }
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
}

async function loadSession() {
  const status = get('session-check-status');
  status.hidden = false;
  status.textContent = '正在檢查登入狀態';
  get('retry-session').hidden = true;
  try {
    const session = await api('/api/session');
    if (session.required && !session.username) showLogin();
    else showExplorer(session);
  } catch {
    status.textContent = '無法檢查登入狀態，請重試';
    get('retry-session').hidden = false;
  }
}

function withDataset(params = new URLSearchParams()) {
  const query = new URLSearchParams(params);
  if (get('dataset').value) query.set('dataset', get('dataset').value);
  return query;
}

function formParams(form) {
  return new URLSearchParams([...new FormData(form)].filter(([, value]) => value));
}

function fmt(value) {
  return value ? datetime.format(new Date(value)) : '';
}

function diagnostics(info) {
  if (info.error) return info.error;
  const online = info.scannedScope === 'ONLINE';
  const counts = [
    [online ? '在線 VM' : '清單中的 VM', info.candidateVms],
    ...(online ? [['離線', info.offlineVms]] : []),
    ['查詢失敗', info.failedVms], ['成員部分完成', info.incompleteVms], ['略過無效主機', info.rejectedVms],
  ];
  return counts.map(([title, count]) => title + ' ' + (count ?? 0)).join(' · ');
}

async function refreshStatus() {
  const version = ++statusVersion;
  try {
    const [data, session] = await Promise.all([api('/api/status'), api('/api/session')]);
    if (version !== statusVersion) return;
    if (session.required && !session.username) {
      showLogin(expiredSession);
      return;
    }
    state.profileEnabled = data.profileEnabled;
    if (state.localOperations !== Boolean(data.localOperations)) {
      state.localOperations = Boolean(data.localOperations);
      get('source').value = state.localOperations ? 'all' : 'snapshot';
    }
    get('source-field').hidden = get('sdp-link').hidden = !state.localOperations;
    updateSourceControls();
    const schedule = data.scheduleReady ? '每日 07:30、12:30 採集（台北時間）'
      : data.scheduleEnabled ? '排程等待操作員授權登入' : '自動採集已停用';
    const owner = session.ownsSchedule ? '本次登入已授權排程'
      : session.scheduleOwner ? `排程帳號 ${session.scheduleOwner}` : '';
    get('schedule-status').textContent = [schedule, owner].filter(Boolean).join(' · ');
    get('collect-form').hidden = !data.manualEnabled;
    get('authorize-schedule').hidden = !data.scheduleEnabled || data.scheduleReady;
    get('collect-help').hidden = !data.scheduleEnabled || data.manualEnabled;
    get('sql-link').hidden = !data.sqlEnabled;
    if (!data.sqlEnabled && activePanel === 'sql') showPanel('query');
    if (!state.localOperations && activePanel === 'sdp') showPanel('query');
    const target = get('runs');
    target.replaceChildren();
    appendTable(target, '最近採集紀錄', ['排程時段', '開始時間', '完成時間', '狀態', '採集結果'],
      data.runs.map(run => [fmt(run.scheduled_for) || '手動', fmt(run.started_at), fmt(run.finished_at),
        values[run.status] ?? run.status, diagnostics(run.diagnostics)]));
  } catch (error) {
    if (version === statusVersion) get('schedule-status').textContent = error.message;
  }
}

async function changeDataset() {
  const version = ++datasetVersion;
  state.page = 1;
  state.filters = {};
  renderHeader();
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close('cancel');
  for (const name of ['server', 'member', 'reports']) {
    get(name + '-status').textContent = '';
    get(name + '-data').replaceChildren();
  }
  get('profile-status').hidden = true;
  get('summary').replaceChildren();
  const id = get('dataset').value;
  if (/^\d+$/.test(id)) get('statement').value = `SELECT * FROM v_access_grant WHERE snapshot_id = ${id} LIMIT 20`;
  try { if (id) localStorage.setItem('vmgs.dataset', id); } catch {}
  const selected = state.datasets.find(item => String(item.id) === id);
  if (selected && !selected.diagnostics?.principalSourceRecorded) get('principal-source').value = '';
  const notes = [];
  if (selected && selected.diagnostics.scannedScope !== 'ONLINE') notes.push('這份快照尚未篩選在線狀態。');
  if (selected?.status === 'PARTIAL') notes.push('這份快照僅完成部分 VM 或成員查詢。' + diagnostics(selected.diagnostics));
  get('snapshot-message').hidden = !notes.length;
  get('snapshot-message').textContent = notes.join(' ');
  await Promise.all([runQuery(), refreshSummary(version), ...(activePanel === 'sdp' ? [loadSDP()] : [])]);
}

async function refreshSummary(version = datasetVersion) {
  const request = ++summaryVersion;
  const id = get('dataset').value;
  const source = get('source').value;
  get('summary').replaceChildren();
  get('top-summary').replaceChildren();
  await (async () => {
    if (!id) return;
    try {
      const data = await api('/api/summary', withDataset(new URLSearchParams({source})));
      if (request !== summaryVersion || version !== datasetVersion || source !== get('source').value) return;
      for (const [key, value] of Object.entries(data)) {
        const item = element('div');
        const detail = element('dd');
        if (value && typeof value === 'object') {
          for (const [name, count] of Object.entries(value)) detail.append(element('div', `${values[name] || name}：${count}`));
        } else detail.textContent = key === 'sdp_confirmed_at' ? fmt(value) || '尚未匯入' : String(value);
        item.append(element('dt', summaryLabels[key] ?? key), detail);
        get('summary').append(item);
        if (['policies', 'servers', 'members', 'orphan_targets', 'sdp_pairs'].includes(key)) get('top-summary').append(item.cloneNode(true));
      }
    } catch (error) {
      if (version === datasetVersion) {
        get('snapshot-message').hidden = false;
        get('snapshot-message').textContent = error.message;
      }
    }
  })();
}

async function loadDatasets(snapshotId = get('dataset').value) {
  const signal = explorerRequests.signal;
  try {
    const { datasets } = await api('/api/datasets');
    state.datasets = datasets;
    const selector = get('dataset');
    selector.replaceChildren(...datasets.map(item => new Option(fmt(item.finished_at) + ' · ' + (values[item.status] ?? item.status), item.id)));
    selector.disabled = datasets.length === 0;
    if (!snapshotId) { try { snapshotId = localStorage.getItem('vmgs.dataset'); } catch {} }
    if (datasets.some(row => String(row.id) === snapshotId)) selector.value = snapshotId;
    await changeDataset();
  } catch (error) {
    if (!signal.aborted) get('query-status').textContent = error.message;
  }
}

for (const name of ['server', 'member', 'reports']) {
  const form = get(name + '-form');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const signal = explorerRequests.signal;
    const version = datasetVersion;
    const status = get(name + '-status');
    const target = get(name + '-data');
    const params = withDataset(formParams(form));
    const button = event.submitter;
    const path = name === 'reports' ? '/api/reports/' + params.get('type') : '/api/' + name;
    button.disabled = true;
    status.textContent = '正在查詢';
    target.replaceChildren();
    if (name === 'member') get('profile-status').hidden = true;
    try {
      const data = await api(path, params);
      if (version !== datasetVersion) return;
      if (name === 'server') {
        status.textContent = data.vm ? `${values[data.vm.scan_status] ?? data.vm.scan_status} · ${data.entries.length} 組授權項 · ${data.member_count} 位 Windows 成員 · ${data.policy_count} 項 Role` : '找不到 VM';
        if (!data.vm) return;
        if (data.vm.issues.length) status.textContent += ' · ' + data.vm.issues.join('、');
        detailTable(target, 'Windows RDP 直接成員', ['principal_name', 'principal_kind', 'principal_source', 'member_count', 'sid'], data.entries);
        detailTable(target, 'Windows RDP 成員', ['principal_name', 'principal_kind', 'username', 'user_key'], data.members);
        detailTable(target, '以這台 VM 為目標的 Policy', ['policy_name', 'role_name', 'target_server_raw', 'target_match_status'], data.targets);
        detailTable(target, '吻合的 Policy 與 Windows 授權', grantKeys, data.grants);
      } else if (name === 'member') {
        status.textContent = `Windows RDP 成員關聯共 ${new Set(data.windows_memberships.map(row => row.host_key)).size} 台 VM；吻合授權證據 ${data.server_count} 台`;
        detailTable(target, '吻合的 Policy 與 Windows 授權', grantKeys, data.rows);
        detailTable(target, 'Windows RDP 成員關聯', ['hostname', 'principal_name', 'principal_kind', 'username', 'user_key'], data.windows_memberships);
        if (state.profileEnabled && state.localOperations) {
          const profileStatus = get('profile-status');
          profileStatus.hidden = false;
          profileStatus.textContent = '正在查詢人員目錄';
          const key = params.get('key');
          const { users } = await postJson('/api/snapshot/users', {dataset: params.get('dataset'), accounts: [key]});
          const profile = users[key];
          if (version !== datasetVersion) return;
          profileStatus.textContent = profile
            ? [profile.name, profile.email, profile.bg, profile.bu, profile.department].filter(Boolean).join(' · ')
            : '人員目錄目前沒有可顯示的資料';
        }
      } else {
        const columns = {
          orphans: ['server_key', 'target_server_raw', 'target_count', 'policy_count'],
          no_target: ['policy_name', 'role_name', 'policy_status'],
          multi_server_members: ['member_name', 'user_key', 'server_count', 'group_count', 'servers'],
        };
        status.textContent = '共 ' + data.rows.length + ' 筆';
        detailTable(target, get('report-type').selectedOptions[0].textContent, columns[params.get('type')], data.rows);
      }
    } catch (error) {
      if (version === datasetVersion) status.textContent = error.message;
    } finally {
      if (!signal.aborted) button.disabled = false;
    }
  });
}

function operatorRequest(token, body) {
  return {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

get('collect-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const signal = explorerRequests.signal;
  const buttons = form.querySelectorAll('button[type="submit"]');
  const schedule = event.submitter === get('authorize-schedule');
  const path = event.submitter?.getAttribute('formaction') ?? form.getAttribute('action');
  const token = get('collect-token');
  const request = operatorRequest(token.value, {});
  token.value = '';
  const status = get('collect-status');
  for (const button of buttons) button.disabled = true;
  try {
    if (schedule) {
      await api(path, null, request);
      status.textContent = '已授權目前登入供排程採集';
      await refreshStatus();
      return;
    }
    const { jobId } = await api(path, null, request);
    status.textContent = '採集已啟動';
    void refreshStatus();
    let run;
    do {
      await new Promise(resolve => setTimeout(resolve, 2000));
      signal.throwIfAborted();
      run = await api('/api/snapshot/collect/' + encodeURIComponent(jobId));
    } while (run.status === 'RUNNING');
    if (run.status === 'SUCCESS' || run.status === 'PARTIAL') {
      status.textContent = '';
      await loadDatasets(run.id);
    } else {
      status.textContent = run.status === 'BUSY' ? '已有另一筆採集正在執行' : '手動採集失敗，請查看採集紀錄';
    }
    if (!signal.aborted) await refreshStatus();
  } catch (error) {
    if (!signal.aborted) status.textContent = error.message;
  } finally {
    if (!signal.aborted) for (const button of buttons) button.disabled = false;
  }
});

get('sql-form').addEventListener('submit', async event => {
  event.preventDefault();
  const signal = explorerRequests.signal;
  const button = event.submitter;
  const status = get('sql-status');
  const target = get('sql-data');
  button.disabled = true;
  try {
    const data = await api('/api/sql', null, operatorRequest(get('sql-token').value, { sql: get('statement').value, limit: Number(get('sql-limit').value) }));
    target.replaceChildren();
    appendTable(target, 'SQL 結果', data.columns, data.rows.map(row => row.map(cellValue)));
    status.textContent = `回傳 ${data.row_count} 列（上限 ${data.limit}）${data.truncated ? '，尚有更多結果' : ''}`;
  } catch (error) {
    if (!signal.aborted) status.textContent = error.message;
  } finally {
    if (!signal.aborted) button.disabled = false;
  }
});
get('statement').addEventListener('keydown', event => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    const form = get('sql-form');
    const button = form.querySelector('button[type=submit]');
    if (!button.disabled) form.requestSubmit(button);
  }
});

get('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  const password = get('login-password');
  const body = JSON.stringify({ username: get('login-username').value, password: password.value });
  password.value = '';
  button.disabled = true;
  const status = get('login-status');
  status.textContent = '正在驗證 AD 登入';
  try {
    const session = await api('/api/session/login', null, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    form.reset();
    showExplorer(session);
    get('explorer-title').focus();
  } catch (error) {
    status.textContent = error.message;
    password.focus();
  } finally {
    button.disabled = false;
  }
});

get('logout').addEventListener('click', async event => {
  const button = event.currentTarget;
  const signal = explorerRequests.signal;
  const status = get('logout-status');
  status.hidden = true;
  button.disabled = true;
  try {
    await api('/api/session/logout', null, { method: 'POST' });
    if (!signal.aborted) showLogin('已登出');
  } catch (error) {
    if (!signal.aborted) {
      status.textContent = error.message;
      status.hidden = false;
    }
  } finally {
    if (!signal.aborted) button.disabled = false;
  }
});

function showPanel(panel) {
  activePanel = panel;
  for (const button of get('explorer-nav').querySelectorAll('[data-panel]')) {
    const selected = button.dataset.panel === panel;
    button.setAttribute('aria-pressed', String(selected));
    get(button.dataset.panel).hidden = !selected;
  }
  if (panel === 'sdp') void loadSDP();
}
for (const button of get('explorer-nav').querySelectorAll('[data-panel]')) {
  button.addEventListener('click', () => showPanel(button.dataset.panel));
}
setupQuery();
setupSDP();
get('query-form').addEventListener('submit', event => {
  event.preventDefault();
  state.page = 1;
  for (const multi of multiInputs.values()) multi.commit();
  void runQuery();
});
get('query-form').addEventListener('reset', () => {
  if (!explorerRequests) return;
  state.page = 1;
  state.filters = {};
  state.dir = 'asc';
  const pageSize = get('page-size').value;
  const source = get('source').value;
  for (const multi of multiInputs.values()) multi.reset();
  setTimeout(() => {
    get('page-size').value = pageSize;
    get('source').value = source;
    if (!state.datasets.find(item => String(item.id) === get('dataset').value)?.diagnostics?.principalSourceRecorded) get('principal-source').value = '';
    updateSourceControls();
    renderHeader();
    void runQuery();
  });
});
get('page-size').addEventListener('change', () => { state.page = 1; void runQuery(); });
for (const format of ['csv', 'xlsx']) get(format).addEventListener('click', event => { event.preventDefault(); void exportQuery(format); });
get('source').addEventListener('change', () => {
  state.filters = {}; state.page = 1;
  updateSourceControls(); renderHeader();
  void runQuery(); void refreshSummary();
});
get('sdp-reload').addEventListener('click', () => void loadSDP());
get('first').addEventListener('click', () => { state.page = 1; void runQuery(); });
get('last').addEventListener('click', () => { state.page = state.pageCount; void runQuery(); });
get('previous').addEventListener('click', () => { state.page--; void runQuery(); });
get('next').addEventListener('click', () => { state.page++; void runQuery(); });
get('dataset').addEventListener('change', () => void changeDataset());
get('reload').addEventListener('click', () => { void loadDatasets(); void refreshStatus(); });
get('refresh-status').addEventListener('click', () => void refreshStatus());
get('retry-session').addEventListener('click', () => void loadSession());
void loadSession();
