import { render } from 'hono/jsx/dom';
import { App } from './App.tsx';
import { loadSession } from './store.ts';

function setupDialogFallbacks() {
  // 舊版瀏覽器不支援 Invoker Commands 時，接管宣告式 commandfor + command="close"。
  if (!('commandForElement' in HTMLButtonElement.prototype)) {
    document.addEventListener('click', event => {
      const target = event.target instanceof Element
        ? event.target.closest('button[commandfor][command="close"]')
        : null;
      if (!(target instanceof HTMLButtonElement) || target.disabled) return;
      const dialogId = target.getAttribute('commandfor');
      const dialog = dialogId ? document.getElementById(dialogId) : null;
      if (dialog instanceof HTMLDialogElement && dialog.open) dialog.close();
    });
  }
  // 不支援 closedby="any" 時，補上點擊 backdrop 關閉的漸進增強。
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    document.addEventListener('click', event => {
      if (!(event.target instanceof HTMLDialogElement) || event.target.getAttribute('closedby') !== 'any') return;
      const rect = event.target.getBoundingClientRect();
      const inside = rect.top <= event.clientY && event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX && event.clientX <= rect.left + rect.width;
      if (!inside) event.target.close('cancel');
    });
  }
}

setupDialogFallbacks();
const root = document.getElementById('root');
if (root) render(<App />, root);
void loadSession();
