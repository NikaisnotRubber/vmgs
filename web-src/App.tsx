import { signal } from 'hono/jsx/signal';
import {
  activePanel,
  api,
  loadSession,
  loginStatusText,
  logoutStatusText,
  sessionView,
  showExplorer,
  snapshotMessage,
} from './store.ts';
import type { SessionStatus } from './types.ts';
import { Header } from './components/Header.tsx';
import { QueryPanel } from './components/QueryPanel.tsx';
import { MemberPanel, ReportsPanel, SdpPanel, ServerPanel, SqlPanel, StatusPanel } from './components/AdminPanels.tsx';
import { FilterDialog, MemberNamesDialog, RoleDialog, SdpEditDialog, StatusDialog } from './components/Dialogs.tsx';

const loginUsername = signal('');
const loginPassword = signal('');
const loginBusy = signal(false);

function LoginGate() {
  const view = sessionView.value;

  const onSubmit = async (event: Event) => {
    event.preventDefault();
    const username = loginUsername.peek();
    const password = loginPassword.peek();
    loginPassword.value = '';
    loginBusy.value = true;
    loginStatusText.value = '正在驗證 AD 登入';
    try {
      const session = await api<SessionStatus>('/api/session/login', undefined, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      loginUsername.value = '';
      showExplorer(session);
    } catch (error) {
      loginStatusText.value = error instanceof Error ? error.message : '登入失敗';
    } finally {
      loginBusy.value = false;
    }
  };

  return (
    <main class="shell main-content" id="session-gate">
      {view === 'checking' && <p id="session-check-status" role="status">正在檢查登入狀態</p>}
      {view === 'error' && (
        <div class="card">
          <p id="session-check-status" role="status">無法檢查登入狀態，請重試</p>
          <button id="retry-session" type="button" class="btn btn-primary" onClick={() => void loadSession()}>重新檢查</button>
        </div>
      )}
      {view === 'login' && (
        <section id="sign-in" class="card login-card" aria-labelledby="sign-in-title">
          <h2 id="sign-in-title">登入 VMGS</h2>
          <form class="actions form-end" id="login-form" aria-labelledby="sign-in-title" onSubmit={onSubmit}>
            <div class="field">
              <label for="login-username">AD 短帳號</label>
              <input
                id="login-username"
                name="username"
                type="text"
                class="mono"
                autoComplete="username"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="next"
                required
                value={loginUsername.value}
                onInput={(e: Event) => { loginUsername.value = (e.currentTarget as HTMLInputElement).value; }}
              />
            </div>
            <div class="field">
              <label for="login-password">AD 密碼</label>
              <input
                id="login-password"
                name="password"
                type="password"
                autoComplete="current-password"
                enterKeyHint="go"
                required
                value={loginPassword.value}
                onInput={(e: Event) => { loginPassword.value = (e.currentTarget as HTMLInputElement).value; }}
              />
            </div>
            <button type="submit" class="btn btn-primary" disabled={loginBusy}>登入</button>
          </form>
          <p id="login-status" role="status">{loginStatusText}</p>
        </section>
      )}
    </main>
  );
}

export function App() {
  const view = sessionView.value;
  const panel = activePanel.value;
  const logoutMsg = logoutStatusText.value;
  const snapMsg = snapshotMessage.value;

  return (
    <div class="app-shell">
      <Header />
      {view !== 'explorer' ? (
        <LoginGate />
      ) : (
        <>
          <main class="shell main-content" id="explorer">
            {logoutMsg && <p class="notice" id="logout-status" role="status">{logoutMsg}</p>}
            {snapMsg && <p class="notice" id="snapshot-message" role="status">{snapMsg}</p>}
            <div hidden={panel !== 'query'}><QueryPanel /></div>
            <div hidden={panel !== 'server'}><ServerPanel /></div>
            <div hidden={panel !== 'member'}><MemberPanel /></div>
            <div hidden={panel !== 'reports'}><ReportsPanel /></div>
            <div hidden={panel !== 'sql'}><SqlPanel /></div>
            <div hidden={panel !== 'status'}><StatusPanel /></div>
            <div hidden={panel !== 'sdp'}><SdpPanel /></div>
          </main>
          <RoleDialog />
          <FilterDialog />
          <MemberNamesDialog />
          <StatusDialog />
          <SdpEditDialog />
        </>
      )}
    </div>
  );
}
