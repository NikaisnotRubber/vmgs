import { computed, signal } from 'hono/jsx/signal';
import { getSessionSignal, rpc, unwrap } from '../api.ts';
import {
  displayValues,
  errorMessage,
  fmt,
  formatChangeSummary,
  formatCount,
  formatDiagnostics,
  phaseLabels,
  summaryLabels,
} from '../format.ts';
import { loadDatasets, summaryData } from '../state/dataset.ts';
import {
  collectionProgress,
  manualEnabled,
  refreshStatus,
  scheduleEnabled,
  scheduleReady,
  scheduleStatusText,
  statusRuns,
} from '../state/session.ts';
import type { ManualRunStatusResponse } from '../types.ts';
import { DataTable } from './DataTable.tsx';
import { ReloadIcon } from './Icons.tsx';
import { SyncChangesSection } from './SyncChangesSection.tsx';

const runsTableModel = computed(() => {
  const runs = statusRuns.value;
  return {
    rawRows: runs.map(run => [undefined, undefined, undefined, undefined, run.status, undefined, undefined]),
    rows: runs.map(run => [
      '',
      fmt(run.scheduled_for) || '手動',
      fmt(run.started_at),
      fmt(run.finished_at),
      displayValues[run.status] ?? run.status,
      formatChangeSummary(run.change_summary),
      formatDiagnostics(run.diagnostics),
    ]),
  };
});

function waitMs(ms: number, abortSignal?: AbortSignal): Promise<void> {
  if (abortSignal?.aborted) return Promise.reject(abortSignal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortSignal?.reason);
    };
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    abortSignal?.addEventListener('abort', onAbort, { once: true });
  });
}

function CollectionProgressCard() {
  const progressInfo = collectionProgress.value;
  if (!progressInfo) return null;

  let progressStage = '';
  let progressTime = '';
  let showBar = false;
  let barValue = 0;
  let barMax = 1;
  if (progressInfo.error) {
    progressStage = progressInfo.error;
  } else if (progressInfo.progress) {
    const p = progressInfo.progress;
    const finished = p.status !== 'RUNNING';
    const phase = phaseLabels[p.phase] ?? p.phase;
    if (finished) {
      progressStage = p.status === 'FAILED'
        ? `${phase} · 採集失敗，請查看${p.snapshotId ? '採集紀錄' : '服務日誌'}`
        : p.snapshotId ? `快照 #${p.snapshotId} · ${displayValues[p.status] ?? p.status}`
          : p.status === 'BUSY' ? '已有另一筆採集正在執行' : '此排程時段已有採集紀錄';
      progressTime = `總耗時 ${Math.floor((p.updatedAt - p.startedAt) / 1000)} 秒`;
    } else {
      progressStage = phase + (p.counts
        ? ` · 已處理 ${p.counts.processed} / ${p.counts.total}${p.counts.problems ? ` · ${p.counts.problems} 項有問題` : ''}`
        : '');
      if (p.counts?.total) {
        showBar = true;
        barMax = p.counts.total;
        barValue = p.counts.processed;
      }
      const wait = Math.floor((progressInfo.now - p.updatedAt) / 1000);
      progressTime = `已耗時 ${Math.floor((progressInfo.now - p.startedAt) / 1000)} 秒 · 本階段 ${Math.floor((progressInfo.now - p.phaseStartedAt) / 1000)} 秒${wait >= 30 ? ` · 此階段已有 ${wait} 秒未回報新進度` : ''}`;
    }
  }

  return (
    <div id="collection-progress" class="progress-card">
      <p id="collection-stage" role="status">{progressStage}</p>
      {showBar && <progress id="collection-bar" aria-labelledby="collection-stage" max={barMax} value={barValue} />}
      {progressTime && <p id="collection-time" class="mono muted-text">{progressTime}</p>}
    </div>
  );
}

