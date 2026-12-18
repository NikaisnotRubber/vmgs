'use strict';

const accountKeys = ['member_name', 'sdp_request_ids', 'sdp_updated_at', 'nb_hostnames', 'status', 'reinstated_time'];
const fixedKeys = ['member_name', 'ps_computer_name', 'group_name', 'policy_name', ...accountKeys.slice(1)];
const pageButtons = ['first', 'previous', 'next', 'last'];
const filterKeys = new Set(['member_name', 'ps_computer_name', 'group_name', 'policy_name', 'policy_match_status', 'target_match_status', 'target_count']);
const multiInputs = new Map();
let currentRows = [];
let profileQueue = Promise.resolve();
let filterRequest = 0;
let filterDraft;

function setupMulti(input, mode, pair) {
  const tags = element('div');
  tags.className = 'tags';
  pair.before(tags);
  const items = [];
  const split = value => value.split(/[,，\n]/).map(part => part.trim()).filter(Boolean);
  function render() {
    tags.replaceChildren(...items.map(value => {
      const button = element('button', value + ' ×');
      button.type = 'button';
      button.setAttribute('aria-label', '移除 ' + value);
      button.addEventListener('click', () => { items.splice(items.indexOf(value), 1); render(); input.focus(); });
      return button;
    }));
  }
  function add(parts) {
    for (const value of parts) if (!items.some(item => item.toLowerCase() === value.toLowerCase())) items.push(value);
    render();
  }
  function commit(all = false) {
    if (mode.value !== 'multi') return;
    const parts = input.value.split(/[,，\n]/);
    input.value = all ? '' : parts.pop();
    add(split(parts.join(',')));
  }
  mode.addEventListener('change', () => {
    if (mode.value === 'multi') commit(true);
    else {
      input.value = [...items, input.value].filter(Boolean).join(',');
      items.length = 0;
      render();
    }
    input.placeholder = mode.value === 'multi' ? '逗號分隔，可貼上多筆' : '';
  });
  input.addEventListener('input', event => { if (!event.isComposing) commit(); });
  input.addEventListener('compositionend', () => commit());
  input.addEventListener('keydown', event => { if (event.key === 'Enter' && event.isComposing) event.preventDefault(); });
  input.addEventListener('paste', event => {
    const text = event.clipboardData?.getData('text');
    if (mode.value !== 'multi' || !text || !/[,，\n]/.test(text)) return;
    event.preventDefault();
    add(split(input.value.slice(0, input.selectionStart) + text + input.value.slice(input.selectionEnd)));
    input.value = '';
  });
  multiInputs.set(input.name, {
    value: () => [...items, input.value].filter(Boolean).join(','),
    commit: () => commit(true),
    reset: () => { items.length = 0; input.placeholder = ''; render(); },
  });
}

function queryParams() {
  const params = withDataset(formParams(get('query-form')));
  for (const [name, multi] of multiInputs) {
    if (params.get(name + '_mode') === 'multi') params.set(name, multi.value());
  }
  if (Object.keys(state.filters).length) params.set('filters', JSON.stringify(state.filters));
  params.set('sort', state.sort);
  params.set('dir', state.dir);
  return params;
}

function optionalKeys() { return [...grantKeys.filter(key => !fixedKeys.includes(key)), 'target_server_key', 'member_names', 'principal_source',
  'target_count', 'access_policy_type', 'member_count', 'policy_id', 'rdp_id', 'imported_at']; }
function visibleKeys() { return [...fixedKeys, ...optionalKeys().filter(key => get('column-' + key)?.checked)]; }

function sortUsers(button) {
  state.dir = state.dir === 'asc' ? 'desc' : 'asc';
  state.page = 1;
  button.closest('th').setAttribute('aria-sort', state.dir === 'asc' ? 'ascending' : 'descending');
  void runQuery();
}

