import { computed, effect, signal } from 'hono/jsx/signal';
import type { ReadonlySignal } from 'hono/jsx/signal';
import { bindCheck, bindInput, bindSelect, useStableRef } from '../signals.ts';
import { rpc, unwrap } from '../api.ts';
import { displayValues, errorMessage } from '../format.ts';
import { activePanel } from '../state/session.ts';
import { bindTableSelection } from '../table-selection.ts';
import type { InventoryRow, VmCapacity } from '../types.ts';
import { StatusBadge } from './DataTable.tsx';

const percent = new Intl.NumberFormat('zh-TW', { style: 'percent', maximumFractionDigits: 1 });
const jobLabel = (c: VmCapacity) => c.job ?? (c.tied ? '職系並列' : '無標準職系');
const states = {
  overloaded: { label: '超載', tone: 'danger', bar: 'warning' },
  full: { label: '滿額', tone: 'warn', bar: 'warning' },
  available: { label: '未滿額', tone: 'ok', bar: 'success' },
  unverified: { label: '待確認', tone: 'muted', bar: 'muted' },
} satisfies Record<VmCapacity['state'], { label: string; tone: string; bar: string }>;
const loadLabel = (c: VmCapacity) => states[c.state].label + (c.excess ? ' ' + c.excess + ' 人' : '');

function LoadBadge({ capacity: c }: { capacity: VmCapacity }) {
  return <span class={'badge badge-' + states[c.state].tone}>{loadLabel(c)}</span>;
}

export function CapacitySummary({ capacity: c }: { capacity: VmCapacity }) {
  return (
    <div class="actions vm-capacity">
      <strong>{jobLabel(c)}</strong>
      <span>可訪問 {c.access_count} 人 ／ {c.uses_default ? '預設' : '職系'}上限 {c.user_limit} 人</span>
      <span class="mono">{percent.format(c.ratio)}</span>
      <LoadBadge capacity={c} />
    </div>
  );
}

/** 各列共用同一比例尺。刻度為人數上限，超出部分另以紅色顯示。 */
function LoadBar({ capacity: c, scale }: { capacity: VmCapacity; scale: number }) {
  const mark = 100 / scale;
  const width = c.ratio * mark;
  return (
    <span class="vm-meter">
      <svg aria-hidden="true" viewBox="0 0 100 12" preserveAspectRatio="none">
        <rect width="100" height="8" y="2" rx="2" fill="var(--surface-high)" />
        <rect width={Math.min(width, mark)} height="8" y="2" fill={'var(--' + states[c.state].bar + ')'} />
        {width > mark && <rect x={mark} width={width - mark} height="8" y="2" fill="var(--error)" />}
        <path d={'M' + mark + ' 0v12'} stroke="var(--on-surface)" stroke-width="1.5" vector-effect="non-scaling-stroke" />
      </svg>
      <span class="mono">{percent.format(c.ratio)}</span>
    </span>
  );
}

type SelectVm = (key: string) => void;

function Connections({ base, rows, compare }: { base: InventoryRow; rows: InventoryRow[]; compare: SelectVm }) {
  const links = rows.filter(row => row.shared_count > 0);
  const shown = links.slice(0, 8);
  const scale = Math.max(1.25, base.capacity.ratio, ...shown.map(row => row.capacity.ratio));
  return (
    <figure class="vm-network">
      <figcaption>
        <strong>VM 關聯圖</strong>
        {links.length ? ' · ' + links.length + ' 台共用帳號' + (links.length > shown.length ? '，顯示重疊率最高的 8 台' : '') : ' · 沒有與此 VM 共用的授權帳號'}
      </figcaption>
      <p class="muted-text">重疊率為共用人數除以兩台合併去重人數，比例越高連線越粗。長條刻度代表上限，紅段代表超載。選取關聯主機即可改用它比對。</p>
      <div class="vm-map">
        <div class="vm-origin">
          <span class="muted-text">比對基準</span>
          <strong class="mono">{base.hostname}</strong>
          <CapacitySummary capacity={base.capacity} />
          <LoadBar capacity={base.capacity} scale={scale} />
          {base.scan_status !== 'SCANNED' && <StatusBadge raw={base.scan_status} label="掃描不完整" />}
        </div>
        {shown.length > 0 && <>
          <div class="vm-links">
            <svg aria-hidden="true" viewBox={'0 0 100 ' + shown.length * 60} preserveAspectRatio="none">
              {shown.map((row, index) => {
                const y = index * 60 + 30;
                return <path key={row.host_key} d={'M0 ' + shown.length * 30 + ' C45 ' + shown.length * 30 + ' 52 ' + y + ' 100 ' + y}
                  stroke-width={1 + row.similarity * 12} vector-effect="non-scaling-stroke" />;
              })}
            </svg>
          </div>
          <div class="vm-neighbors">
            {shown.map(row => (
              <button key={row.host_key} type="button" class="vm-neighbor" onClick={() => compare(row.host_key)}>
                <span class="vm-overlap">重疊 {percent.format(row.similarity)}<small>共用 {row.shared_count} 人</small></span>
                <span><strong class="mono">{row.hostname}</strong>
                  <small>{jobLabel(row.capacity)} · {row.capacity.access_count} / {row.capacity.user_limit} 人
                    {row.scan_status !== 'SCANNED' && ' · 掃描不完整'}</small></span>
                <LoadBar capacity={row.capacity} scale={scale} />
                <LoadBadge capacity={row.capacity} />
              </button>
            ))}
          </div>
        </>}
      </div>
    </figure>
  );
}

