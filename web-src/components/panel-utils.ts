import { batch } from 'hono/jsx/signal';
import type { Signal } from 'hono/jsx/signal';
import { errorMessage } from '../format.ts';
import { datasetResetSeq, selectedDatasetId } from '../state/dataset.ts';

/** 執行與目前快照綁定的面板查詢，快照切換時自動忽略過期回應。 */
export async function runDatasetQuery<T>(
  state: { busy: Signal<boolean>; status: Signal<string>; data: Signal<T | null> },
  fallbackError: string,
  work: (dataset: string, isCurrent: () => boolean) => Promise<void>,
  onStart?: () => void,
) {
  const seq = datasetResetSeq.peek();
  const dataset = selectedDatasetId.peek();
  const isCurrent = () => seq === datasetResetSeq.peek();
  batch(() => {
    state.busy.value = true;
    state.status.value = '正在查詢';
    state.data.value = null;
    onStart?.();
  });
  try {
    await work(dataset, isCurrent);
  } catch (error) {
    if (isCurrent()) state.status.value = errorMessage(error, fallbackError);
  } finally {
    state.busy.value = false;
  }
}