function renderHeader() {
  const header = get('query-table').tHead.rows[0];
  header.replaceChildren();
  for (const key of visibleKeys()) {
    const th = element('th');
    th.scope = 'col';
    if (key === defaultSort) {
      th.setAttribute('aria-sort', state.dir === 'asc' ? 'ascending' : 'descending');
      const sort = element('button', labels[key]);
      sort.type = 'button';
      sort.setAttribute('aria-description', '可排序');
      sort.setAttribute('commandfor', 'query-table');
      sort.setAttribute('command', '--sort');
      const icon = element('span');
      icon.className = 'sort-icon';
      icon.setAttribute('aria-hidden', 'true');
      sort.append(icon);
      if (!('commandForElement' in HTMLButtonElement.prototype)) sort.addEventListener('click', () => sortUsers(sort));
      th.append(sort);
    } else th.append(element('span', labels[key] ?? key));
    if (filterKeys.has(key)) {
      const active = Object.hasOwn(state.filters, key);
      const button = element('button', active ? '已篩選' : '篩選');
      button.type = 'button';
      button.className = 'filter-button';
      button.dataset.column = key;
      button.setAttribute('aria-label', labels[key] + (active ? ' 已套用篩選' : ' 篩選'));
      button.addEventListener('click', () => void openFilter(key));
      th.append(button);
    }
    header.append(th);
  }
}

function setupQuery() {
  get('query-table').addEventListener('command', event => {
    if (event.command === '--sort') sortUsers(event.source);
  });
  for (const [name, title] of [['member', labels.member_name], ['ps', labels.ps_computer_name], ['group', labels.group_name]]) {
    const field = element('div');
    field.className = 'field';
    const label = element('label', title);
    label.htmlFor = 'filter-' + name;
    const pair = element('div');
    pair.className = 'pair';
    const input = element('input');
    input.type = 'text';
    input.name = name;
    input.id = label.htmlFor;
    input.maxLength = 8000;
    input.spellcheck = false;
    const mode = element('select');
    mode.name = name + '_mode';
    mode.setAttribute('aria-label', title + '比對模式');
    for (const [key, value] of [['like', '模糊'], ['exact', '精確'], ['multi', '多值']]) mode.append(new Option(value, key));
    pair.append(input, mode);
    field.append(label, pair);
    get('query-fields').append(field);
    setupMulti(input, mode, pair);
  }
  for (const key of optionalKeys()) {
    const label = element('label');
    label.className = 'check';
    const input = element('input');
    input.type = 'checkbox';
    input.id = 'column-' + key;
    try { input.checked = localStorage.getItem('vmgs.column.' + key) === '1'; } catch {}
    input.defaultChecked = input.checked;
    input.addEventListener('change', () => {
      input.defaultChecked = input.checked;
      try { localStorage.setItem('vmgs.column.' + key, input.checked ? '1' : '0'); } catch {}
      renderHeader();
      renderUsers(currentRows);
    });
    label.append(input, labels[key] ?? key);
    get('column-options').append(label);
  }
  renderHeader();
  get('filter-values-search').addEventListener('input', event => {
    for (const label of get('filter-values').children) label.hidden = !label.textContent.toLowerCase().includes(event.target.value.toLowerCase());
  });
  get('filter-all').addEventListener('change', event => {
    filterDraft.mode = event.target.checked ? 'exclude' : 'include';
    filterDraft.selected = new Set(event.target.checked ? filterDraft.values : []);
    for (const input of get('filter-values').querySelectorAll('input')) input.checked = event.target.checked;
    updateFilterSelection();
  });
  get('filter-dialog').addEventListener('close', applyFilter);
}

