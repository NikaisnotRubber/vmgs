import { ErrorBoundary } from 'hono/jsx/dom';
import { computed, signal } from 'hono/jsx/signal';
import type { Signal } from 'hono/jsx/signal';
import type { PropsWithChildren } from 'hono/jsx';
import { rpc, unwrap } from './api.ts';
import { errorMessage } from './format.ts';
import { bindInput } from './signals.ts';
import { snapshotMessage } from './state/dataset.ts';
import {
  activePanel,
  isSystemAdmin,
  loadSession,
  localOperations,
  loginStatusText,
  logoutStatusText,
  sessionView,
  showExplorer,
  sqlEnabled,
} from './state/session.ts';
import type { PanelId } from './types.ts';
import { AccessPanel } from './components/AccessPanel.tsx';
import { JobLimitsPanel } from './components/JobLimitsPanel.tsx';
import { Header } from './components/Header.tsx';
import { QueryPanel } from './components/QueryPanel.tsx';
import { ServerPanel } from './components/ServerPanel.tsx';
import { MemberPanel } from './components/MemberPanel.tsx';
import { ReportsPanel } from './components/ReportsPanel.tsx';
import { SqlPanel } from './components/SqlPanel.tsx';
import { StatusPanel } from './components/StatusPanel.tsx';
import { SdpPanel } from './components/SdpPanel.tsx';
import { MemberNamesDialog, RoleDialog } from './components/dialogs/DetailDialogs.tsx';
import { FilterDialog } from './components/dialogs/FilterDialog.tsx';
import { SdpEditDialog } from './components/dialogs/SdpEditDialog.tsx';
import { StatusDialog } from './components/dialogs/StatusDialog.tsx';

function LoginGate() {
  const loginUsername = signal('');
  const loginPassword = signal('');
  const loginBusy = signal(false);
  const view = sessionView.value;

  const onSubmit = async (event: Event) => {
    event.preventDefault();
    const username = loginUsername.peek();
    const password = loginPassword.peek();
    loginPassword.value = '';
    loginBusy.value = true;
    loginStatusText.value = '正在驗證 AD 登入';
    try {
      const session = await unwrap(
        rpc.api.session.login.$post({ json: { username, password } }),
        '登入失敗',
      );
      loginUsername.value = '';
      showExplorer(session);
    } catch (error) {
      loginStatusText.value = errorMessage(error, '登入失敗');
    } finally {
      loginBusy.value = false;
    }
  };

  return (
    <main class="shell main-content" id="session-gate">
      {view === 'checking' && <p id="session-check-status" role="status">正在檢查登入狀態</p>}
      {view === 'error' && (
        <div class="card">
          <p id="session-check-status" role="alert">無法檢查登入狀態，請重試</p>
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
                {...bindInput(loginUsername)}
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
                {...bindInput(loginPassword)}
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

function NoticeBanner({ id, message }: { id: string; message: Signal<string> }) {
  const text = message.value;
  return <p class="notice" id={id} role="status" hidden={!text}>{text}</p>;
}

function PanelSlot({ panel, children }: PropsWithChildren<{ panel: PanelId }>) {
  const hidden = computed(() => activePanel.value !== panel);
  return (
    <div id={`panel-${panel}`} role="tabpanel" aria-labelledby={`tab-${panel}`} hidden={hidden}>
      {children}
    </div>
  );
}

function ExplorerWorkspace() {
  const view = sessionView.value;
  const admin = isSystemAdmin.value;
  const showSql = sqlEnabled.value;
  const showLocal = localOperations.value;
  const limitRevision = signal(0);

  if (view !== 'explorer') return <LoginGate />;
  return (
    <>
      <main class="shell main-content" id="explorer">
        <NoticeBanner id="logout-status" message={logoutStatusText} />
        <NoticeBanner id="snapshot-message" message={snapshotMessage} />
        <PanelSlot panel="query"><QueryPanel /></PanelSlot>
        <PanelSlot panel="server"><ServerPanel limitRevision={limitRevision} /></PanelSlot>
        <PanelSlot panel="member"><MemberPanel /></PanelSlot>
        <PanelSlot panel="reports"><ReportsPanel /></PanelSlot>
        {showSql && <PanelSlot panel="sql"><SqlPanel /></PanelSlot>}
        <PanelSlot panel="status"><StatusPanel /></PanelSlot>
        {admin && <PanelSlot panel="access"><AccessPanel /></PanelSlot>}
        {admin && (
          <PanelSlot panel="limits"><JobLimitsPanel onSaved={() => { limitRevision.value++; }} /></PanelSlot>
        )}
        {showLocal && <PanelSlot panel="sdp"><SdpPanel /></PanelSlot>}
      </main>
      <RoleDialog />
      <FilterDialog />
      <MemberNamesDialog />
      <StatusDialog />
      <SdpEditDialog />
    </>
  );
}

export function App() {
  return (
    <div class="app-shell">
      <Header />
      <ErrorBoundary
        fallbackRender={error => (
          <main class="shell main-content">
            <section class="card" role="alert">
              <h2>介面發生未預期錯誤</h2>
              <p class="muted-text">{errorMessage(error, '請重新整理頁面')}</p>
              <button type="button" class="btn btn-primary" onClick={() => window.location.reload()}>
                重新載入頁面
              </button>
            </section>
          </main>
        )}
      >
        <ExplorerWorkspace />
      </ErrorBoundary>
    </div>
  );
}
