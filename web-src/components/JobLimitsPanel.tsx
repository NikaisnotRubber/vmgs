import { batch, computed, effect, signal } from 'hono/jsx/signal';
import { bindInput, useStableRef } from '../signals.ts';
import { rpc, unwrap } from '../api.ts';
import { errorMessage } from '../format.ts';
import { activePanel } from '../state/session.ts';
import type { JobLimitsResponse } from '../types.ts';

export function JobLimitsPanel({ onSaved }: { onSaved: () => void }) {
  const settings = signal<JobLimitsResponse | null>(null);
  const job = signal('');
  const limit = signal('');
  const [limitInput, setLimitInput] = useStableRef<HTMLInputElement>();
  const saving = signal(false);
  const message = signal('');
  const revision = signal(0);

  const selectedJob = computed(() => job.value.trim().toUpperCase());
  const currentOverride = computed(() => {
    const code = selectedJob.value;
    return settings.value?.rows.find(item => item.job === code)?.user_limit ?? null;
  });
  const resetHidden = computed(() => currentOverride.value == null);
  const saveLabel = computed(() => (saving.value ? '儲存中…' : '儲存上限'));
  const jobHint = computed(() => {
    const data = settings.value;
    if (!data) return '';
    const code = selectedJob.value;
    const cur = currentOverride.value;
    return code
      ? `${code} 目前上限 ${cur ?? data.default_limit} 人${cur == null ? '（預設）' : ''}`
      : '清單包含最新已發布快照的職系與已設定的職系。也可輸入新代碼。';
  });

  effect(() => {
    if (activePanel.value !== 'limits') return;
    void revision.value;
    const controller = new AbortController();
    void unwrap(rpc.api['job-limits'].$get(undefined, { init: { signal: controller.signal } })).then(result => {
      if (!controller.signal.aborted) settings.value = result;
    }).catch(error => {
      if (!controller.signal.aborted) {
        batch(() => {
          settings.value = null;
          message.value = errorMessage(error, '載入職系上限失敗');
        });
      }
    });
    return () => controller.abort();
  });

  async function save(value: number | null) {
    const data = settings.peek();
    const code = selectedJob.peek();
    if (saving.peek() || !data || !code) return;
    if (value !== null && (!Number.isSafeInteger(value) || value < 1 || value > 2147483647)) {
      message.value = '人數上限須為 1 至 2147483647 的整數';
      return;
    }
    batch(() => {
      saving.value = true;
      message.value = '';
    });
    try {
      const saved = await unwrap(rpc.api['job-limits'].$post({
        json: { job: code, user_limit: value },
      }), '更新職系上限失敗');
      batch(() => {
        message.value = saved.job + (value === null ? ' 已恢復預設上限' : ' 已更新上限') +
          '，每台 VM ' + (value ?? data.default_limit) + ' 人。';
        job.value = '';
        limit.value = '';
        revision.value++;
        onSaved();
      });
    } catch (error) {
      message.value = errorMessage(error, '更新職系上限失敗');
    } finally {
      saving.value = false;
    }
  }

  const data = settings.value;

  return (
    <section class="card vm-limits" aria-labelledby="limits-title">
      <div class="section-title">
        <h2 id="limits-title">職系人數上限</h2>
        <button type="button" class="btn btn-secondary" disabled={saving}
          onClick={() => { message.value = ''; revision.value++; }}>重新整理</button>
      </div>
      {data && <>
        <p id="limits-help">每台 VM 預設 {data.default_limit} 人。變更會套用到所有快照的同職系 VM，只提示超載，不會變更存取權。</p>
        <form class="actions form-end" method="post" aria-labelledby="limits-title"
          onSubmit={(event: Event) => { event.preventDefault(); void save(Number(limit.peek())); }}>
          <div class="field">
            <label for="limit-job">職系代碼（必填）</label>
            <input id="limit-job" name="job" required list="limit-jobs" maxLength={64} autoComplete="off"
              autoCorrect="off" spellCheck={false} placeholder="例如 ME" disabled={saving} {...bindInput(job)} />
            <datalist id="limit-jobs">
              {data.rows.map(item => <option key={item.job} value={item.job} />)}
            </datalist>
          </div>
          <div class="field">
            <label for="limit-number">每台上限人數（必填）</label>
            <input ref={setLimitInput} id="limit-number" name="user_limit" type="number" inputMode="numeric" min={1} max={2147483647}
              step={1} required aria-describedby="limits-help" disabled={saving} {...bindInput(limit)} />
          </div>
          <button type="submit" class="btn btn-primary" disabled={saving}>{saveLabel}</button>
          <button type="button" class="btn btn-secondary" hidden={resetHidden} disabled={saving}
            onClick={() => void save(null)}>恢復預設 {data.default_limit} 人</button>
        </form>
        <p class="muted-text" aria-live="polite">{jobHint}</p>
      </>}
      <p role="status">{message}</p>
      {data && <div class="table-region" role="region" aria-label="職系人數上限清單" tabIndex={0}>
        <table class="flat-table">
          <caption class="sr-only">職系人數上限清單</caption>
          <thead><tr><th scope="col">職系</th><th scope="col">每台上限</th><th scope="col">來源</th><th scope="col">操作</th></tr></thead>
          <tbody>
            {!data.rows.length && <tr><td colSpan={4}>尚無職系，所有 VM 使用預設上限。</td></tr>}
            {data.rows.map(item => (
              <tr key={item.job}>
                <th scope="row" class="mono">{item.job}</th>
                <td>{item.user_limit ?? data.default_limit} 人</td>
                <td>{item.user_limit === null ? '預設' : '自訂'}</td>
                <td><button class="btn btn-secondary btn-sm" type="button" disabled={saving}
                  aria-label={'編輯 ' + item.job + ' 上限'} onClick={() => {
                    batch(() => {
                      job.value = item.job;
                      limit.value = String(item.user_limit ?? data.default_limit);
                      message.value = '';
                    });
                    // 等 signal 將新值寫入輸入框後再全選，避免打字時接在舊值後方。
                    requestAnimationFrame(() => limitInput.peek()?.select());
                  }}>編輯</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>}
    </section>
  );
}