function showRoles(vm, relations) {
  get('role-dialog-title').textContent = vm + ' · Zentera Role';
  const target = get('role-details');
  target.replaceChildren();
  appendTable(target, 'VM 關聯明細', [labels.policy_name, labels.group_name, labels.record_source, labels.request_id, labels.target_match_status, '篩選結果'],
    relations.map(row => [row.policy_name, row.group_name, row.record_source === 'sdp_request' ? 'SDP 申請（未開通）' : 'Role／掃描快照', row.request_id, values[row.target_match_status] ?? '', row.matched ? '命中' : 'Role 未命中'].map(cellValue)));
  get('role-dialog').showModal();
}

function profileDetails(account) {
  const details = element('details');
  details.className = 'profile';
  const summary = element('summary', '人員資料');
  const content = element('div');
  content.setAttribute('role', 'status');
  details.append(summary, content);
  let loaded = false, pending = false;
  function renderProfile(profile) {
    const list = element('dl');
    for (const [label, value] of [['AD Name', profile?.name], ['FirstName', profile?.firstName], ['LastName', profile?.lastName],
      ['Mail', profile?.email], ['來源 BG', profile?.bg || account.source_bg], ['來源 BU', profile?.bu || account.source_bu],
      ['NB Hostname', account.nb_hostnames?.join(', ')]]) list.append(element('dt', label), element('dd', value || '-'));
    content.replaceChildren(list);
  }
  renderProfile(null);
  function load() {
    if (!details.open || pending || loaded) return;
    if (!state.profileEnabled) return;
    pending = true;
    content.textContent = '等待查詢…';
    const dataset = get('dataset').value;
    profileQueue = profileQueue.then(async () => {
      if (!details.isConnected || !details.open || dataset !== get('dataset').value) return;
      content.textContent = '正在查詢人員資料…';
      try {
        const path = account.relations.some(row => row.record_source === 'snapshot') ? '/api/snapshot/users' : '/api/sdp/users';
        const { users } = await api(path, undefined, { method: 'POST', headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({dataset, accounts: [account.user_key]}) });
        const profile = users[account.user_key];
        if (!details.isConnected || dataset !== get('dataset').value) return;
        if (!profile) throw new Error('人員資料暫不可用。');
        renderProfile(profile);
        loaded = true;
      } catch {
        const retry = element('button', '重試');
        retry.type = 'button';
        retry.addEventListener('click', () => { summary.focus(); load(); });
        renderProfile(null);
        content.append('人員資料暫不可用。', retry);
      }
    }).finally(() => { pending = false; });
  }
  details.addEventListener('toggle', load);
  return details;
}

