import { batch, computed, effect, signal } from 'hono/jsx/signal';
import { bindInput, bindSelect, useDialogController } from '../signals.ts';
import { rpc, unwrap } from '../api.ts';
import { accessLabels, errorMessage } from '../format.ts';
import { activePanel, sessionStatus } from '../state/session.ts';
import type { AccessMember, AccessOverview, AccessRole } from '../types.ts';

export { accessLabels };

interface PendingAccessChange {
  readonly domain: string;
  readonly key: string;
  readonly current: AccessRole;
  readonly nextRole: AccessRole;
}

export function AccessPanel() {
  const overview = signal<AccessOverview | null>(null);
  const username = signal('');
  const role = signal<AccessRole>('users');
  const candidates = signal<string[]>([]);
  const suggestionError = signal('');
  const message = signal('');
  const saving = signal(false);
  const refresh = signal(0);
  const pendingChange = signal<PendingAccessChange | null>(null);

  const normalizedKey = computed(() => username.value.trim().toLowerCase());
  const currentRole = computed<AccessRole>(() => {
    const key = normalizedKey.value;
    return overview.value?.members.find(item => item.username === key)?.role ?? 'users';
  });
  const isLocked = computed(() => {
    const key = normalizedKey.value;
    const self = sessionStatus.value?.username?.toLowerCase();
    return Boolean(key && (key === self || key === overview.value?.owner));
  });
  const submitDisabled = computed(() =>
    !overview.value || !normalizedKey.value || isLocked.value || currentRole.value === role.value || saving.value,
  );
  const submitLabel = computed(() => (saving.value ? '儲存中…' : '儲存權限'));
  const targetHint = computed(() => {
    const key = normalizedKey.value;
    if (!key || !overview.value) return '';
    return isLocked.value ? '不可變更部署管理員或自己的權限。' : '目前權限為 ' + accessLabels[currentRole.value];
  });

  const confirmOpen = computed(() => pendingChange.value !== null);
  const confirmDialogRef = useDialogController(
    confirmOpen,
    () => { if (!saving.peek()) pendingChange.value = null; },
    'closerequest',
  );

  effect(() => {
    if (activePanel.value !== 'access') return;
    void refresh.value;
    const controller = new AbortController();
    void unwrap(rpc.api.access.$get(undefined, { init: { signal: controller.signal } }), '無法取得權限清單')
      .then(result => {
        if (!controller.signal.aborted) overview.value = result;
      })
      .catch(error => {
        if (!controller.signal.aborted) message.value = errorMessage(error, '無法取得權限清單');
      });
    return () => controller.abort();
  });

  effect(() => {
    if (activePanel.value !== 'access') return;
    const prefix = username.value.trim();
    if (prefix) message.value = '';
    const controller = new AbortController();
    batch(() => {
      candidates.value = [];
      suggestionError.value = '';
    });
    const timer = setTimeout(() => {
      void unwrap(
        rpc.api.access.candidates.$get({ query: { prefix } }, { init: { signal: controller.signal } }),
      ).then(result => {
        if (!controller.signal.aborted) candidates.value = result.usernames;
      }).catch(() => {
        if (!controller.signal.aborted) suggestionError.value = '無法取得建議帳號，請手動輸入。';
      });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  });

  function select(member: AccessMember) {
    batch(() => {
      username.value = member.username;
      role.value = member.role;
      message.value = '';
    });
  }

  function requestSave(event: Event) {
    event.preventDefault();
    const data = overview.peek();
    const key = normalizedKey.peek();
    if (!data || !key || isLocked.peek() || currentRole.peek() === role.peek() || saving.peek()) return;
    pendingChange.value = {
      domain: data.domain,
      key,
      current: currentRole.peek(),
      nextRole: role.peek(),
    };
  }

  async function confirmSave() {
    const change = pendingChange.peek();
    if (!change || saving.peek()) return;
    batch(() => {
      saving.value = true;
      message.value = '';
    });
    try {
      const saved = await unwrap(
        rpc.api.access.$post({ json: { username: change.key, role: change.nextRole } }),
        '更新權限失敗',
      );
      batch(() => {
        pendingChange.value = null;
        username.value = '';
        role.value = 'users';
        message.value = '已將 ' + saved.username + ' 設為 ' + accessLabels[saved.role] + '。';
        refresh.value++;
      });
    } catch (error) {
      batch(() => {
        pendingChange.value = null;
        message.value = errorMessage(error, '更新權限失敗');
      });
    } finally {
      saving.value = false;
    }
  }

  const data = overview.value;
  const self = sessionStatus.value?.username?.toLowerCase();
  const pending = pendingChange.value;

  return (
    <section id="access" class="card" aria-labelledby="access-title">
      <h2 id="access-title">使用者與權限</h2>
      <p class="muted-text">未指派的 AD 帳號預設為 users，僅能查閱快照、反查與報表。兩種管理員皆可使用已啟用的業務功能，只有 System admin 可管理權限。</p>
      <form class="actions form-end" onSubmit={requestSave}>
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
        <button type="submit" class="btn btn-primary" disabled={submitDisabled}>{submitLabel}</button>
      </form>
      <p class="muted-text">建議來自最新已發布快照的同網域帳號，最多 30 筆。手動輸入前請核對 AD 帳號。{suggestionError}</p>
      <p>{targetHint}</p>
      <p role="status">{message}</p>
      <div class="actions">
        <h3>已指派的管理員</h3>
        <button type="button" class="btn btn-secondary btn-sm" disabled={saving} onClick={() => { message.value = ''; refresh.value++; }}>重新整理</button>
      </div>
      {data && (
        <div class="table-region" role="region" aria-label="管理員清單" tabIndex={0}>
          <table class="flat-table">
            <caption class="sr-only">已指派的管理員清單</caption>
            <thead><tr><th scope="col">AD 帳號</th><th scope="col">目前權限</th><th scope="col">操作</th></tr></thead>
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
      <dialog
        id="access-confirm-dialog"
        closedby="closerequest"
        aria-labelledby="access-confirm-title"
        ref={confirmDialogRef}
        onCancel={(event: Event) => { if (saving.peek()) event.preventDefault(); }}
      >
        <h2 id="access-confirm-title">確認變更權限</h2>
        {pending && (
          <p>
            確認將 <span class="mono">{`${pending.domain}\\${pending.key}`}</span> 的權限從{' '}
            <strong>{accessLabels[pending.current]}</strong> 改為 <strong>{accessLabels[pending.nextRole]}</strong>？
            該帳號須重新登入，原有排程授權將解除。
          </p>
        )}
        <div class="actions dialog-actions">
          <button type="button" class="btn btn-secondary" disabled={saving} onClick={() => { pendingChange.value = null; }}>取消</button>
          <button type="button" class="btn btn-primary" disabled={saving} onClick={() => void confirmSave()}>確認變更</button>
        </div>
      </dialog>
    </section>
  );
}
