import { QueryForm } from './query/QueryForm.tsx';
import { QueryResultsTable } from './query/QueryResultsTable.tsx';

export function QueryPanel() {
  return (
    <section id="query" class="panel-stack" aria-labelledby="query-title">
      <QueryForm />
      <QueryResultsTable />
    </section>
  );
}