function renderUsers(accounts) {
  const table = get('query-table');
  if (!accounts.length) { renderBody(table, []); return; }
  selects.get(table)?.();
  selects.delete(table);
  const body = table.tBodies[0];
  body.replaceChildren();
  const keys = visibleKeys();
  const copyRows = [];
  for (const account of accounts) {
    const vms = new Map();
    for (const row of account.relations) {
      const key = row.resolved_vm_key ?? row.target_server_key ?? row.ps_computer_name?.toLowerCase();
      if (!vms.has(key)) vms.set(key, []);
      vms.get(key).push(row);
    }
    let first = true;
    for (const relations of vms.values()) {
      const tr = body.insertRow();
      const unmatched = relations.every(row => !row.matched);
      const vm = relations[0].ps_computer_name ?? relations[0].target_server_raw;
      const combined = key => [...new Set(relations.map(row => row[key]).filter(value => value != null))].map(value => values[value] ?? value).join(', ');
      const row = keys.map(key => {
        if (accountKeys.includes(key)) {
          const value = account[key];
          return Array.isArray(value) ? value.join(', ') : ['sdp_updated_at', 'reinstated_time'].includes(key) ? fmt(value) : value || '';
        }
        if (key === 'ps_computer_name') return vm;
        return key === 'imported_at' ? [...new Set(relations.map(item => fmt(item.imported_at)).filter(Boolean))].join(', ') : combined(key);
      });
      copyRows.push(row.map(cellValue));
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (accountKeys.includes(key)) {
          if (!first) continue;
          const cell = element(key === 'member_name' ? 'th' : 'td', row[i] || '-');
          cell.rowSpan = vms.size;
          cell.className = key === 'member_name' ? 'account-cell' : 'account-meta';
          if (key === 'member_name') {
            cell.scope = 'row'; cell.title = account.user_key;
            if (state.localOperations) cell.append(profileDetails(account));
          }
          if (key === 'status' && account.status && state.localOperations) {
            const button = element('button', account.status);
            button.type = 'button'; button.addEventListener('click', () => openUserStatus(account));
            cell.replaceChildren(button);
          }
          tr.append(cell);
          continue;
        }
        const td = tr.insertCell();
        td.classList.toggle('unmatched', unmatched);
        if (key === 'member_names') {
          const principals = [...new Map(relations.filter(relation => relation.rdp_id && relation.vm_id).map(relation => [relation.rdp_id, relation])).values()];
          for (const principal of principals) {
            const button = element('button', '查看成員名單');
            button.type = 'button'; button.addEventListener('click', () => void showMemberNames(principal));
            td.append(button);
          }
          if (!principals.length) td.textContent = '-';
        } else if (key === 'policy_name' && (relations.length > 1 || relations.some(relation => relation.record_source === 'sdp_request'))) {
          const count = new Set(relations.map(relation => relation.policy_name)).size;
          const button = element('button', count > 1 ? `${count} 項 Role` : row[i] + ' · 明細');
          button.type = 'button';
          button.addEventListener('click', () => showRoles(vm, relations));
          td.append(button);
        } else td.textContent = row[i] || '-';
        if (key === 'ps_computer_name' && unmatched) td.append(element('small', 'Role 未命中'));
        td.title = row[i];
      }
      first = false;
    }
  }
  if (copyRows.length) selects.set(table, enableTableSelection(table, copyRows));
}

function updateFilterSelection() {
  const all = get('filter-all');
  all.checked = filterDraft.selected.size === filterDraft.values.length;
  all.indeterminate = filterDraft.selected.size > 0 && !all.checked;
}

async function openFilter(key) {
  const request = ++filterRequest;
  const dialog = get('filter-dialog');
  dialog.returnValue = 'cancel';
  get('filter-dialog-title').textContent = '篩選 ' + labels[key];
  get('filter-values-search').value = '';
  get('filter-values').replaceChildren();
  get('filter-status').textContent = '載入欄位值…';
  get('filter-apply').disabled = get('filter-all').disabled = true;
  get('filter-all').checked = get('filter-all').indeterminate = false;
  get('filter-clear').hidden = !Object.hasOwn(state.filters, key);
  filterDraft = { key, values: [], selected: new Set(), mode: 'exclude' };
  dialog.showModal();
  try {
    const params = queryParams();
    params.set('column', key);
    const data = await api('/api/query/values', params);
    if (!dialog.open || request !== filterRequest) return;
    const previous = state.filters[key];
    if (previous?.include) filterDraft.mode = 'include';
    filterDraft.values = data.values;
    filterDraft.selected = new Set(data.values.filter(value => previous?.include ? previous.include.includes(value) : !previous?.exclude?.includes(value)));
    for (const value of data.values) {
      const label = element('label');
      label.className = 'check';
      const input = element('input');
      input.type = 'checkbox';
      input.checked = filterDraft.selected.has(value);
      input.addEventListener('change', () => {
        if (input.checked) filterDraft.selected.add(value); else filterDraft.selected.delete(value);
        updateFilterSelection();
      });
      label.append(input, value === null ? '（無資料）' : value === '' ? '（空字串）' : String(value));
      get('filter-values').append(label);
    }
    get('filter-status').textContent = data.values.length ? '' : '沒有符合的欄位值';
    get('filter-apply').disabled = get('filter-all').disabled = false;
    updateFilterSelection();
  } catch (error) {
    if (dialog.open && request === filterRequest) get('filter-status').textContent = error.message;
  }
}

