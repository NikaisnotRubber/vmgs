import { batch, effect, signal } from 'hono/jsx/signal';
import type { ReadonlySignal } from 'hono/jsx/signal';
import { rpc, unwrap } from '../api.ts';
import {
  errorMessage,
  fmt,
  formatChangeDiff,
  formatChangeSummary,
  formatCount,
  syncChangeLabels,
  syncEntityLabels,
} from '../format.ts';
import type { SyncChangesResponse, SyncChangeType, SyncEntityType } from '../types.ts';
import { DataTable } from './DataTable.tsx';

export function SyncChangesSection({ runId }: { runId: ReadonlySignal<string | null> }) {
  const entityFilter = signal<SyncEntityType | ''>('');
  const changeFilter = signal<SyncChangeType | ''>('');
  const page = signal(1);
  const busy = signal(false);
  const statusText = signal('');
  const data = signal<SyncChangesResponse | null>(null);
  let lastRunId: string | null = null;

  effect(() => {
    const selectedId = runId.value;
    if (selectedId !== lastRunId) {
      lastRunId = selectedId;
      if (page.peek() !== 1) {
        page.value = 1;
        return;
      }
    }
    const entity = entityFilter.value;
    const change = changeFilter.value;
    const currentPage = page.value;
    if (!selectedId) {
      batch(() => {
        data.value = null;
        statusText.value = '';
        busy.value = false;
      });
      return;
    }

    const controller = new AbortController();
    batch(() => {
      busy.value = true;
      statusText.value = '正在載入變更明細…';
    });

    const query: {
      run_id?: string;
      entity_type?: SyncEntityType;
      change_type?: SyncChangeType;
      page?: string;
      page_size?: string;
    } = {
      run_id: selectedId,
      page: String(currentPage),
      page_size: '50',
    };
    if (entity) query.entity_type = entity;
    if (change) query.change_type = change;

    void unwrap(
      rpc.api.sync.changes.$get({ query }, { init: { signal: controller.signal } }),
      '無法載入同步變更明細',
    )
      .then(result => {
        if (controller.signal.aborted) return;
        batch(() => {
          data.value = result;
          statusText.value = result.total
            ? `共 ${formatCount(result.total)} 筆變更明細（第 ${result.page} / ${result.page_count} 頁）`
            : '此次同步無符合條件的變更明細';
          busy.value = false;
        });
      })
      .catch(error => {
        if (controller.signal.aborted) return;
        batch(() => {
          statusText.value = errorMessage(error, '無法載入同步變更明細');
          busy.value = false;
        });
      });

    return () => controller.abort();
  });

  const currentRunId = runId.value;
  if (!currentRunId) return null;

  const result = data.value;
  const rows = result?.rows ?? [];

  return (
    <div id="sync-changes" class="tables">
      <div class="section-title">
        <h3>
          {`同步 #${currentRunId} 變更明細`}
          {result?.run && ` · ${fmt(result.run.finished_at ?? result.run.started_at)} · ${formatChangeSummary(result.run.change_summary)}`}
        </h3>
      </div>

      <div class="actions form-end">
        <div class="field">
          <label for="sync-change-entity">實體類型</label>
          <select
            id="sync-change-entity"
            value={entityFilter}
            onChange={(event: Event) => {
              batch(() => {
                entityFilter.value = (event.currentTarget as HTMLSelectElement).value as SyncEntityType | '';
                page.value = 1;
              });
            }}
          >
            <option value="">全部</option>
            {(Object.entries(syncEntityLabels) as [SyncEntityType, string][]).map(([key, label]) => (
              <option key={key} value={key}>{label}</option>
            ))}
          </select>
        </div>
        <div class="field">
          <label for="sync-change-type">異動類型</label>
          <select
            id="sync-change-type"
            value={changeFilter}
            onChange={(event: Event) => {
              batch(() => {
                changeFilter.value = (event.currentTarget as HTMLSelectElement).value as SyncChangeType | '';
                page.value = 1;
              });
            }}
          >
            <option value="">全部</option>
            {(Object.entries(syncChangeLabels) as [SyncChangeType, string][]).map(([key, label]) => (
              <option key={key} value={key}>{label}</option>
            ))}
          </select>
        </div>
      </div>

      <p id="sync-changes-status" role="status">{statusText}</p>

      <DataTable
        caption="同步變更紀錄明細"
        headers={['類型', '異動', '項目', '變更內容']}
        rawKeys={['entity_type', 'change_type', 'display_name', 'diff']}
        rawRows={rows.map(row => [undefined, row.change_type, undefined, undefined])}
        rows={rows.map(row => [
          syncEntityLabels[row.entity_type] ?? row.entity_type,
          syncChangeLabels[row.change_type] ?? row.change_type,
          row.display_name,
          formatChangeDiff(row.before_data, row.after_data),
        ])}
      />

      {result && result.page_count > 1 && (
        <div class="actions">
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            disabled={busy.value || result.page <= 1}
            onClick={() => { page.value = Math.max(1, page.peek() - 1); }}
          >
            上一頁
          </button>
          <span class="page-indicator mono">{`${result.page} / ${result.page_count}`}</span>
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            disabled={busy.value || result.page >= result.page_count}
            onClick={() => { page.value = Math.min(result.page_count, page.peek() + 1); }}
          >
            下一頁
          </button>
        </div>
      )}
    </div>
  );
}
