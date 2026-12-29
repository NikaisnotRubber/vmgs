/**
 * Hono v5 `/jsx/signal` 與 DOM 宣告式綁定原語：
 * 善用 Hono v5 屬性直接接受 `SignalLike` 與元件作用域 `signal`/`effect` 的特性，
 * 減少重複的事件轉型樣板與手動 `document.getElementById`／ref 重綁問題。
 */
import { effect, signal } from 'hono/jsx/signal';
import type { ReadonlySignal, Signal } from 'hono/jsx/signal';

/** 建立元件生命週期內固定參考的 ref 回呼與元素 signal，避免每次重繪觸發 ref cleanup 與重綁。 */
export function useStableRef<T extends Element>(): readonly [
  ReadonlySignal<T | null>,
  (el: T | null) => void,
] {
  const elSig = signal<T | null>(null);
  const setRef = signal((el: T | null) => {
    elSig.value = el;
  }).peek();
  return [elSig, setRef] as const;
}

/** 綁定 `<input>` 或 `<textarea>` 至字串 signal（直接以 Hono v5 signal 屬性驅動，不重繪整顆元件樹）。 */
export function bindInput(sig: Signal<string>) {
  return {
    value: sig,
    onInput: (event: Event) => {
      sig.value = (event.currentTarget as HTMLInputElement | HTMLTextAreaElement).value;
    },
  };
}

/** 綁定 `<select>` 至字串聯集 signal。 */
export function bindSelect<T extends string>(sig: Signal<T>) {
  return {
    value: sig,
    onChange: (event: Event) => {
      sig.value = (event.currentTarget as HTMLSelectElement).value as T;
    },
  };
}

/** 綁定 `<input type="checkbox">` 至布林 signal。 */
export function bindCheck(sig: Signal<boolean>) {
  return {
    checked: sig,
    onChange: (event: Event) => {
      sig.value = (event.currentTarget as HTMLInputElement).checked;
    },
  };
}

/** 以穩定 ref + `effect` 同步 checkbox 的 `indeterminate` DOM 屬性，避免重繪時反覆重建 ref。 */
export function useIndeterminate(indeterminate: ReadonlySignal<boolean>): (el: HTMLInputElement | null) => void {
  const [inputEl, setRef] = useStableRef<HTMLInputElement>();
  effect(() => {
    const el = inputEl.value;
    if (el) el.indeterminate = indeterminate.value;
  });
  return setRef;
}

/**
 * 宣告式 `<dialog>` 控制器：
 * - 透過穩定 ref 與 `effect` 同步 `showModal()` / `close()` 與 `close` 事件
 * - 內建舊版瀏覽器不支援 `closedby="any"` 時的 backdrop 點擊關閉回退，無需全域 `document` 監聽器
 */
export function useDialogController(
  open: ReadonlySignal<boolean>,
  onClose: () => void,
  closedby: 'any' | 'closerequest',
): (el: HTMLDialogElement | null) => void {
  const [dialogEl, setRef] = useStableRef<HTMLDialogElement>();
  const latest = signal({ onClose, closedby }).peek();
  latest.onClose = onClose;
  latest.closedby = closedby;

  effect(() => {
    const dialog = dialogEl.value;
    if (!dialog) return;
    if (open.value && !dialog.open) dialog.showModal();
    else if (!open.value && dialog.open) dialog.close();
  });

  effect(() => {
    const dialog = dialogEl.value;
    if (!dialog) return;
    const handleClose = () => latest.onClose();
    dialog.addEventListener('close', handleClose);

    const needsBackdropFallback = !('closedBy' in HTMLDialogElement.prototype);
    const handleBackdropClick = (event: MouseEvent) => {
      if (latest.closedby !== 'any' || event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside = rect.top <= event.clientY && event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX && event.clientX <= rect.left + rect.width;
      if (!inside) dialog.close('cancel');
    };
    if (needsBackdropFallback) dialog.addEventListener('click', handleBackdropClick);

    return () => {
      dialog.removeEventListener('close', handleClose);
      if (needsBackdropFallback) dialog.removeEventListener('click', handleBackdropClick);
    };
  });

  return setRef;
}
