import { batch, computed, effect, signal } from 'hono/jsx/signal';
import { rpc, unwrap } from '../../api.ts';
import { errorMessage, labels } from '../../format.ts';
import { bindInput, useIndeterminate } from '../../signals.ts';
import { filterDialogColumn } from '../../state/dialogs.ts';
import { buildQueryRecord, columnFilters, page, runQuery } from '../../state/query.ts';
import type { FilterValue } from '../../types.ts';
import { ModalDialog } from './ModalDialog.tsx';

export function FilterDialog() {
  const filterSearch = signal('');
  const filterStatus = signal('');
  const filterLoading = signal(false);
  const filterCandidates = signal<FilterValue[]>([]);
  const filterSelected = signal<Set<FilterValue>>(new Set());
  const filterMode = signal<'include' | 'exclude'>('exclude');

  const indeterminateSig = computed(() => {
    const size = filterSelected.value.size;
    return size > 0 && size < filterCandidates.value.length;
  });
  const selectAllRef = useIndeterminate(indeterminateSig);

  effect(() => {
    const activeCol = filterDialogColumn.value;
    if (!activeCol) {
      batch(() => {
        filterSearch.value = '';
        filterCandidates.value = [];
        filterSelected.value = new Set();
        filterStatus.value = '';
        filterLoading.value = false;
      });
      return;
    }
    const controller = new AbortController();
    batch(() => {
      filterSearch.value = '';
      filterCandidates.value = [];
      filterSelected.value = new Set();
      filterStatus.value = '載入欄位值…';
      filterLoading.value = true;
      filterMode.value = columnFilters.peek()[activeCol] && 'include' in columnFilters.peek()[activeCol] ? 'include' : 'exclude';
    });
    const query = { ...buildQueryRecord(), column: activeCol };
    void unwrap(rpc.api.query.values.$get({ query }, { init: { signal: controller.signal } }), '載入失敗')
      .then(data => {
        if (controller.signal.aborted || filterDialogColumn.peek() !== activeCol) return;
        const prev = columnFilters.peek()[activeCol];
        const selected = new Set(data.values.filter(v =>
          prev && 'include' in prev ? prev.include.includes(v) : !(prev && 'exclude' in prev && prev.exclude.includes(v)),
        ));
        batch(() => {
          filterCandidates.value = data.values;
          filterSelected.value = selected;
          filterStatus.value = data.values.length ? '' : '沒有符合的欄位值';
          filterLoading.value = false;
        });
      })
      .catch(error => {
        if (!controller.signal.aborted && filterDialogColumn.peek() === activeCol) {
          batch(() => {
            filterStatus.value = errorMessage(error, '載入失敗');
            filterLoading.value = false;
          });
        }
      });
    return () => controller.abort();
  });

  const col = filterDialogColumn.value;
  const candidates = filterCandidates.value;
  const selected = filterSelected.value;
  const needle = filterSearch.value.toLowerCase();
  const allChecked = candidates.length > 0 && selected.size === candidates.length;

  const formatOption = (value: FilterValue) =>
    value === null ? (col === 'is_admin' ? '未知' : '（無資料）') : value === '' ? '（空字串）' : typeof value === 'boolean' ? (value ? '✓（是）' : '（否）') : String(value);

  const toggleAll = (checked: boolean) => {
    batch(() => {
      filterMode.value = checked ? 'exclude' : 'include';
      filterSelected.value = new Set(checked ? candidates : []);
    });
  };

  const toggleItem = (value: FilterValue, checked: boolean) => {
    const next = new Set(filterSelected.peek());
    if (checked) next.add(value);
    else next.delete(value);
    filterSelected.value = next;
  };

  const close = () => { filterDialogColumn.value = null; };

  const apply = (action: 'apply' | 'clear') => {
    if (!col) return;
    const nextFilters = { ...columnFilters.peek() };
    const mode = filterMode.peek();
    const curSelected = filterSelected.peek();
    const curCandidates = filterCandidates.peek();
    if (action === 'clear' || (mode === 'exclude' && curSelected.size === curCandidates.length)) {
      delete nextFilters[col];
    } else if (mode === 'include') {
      nextFilters[col] = { include: curCandidates.filter(v => curSelected.has(v)) };
    } else {
      nextFilters[col] = { exclude: curCandidates.filter(v => !curSelected.has(v)) };
    }
    batch(() => {
      columnFilters.value = nextFilters;
      page.value = 1;
      filterDialogColumn.value = null;
    });
    void runQuery();
  };

  return (
    <ModalDialog
      id="filter-dialog"
      titleId="filter-dialog-title"
      title={col ? `篩選 ${labels[col] ?? col}` : ''}
      open={Boolean(col)}
      onClose={close}
    >
      <form
        onSubmit={(event: Event) => {
          event.preventDefault();
          if (!filterLoading.peek()) apply('apply');
        }}
      >
        <div class="field">
          <label for="filter-values-search">搜尋欄位值</label>
          <input
            id="filter-values-search"
            type="search"
            autofocus
            {...bindInput(filterSearch)}
          />
        </div>
        <p id="filter-status" role="status">{filterStatus}</p>
        <label class="check">
          <input
            id="filter-all"
            type="checkbox"
            disabled={filterLoading}
            checked={allChecked}
            ref={selectAllRef}
            onChange={(e: Event) => toggleAll((e.currentTarget as HTMLInputElement).checked)}
          />
          <span>全選</span>
        </label>
        <div id="filter-values" class="filter-values">
          {candidates.map((value, idx) => {
            const text = formatOption(value);
            const hidden = needle ? !text.toLowerCase().includes(needle) : false;
            return (
              <label key={idx} class="check" hidden={hidden}>
                <input
                  type="checkbox"
                  checked={selected.has(value)}
                  onChange={(e: Event) => toggleItem(value, (e.currentTarget as HTMLInputElement).checked)}
                />
                <span>{text}</span>
              </label>
            );
          })}
        </div>
        <div class="actions dialog-actions">
          {col && Object.hasOwn(columnFilters.value, col) && (
            <button type="button" class="btn btn-secondary" onClick={() => apply('clear')}>清除篩選</button>
          )}
          <button type="button" class="btn btn-secondary" onClick={close}>取消</button>
          <button type="submit" class="btn btn-primary" disabled={filterLoading}>套用</button>
        </div>
      </form>
    </ModalDialog>
  );
}
