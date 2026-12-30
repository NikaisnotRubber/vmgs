/* Shared, read-only spreadsheet cell selection controller bound via Hono signals. */
import { computed, effect } from 'hono/jsx/signal';
import { useStableRef } from './signals.ts';

type Point = [number, number];

export function bindTableSelection(getRows: () => string[][]): (el: HTMLTableElement | null) => void {
  const [tableEl, setRef] = useStableRef<HTMLTableElement>();
  const rowsSig = computed(getRows);

  effect(() => {
    const table = tableEl.value;
    const rows = rowsSig.value;
    if (!table || !rows.length || !rows[0]?.length) return;
    return enableTableSelection(table, rows);
  });

  return setRef;
}

function enableTableSelection(table: HTMLTableElement, values: string[][]): () => void {
  const body = table.tBodies[0];
  const parent = table.parentElement;
  if (!body || !parent || !body.rows.length || !values.length || !values[0]?.length) {
    return () => {};
  }
  const container: HTMLElement = parent;

  const grid: HTMLTableCellElement[][] = Array.from(body.rows, () => []);
  const positions = new Map<HTMLTableCellElement, Point>();
  Array.from(body.rows).forEach((row, r) => {
    let c = 0;
    Array.from(row.cells).forEach(cell => {
      while (grid[r][c]) c++;
      positions.set(cell, [r, c]);
      for (let i = r; i < Math.min(grid.length, r + cell.rowSpan); i++) grid[i][c] = cell;
      c++;
    });
  });

  let anchor: Point | null = null;
  let end: Point | null = null;
  let active: HTMLTableCellElement = body.rows[0].cells[0];
  let activePoint: Point = [0, 0];
  let selected = new Set<HTMLTableCellElement>();
  let pointer: { id: number; x: number; y: number; moved: boolean } | null = null;
  let frame: number | null = null;
  active.tabIndex = 0;

  const events = new AbortController();
  const listen = <K extends keyof HTMLElementEventMap>(
    type: K,
    handler: (event: HTMLElementEventMap[K]) => void,
  ) => table.addEventListener(type, handler as EventListener, { signal: events.signal });

  const escapeHtml = (value: string) =>
    value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

  const position = (cell: HTMLTableCellElement): Point => {
    const found = positions.get(cell);
    return found ? [found[0], found[1]] : [0, 0];
  };

  function pointerPosition(cell: HTMLTableCellElement, y: number): Point {
    const point = position(cell);
    while (point[0] + 1 < grid.length && grid[point[0] + 1][point[1]] === cell &&
      y >= body.rows[point[0]].getBoundingClientRect().bottom) {
      point[0]++;
    }
    return point;
  }

  const cellAt = (point: Point) => grid[point[0]]?.[point[1]] ?? active;
  const bounds = (a: Point, b: Point): [number, number, number, number] => [
    Math.min(a[0], b[0]), Math.max(a[0], b[0]),
    Math.min(a[1], b[1]), Math.max(a[1], b[1]),
  ];

  function select(cell: HTMLTableCellElement, extend: boolean, focus: boolean, point: Point = position(cell)) {
    if (extend && end && point[0] === end[0] && point[1] === end[1]) return;
    const nextAnchor = !extend || !anchor ? point : anchor;
    anchor = nextAnchor;
    end = point;
    const range = bounds(nextAnchor, point);
    const next = new Set<HTMLTableCellElement>();
    for (let r = range[0]; r <= range[1]; r++) {
      for (let c = range[2]; c <= range[3]; c++) {
        const item = grid[r]?.[c];
        if (!item) continue;
        next.add(item);
        if (!selected.has(item)) item.setAttribute('aria-selected', 'true');
      }
    }
    selected.forEach(item => {
      if (!next.has(item)) item.setAttribute('aria-selected', 'false');
      item.classList.remove('cell-anchor');
    });
    selected = next;
    cellAt(nextAnchor).classList.add('cell-anchor');
    active.tabIndex = -1;
    active = cell;
    activePoint = point;
    active.tabIndex = 0;
    if (focus) {
      window.getSelection()?.removeAllRanges();
      active.focus({ preventScroll: true });
    }
  }

  function clear() {
    selected.forEach(cell => {
      cell.setAttribute('aria-selected', 'false');
      cell.classList.remove('cell-anchor');
    });
    selected.clear();
    anchor = end = null;
  }

  function dataCell(target: EventTarget | null): HTMLTableCellElement | null {
    if (!(target instanceof Element)) return null;
    if (target.closest('button, input, select, textarea, a, details')) return null;
    const cell = target.closest('td, th');
    return cell instanceof HTMLTableCellElement && cell.parentElement?.parentElement === body ? cell : null;
  }

  const headerBottom = () => table.tHead?.rows[0]?.cells[0]?.getBoundingClientRect().bottom ?? 0;

  function stopDrag() {
    if (pointer && table.hasPointerCapture(pointer.id)) table.releasePointerCapture(pointer.id);
    pointer = null;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  }

  function drag() {
    frame = null;
    if (!pointer || !table.isConnected || !table.getClientRects().length) { stopDrag(); return; }
    const rect = container.getBoundingClientRect();
    const left = Math.max(0, rect.left + container.clientLeft);
    const right = Math.min(document.documentElement.clientWidth, rect.left + container.clientLeft + container.clientWidth);
    const top = Math.max(0, rect.top + container.clientTop, headerBottom());
    const bottom = Math.min(document.documentElement.clientHeight, rect.top + container.clientTop + container.clientHeight);
    const dx = pointer.x < left + 24 ? -16 : pointer.x > right - 24 ? 16 : 0;
    const dy = pointer.y < top + 24 ? -16 : pointer.y > bottom - 24 ? 16 : 0;
    if (dx !== 0) container.scrollLeft += dx;
    if (dy !== 0) container.scrollTop += dy;
    const cell = dataCell(document.elementFromPoint(
      Math.max(left + 1, Math.min(right - 1, pointer.x)),
      Math.max(top + 1, Math.min(bottom - 1, pointer.y)),
    ));
    if (cell) select(cell, true, false, pointerPosition(cell, pointer.y));
    if (dx !== 0 || dy !== 0) frame = requestAnimationFrame(drag);
  }

  listen('pointerdown', event => {
    const cell = dataCell(event.target);
    if (!cell || event.button !== 0 || event.pointerType === 'touch') return;
    event.preventDefault();
    select(cell, event.shiftKey, true, pointerPosition(cell, event.clientY));
    table.setPointerCapture(event.pointerId);
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
  });

  listen('pointermove', event => {
    if (!pointer || event.pointerId !== pointer.id) return;
    if (!event.buttons) { stopDrag(); return; }
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    pointer.moved = true;
    if (frame === null) drag();
  });

  listen('pointerup', event => {
    if (!pointer || event.pointerId !== pointer.id) return;
    if (pointer.moved) {
      const cell = dataCell(document.elementFromPoint(event.clientX, event.clientY));
      if (cell) select(cell, true, false, pointerPosition(cell, event.clientY));
    }
    stopDrag();
    active.focus({ preventScroll: true });
  });

  listen('pointercancel', stopDrag);
  listen('lostpointercapture', stopDrag);

  listen('keydown', event => {
    const cell = dataCell(event.target);
    if (!cell) return;
    if (event.key === 'Escape') { clear(); return; }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      select(grid[0][0], false, false);
      select(grid[grid.length - 1][values[0].length - 1], true, true, [grid.length - 1, values[0].length - 1]);
      return;
    }
    const point: Point = cell === active ? [activePoint[0], activePoint[1]] : position(cell);
    switch (event.key) {
      case 'ArrowUp': point[0]--; break;
      case 'ArrowDown': point[0]++; break;
      case 'ArrowLeft': point[1]--; break;
      case 'ArrowRight': point[1]++; break;
      case 'Home': point[1] = 0; if (event.ctrlKey || event.metaKey) point[0] = 0; break;
      case 'End': point[1] = values[0].length - 1; if (event.ctrlKey || event.metaKey) point[0] = values.length - 1; break;
      case ' ': case 'Enter': select(cell, event.shiftKey, true, point); event.preventDefault(); return;
      default: return;
    }
    event.preventDefault();
    point[0] = Math.max(0, Math.min(values.length - 1, point[0]));
    point[1] = Math.max(0, Math.min(values[0].length - 1, point[1]));
    if (event.shiftKey && !anchor) anchor = [activePoint[0], activePoint[1]];
    const next = cellAt(point);
    select(next, event.shiftKey, true, point);
    next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const header = headerBottom();
    const cellTop = next.getBoundingClientRect().top;
    if (cellTop < header) container.scrollTop -= header - cellTop;
  });

  listen('copy', event => {
    if (!anchor || !end || window.getSelection()?.toString() || !dataCell(document.activeElement) || !event.clipboardData) return;
    const range = bounds(anchor, end);
    const text: string[] = [];
    const html: string[] = [];
    for (let r = range[0]; r <= range[1]; r++) {
      const row = values[r].slice(range[2], range[3] + 1).map((value, c) =>
        r > range[0] && grid[r][c + range[2]] === grid[r - 1][c + range[2]] ? '' : value);
      text.push(row.map(value =>
        /[\t\r\n"]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value).join('\t'));
      html.push('<tr>' + row.map(value =>
        '<td style="white-space:pre-wrap;mso-number-format:\'\\@\'">' +
          escapeHtml(value).replace(/\r\n|\r|\n/g, '<br>') + '</td>').join('') + '</tr>');
    }
    event.clipboardData.setData('text/plain', text.join('\r\n'));
    event.clipboardData.setData('text/html', '<table><tbody>' + html.join('') + '</tbody></table>');
    event.preventDefault();
  });

  return () => {
    events.abort();
    stopDrag();
    for (const cell of positions.keys()) {
      cell.removeAttribute('aria-selected');
      cell.classList.remove('cell-anchor');
      cell.removeAttribute('tabindex');
    }
    selected.clear();
  };
}
