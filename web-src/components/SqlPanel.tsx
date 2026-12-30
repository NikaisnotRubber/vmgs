import { batch, effect, signal } from 'hono/jsx/signal';
import { bindInput } from '../signals.ts';
import { rpc, unwrap } from '../api.ts';
import { cellValue, errorMessage } from '../format.ts';
import { selectedDatasetId } from '../state/dataset.ts';
import { sessionStatus } from '../state/session.ts';
import { DataTable } from './DataTable.tsx';

const DEFAULT_SQL = 'SELECT * FROM v_access_grant LIMIT 100';

export function SqlPanel() {
  const lastAutoSql = signal(DEFAULT_SQL);
  const sqlStatement = signal(DEFAULT_SQL);
  const sqlToken = signal('');
  const needsToken = sessionStatus.value?.required === false;
  const sqlLimit = signal('200');
  const sqlStatus = signal('');
  const sqlBusy = signal(false);
  const sqlResult = signal<{ columns: string[]; rows: string[][] } | null>(null);

  effect(() => {
    const id = selectedDatasetId.value;
    if (!/^\d+$/.test(id)) return;
    const next = `SELECT * FROM v_access_grant WHERE snapshot_id = ${id} LIMIT 20`;
    if (sqlStatement.peek() === lastAutoSql.peek()) {
      sqlStatement.value = next;
    }
    lastAutoSql.value = next;
  });

  const run = async (event?: Event) => {
    event?.preventDefault();
    sqlBusy.value = true;
    try {
      const data = await unwrap(
        rpc.api.sql.$post(
          { json: { sql: sqlStatement.peek(), limit: Number(sqlLimit.peek()) } },
          needsToken ? { headers: { Authorization: 'Bearer ' + sqlToken.peek() } } : undefined,
        ),
        '查詢失敗',
      );
      batch(() => {
        sqlResult.value = { columns: data.columns, rows: data.rows.map(row => row.map(cellValue)) };
        sqlStatus.value = `回傳 ${data.row_count} 列（上限 ${data.limit}）${data.truncated ? '，尚有更多結果' : ''}`;
      });
    } catch (error) {
      sqlStatus.value = errorMessage(error, '查詢失敗');
    } finally {
      sqlBusy.value = false;
    }
  };

  const result = sqlResult.value;

  return (
    <section id="sql" class="card" aria-labelledby="sql-title">
      <h2 id="sql-title">唯讀 SQL</h2>
      <form id="sql-form" aria-labelledby="sql-title" onSubmit={run}>
        <div class="field">
          <label for="statement">SQL</label>
          <textarea
            id="statement"
            class="mono"
            rows={4}
            maxLength={16000}
            required
            {...bindInput(sqlStatement)}
            onKeyDown={(e: KeyboardEvent) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !sqlBusy.peek()) {
                e.preventDefault();
                void run();
              }
            }}
          />
        </div>
        <div class="actions form-end">
          {needsToken && (
            <div class="field">
              <label for="sql-token">操作權杖</label>
              <input
                id="sql-token"
                type="password"
                autoComplete="off"
                required
                {...bindInput(sqlToken)}
              />
            </div>
          )}
          <div class="field">
            <label for="sql-limit">最大列數</label>
            <input
              id="sql-limit"
              type="number"
              min={1}
              max={5000}
              required
              {...bindInput(sqlLimit)}
            />
          </div>
          <button type="submit" class="btn btn-primary" disabled={sqlBusy}>執行查詢</button>
        </div>
      </form>
      <p id="sql-status" role="status">{sqlStatus}</p>
      {result && (
        <div id="sql-data" class="tables">
          <DataTable caption="SQL 結果" headers={result.columns} rows={result.rows} />
        </div>
      )}
    </section>
  );
}
