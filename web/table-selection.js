/* Shared, read-only cell selection for every preview table. */
'use strict';

function enableTableSelection(table, values) {
  var body = table.tBodies[0];
  var wrapper = table.parentElement;
  var grid = Array.from(body.rows, function () { return []; });
  var positions = new Map();
  Array.from(body.rows).forEach(function (row, r) {
    var c = 0;
    Array.from(row.cells).forEach(function (cell) {
      while (grid[r][c]) c++;
      positions.set(cell, [r, c]);
      for (var i = r; i < Math.min(grid.length, r + cell.rowSpan); i++) grid[i][c] = cell;
      c++;
    });
  });
  var anchor = null;
  var end = null;
  var active = body.rows[0].cells[0];
  var activePoint = [0, 0];
  var selected = new Set();
  var pointer = null;
  var frame = null;
  active.tabIndex = 0;
  var events = new AbortController();
  function listen(type, handler) { table.addEventListener(type, handler, { signal: events.signal }); }
  function escapeHtml(value) {
    return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  }

  function position(cell) { return positions.get(cell).slice(); }
  function pointerPosition(cell, y) {
    var point = position(cell);
    while (point[0] + 1 < grid.length && grid[point[0] + 1][point[1]] === cell &&
        y >= body.rows[point[0]].getBoundingClientRect().bottom) point[0]++;
    return point;
  }
  function cellAt(point) { return grid[point[0]][point[1]]; }
  function bounds() {
    return [Math.min(anchor[0], end[0]), Math.max(anchor[0], end[0]),
      Math.min(anchor[1], end[1]), Math.max(anchor[1], end[1])];
  }

  function select(cell, extend, focus, point = position(cell)) {
    if (extend && end && point[0] === end[0] && point[1] === end[1]) return;
    if (!extend || !anchor) anchor = point;
    end = point;
    var range = bounds();
    var next = new Set();
    for (var r = range[0]; r <= range[1]; r++) {
      for (var c = range[2]; c <= range[3]; c++) {
        var item = grid[r][c];
        next.add(item);
        if (!selected.has(item)) item.setAttribute('aria-selected', 'true');
      }
    }
    selected.forEach(function (item) {
      if (!next.has(item)) item.setAttribute('aria-selected', 'false');
      item.classList.remove('cell-anchor');
    });
    selected = next;
    cellAt(anchor).classList.add('cell-anchor');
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
    selected.forEach(function (cell) {
      cell.setAttribute('aria-selected', 'false');
      cell.classList.remove('cell-anchor');
    });
    selected.clear();
    anchor = end = null;
  }

  function dataCell(target) {
    if (target?.closest('button, input, select, textarea, a, details')) return null;
    var cell = target && target.closest('td, th');
    return cell && cell.parentElement.parentElement === body ? cell : null;
  }

  function headerBottom() { return table.tHead.rows[0].cells[0].getBoundingClientRect().bottom; }

  function stopDrag() {
    if (pointer && table.hasPointerCapture(pointer.id)) table.releasePointerCapture(pointer.id);
    pointer = null;
    cancelAnimationFrame(frame);
    frame = null;
  }

  function drag() {
    if (!pointer || !table.isConnected || !table.getClientRects().length) { stopDrag(); return; }
    var rect = wrapper.getBoundingClientRect();
    var left = Math.max(0, rect.left + wrapper.clientLeft);
    var right = Math.min(document.documentElement.clientWidth, rect.left + wrapper.clientLeft + wrapper.clientWidth);
    var top = Math.max(0, rect.top + wrapper.clientTop, headerBottom());
    var bottom = Math.min(document.documentElement.clientHeight, rect.top + wrapper.clientTop + wrapper.clientHeight);
    var dx = pointer.x < left + 24 ? -16 : pointer.x > right - 24 ? 16 : 0;
    var dy = pointer.y < top + 24 ? -16 : pointer.y > bottom - 24 ? 16 : 0;
    wrapper.scrollLeft += dx;
    wrapper.scrollTop += dy;
    var cell = dataCell(document.elementFromPoint(
      Math.max(left + 1, Math.min(right - 1, pointer.x)),
      Math.max(top + 1, Math.min(bottom - 1, pointer.y))));
    if (cell) select(cell, true, false, pointerPosition(cell, pointer.y));
    frame = requestAnimationFrame(drag);
  }

  listen('pointerdown', function (event) {
    var cell = dataCell(event.target);
    // Touch keeps native scrolling; cell ranges also remain available by keyboard.
    if (!cell || event.button !== 0 || event.pointerType === 'touch') return;
    event.preventDefault();
    select(cell, event.shiftKey, true, pointerPosition(cell, event.clientY));
    table.setPointerCapture(event.pointerId);
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
  });
  listen('pointermove', function (event) {
    if (!pointer || event.pointerId !== pointer.id) return;
    if (!event.buttons) { stopDrag(); return; }
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    pointer.moved = true;
    if (frame === null) drag();
  });
  listen('pointerup', function (event) {
    if (!pointer || event.pointerId !== pointer.id) return;
    if (pointer.moved) {
      var cell = dataCell(document.elementFromPoint(event.clientX, event.clientY));
      if (cell) select(cell, true, false, pointerPosition(cell, event.clientY));
    }
    stopDrag();
    active.focus({ preventScroll: true });
  });
  listen('pointercancel', stopDrag);
  listen('lostpointercapture', stopDrag);

  listen('keydown', function (event) {
    var cell = dataCell(event.target);
    if (!cell) return;
    if (event.key === 'Escape') { clear(); return; }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault();
      select(grid[0][0], false, false);
      select(grid[grid.length - 1][values[0].length - 1], true, true, [grid.length - 1, values[0].length - 1]);
      return;
    }
    var point = cell === active ? activePoint.slice() : position(cell);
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
    if (event.shiftKey && !anchor) anchor = activePoint.slice();
    var next = cellAt(point);
    select(next, event.shiftKey, true, point);
    next.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    var header = headerBottom();
    var cellTop = next.getBoundingClientRect().top;
    if (cellTop < header) wrapper.scrollTop -= header - cellTop;
  });

  listen('copy', function (event) {
    if (!anchor || window.getSelection()?.toString() || !dataCell(document.activeElement) || !event.clipboardData) return;
    var range = bounds();
    var text = [], html = [];
    for (var r = range[0]; r <= range[1]; r++) {
      var row = values[r].slice(range[2], range[3] + 1).map(function (value, c) {
        return r > range[0] && grid[r][c + range[2]] === grid[r - 1][c + range[2]] ? '' : value;
      });
      text.push(row.map(function (value) {
        return /[\t\r\n"]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
      }).join('\t'));
      html.push('<tr>' + row.map(function (value) {
        return '<td style="white-space:pre-wrap;mso-number-format:\'\\@\'">' +
          escapeHtml(value).replace(/\r\n|\r|\n/g, '<br>') + '</td>';
      }).join('') + '</tr>');
    }
    event.clipboardData.setData('text/plain', text.join('\r\n'));
    event.clipboardData.setData('text/html', '<table><tbody>' + html.join('') + '</tbody></table>');
    event.preventDefault();
  });
  return function () { events.abort(); stopDrag(); };
}
