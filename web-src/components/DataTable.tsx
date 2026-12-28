import { bindTableSelection } from '../table-selection.ts';
import { badgeTone, booleanFlagKeys, cellValue, displayValues, labels } from '../store.ts';

const BADGE_KEYS = new Set(['target_match_status', 'policy_match_status', 'status']);
const TRANSLATED_DETAIL_KEYS = new Set(['object_class', 'principal_kind', 'target_match_status', 'policy_match_status']);

export function StatusBadge({
  raw,
  label,
  fallbackTone = '',
  className = '',
}: {
  raw: string | null | undefined;
  label?: string;
  fallbackTone?: 'ok' | 'warn' | 'danger' | 'muted' | '';
  className?: string;
}) {
  const text = label ?? raw ?? '';
  const tone = badgeTone(raw) || fallbackTone;
  if (!tone || !text) return <span>{text || '-'}</span>;
  return <span class={`badge badge-${tone}${className ? ' ' + className : ''}`}>{text}</span>;
}

interface DataTableProps {
  caption: string;
  headers: string[];
  rows: string[][];
  rawKeys?: string[];
  rawRows?: (string | undefined)[][];
  actionRender?: (rowIndex: number) => unknown;
}

export function DataTable({ caption, headers, rows, rawKeys, rawRows, actionRender }: DataTableProps) {
  const tableRef = bindTableSelection(() => rows);

  return (
    <div class="table-region" role="region" aria-label={caption} tabIndex={0}>
      <table ref={tableRef}>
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
                  if (key && booleanFlagKeys.has(key)) {
                    return (
                      <td key={cIdx} class="flag-cell" aria-label={val === '未知' ? val : val ? '是' : '否'}>
                        {val === '未知' ? val : val ? <span class="flag-check" aria-hidden="true">✓</span> : ''}
                      </td>
                    );
                  }
                  const raw = rawRows?.[rIdx]?.[cIdx] ?? val;
                  return (
                    <td key={cIdx} title={val || undefined}>
                      {key && BADGE_KEYS.has(key)
                        ? <StatusBadge raw={raw} label={val} />
                        : (val || '-')}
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
  const headers = keys.map(key => labels[key] ?? key);
  const rawRows: (string | undefined)[][] = [];
  const rows = records.map(row => {
    const rawRow: (string | undefined)[] = [];
    const displayRow = keys.map(key => {
      const raw = row[key];
      rawRow.push(typeof raw === 'string' ? raw : undefined);
      if (key === 'is_admin' && raw == null) return '未知';
      if (booleanFlagKeys.has(key)) return raw === true ? '✓' : '';
      if (TRANSLATED_DETAIL_KEYS.has(key) && typeof raw === 'string') return displayValues[raw] ?? raw;
      return cellValue(raw);
    });
    rawRows.push(rawRow);
    return displayRow;
  });
  return <DataTable caption={caption} headers={headers} rows={rows} rawKeys={keys} rawRows={rawRows} />;
}
