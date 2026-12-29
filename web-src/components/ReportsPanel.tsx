import { batch, effect, signal } from 'hono/jsx/signal';
import { bindSelect } from '../signals.ts';
import { datasetResetSeq, formatCount, rpc, unwrap } from '../store.ts';
import type { ReportType } from '../types.ts';
import { DetailTable } from './DataTable.tsx';
import { runDatasetQuery } from './panel-utils.ts';

const REPORT_META: Record<ReportType, { title: string; cols: string[] }> = {
  orphans: { title: '未對應的 Policy 目標', cols: ['server_key', 'target_server_raw', 'target_count', 'policy_count'] },
  no_target: { title: '無目標 Policy', cols: ['policy_name', 'role_name', 'policy_status'] },
  multi_server_members: { title: '多台 VM 的 Windows RDP 成員', cols: ['member_name', 'user_key', 'server_count', 'group_count', 'servers'] },
};

function fetchReport(type: ReportType, dataset: string) {
  switch (type) {
    case 'orphans':
      return unwrap(rpc.api.reports.orphans.$get({ query: { dataset } }), '產生報表失敗');
    case 'no_target':
      return unwrap(rpc.api.reports.no_target.$get({ query: { dataset } }), '產生報表失敗');
    case 'multi_server_members':
      return unwrap(rpc.api.reports.multi_server_members.$get({ query: { dataset } }), '產生報表失敗');
  }
}

export function ReportsPanel() {
  const reportType = signal<ReportType>('orphans');
  const reportStatus = signal('');
  const reportBusy = signal(false);
  const reportResult = signal<{ type: ReportType; rows: Record<string, unknown>[] } | null>(null);

  effect(() => {
    void datasetResetSeq.value;
    batch(() => {
      reportStatus.value = '';
      reportResult.value = null;
    });
  });

  const onSubmit = (event: Event) => {
    event.preventDefault();
    const type = reportType.peek();
    void runDatasetQuery(
      { busy: reportBusy, status: reportStatus, data: reportResult },
      '產生報表失敗',
      async (dataset, isCurrent) => {
        const data = await fetchReport(type, dataset);
        if (!isCurrent()) return;
        batch(() => {
          reportStatus.value = `共 ${formatCount(data.rows.length)} 筆`;
          reportResult.value = { type, rows: data.rows };
        });
      },
    );
  };

  const result = reportResult.value;

  return (
    <section id="reports" class="card" aria-labelledby="reports-title">
      <h2 id="reports-title">報表</h2>
      <form class="actions form-end" id="reports-form" aria-labelledby="reports-title" onSubmit={onSubmit}>
        <div class="field field-wide">
          <label for="report-type">報表類型</label>
          <select id="report-type" {...bindSelect(reportType)}>
            {(Object.entries(REPORT_META) as [ReportType, { title: string }][]).map(([value, meta]) => (
              <option key={value} value={value}>{meta.title}</option>
            ))}
          </select>
        </div>
        <button type="submit" class="btn btn-primary" disabled={reportBusy}>產生報表</button>
      </form>
      <p id="reports-status" role="status">{reportStatus}</p>
      {result && (
        <div id="reports-data" class="tables">
          <DetailTable caption={REPORT_META[result.type].title} keys={REPORT_META[result.type].cols} records={result.rows} />
        </div>
      )}
    </section>
  );
}
