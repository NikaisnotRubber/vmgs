import { batch, computed, effect, signal } from 'hono/jsx/signal';
import { rpc, unwrap } from '../../api.ts';
import { errorMessage } from '../../format.ts';
import { bindInput, bindSelect } from '../../signals.ts';
import { selectedDatasetId, snapshotMessage } from '../../state/dataset.ts';
import { statusDialogAccount } from '../../state/dialogs.ts';
import { runQuery } from '../../state/query.ts';
import type { AccountStatus } from '../../types.ts';
import { ModalDialog } from './ModalDialog.tsx';

export function StatusDialog() {
  const statusDraftValue = signal<AccountStatus>('Active');
  const statusDraftStartDate = signal('');
  const statusDraftEndDate = signal('');
  const statusMessage = signal('');
  const statusSaving = signal(false);

  effect(() => {
    const target = statusDialogAccount.value;
    if (!target) return;
    batch(() => {
      statusDraftValue.value = target.status ?? 'Active';
      statusDraftStartDate.value = target.loa_start_date ?? '';
      statusDraftEndDate.value = target.loa_end_date ?? '';
      statusMessage.value = '';
      statusSaving.value = false;
    });
  });

  const account = statusDialogAccount.value;
  const val = statusDraftValue.value;
  const expected = account?.status ?? 'Active';
  const initStart = account?.loa_start_date ?? '';
  const initEnd = account?.loa_end_date ?? '';
  const saveDisabled = computed(() => {
    if (statusSaving.value) return true;
    const cur = statusDraftValue.value;
    return expected === cur &&
      (cur === 'Active' || (statusDraftStartDate.value === initStart && statusDraftEndDate.value === initEnd));
  });

  const close = () => {
    if (!statusSaving.peek()) statusDialogAccount.value = null;
  };

  const onSubmit = async (event: Event) => {
    event.preventDefault();
    if (!account) return;
    const nextStatus = statusDraftValue.peek();
    const startDate = statusDraftStartDate.peek();
    const endDate = statusDraftEndDate.peek();
    if (nextStatus !== 'Active' && startDate && endDate && startDate > endDate) {
      statusMessage.value = 'LOA Start Date 不可晚於 LOA End Date';
      return;
    }
    batch(() => {
      statusSaving.value = true;
      statusMessage.value = '儲存中…';
    });
    try {
      const result = await unwrap(
        rpc.api.snapshot['user-status'].$post({
          json: {
            dataset: selectedDatasetId.peek(),
            account: account.user_key,
            expected_status: expected,
            status: nextStatus,
            loa_start_date: nextStatus === 'Active' ? '' : startDate,
            loa_end_date: nextStatus === 'Active' ? '' : endDate,
          },
        }),
        '儲存失敗',
      );
      if (result.ad_sync?.message) {
        snapshotMessage.value = `${account.member_name ?? account.user_key}：${result.ad_sync.message}`;
      }
      batch(() => {
        statusSaving.value = false;
        statusDialogAccount.value = null;
      });
      await runQuery();
    } catch (error) {
      statusMessage.value = errorMessage(error, '儲存失敗');
    } finally {
      statusSaving.value = false;
    }
  };

  return (
    <ModalDialog
      id="status-dialog"
      titleId="status-dialog-title"
      title={account ? `變更 ${account.member_name ?? account.user_key} 狀態` : ''}
      open={Boolean(account)}
      closedby="closerequest"
      onClose={close}
      isBusy={() => statusSaving.peek()}
    >
      <form id="user-status-form" onSubmit={onSubmit}>
        <div class="field">
          <label for="user-status-value">Status</label>
          <select id="user-status-value" disabled={statusSaving} {...bindSelect(statusDraftValue)}>
            <option value="Active">Active</option>
            <option value="Inactive">Inactive</option>
            <option value="Pending">Pending</option>
          </select>
        </div>
        {val !== 'Active' ? (
          <>
            <div class="field" id="user-loa-start-field">
              <label for="user-loa-start-date">LOA Start Date（選填，台北日期）</label>
              <input
                type="date"
                id="user-loa-start-date"
                aria-describedby="user-loa-start-hint"
                max={statusDraftEndDate}
                disabled={statusSaving}
                {...bindInput(statusDraftStartDate)}
              />
              <small id="user-loa-start-hint" class="hint">未設定或日期 ≤ 今天時將立即移除 AD 群組；未來日期於每日 00:00 與服務重啟時觸發。</small>
            </div>
            <div class="field" id="user-loa-end-field">
              <label for="user-loa-end-date">LOA End Date（{expected === 'Active' && val === 'Pending' ? '必填' : '選填'}，台北日期）</label>
              <input
                type="date"
                id="user-loa-end-date"
                aria-describedby="user-loa-end-hint"
                min={statusDraftStartDate}
                disabled={statusSaving}
                required={expected === 'Active' && val === 'Pending'}
                {...bindInput(statusDraftEndDate)}
              />
              <small id="user-loa-end-hint" class="hint">到期當日 00:00 或服務重啟時自動加回 AD 群組並切回 Active。</small>
            </div>
          </>
        ) : (
          expected !== 'Active' && (
            <p class="hint">切回 Active 後將立即觸發 AD 群組恢復，並清空 LOA Start Date、LOA End Date 與已移除群組紀錄。</p>
          )
        )}
        <p id="user-status-message" role="status">{statusMessage}</p>
        <div class="actions dialog-actions">
          <button type="button" id="user-status-cancel" class="btn btn-secondary" disabled={statusSaving} onClick={close}>取消</button>
          <button type="submit" id="user-status-save" class="btn btn-primary" disabled={saveDisabled}>儲存</button>
        </div>
      </form>
    </ModalDialog>
  );
}