function applyFilter(event) {
  ++filterRequest;
  const action = event.target.returnValue;
  if (action !== 'apply' && action !== 'clear') return;
  const { key, values: candidates, selected, mode } = filterDraft;
  if (action === 'clear' || (mode === 'exclude' && selected.size === candidates.length)) delete state.filters[key];
  else state.filters[key] = { [mode]: candidates.filter(value => mode === 'include' ? selected.has(value) : !selected.has(value)) };
  state.page = 1;
  renderHeader();
  get('query-table').querySelector(`[data-column="${key}"]`)?.focus();
  void runQuery();
}

async function runQuery() {
  const version = ++queryVersion;
  const status = get('query-status');
  for (const id of pageButtons) get(id).disabled = true;
  for (const id of ['csv', 'xlsx']) get(id).hidden = true;
  if (!get('dataset').value) {
    status.textContent = '目前沒有已完成的快照';
    currentRows = [];
    get('pagination-actions').hidden = true;
    renderUsers(currentRows);
    return;
  }
  status.textContent = '正在查詢';
  const params = queryParams();
  params.set('view', 'users');
  params.set('page', state.page);
  try {
    const data = await api('/api/query', params);
    if (version !== queryVersion) return;
    currentRows = data.rows;
    renderUsers(currentRows);
    state.pageCount = data.page_count;
    get('pagination-actions').hidden = !data.total;
    status.textContent = data.total ? `共 ${data.total.toLocaleString('zh-TW')} 個帳號（第 ${data.page} / ${data.page_count} 頁，每頁 ${data.page_size} 個帳號）` : '沒有符合條件的資料';
    get('first').disabled = get('previous').disabled = data.page <= 1;
    get('next').disabled = get('last').disabled = data.page >= data.page_count;
    for (const format of ['csv', 'xlsx']) {
      get(format).hidden = !data.total;
    }
  } catch (error) {
    if (version !== queryVersion) return;
    status.textContent = error.message;
    currentRows = [];
    get('pagination-actions').hidden = true;
    renderUsers(currentRows);
  }
}

function updateSourceControls() {
  const sdpOnly = get('source').value === 'sdp';
  for (const id of ['object-class', 'principal-source', 'access-role-type', 'policy-status', 'target-status']) get(id).disabled = sdpOnly;
}

let memberNameVersion = 0;
async function showMemberNames(principal) {
  const request = ++memberNameVersion;
  const dialog = get('member-names-dialog');
  const status = get('member-names-status');
  const value = get('member-names-value');
  status.textContent = '載入中…'; value.value = '';
  dialog.showModal();
  try {
    const result = await api('/api/query/name-list', withDataset(new URLSearchParams({ vm_id: principal.vm_id, rdp_id: principal.rdp_id })));
    if (request === memberNameVersion && dialog.open) { value.value = result.value; status.textContent = ''; }
  } catch (error) { if (request === memberNameVersion && dialog.open) status.textContent = error.message; }
}

async function exportQuery(format) {
  const button = get(format);
  const snapshot = get('dataset').value;
  button.disabled = true;
  try {
    const headers = state.localOperations ? {'X-SDP-Request': '1'} : {};
    const response = await fetch('/api/export.' + format + '?' + queryParams(), { headers, credentials: 'same-origin', signal: explorerRequests?.signal });
    if (!response.ok) throw new Error((await response.json()).error || '匯出失敗');
    const url = URL.createObjectURL(await response.blob());
    const link = element('a'); link.href = url;
    const time = new Intl.DateTimeFormat('sv-SE', {dateStyle: 'short', timeStyle: 'medium', timeZone: 'Asia/Taipei'}).format(new Date()).replace(/\D/g, '');
    link.download = 'vmgs_' + snapshot + '_' + time + '.' + format;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) { get('query-status').textContent = error.message; }
  finally { button.disabled = false; }
}
