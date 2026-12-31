import { batch, computed, signal } from 'hono/jsx/signal';
import {
  createRequestScope,
  configureApiClient,
  EXPIRED_SESSION,
  rpc,
  sessionScope,
  unwrap,
} from '../api.ts';
import { errorMessage } from '../format.ts';
import type { CollectionProgress, PanelId, SessionStatus, SyncRunRow } from '../types.ts';
import { closeAllDialogs } from './dialogs.ts';

export const sessionView = signal<'checking' | 'error' | 'login' | 'explorer'>('checking');
export const sessionStatus = signal<SessionStatus | null>(null);
export const isSystemAdmin = computed(() => sessionStatus.value?.role === 'system_admin');
export const loginStatusText = signal('');
export const logoutStatusText = signal('');
export const activePanel = signal<PanelId>('query');

export const localOperations = signal(false);
export const canEditStatus = signal(false);
export const profileEnabled = signal(false);
export const sqlEnabled = signal(false);
export const manualEnabled = signal(false);
export const scheduleEnabled = signal(false);
export const scheduleReady = signal(false);
export const statusRuns = signal<SyncRunRow[]>([]);
export const scheduleStatusText = signal('');
export const collectionProgress = signal<{ progress: CollectionProgress | null; now: number; error: string } | null>(null);

const resetListeners: (() => void)[] = [];
const localChangeListeners: ((isLocal: boolean) => void)[] = [];
const explorerReadyListeners: (() => Promise<void>)[] = [];

export function onSessionReset(listener: () => void) {
  resetListeners.push(listener);
}

export function onLocalOperationsChanged(listener: (isLocal: boolean) => void) {
  localChangeListeners.push(listener);
}

export function onExplorerReady(listener: () => Promise<void>) {
  explorerReadyListeners.push(listener);
}

const statusRequest = createRequestScope();

configureApiClient({
  isLocalOperations: () => localOperations.peek(),
  onUnauthorized: () => showLogin(EXPIRED_SESSION),
});

export function showLogin(message = '') {
  sessionScope.abort();
  statusRequest.abort();
  batch(() => {
    sessionStatus.value = null;
    sessionView.value = 'login';
    loginStatusText.value = message;
    logoutStatusText.value = '';
    localOperations.value = false;
    canEditStatus.value = false;
    profileEnabled.value = false;
    sqlEnabled.value = false;
    manualEnabled.value = false;
    scheduleEnabled.value = false;
    scheduleReady.value = false;
    statusRuns.value = [];
    scheduleStatusText.value = '';
    collectionProgress.value = null;
    closeAllDialogs();
    for (const reset of resetListeners) reset();
  });
}

function waitWhileHidden(abortSignal: AbortSignal): Promise<void> {
  if (!document.hidden) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      document.removeEventListener('visibilitychange', onVisible);
      abortSignal.removeEventListener('abort', done);
      resolve();
    };
    const onVisible = () => { if (!document.hidden) done(); };
    document.addEventListener('visibilitychange', onVisible);
    abortSignal.addEventListener('abort', done, { once: true });
  });
}

async function pollCollection(abortSignal: AbortSignal) {
  let lastRun: CollectionProgress | null = null;
  while (!abortSignal.aborted) {
    await waitWhileHidden(abortSignal);
    if (abortSignal.aborted) return;
    let running = false;
    try {
      const data = await unwrap(
        rpc.api.status.$get({ query: { progress: '1' } }, { init: { signal: AbortSignal.timeout(8000) } }),
      );
      if (!('progress' in data)) throw new Error('缺少採集進度');
      const { progress, now } = data;
      if (abortSignal.aborted) return;
      collectionProgress.value = progress ? { progress, now, error: '' } : null;
      running = progress?.status === 'RUNNING';
      const finished = Boolean(progress && !running);
      if (lastRun?.status === 'RUNNING' && (finished || lastRun.startedAt !== progress?.startedAt)) {
        void refreshStatus();
      }
      lastRun = progress;
    } catch {
      if (abortSignal.aborted) return;
      collectionProgress.value = { progress: null, now: Date.now(), error: '暫時無法取得採集進度，正在重新連線' };
    }
    const intervalMs = running ? 3000 : 15_000;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { abortSignal.removeEventListener('abort', done); resolve(); }, intervalMs);
      const done = () => { clearTimeout(timer); resolve(); };
      abortSignal.addEventListener('abort', done, { once: true });
    });
  }
}

export function showExplorer(session: SessionStatus) {
  const signalScope = sessionScope.start();
  batch(() => {
    sessionStatus.value = session;
    sessionView.value = 'explorer';
    activePanel.value = 'query';
    collectionProgress.value = null;
    logoutStatusText.value = '';
  });
  void refreshStatus().then(() => {
    if (signalScope.aborted) return;
    return Promise.all(explorerReadyListeners.map(listener => listener()));
  });
  if (session.required) void pollCollection(signalScope);
}

export async function loadSession() {
  sessionView.value = 'checking';
  try {
    const session = await unwrap(rpc.api.session.$get());
    if (session.required && !session.username) showLogin();
    else showExplorer(session);
  } catch {
    sessionView.value = 'error';
  }
}

export async function refreshStatus() {
  const signal = statusRequest.start();
  const options = { init: { signal } };
  try {
    const [data, session] = await Promise.all([
      unwrap(rpc.api.status.$get(undefined, options)),
      unwrap(rpc.api.session.$get(undefined, options)),
    ]);
    if (signal.aborted) return;
    if (session.required && !session.username) {
      showLogin(EXPIRED_SESSION);
      return;
    }
    if (!('runs' in data)) throw new Error('缺少採集紀錄');
    batch(() => {
      sessionStatus.value = session;
      profileEnabled.value = data.profileEnabled;
      const nextLocal = Boolean(data.localOperations);
      if (localOperations.value !== nextLocal) {
        localOperations.value = nextLocal;
        for (const listener of localChangeListeners) listener(nextLocal);
      }
      canEditStatus.value = data.canEditStatus;
      scheduleEnabled.value = data.scheduleEnabled;
      scheduleReady.value = data.scheduleReady;
      manualEnabled.value = data.manualEnabled;
      sqlEnabled.value = data.sqlEnabled;
      statusRuns.value = data.runs;
      const cronSummary = data.scheduleCrons.length
        ? `排程 ${data.scheduleCrons.join('、')}（${data.scheduleTimezone}）`
        : '未設定排程 Cron';
      const schedule = data.scheduleReady ? cronSummary
        : data.scheduleEnabled ? `排程等待操作員授權登入（${cronSummary}）` : '自動採集已停用';
      const owner = session.ownsSchedule ? '本次登入已授權排程'
        : session.scheduleOwner ? `排程帳號 ${session.scheduleOwner}` : '';
      scheduleStatusText.value = session.role === 'users'
        ? '僅可查看採集狀態，操作採集與排程需要管理員權限。'
        : [schedule, owner].filter(Boolean).join(' · ');
      if (session.role !== 'system_admin' && (activePanel.value === 'access' || activePanel.value === 'limits')) activePanel.value = 'query';
      if (!data.sqlEnabled && activePanel.value === 'sql') activePanel.value = 'query';
      if (!localOperations.value && activePanel.value === 'sdp') activePanel.value = 'query';
    });
  } catch (error) {
    if (!signal.aborted) {
      scheduleStatusText.value = errorMessage(error, '無法取得狀態');
    }
  }
}
