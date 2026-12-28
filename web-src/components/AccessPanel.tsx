import { batch, effect, signal } from 'hono/jsx/signal';
import { bindInput, bindSelect } from '../signals.ts';
import { activePanel, errorMessage, rpc, sessionStatus, unwrap } from '../store.ts';
import type { AccessMember, AccessOverview, AccessRole } from '../types.ts';

export const accessLabels = { system_admin: 'System admin', administrator: 'administrator', users: 'users' };

export function AccessPanel() {
  const overview = signal<AccessOverview | null>(null);
  const username = signal('');
  const role = signal<AccessRole>('users');
  const candidates = signal<string[]>([]);
  const suggestionError = signal('');
  const message = signal('');
  const saving = signal(false);
  const refresh = signal(0);
  const data = overview.value;
  const self = sessionStatus.value?.username?.toLowerCase();
  const key = username.value.trim().toLowerCase();
  const current = data?.members.find(item => item.username === key)?.role ?? 'users';
  const locked = key === self || key === data?.owner;
  const unchanged = current === role.value;

  effect(() => {
    if (activePanel.value !== 'access') return;
    void refresh.value;
    let valid = true;
    void unwrap(rpc.api.access.$get(), '無法取得權限清單').then(result => {
      if (valid) overview.value = result;
    }).catch(error => {
      if (valid) message.value = errorMessage(error, '無法取得權限清單');
    });
    return () => { valid = false; };
  });

  effect(() => {
    if (activePanel.value !== 'access') return;
    const prefix = username.value.trim();
    if (prefix) message.value = '';
    let valid = true;
    candidates.value = [];
    suggestionError.value = '';
    const timer = setTimeout(() => {
      void unwrap(rpc.api.access.candidates.$get({ query: { prefix } })).then(result => {
        if (valid) candidates.value = result.usernames;
      }).catch(() => {
        if (valid) suggestionError.value = '無法取得建議帳號，請手動輸入。';
      });
    }, 200);
    return () => { valid = false; clearTimeout(timer); };
  });

  function select(member: AccessMember) {
    batch(() => {
      username.value = member.username;
      role.value = member.role;
      message.value = '';
    });
  }

  async function save(event: Event) {
    event.preventDefault();
    if (!data || !key || locked || unchanged || saving.peek()) return;
    const nextRole = role.peek();
    if (!window.confirm('確認將 ' + data.domain + '\\' + key + ' 的權限從 ' + accessLabels[current] +
        ' 改為 ' + accessLabels[nextRole] + '？該帳號須重新登入，原有排程授權將解除。')) return;
    saving.value = true;
    message.value = '';
    try {
      const saved = await unwrap(rpc.api.access.$post({ json: { username: key, role: nextRole } }), '更新權限失敗');
      batch(() => {
        username.value = '';
        role.value = 'users';
        message.value = '已將 ' + saved.username + ' 設為 ' + accessLabels[saved.role] + '。';
        refresh.value++;
      });
    } catch (error) {
      message.value = errorMessage(error, '更新權限失敗');
    } finally {
      saving.value = false;
    }
  }

  return (
    <section id="access" class="card" aria-labelledby="access-title">
      <h2 id="access-title">使用者與權限</h2>
      <p class="muted-text">未指派的 AD 帳號預設為 users，僅能查閱快照、反查與報表。兩種管理員皆可使用已啟用的業務功能，只有 System admin 可管理權限。</p>
      <form class="actions form-end" onSubmit={save}>
        <div class="field field-wide">
          <label for="access-username">AD 短帳號{data && '（' + data.domain + '）'}</label>
          <input id="access-username" type="text" list="access-candidates" class="mono"
            placeholder="輸入帳號或選擇建議" autoComplete="off" required maxLength={64}
            disabled={saving} {...bindInput(username)} />
          <datalist id="access-candidates">
            {candidates.value.map(name => <option key={name} value={name} />)}
          </datalist>
        </div>
        <div class="field">
          <label for="access-role">指派權限</label>
          <select id="access-role" disabled={saving} {...bindSelect(role)}>
            <option value="users">users（僅查閱）</option>
            <option value="administrator">administrator</option>
            <option value="system_admin">System admin</option>
          </select>
        </div>
        <button type="submit" class="btn btn-primary" disabled={!data || !key || locked || unchanged || saving.value}>
          {saving.value ? '儲存中…' : '儲存權限'}
        </button>
      </form>
      <p class="muted-text">建議來自最新已發布快照的同網域帳號，最多 30 筆。手動輸入前請核對 AD 帳號。{suggestionError}</p>
      {key && data && <p>{locked ? '不可變更部署管理員或自己的權限。' : '目前權限為 ' + accessLabels[current]}</p>}
      <p role="status">{message}</p>
      <div class="actions">
        <h3>已指派的管理員</h3>
        <button type="button" class="btn btn-secondary btn-sm" disabled={saving} onClick={() => { message.value = ''; refresh.value++; }}>重新整理</button>
      </div>
      {data && (
        <div class="table-region" role="region" aria-label="管理員清單" tabIndex={0}>
          <table>
            <thead><tr><th>AD 帳號</th><th>目前權限</th><th>操作</th></tr></thead>
            <tbody>
              {data.members.map(member => (
                <tr key={member.username}>
                  <td class="mono">{member.username}</td>
                  <td>{accessLabels[member.role]}</td>
                  <td>{member.username === data.owner ? '部署設定' : member.username === self ? '目前登入' :
                    <button class="btn btn-secondary btn-sm" type="button" disabled={saving}
                      aria-label={'編輯 ' + member.username} onClick={() => select(member)}>編輯</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
