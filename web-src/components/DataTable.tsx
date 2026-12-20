import { enableTableSelection } from '../table-selection.ts';
import { badgeTone, cellValue, displayValues, labels } from '../store.ts';

interface DataTableProps {
  caption: string;
  headers: string[];
  rows: string[][];
  rawKeys?: string[];
  actionRender?: (rowIndex: number) => unknown;
}

export function DataTable({ caption, headers, rows, rawKeys, actionRender }: DataTableProps) {
  const attachSelection = (table: HTMLTableElement | null) => {
    if (!table || !rows.length || !rows[0]?.length) return;
    return enableTableSelection(table, rows);
  };

  return (
    <div class="table-region" role="region" aria-label={caption} tabIndex={0}>
      <table ref={attachSelection}>
        <caption>{caption}</caption>
        <thead>
          <tr>
            {headers.map((title, idx) => (
              <th key={idx} scope="col">{title}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {!rows.length ? (
            <tr>
              <td colSpan={Math.max(1, headers.length)} class="empty-cell">沒有資料</td>
            </tr>
          ) : (
            rows.map((row, rIdx) => (
              <tr key={rIdx}>
                {row.map((val, cIdx) => {
                  if (cIdx === 0 && actionRender) {
                    return <td key={cIdx}>{actionRender(rIdx)}</td>;
                  }
                  const key = rawKeys?.[cIdx];
                  const tone = key === 'target_match_status' || key === 'policy_match_status' || key === 'status'
                    ? badgeTone(val)
                    : '';
                  return (
                    <td key={cIdx} title={val || undefined}>
                      {tone && val ? <span class={`badge badge-${tone}`}>{val}</span> : (val || '-')}
                    </td>
                  );
                })}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}

export function DetailTable({ caption, keys, records }: { caption: string; keys: string[]; records: Record<string, unknown>[] }) {
  const translatedKeys = new Set(['object_class', 'principal_kind', 'target_match_status', 'policy_match_status']);
  const headers = keys.map(key => labels[key] ?? key);
  const rows = records.map(row =>
    keys.map(key => {
      const raw = row[key];
      if (translatedKeys.has(key) && typeof raw === 'string') return displayValues[raw] ?? raw;
      return cellValue(raw);
    }),
  );
  return <DataTable caption={caption} headers={headers} rows={rows} rawKeys={keys} />;
}
