'use strict';

let sdpLoad = 0;
let editDraft;
let statusDraft;

function postJson(path, body) {
  return api(path, undefined, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
}

function openUserStatus(account) {
  statusDraft = {dataset: get('dataset').value, account: account.user_key, expected_status: account.status};
  get('status-dialog-title').textContent = '變更 ' + account.member_name + ' 狀態';
  get('user-status-value').value = account.status;
  get('user-time').value = account.reinstated_time ? new Date(Date.parse(account.reinstated_time) + 8 * 3600_000).toISOString().slice(0,16) : '';
  get('user-status-message').textContent = '';
  updateStatusForm();
  get('status-dialog').showModal();
}

function updateStatusForm() {
  const status = get('user-status-value').value;
  get('user-time-field').hidden = get('user-time').disabled = status === 'Active';
  get('user-time').required = statusDraft.expected_status === 'Active' && status === 'Pending';
  get('user-status-save').disabled = statusDraft.expected_status === status;
}

function setSaving(form, saving) {
  for (const control of form.elements) control.disabled = saving;
}

async function saveStatus(event) {
  event.preventDefault();
  const status = get('user-status-value').value;
  const time = get('user-time').value;
  setSaving(event.target, true);
  get('user-status-message').textContent = '儲存中…';
  try {
    await postJson('/api/snapshot/user-status', {...statusDraft, status, reinstated_time: status === 'Active' || !time ? null : time + ':00+08:00'});
    get('status-dialog').close();
    await runQuery();
  } catch (error) { get('user-status-message').textContent = error.message; }
  finally { setSaving(event.target, false); updateStatusForm(); }
}

async function loadSDP() {
  const version = ++sdpLoad;
  const dataset = get('dataset').value;
  const target = get('sdp-data');
  const status = get('sdp-status');
  target.replaceChildren();
  if (!dataset || !state.localOperations) { status.textContent = '目前沒有可查詢的快照'; return; }
  status.textContent = '載入申請…';
  try {
    const { rows } = await api('/api/sdp/requests', new URLSearchParams({dataset}));
    if (version !== sdpLoad || dataset !== get('dataset').value) return;
    const fields = ['request_id','account','bg','bu','group_name','hostname','policy_name','nb_hostnames','updated_at','imported_at'];
    const copyRows = rows.map(row => ['', ...fields.map(key => Array.isArray(row[key]) ? row[key].join(', ') :
      ['updated_at','imported_at'].includes(key) ? fmt(row[key]) : cellValue(row[key])), '', '', '', '']);
    const headers = ['操作', ...fields.map(key => labels[key] || (key === 'updated_at' ? '人員更新時間' : key)), 'AD Name','FirstName','LastName','Mail'];
    appendTable(target, '已確認的待開通配對', headers, copyRows);
    const table = target.querySelector('table');
    rows.forEach((row, index) => {
      const button = element('button', '編輯'); button.type = 'button';
      button.addEventListener('click', () => openSDPEdit(row));
      table.tBodies[0].rows[index].cells[0].append(button);
    });
    status.textContent = `共 ${rows.length} 筆申請配對`;
    if (state.profileEnabled && rows.length) {
      const accounts = [...new Set(rows.map(row => row.user_key))];
      let missing = 0;
      for (let offset = 0; offset < accounts.length; offset += 100) {
        const {users} = await postJson('/api/sdp/users', {dataset, accounts: accounts.slice(offset, offset + 100)});
        if (version !== sdpLoad || dataset !== get('dataset').value) return;
        rows.forEach((row, index) => {
          if (!Object.hasOwn(users, row.user_key)) return;
          const profile = users[row.user_key];
          if (!profile) { missing++; return; }
          [profile.name, profile.firstName, profile.lastName, profile.email].forEach((value, col) => {
            const cell = fields.length + 1 + col;
            copyRows[index][cell] = value || '';
            table.tBodies[0].rows[index].cells[cell].textContent = value || '-';
          });
        });
      }
      if (missing) status.textContent += '，部分人員資料暫不可用，可重新載入。';
    }
  } catch (error) { if (version === sdpLoad) status.textContent = error.message; }
}

function openSDPEdit(row) {
  editDraft = {dataset: get('dataset').value, edit: row.edit};
  get('sdp-edit-info').textContent = '工單 ' + row.request_id + ' · 匯入時間 ' + fmt(row.imported_at);
  const form = get('sdp-edit-form');
  for (const key of ['account', 'bg', 'bu', 'policy_name', 'group_name']) form.elements[key].value = row[key] || '';
  form.elements.vm.value = row.hostname;
  form.elements.nb_hostnames.value = row.nb_hostnames.join(' / ');
  get('sdp-edit-message').textContent = '';
  get('sdp-edit-dialog').showModal();
}

async function saveSDPEdit(event) {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(event.target));
  fields.nb_hostnames = fields.nb_hostnames.split('/').map(value => value.trim()).filter(Boolean);
  setSaving(event.target, true);
  get('sdp-edit-message').textContent = '儲存中…';
  try {
    await postJson('/api/sdp/requests/edit', {...editDraft, fields});
    get('sdp-edit-dialog').close();
    await Promise.all([loadSDP(), runQuery(), refreshSummary()]);
  } catch (error) { get('sdp-edit-message').textContent = error.message; }
  finally { setSaving(event.target, false); }
}

function setupSDP() {
  get('user-status-value').addEventListener('change', updateStatusForm);
  get('user-status-form').addEventListener('submit', saveStatus);
  get('user-status-cancel').addEventListener('click', () => get('status-dialog').close());
  get('status-dialog').addEventListener('cancel', event => { if (get('user-status-cancel').disabled) event.preventDefault(); });
  get('sdp-edit-form').addEventListener('submit', saveSDPEdit);
  get('sdp-edit-cancel').addEventListener('click', () => get('sdp-edit-dialog').close());
  get('sdp-edit-dialog').addEventListener('cancel', event => { if (get('sdp-edit-cancel').disabled) event.preventDefault(); });
}
