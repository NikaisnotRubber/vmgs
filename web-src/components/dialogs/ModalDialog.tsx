import { computed } from 'hono/jsx/signal';
import type { PropsWithChildren } from 'hono/jsx';
import { useDialogController } from '../../signals.ts';

export function ModalDialog({
  id,
  titleId,
  title,
  open,
  onClose,
  closedby = 'any',
  isBusy,
  children,
}: PropsWithChildren<{
  id: string;
  titleId: string;
  title: string;
  open: boolean;
  onClose: () => void;
  closedby?: 'any' | 'closerequest';
  isBusy?: () => boolean;
}>) {
  const openSig = computed(() => open);
  const dialogRef = useDialogController(openSig, onClose, closedby, isBusy);

  return (
    <dialog
      id={id}
      closedby={closedby}
      aria-labelledby={titleId}
      ref={dialogRef}
    >
      <h2 id={titleId}>{title}</h2>
      {children}
    </dialog>
  );
}

export function CloseDialogFooter() {
  return (
    <form method="dialog" class="actions dialog-actions">
      <button type="submit" class="btn btn-secondary" autofocus>關閉</button>
    </form>
  );
}
