import { signal } from 'hono/jsx/signal';
import {
  activePanel,
  api,
  changeDataset,
  datasets,
  displayValues,
  fmt,
  loadDatasets,
  loadSDP,
  localOperations,
  logoutStatusText,
  refreshStatus,
  sdpPairsCount,
  selectedDatasetId,
  sessionStatus,
  sessionView,
  showLogin,
  sqlEnabled,
  summaryData,
} from '../store.ts';
import type { PanelId } from '../types.ts';
import { BrandIcon, ReloadIcon } from './Icons.tsx';

const loggingOut = signal(false);

const NAV_ITEMS: { id: PanelId; label: string }[] = [
  { id: 'query', label: '主查詢' },
  { id: 'server', label: '伺服器' },
  { id: 'member', label: '成員反查' },
  { id: 'reports', label: '報表' },
  { id: 'sql', label: '唯讀 SQL' },
  { id: 'status', label: '採集狀態' },
  { id: 'sdp', label: 'SDP 申請' },
];

export function Header() {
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
      await api('/api/session/logout', undefined, { method: 'POST' });
      showLogin('已登出');
    } catch (error) {
      logoutStatusText.value = error instanceof Error ? error.message : '登出失敗';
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

        {isExplorer && (
          <div class="snapshot" id="snapshot-controls">
            <label for="dataset" class="snapshot-label">快照</label>
            <select
              id="dataset"
              class="mono"
              disabled={!list.length}
              value={selectedDatasetId.value}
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
                  <span>{session.username}</span>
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
      </div>

      {isExplorer && summary && (
        <div class="summary-strip">
          <div class="shell summary-strip-inner">
            <dl class="summary top-summary" id="top-summary">
              <div class="pill">
                <dt>Roles</dt>
                <dd class="mono">{String(summary.policies ?? '-')}</dd>
              </div>
              <div class="pill">
                <dt>Servers</dt>
                <dd class="mono">{String(summary.servers ?? '-')}</dd>
              </div>
              <div class="pill">
                <dt>Members</dt>
                <dd class="mono">{String(summary.members ?? '-')}</dd>
              </div>
              <div class="pill pill-danger">
                <dt>Orphan Targets</dt>
                <dd class="mono">{String(summary.orphan_targets ?? '-')}</dd>
              </div>
              {sdpCount !== null && (
                <div class="pill pill-warn">
                  <dt>SDP 申請（未開通）</dt>
                  <dd class="mono">{String(sdpCount)}</dd>
                </div>
              )}
            </dl>
            <p class="summary-hint">
              摘要為完整資料集統計；預設掃描篩選可能隱藏待開通 SDP，請至「選項」調整資料來源。
            </p>
          </div>
        </div>
      )}

      {isExplorer && (
        <nav class="nav-bar" id="explorer-nav" aria-label="主要功能">
          <div class="shell nav-tabs" role="tablist" aria-label="VMGS 導覽分頁">
            {NAV_ITEMS.map(item => {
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
                  aria-pressed={String(selected)}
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
