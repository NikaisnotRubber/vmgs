import type { Signal } from 'hono/jsx/signal';
import { mergeSearchTerms, SEARCH_TERM_DELIMITER, splitSearchTerms } from '../../../src/search-shared.ts';
import type { SearchFieldState } from '../../state/query.ts';
import type { MatchMode } from '../../types.ts';

export function splitInputToTags(cur: SearchFieldState, rawText: string, all = false): SearchFieldState {
  const parts = rawText.split(SEARCH_TERM_DELIMITER);
  const tail = all ? '' : (parts.pop() ?? '');
  return { ...cur, text: tail, tags: mergeSearchTerms(cur.tags, splitSearchTerms(parts.join(','))) };
}

export function commitField(fieldSignal: Signal<SearchFieldState>, all = false) {
  const cur = fieldSignal.peek();
  if (!cur.text.trim() && !SEARCH_TERM_DELIMITER.test(cur.text)) return;
  fieldSignal.value = splitInputToTags(cur, cur.text, all);
}

export function SearchField({
  id,
  label,
  placeholder,
  fieldSignal,
}: {
  id: string;
  label: string;
  placeholder: string;
  fieldSignal: Signal<SearchFieldState>;
}) {
  const cur = fieldSignal.value;

  const onModeChange = (event: Event) => {
    const nextMode = (event.currentTarget as HTMLSelectElement).value as MatchMode;
    fieldSignal.value = { ...fieldSignal.peek(), mode: nextMode };
  };

  const onInput = (event: Event) => {
    const input = event.currentTarget as HTMLInputElement;
    const prev = fieldSignal.peek();
    const isComposing = (event as InputEvent).isComposing;
    fieldSignal.value = !isComposing && SEARCH_TERM_DELIMITER.test(input.value)
      ? splitInputToTags(prev, input.value)
      : { ...prev, text: input.value };
  };

  const onPaste = (event: ClipboardEvent) => {
    const prev = fieldSignal.peek();
    const text = event.clipboardData?.getData('text');
    if (!text || !SEARCH_TERM_DELIMITER.test(text)) return;
    event.preventDefault();
    const input = event.currentTarget as HTMLInputElement;
    const start = input.selectionStart ?? prev.text.length;
    const end = input.selectionEnd ?? prev.text.length;
    const combined = prev.text.slice(0, start) + text + prev.text.slice(end);
    fieldSignal.value = { ...prev, text: '', tags: mergeSearchTerms(prev.tags, splitSearchTerms(combined)) };
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      if (event.isComposing) {
        event.preventDefault();
        return;
      }
      const prev = fieldSignal.peek();
      if (prev.text.trim()) {
        event.preventDefault();
        fieldSignal.value = splitInputToTags(prev, prev.text, true);
      }
      return;
    }
    if (event.key === 'Backspace') {
      const prev = fieldSignal.peek();
      if (!prev.text && prev.tags.length) {
        fieldSignal.value = { ...prev, tags: prev.tags.slice(0, -1) };
      }
    }
  };

  const removeTag = (target: string) => {
    const prev = fieldSignal.peek();
    fieldSignal.value = { ...prev, tags: prev.tags.filter(item => item !== target) };
  };

  return (
    <div class="field search-field">
      <label for={id}>{label}</label>
      <div class="input-combo">
        <select
          class={`mode-select${cur.mode === 'exact' ? ' mode-select-active' : ''}`}
          aria-label={`${label}比對模式`}
          value={cur.mode}
          onChange={onModeChange}
        >
          <option value="like">模糊</option>
          <option value="exact">精確</option>
        </select>
        {cur.tags.map(tag => (
          <span key={tag} class="chip mono">
            <span>{tag}</span>
            <button type="button" class="chip-remove" aria-label={`移除 ${tag}`} onClick={() => removeTag(tag)}>
              ×
            </button>
          </span>
        ))}
        <input
          id={id}
          type="text"
          class="combo-input mono"
          maxLength={8000}
          spellCheck={false}
          placeholder={cur.tags.length ? '按 Enter 或逗號繼續新增…' : placeholder}
          value={cur.text}
          onInput={onInput}
          onCompositionEnd={() => commitField(fieldSignal)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
      </div>
    </div>
  );
}