interface ListProps {
  rows: InventoryRow[];
  focus: string;
  compare: SelectVm;
  open: SelectVm;
}

function InventoryTable({ rows, focus, compare, open, scale }: ListProps & { scale: number }) {
  const headers = ['VM 主機名稱', '職系', '可訪問人數', '上限', '使用率', '負載', '掃描', ...(focus ? ['共用人數', '重疊率'] : []), '關聯圖'];
  const rowsSig = signal(rows);
  rowsSig.value = rows;
  const focusSig = signal(focus);
  focusSig.value = focus;
  const tableRef = bindTableSelection(() => {
    const activeFocus = focusSig.value;
    return rowsSig.value.map(({ hostname, capacity: c, scan_status, shared_count, similarity, host_key }) => [
      hostname, jobLabel(c), String(c.access_count), String(c.user_limit), percent.format(c.ratio), loadLabel(c),
      displayValues[scan_status] ?? scan_status,
      ...(activeFocus ? (activeFocus === host_key ? ['基準', '基準'] : [String(shared_count), percent.format(similarity)]) : []),
      '',
    ]);
  });
  return (
    <div class="table-region vm-table" role="region" aria-label="VM 盤點清單" tabIndex={0}>
      <table ref={tableRef} class="flat-table">
        <caption class="sr-only">VM 盤點清單</caption>
        <thead><tr>{headers.map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
        <tbody>
          {rows.map(({ host_key, hostname, scan_status, capacity: c, shared_count, similarity }) => (
            <tr key={host_key}>
              <th scope="row"><button type="button" class="btn btn-ghost mono" onClick={() => open(host_key)}>{hostname}</button></th>
              <td>{jobLabel(c)}</td>
              <td>{c.access_count}</td>
              <td>{c.user_limit}{c.uses_default && '（預設）'}</td>
              <td><LoadBar capacity={c} scale={scale} /></td>
              <td><LoadBadge capacity={c} /></td>
              <td><StatusBadge raw={scan_status} label={displayValues[scan_status] ?? scan_status} /></td>
              {focus && <>
                <td>{focus === host_key ? '基準' : shared_count}</td>
                <td>{focus === host_key ? '基準' : percent.format(similarity)}</td>
              </>}
              <td><button type="button" class="btn btn-secondary btn-sm" aria-label={'比對 ' + hostname}
                onClick={() => compare(host_key)}>比對</button></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function InventoryList({ rows, focus, compare, open }: ListProps) {
  const rowsSig = signal(rows);
  rowsSig.value = rows;
  const keyword = signal('');
  const overloaded = signal(false);
  const page = signal(1);
  const pageSize = 100;

  const visibleSig = computed(() => {
    const filter = keyword.value.trim().toLowerCase();
    const onlyOverloaded = overloaded.value;
    return rowsSig.value.filter(row =>
      (!onlyOverloaded || row.capacity.state === 'overloaded') &&
      (!filter || [row.hostname, row.host_key, row.capacity.job].some(value => value?.toLowerCase().includes(filter))),
    );
  });
  const scaleSig = computed(() => rowsSig.value.reduce((max, row) => Math.max(max, row.capacity.ratio), 1.25));

  const visible = visibleSig.value;
  const maxPage = Math.ceil(visible.length / pageSize);
  const safePage = maxPage > 0 ? Math.min(page.value, maxPage) : 1;
  const current = visible.slice((safePage - 1) * pageSize, safePage * pageSize);

  return (
    <>
      <search class="actions vm-filters" onInput={() => { page.value = 1; }}>
        <label for="vm-filter">篩選清單</label>
        <input id="vm-filter" type="search" placeholder="主機名稱或職系" {...bindInput(keyword)} />
        <label><input type="checkbox" {...bindCheck(overloaded)} /> 只看超載</label>
        <span class="muted-text">{visible.length} 台 · 依{focus ? '重疊率' : '使用率'}排序</span>
        {maxPage > 1 && <>
          <button type="button" class="btn btn-secondary btn-sm" disabled={safePage <= 1} onClick={() => { page.value = safePage - 1; }}>上一頁</button>
          <span class="page-indicator mono">{safePage} / {maxPage}</span>
          <button type="button" class="btn btn-secondary btn-sm" disabled={safePage >= maxPage} onClick={() => { page.value = safePage + 1; }}>下一頁</button>
        </>}
      </search>
      {current.length
        ? <InventoryTable rows={current} scale={scaleSig.value} focus={focus} compare={compare} open={open} />
        : <p role="status">沒有符合篩選條件的 VM。</p>}
    </>
  );
}

export function Inventory({
  dataset,
  limitRevision,
  open,
}: {
  dataset: string;
  limitRevision?: ReadonlySignal<number>;
  open: SelectVm;
}) {
  const focus = signal('');
  const refresh = signal(0);
  const [heading, setHeading] = useStableRef<HTMLHeadingElement>();
  const result = signal<
    | { kind: 'loading' }
    | { kind: 'failed'; message: string }
    | { kind: 'ready'; rows: InventoryRow[] }
  >({ kind: 'loading' });
  const hosts = signal<Pick<InventoryRow, 'host_key' | 'hostname'>[]>([]);

  effect(() => {
    if (activePanel.value !== 'server' || !dataset) return;
    void refresh.value;
    void limitRevision?.value;
    const controller = new AbortController();
    const query = { dataset, focus: focus.value || undefined };
    result.value = { kind: 'loading' };
    void unwrap(rpc.api.server.inventory.$get({ query }, { init: { signal: controller.signal } }), '盤點失敗')
      .then(({ rows }) => {
        if (controller.signal.aborted) return;
        // 同一份已發布快照的主機固定，切換比對基準時保留選單和鍵盤焦點。
        if (!hosts.peek().length) hosts.value = rows.toSorted((a, b) => a.host_key.localeCompare(b.host_key));
        result.value = { kind: 'ready', rows };
      })
      .catch(reason => {
        if (!controller.signal.aborted) result.value = { kind: 'failed', message: errorMessage(reason, '盤點失敗') };
      });
    return () => controller.abort();
  });

  function compare(key: string) {
    focus.value = key;
    heading.peek()?.focus();
  }

  const state = result.value;
  const rows = state.kind === 'ready' ? state.rows : null;
  const base = rows?.find(row => row.host_key === focus.value);
  return (
    <div class="vm-inventory">
      <div class="actions">
        <h3 ref={setHeading} tabIndex={-1}>VM 盤點</h3>
        {rows && <>
          <span>共 {rows.length} 台</span>
          <span class="badge badge-danger">超載 {rows.filter(row => row.capacity.state === 'overloaded').length} 台</span>
          <span class="badge badge-warn">滿額 {rows.filter(row => row.capacity.state === 'full').length} 台</span>
        </>}
        <button type="button" class="btn btn-secondary btn-sm" onClick={() => { refresh.value++; }}>重新整理</button>
        {focus.value && <button type="button" class="btn btn-secondary btn-sm" onClick={() => compare('')}>結束比對</button>}
      </div>
      <p class="muted-text">可訪問人數只計入同時符合 Policy 和 Windows 授權的帳號，每台各自去重。掃描不完整時，人數可能偏低。</p>
      <div role="status">{!dataset ? '尚無快照' : state.kind === 'failed' ? state.message :
        state.kind === 'loading' ? '正在取得盤點資料…' : !state.rows.length ? '此快照沒有 VM' : ''}</div>
      {hosts.value.length > 0 && (
        <div class="field field-wide">
          <label for="vm-focus">關聯圖比對基準</label>
          <select id="vm-focus" {...bindSelect(focus)}>
            <option value="">選取 VM 查看關聯圖</option>
            {hosts.value.map(row =>
              <option key={row.host_key} value={row.host_key}>{row.hostname}</option>)}
          </select>
        </div>
      )}
      {rows && rows.length > 0 && <>
        {base && <Connections base={base} rows={rows} compare={compare} />}
        <InventoryList rows={rows} focus={focus.value} compare={compare} open={open} />
      </>}
    </div>
  );
}
