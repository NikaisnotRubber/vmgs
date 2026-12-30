import { signal } from 'hono/jsx/signal';
import { rpc, unwrap } from '../api.ts';
import { accessLabels, displayValues, errorMessage, fmt, formatCount } from '../format.ts';
import { changeDataset, datasets, loadDatasets, sdpPairsCount, selectedDatasetId, summaryData } from '../state/dataset.ts';
import { loadSDP } from '../state/sdp.ts';
import {
  activePanel,
  isSystemAdmin,
  localOperations,
  logoutStatusText,
  refreshStatus,
  sessionStatus,
  sessionView,
  showLogin,
  sqlEnabled,
} from '../state/session.ts';
import type { PanelId, SummaryData } from '../types.ts';
import {
  isDarkTheme,
  themeToggleAction,
  themeToggleLabel,
  themeTogglePressed,
  toggleTheme,
} from '../theme.ts';
import { BrandIcon, MoonIcon, ReloadIcon, SunIcon } from './Icons.tsx';

const NAV_ITEMS: readonly { id: PanelId; label: string }[] = [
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

type SummaryPillKey = 'policies' | 'servers' | 'authorized_users' | 'members' | 'orphan_targets';

interface SummaryPillSpec {
  readonly key: SummaryPillKey;
  readonly label: string;
  readonly className?: string;
  readonly tooltip?: (summary: SummaryData) => string | undefined;
}

const SUMMARY_PILLS: readonly SummaryPillSpec[] = [
  { key: 'policies', label: 'Roles' },
  { key: 'servers', label: 'Servers' },
  {
    key: 'authorized_users',
    label: '授權使用者',
    tooltip: () => '同時具備 Zentera Policy 與 Windows RDP 權限的不重複帳號數',
  },
  {
    key: 'members',
    label: 'Windows 成員',
    tooltip: summary =>
      `所有 VM 的不重複 Windows RDP 成員（AD ${formatCount(summary.ad_members)}、本機逐機 ${formatCount(summary.local_members)}）`,
  },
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

function SnapshotControls() {
  const loggingOut = signal(false);
  const session = sessionStatus.value;
  const list = datasets.value;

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

  return (
    <div class="snapshot" id="snapshot-controls">
      <label for="dataset" class="snapshot-label">目前快照</label>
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
  );
}

function SummaryStrip() {
  const summary = summaryData.value;
  if (!summary) return null;
  const sdpCount = sdpPairsCount.value;

  return (
    <div class="summary-strip">
      <div class="shell summary-strip-inner">
        <dl class="summary top-summary" id="top-summary">
          {SUMMARY_PILLS.map(pill => {
            if (pill.key === 'authorized_users' && summary.authorized_users === undefined) return null;
            return (
              <div
                key={pill.key}
                class={pill.className ? `pill ${pill.className}` : 'pill'}
                title={pill.tooltip?.(summary)}
              >
                <dt>{pill.label}</dt>
                <dd class="mono">{formatCount(summary[pill.key])}</dd>
              </div>
            );
          })}
          {sdpCount !== null && (
            <div class="pill pill-warn">
              <dt>SDP 申請（未開通）</dt>
              <dd class="mono">{formatCount(sdpCount)}</dd>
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
  );
}

function NavTabs() {
  const currentPanel = activePanel.value;
  const admin = isSystemAdmin.value;
  const showSql = sqlEnabled.value;
  const showLocal = localOperations.value;
  const sdpCount = sdpPairsCount.value;

  const visibleItems = NAV_ITEMS.filter(item => {
    if ((item.id === 'access' || item.id === 'limits') && !admin) return false;
    if (item.id === 'sql' && !showSql) return false;
    if (item.id === 'sdp' && !showLocal) return false;
    return true;
  });

  const selectPanel = (panel: PanelId) => {
    activePanel.value = panel;
    if (panel === 'sdp') void loadSDP();
  };

  const onTabKeyDown = (event: KeyboardEvent, index: number) => {
    let nextIndex = -1;
    switch (event.key) {
      case 'ArrowRight': nextIndex = (index + 1) % visibleItems.length; break;
      case 'ArrowLeft': nextIndex = (index - 1 + visibleItems.length) % visibleItems.length; break;
      case 'Home': nextIndex = 0; break;
      case 'End': nextIndex = visibleItems.length - 1; break;
      default: return;
    }
    event.preventDefault();
    const nextItem = visibleItems[nextIndex];
    if (!nextItem) return;
    selectPanel(nextItem.id);
    const list = (event.currentTarget as HTMLElement).parentElement;
    list?.querySelector<HTMLButtonElement>(`#tab-${nextItem.id}`)?.focus();
  };

  return (
    <nav class="nav-bar" id="explorer-nav" aria-label="主要功能">
      <div class="shell nav-tabs" role="tablist" aria-label="VMGS 導覽分頁">
        {visibleItems.map((item, index) => {
          const selected = currentPanel === item.id;
          return (
            <button
              key={item.id}
              id={`tab-${item.id}`}
              type="button"
              role="tab"
              class={`nav-tab${selected ? ' nav-tab-active' : ''}`}
              data-panel={item.id}
              aria-selected={String(selected)}
              aria-controls={`panel-${item.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => selectPanel(item.id)}
              onKeyDown={(event: KeyboardEvent) => onTabKeyDown(event, index)}
            >
              <span>{item.label}</span>
              {item.id === 'sdp' && sdpCount !== null && (
                <span class="tab-count mono">{formatCount(sdpCount)}</span>
              )}
            </button>
          );
        })}
      </div>
    </nav>
  );
}

export function Header() {
  const isExplorer = sessionView.value === 'explorer';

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
          {isExplorer && <SnapshotControls />}
          <ThemeToggle />
        </div>
      </div>

      {isExplorer && <SummaryStrip />}
      {isExplorer && <NavTabs />}
    </header>
  );
}
