import type { Child } from 'hono/jsx';
import { bindTableSelection } from '../table-selection.ts';
import { badgeTone, booleanFlagKeys, cellValue, displayValues, labels, readField } from '../format.ts';
import type { BadgeTone } from '../format.ts';

const BADGE_KEYS = new Set(['target_match_status', 'policy_match_status', 'status', 'change_type']);
const TRANSLATED_DETAIL_KEYS = new Set(['object_class', 'principal_kind', 'target_match_status', 'policy_match_status']);

export function StatusBadge({
  raw,
  label,
  fallbackTone = '',
  className = '',
}: {
  raw: string | null | undefined;
  label?: string;
  fallbackTone?: BadgeTone | '';
  className?: string;
}) {
  const text = label ?? raw ?? '';
  const tone = badgeTone(raw) || fallbackTone;
  if (!tone || !text) return <span>{text || '-'}</span>;
  return <span class={`badge badge-${tone}${className ? ' ' + className : ''}`}>{text}</span>;
}

export function FlagCell({
  value,
  className = '',
}: {
  value: string;
  className?: string;
}) {
  const classes = className ? `flag-cell ${className}` : 'flag-cell';
  return (
    <td class={classes} aria-label={value === '未知' ? value : value ? '是' : '否'}>
      {value === '未知' ? value : value ? <span class="flag-check" aria-hidden="true">✓</span> : ''}
    </td>
  );
}

export function Pager({
  page,
  pageCount,
  disabled = false,
  showEdges = false,
  id,
  inline = false,
  onPage,
}: {
  page: number;
  pageCount: number;
  disabled?: boolean;
  showEdges?: boolean;
  id?: string;
  inline?: boolean;
  onPage: (nextPage: number) => void;
}) {
  const prevDisabled = disabled || page <= 1;
  const nextDisabled = disabled || page >= pageCount;
  const controls = (
    <>
      {showEdges && (
        <button id={id ? 'first' : undefined} type="button" class="btn btn-secondary btn-sm" disabled={prevDisabled} onClick={() => onPage(1)}>首頁</button>
      )}
      <button id={id ? 'previous' : undefined} type="button" class="btn btn-secondary btn-sm" disabled={prevDisabled} onClick={() => onPage(Math.max(1, page - 1))}>上一頁</button>
      <span class="page-indicator mono">{`${page} / ${pageCount}`}</span>
      <button id={id ? 'next' : undefined} type="button" class="btn btn-secondary btn-sm" disabled={nextDisabled} onClick={() => onPage(Math.min(pageCount, page + 1))}>下一頁</button>
      {showEdges && (
        <button id={id ? 'last' : undefined} type="button" class="btn btn-secondary btn-sm" disabled={nextDisabled} onClick={() => onPage(pageCount)}>末頁</button>
      )}
    </>
  );
  return inline ? controls : <div class="actions" id={id}>{controls}</div>;
}

interface DataTableProps {
  caption: string;
  headers: string[];
  rows: string[][];
  rawKeys?: string[];
  rawRows?: (string | undefined)[][];
  actionRender?: (rowIndex: number) => Child;
}

export function DataTable({ caption, headers, rows, rawKeys, rawRows, actionRender }: DataTableProps) {
  const tableRef = bindTableSelection(() => rows);

  return (
    <div class="table-region" role="region" aria-label={caption} tabIndex={0}>
      <table ref={tableRef} class="flat-table">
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
                    return <FlagCell key={cIdx} value={val} />;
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

export function DetailTable({ caption, keys, records }: { caption: string; keys: string[]; records: readonly object[] }) {
  const headers = keys.map(key => labels[key] ?? key);
  const rawRows: (string | undefined)[][] = [];
  const rows = records.map(row => {
    const rawRow: (string | undefined)[] = [];
    const displayRow = keys.map(key => {
      const raw = readField(row, key);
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
