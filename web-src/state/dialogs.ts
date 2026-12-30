import { signal } from 'hono/jsx/signal';
import type { AccountGroupRow, GrantRelation, SdpRequestRow } from '../types.ts';

export const roleDialogState = signal<{ vm: string; relations: GrantRelation[] } | null>(null);
export const filterDialogColumn = signal<string | null>(null);
export const memberNamesDialogState = signal<{ vmId: string; rdpId: string; key: number } | null>(null);
export const statusDialogAccount = signal<AccountGroupRow | null>(null);
export const sdpEditRow = signal<SdpRequestRow | null>(null);

export function closeAllDialogs() {
  roleDialogState.value = null;
  filterDialogColumn.value = null;
  memberNamesDialogState.value = null;
  statusDialogAccount.value = null;
  sdpEditRow.value = null;
}
