import { signal } from 'hono/jsx/signal';
import {
  activePanel,
  changeDataset,
  datasets,
  displayValues,
  errorMessage,
  fmt,
  loadDatasets,
  loadSDP,
  localOperations,
  logoutStatusText,
  refreshStatus,
  rpc,
  sdpPairsCount,
  selectedDatasetId,
  sessionStatus,
  sessionView,
  showLogin,
  sqlEnabled,
  summaryData,
  unwrap,
} from '../store.ts';
import type { PanelId } from '../types.ts';
import {
  isDarkTheme,
  themeToggleAction,
  themeToggleLabel,
  themeTogglePressed,
  toggleTheme,
} from '../theme.ts';
import { accessLabels } from './AccessPanel.tsx';
import { BrandIcon, MoonIcon, ReloadIcon, SunIcon } from './Icons.tsx';

const NAV_ITEMS: { id: PanelId; label: string }[] = [
  { id: 'query', label: '主查詢' },
  { id: 'server', label: '伺服器' },
  { id: 'member', label: '成員反查' },
  { id: 'reports', label: '報表' },
  { id: 'sql', label: '唯讀 SQL' },
  { id: 'status', label: '採集狀態' },
  { id: 'sdp', label: 'SDP 申請' },
  { id: 'access', label: '使用者與權限' },
  { id: 'limits', label: '職系人數上限' },
];

const SUMMARY_PILLS: readonly { key: string; label: string; className?: string }[] = [
  { key: 'policies', label: 'Roles' },
  { key: 'servers', label: 'Servers' },
  { key: 'members', label: 'Members' },
  { key: 'orphan_targets', label: 'Orphan Targets', className: 'pill-danger' },
];

/** 獨立的主題切換按鈕元件，切換主題時僅更新自身圖示與屬性而不重繪整個 Header。 */
function ThemeToggle() {
  const isDark = isDarkTheme.value;
  return (
    <button
      id="theme-toggle"
      type="button"
      class="btn btn-secondary"
      aria-label={themeToggleAction}
      title={themeToggleAction}
      aria-pressed={themeTogglePressed}
      onClick={toggleTheme}
    >
      {isDark ? <SunIcon /> : <MoonIcon />}
      <span>{themeToggleLabel}</span>
    </button>
  );
}

export function Header() {
  const loggingOut = signal(false);
  const isExplorer = sessionView.value === 'explorer';
  const session = sessionStatus.value;
  const list = datasets.value;
  const summary = summaryData.value;
  const sdpCount = sdpPairsCount.value;
  const currentPanel = activePanel.value;

  const handleLogout = async () => {
    logoutStatusText.value = '';
    loggingOut.value = true;
    try {
      await unwrap(rpc.api.session.logout.$post(), '登出失敗');
      showLogin('已登出');
    } catch (error) {
      logoutStatusText.value = errorMessage(error, '登出失敗');
    } finally {
      loggingOut.value = false;
    }
  };

  const selectPanel = (panel: PanelId) => {
    activePanel.value = panel;
    if (panel === 'sdp') void loadSDP();
  };

  return (
    <header class="top">
      <div class="shell bar">
        <div class="brand">
          <span class="brand-badge"><BrandIcon /></span>
          <h1 id="explorer-title" tabIndex={-1}>VMGS</h1>
          <span class="brand-divider" aria-hidden="true" />
          <span class="brand-subtitle">VM &amp; RDP Authorization Explorer</span>
        </div>

        <div class="header-actions">
          {isExplorer && (
            <div class="snapshot" id="snapshot-controls">
              <label for="dataset" class="snapshot-label">快照</label>
              <select
                id="dataset"
                class="mono"
                disabled={!list.length}
                value={selectedDatasetId}
                onChange={(event: Event) => {
                  const target = event.currentTarget as HTMLSelectElement;
                  void changeDataset(target.value);
                }}
              >
                {list.map(item => (
                  <option key={item.id} value={String(item.id)}>
                    {`${fmt(item.finished_at)} · ${displayValues[item.status] ?? item.status}`}
                  </option>
                ))}
              </select>
              <button
                id="reload"
                type="button"
                class="btn btn-secondary"
                onClick={() => { void loadDatasets(); void refreshStatus(); }}
              >
                <ReloadIcon />
                <span>重新載入</span>
              </button>
              {session?.username && (
                <>
                  <span id="session-user" class="user-pill mono">
                    <span class="status-dot" aria-hidden="true" />
                    <span>{session.username}{session.role && ' · ' + accessLabels[session.role]}</span>
                  </span>
                  <button
                    id="logout"
                    type="button"
                    class="btn btn-ghost"
                    disabled={loggingOut}
                    onClick={handleLogout}
                  >
                    登出
                  </button>
                </>
              )}
            </div>
          )}

          <ThemeToggle />
        </div>
      </div>

      {isExplorer && summary && (
        <div class="summary-strip">
          <div class="shell summary-strip-inner">
            <dl class="summary top-summary" id="top-summary">
              {SUMMARY_PILLS.map(pill => (
                <div key={pill.key} class={pill.className ? `pill ${pill.className}` : 'pill'}>
                  <dt>{pill.label}</dt>
                  <dd class="mono">{String(summary[pill.key] ?? '-')}</dd>
                </div>
              ))}
              {sdpCount !== null && (
                <div class="pill pill-warn">
                  <dt>SDP 申請（未開通）</dt>
                  <dd class="mono">{String(sdpCount)}</dd>
                </div>
              )}
            </dl>
            <p class="summary-hint">
              {localOperations.value
                ? '摘要涵蓋整份資料集。若要查看待開通 SDP，請至「選項」調整資料來源與篩選。'
                : '摘要涵蓋整份快照，不受目前查詢條件影響。'}
            </p>
          </div>
        </div>
      )}

      {isExplorer && (
        <nav class="nav-bar" id="explorer-nav" aria-label="主要功能">
          <div class="shell nav-tabs" role="tablist" aria-label="VMGS 導覽分頁">
            {NAV_ITEMS.map(item => {
              if ((item.id === 'access' || item.id === 'limits') && session?.role !== 'system_admin') return null;
              if (item.id === 'sql' && !sqlEnabled.value) return null;
              if (item.id === 'sdp' && !localOperations.value) return null;
              const selected = currentPanel === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  class={`nav-tab${selected ? ' nav-tab-active' : ''}`}
                  data-panel={item.id}
                  aria-selected={String(selected)}
                  onClick={() => selectPanel(item.id)}
                >
                  <span>{item.label}</span>
                  {item.id === 'sdp' && sdpCount !== null && (
                    <span class="tab-count mono">{sdpCount}</span>
                  )}
                </button>
              );
            })}
          </div>
        </nav>
      )}
    </header>
  );
}
