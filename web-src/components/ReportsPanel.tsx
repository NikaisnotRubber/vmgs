import { batch, effect, signal } from 'hono/jsx/signal';
import { bindSelect } from '../signals.ts';
import { rpc, unwrap } from '../api.ts';
import { formatCount } from '../format.ts';
import { datasetResetSeq } from '../state/dataset.ts';
import type { ReportRowByType, ReportType } from '../types.ts';
import { DetailTable } from './DataTable.tsx';
import { runDatasetQuery } from './panel-utils.ts';

type ReportResult = { [K in ReportType]: { type: K; rows: ReportRowByType[K][] } }[ReportType];

const REPORT_META: Record<ReportType, { title: string; cols: string[] }> = {
  orphans: { title: '未對應的 Policy 目標', cols: ['server_key', 'target_server_raw', 'target_count', 'policy_count'] },
  no_target: { title: '無目標 Policy', cols: ['policy_name', 'role_name', 'policy_status'] },
  multi_server_members: { title: '多台 VM 的 Windows RDP 成員', cols: ['member_name', 'user_key', 'server_count', 'group_count', 'servers'] },
};

async function fetchReport(type: ReportType, dataset: string): Promise<ReportResult> {
  switch (type) {
    case 'orphans':
      return { type, rows: (await unwrap(rpc.api.reports.orphans.$get({ query: { dataset } }), '產生報表失敗')).rows };
    case 'no_target':
      return { type, rows: (await unwrap(rpc.api.reports.no_target.$get({ query: { dataset } }), '產生報表失敗')).rows };
    case 'multi_server_members':
      return { type, rows: (await unwrap(rpc.api.reports.multi_server_members.$get({ query: { dataset } }), '產生報表失敗')).rows };
  }
}

export function ReportsPanel() {
  const reportType = signal<ReportType>('orphans');
  const reportStatus = signal('');
  const reportBusy = signal(false);
  const reportResult = signal<ReportResult | null>(null);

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
        const result = await fetchReport(type, dataset);
        if (!isCurrent()) return;
        batch(() => {
          reportStatus.value = `共 ${formatCount(result.rows.length)} 筆`;
          reportResult.value = result;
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
