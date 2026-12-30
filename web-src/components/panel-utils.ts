import { batch, effect, signal } from 'hono/jsx/signal';
import { errorMessage } from '../format.ts';
import { datasetResetSeq, selectedDatasetId } from '../state/dataset.ts';

/** 建立與目前快照綁定的面板查詢狀態與執行器，切換快照、重查或卸載時自動取消過期請求。 */
export function useDatasetQuery<T>(onReset?: () => void) {
  const busy = signal(false);
  const status = signal('');
  const data = signal<T | null>(null);
  const scope = signal<{ seq: number; controller: AbortController | null }>({
    seq: 0,
    controller: null,
  }).peek();

  const abortInFlight = () => {
    scope.controller?.abort();
    scope.controller = null;
  };

  effect(() => {
    void datasetResetSeq.value;
    scope.seq += 1;
    abortInFlight();
    batch(() => {
      busy.value = false;
      status.value = '';
      data.value = null;
      onReset?.();
    });
    return abortInFlight;
  });

  const run = async (
    fallbackError: string,
    work: (dataset: string, abortSignal: AbortSignal, isCurrent: () => boolean) => Promise<void>,
    onStart?: () => void,
  ) => {
    abortInFlight();
    const controller = new AbortController();
    scope.controller = controller;
    const runSeq = ++scope.seq;
    const resetSeq = datasetResetSeq.peek();
    const dataset = selectedDatasetId.peek();
    const isCurrent = () =>
      !controller.signal.aborted &&
      runSeq === scope.seq &&
      resetSeq === datasetResetSeq.peek();
    batch(() => {
      busy.value = true;
      status.value = '正在查詢';
      data.value = null;
      onStart?.();
    });
    try {
      await work(dataset, controller.signal, isCurrent);
    } catch (error) {
      if (isCurrent()) status.value = errorMessage(error, fallbackError);
    } finally {
      if (scope.controller === controller) scope.controller = null;
      if (isCurrent()) busy.value = false;
    }
  };

  return { busy, status, data, run };
}
