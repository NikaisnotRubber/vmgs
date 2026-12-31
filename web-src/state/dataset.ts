import { batch, computed, signal } from 'hono/jsx/signal';
import { createRequestScope, rpc, unwrap } from '../api.ts';
import { errorMessage, formatDiagnostics } from '../format.ts';
import { readStorage, writeStorage } from '../storage.ts';
import type { DatasetRow, SourceKind, SummaryData } from '../types.ts';
import { closeAllDialogs } from './dialogs.ts';
import { onExplorerReady, onLocalOperationsChanged, onSessionReset } from './session.ts';

export const datasets = signal<DatasetRow[]>([]);
export const selectedDatasetId = signal('');
export const source = signal<SourceKind>('snapshot');
export const snapshotMessage = signal('');
export const summaryData = signal<SummaryData | null>(null);
export const datasetResetSeq = signal(0);

export const sdpPairsCount = computed<number | null>(() => {
  const data = summaryData.value;
  if (!data || typeof data.sdp_pairs !== 'number') return null;
  return data.sdp_pairs;
});

const datasetChangeListeners: ((selected: DatasetRow | undefined) => void)[] = [];
const datasetLoadedListeners: (() => Promise<void>)[] = [];
const datasetErrorListeners: ((message: string) => void)[] = [];

export function onDatasetChanged(listener: (selected: DatasetRow | undefined) => void) {
  datasetChangeListeners.push(listener);
}

export function onDatasetLoaded(listener: () => Promise<void>) {
  datasetLoadedListeners.push(listener);
}

export function onDatasetLoadError(listener: (message: string) => void) {
  datasetErrorListeners.push(listener);
}

const datasetRequest = createRequestScope();
const summaryRequest = createRequestScope();

onSessionReset(() => {
  datasetRequest.abort();
  summaryRequest.abort();
  datasets.value = [];
  selectedDatasetId.value = '';
  source.value = 'snapshot';
  snapshotMessage.value = '';
  summaryData.value = null;
  datasetResetSeq.value += 1;
});

onLocalOperationsChanged(isLocal => {
  source.value = isLocal ? 'all' : 'snapshot';
});

onExplorerReady(() => loadDatasets());

export async function refreshSummary() {
  const signal = summaryRequest.start();
  const id = selectedDatasetId.value;
  const currentSource = source.value;
  const isCurrent = () => !signal.aborted && currentSource === source.peek() && id === selectedDatasetId.peek();
  summaryData.value = null;
  if (!id) return;
  try {
    const data = await unwrap(rpc.api.summary.$get({ query: { dataset: id, source: currentSource } }, { init: { signal } }));
    if (isCurrent()) summaryData.value = data;
  } catch (error) {
    if (isCurrent()) snapshotMessage.value = errorMessage(error, '無法載入摘要');
  }
}

export function changeDataset(id: string) {
  datasetRequest.abort();
  return applyDataset(id);
}

async function applyDataset(id: string) {
  const selected = datasets.value.find(item => String(item.id) === id);
  if (id) writeStorage('vmgs.dataset', id);
  const notes: string[] = [];
  if (selected && selected.diagnostics?.scannedScope !== 'ONLINE') notes.push('這份快照尚未篩選在線狀態。');
  if (selected?.status === 'PARTIAL') notes.push('這份快照僅完成部分 VM 或成員查詢。' + formatDiagnostics(selected.diagnostics));
  batch(() => {
    selectedDatasetId.value = id;
    closeAllDialogs();
    snapshotMessage.value = notes.join(' ');
    for (const listener of datasetChangeListeners) listener(selected);
    datasetResetSeq.value += 1;
  });
  await Promise.all([
    refreshSummary(),
    ...datasetLoadedListeners.map(listener => listener()),
  ]);
}

export async function loadDatasets(preferredId = selectedDatasetId.value) {
  const signal = datasetRequest.start();
  try {
    const { datasets: list } = await unwrap(rpc.api.datasets.$get(undefined, { init: { signal } }));
    if (signal.aborted) return;
    let nextId = preferredId || readStorage('vmgs.dataset') || '';
    if (!list.some(row => String(row.id) === nextId)) nextId = list[0] ? String(list[0].id) : '';
    datasets.value = list;
    await applyDataset(nextId);
  } catch (error) {
    if (!signal.aborted) {
      const msg = errorMessage(error, '無法載入快照清單');
      for (const listener of datasetErrorListeners) listener(msg);
    }
  }
}