export function StatusPanel() {
  const collectStatus = signal('');
  const collectBusy = signal(false);
  const selectedChangeRunId = signal<string | null>(null);

  const runs = statusRuns.value;
  const { rows: runRows, rawRows: runRawRows } = runsTableModel.value;
  const summary = summaryData.value;
  const canManual = manualEnabled.value;
  const canSchedule = scheduleEnabled.value;
  const isScheduleReady = scheduleReady.value;
  const activeRunId = selectedChangeRunId.value;

  const submitOperator = async (mode: 'collect' | 'schedule') => {
    if (collectBusy.peek()) return;
    collectBusy.value = true;
    const signalAbort = getSessionSignal();
    try {
      if (mode === 'schedule') {
        await unwrap(rpc.api.session.schedule.$post({ json: {} }), '操作失敗');
        collectStatus.value = '已授權目前登入供排程採集';
        await refreshStatus();
        return;
      }
      const { jobId } = await unwrap(rpc.api.snapshot.collect.$post({ json: {} }), '操作失敗');
      collectStatus.value = '採集已啟動';
      void refreshStatus();
      let run: ManualRunStatusResponse;
      do {
        await waitMs(2000, signalAbort);
        run = await unwrap(rpc.api.snapshot.collect[':jobId'].$get({ param: { jobId } }), '操作失敗');
      } while (run.status === 'RUNNING');
      if (run.status === 'SUCCESS' || run.status === 'PARTIAL') {
        collectStatus.value = '';
        await loadDatasets(run.id);
      } else {
        collectStatus.value = run.status === 'BUSY' ? '已有另一筆採集正在執行' : '手動採集失敗，請查看採集紀錄';
      }
      if (!signalAbort?.aborted) await refreshStatus();
    } catch (error) {
      if (!signalAbort?.aborted) collectStatus.value = errorMessage(error, '操作失敗');
    } finally {
      if (!signalAbort?.aborted) collectBusy.value = false;
    }
  };

  return (
    <section id="status" class="card" aria-labelledby="status-title">
      <div class="section-title">
        <h2 id="status-title">採集狀態與同步變更</h2>
        <button id="refresh-status" type="button" class="btn btn-secondary btn-sm" onClick={() => void refreshStatus()}>
          <ReloadIcon />
          <span>更新狀態</span>
        </button>
      </div>
      <p id="schedule-status" role="status">{scheduleStatusText}</p>

      {canManual && (
        <form
          class="actions form-end"
          id="collect-form"
          aria-labelledby="status-title"
          onSubmit={(e: Event) => { e.preventDefault(); void submitOperator('collect'); }}
        >
          <button type="submit" class="btn btn-primary" disabled={collectBusy}>立即同步快照</button>
          {canSchedule && !isScheduleReady && (
            <button
              id="authorize-schedule"
              type="button"
              class="btn btn-secondary"
              disabled={collectBusy}
              onClick={() => void submitOperator('schedule')}
            >
              授權本次登入供排程採集
            </button>
          )}
        </form>
      )}
      {canSchedule && !canManual && <p id="collect-help">請先在部署設定填入 DDP_OPERATOR_TOKEN。</p>}
      <p id="collect-status" role="status">{collectStatus}</p>

      <CollectionProgressCard />

      {summary && (
        <dl id="summary" class="summary-grid">
          {Object.entries(summary).map(([key, value]) => (
            <div key={key} class="summary-tile">
              <dt>{summaryLabels[key] ?? key}</dt>
              <dd class="mono">
                {value && typeof value === 'object' ? (
                  Object.entries(value).map(([name, count]) => (
                    <div key={name}>{`${displayValues[name] || name}：${formatCount(count)}`}</div>
                  ))
                ) : (
                  key === 'sdp_confirmed_at' ? (fmt(value) || '尚未匯入') : formatCount(value)
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}

      <div id="runs" class="tables">
        <DataTable
          caption="最近同步紀錄（保留單一即時快照，僅增量更新並紀錄每次異動）"
          headers={['變更明細', '排程時段', '開始時間', '完成時間', '狀態', '異動摘要', '採集結果']}
          rawKeys={['action', 'scheduled_for', 'started_at', 'finished_at', 'status', 'change_summary', 'diagnostics']}
          rawRows={runRawRows}
          rows={runRows}
          actionRender={index => {
            const run = runs[index];
            if (!run || (run.status !== 'SUCCESS' && run.status !== 'PARTIAL')) return '-';
            const selected = activeRunId === String(run.id);
            return (
              <button
                type="button"
                class={`btn btn-xs ${selected ? 'btn-primary' : 'btn-secondary'}`}
                aria-pressed={String(selected)}
                onClick={() => { selectedChangeRunId.value = selected ? null : String(run.id); }}
              >
                {selected ? '收合明細' : '查看明細'}
              </button>
            );
          }}
        />
      </div>

      <SyncChangesSection runId={selectedChangeRunId} />
    </section>
  );
}
