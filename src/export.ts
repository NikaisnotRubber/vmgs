import { PassThrough, Readable } from 'node:stream';
import type { Context } from 'hono';
import { stream } from 'hono/streaming';
import ExcelJS from 'exceljs';
import { lookupDirectory } from './profile.ts';
import type { Profile } from './profile.ts';
import { EXPORT_HEADERS, parsePolicyRole } from './search.ts';
import type { Grant, openGrantExport } from './search.ts';
import type { ZenteraUserDirectoryEntry } from './zentera.ts';

export type GrantExporter = Awaited<ReturnType<typeof openGrantExport>>;

export interface ExportEnrichmentOptions {
  readonly profile?: { readonly domain: string; readonly url: URL };
  readonly zenteraUsers?: () => Promise<ReadonlyMap<string, ZenteraUserDirectoryEntry>>;
}

function csvCell(value: unknown): string {
  const text = value instanceof Date ? value.toISOString() : String(value ?? '');
  const safe = /^\s*[=+@-]|^[\t\r\n]/.test(text) ? "'" + text : text;
  return '"' + safe.replaceAll('"', '""') + '"';
}

function formatChineseName(firstName: string | undefined, lastName: string | undefined): string {
  const last = (lastName ?? '').trim();
  const first = (firstName ?? '').trim();
  return last || first ? `${last}${first}` : '';
}

// 同一匯出的所有批次共用補全時限。共用的 zCenter 請求可以繼續，但本次匯出不再等待。
export function createExportBatchFormatter(
  options: ExportEnrichmentOptions,
  request: AbortSignal,
  budgetMs = 20_000,
) {
  const signal = AbortSignal.any([request, AbortSignal.timeout(budgetMs)]);
  const profileCache = new Map<string, Profile | null>();
  const profileOption = options.profile;
  const profileDomain = profileOption?.domain.toLowerCase() ?? '';
  let zenteraMap: ReadonlyMap<string, ZenteraUserDirectoryEntry> | undefined;

  return async (batch: Grant[]): Promise<string[][]> => {
    if (!zenteraMap) {
      const empty = new Map<string, ZenteraUserDirectoryEntry>();
      zenteraMap = empty;
      if (options.zenteraUsers && !signal.aborted) {
        const { promise, resolve } = Promise.withResolvers<typeof empty>();
        const stop = () => resolve(empty);
        signal.addEventListener('abort', stop, { once: true });
        try {
          zenteraMap = await Promise.race([options.zenteraUsers().catch(() => empty), promise]);
        } finally {
          signal.removeEventListener('abort', stop);
        }
      }
    }
    const directory = zenteraMap;

    if (profileOption && !signal.aborted) {
      // 以小寫帳號鍵去重，避免同批出現大小寫不同的相同帳號而重複查詢上游目錄。
      const missing = new Map<string, string>();
      for (const row of batch) {
        const account = typeof row.member_name === 'string' ? row.member_name.trim() : '';
        const userKey = typeof row.user_key === 'string' ? row.user_key.toLowerCase() : '';
        if (!account || userKey.startsWith('local:')) continue;
        if (userKey.includes('\\') && profileDomain && !userKey.startsWith(profileDomain + '\\')) continue;
        const cacheKey = account.toLowerCase();
        if (!profileCache.has(cacheKey) && !missing.has(cacheKey)) missing.set(cacheKey, account);
      }
      if (missing.size > 0) {
        // 交由 lookupDirectory 內建的 4 併發信號量與 in-flight 去重排程，避免固定 4 筆分組造成的 head-of-line 阻塞。
        const results = await Promise.all(
          [...missing].map(async ([key, account]) => {
            if (signal.aborted) return [key, null] as const;
            const result = await lookupDirectory(account, profileOption.domain, profileOption.url, signal);
            return [key, result.status === 'ok' ? result.data : null] as const;
          }),
        );
        for (const [key, data] of results) profileCache.set(key, data);
      }
    }

    return batch.map(row => {
      const account = typeof row.member_name === 'string' ? row.member_name : '';
      const userKey = typeof row.user_key === 'string' ? row.user_key.toLowerCase() : '';
      const zentera = (userKey ? directory.get(userKey) : undefined) ?? (account ? directory.get(account.toLowerCase()) : undefined);
      const profile = account ? profileCache.get(account.toLowerCase()) ?? null : null;
      const chineseName = formatChineseName(zentera?.firstName, zentera?.lastName)
        || formatChineseName(profile?.firstName, profile?.lastName);
      const bu = profile?.bu ?? '';
      const policyName = typeof row.policy_name === 'string' ? row.policy_name : '';
      const role = parsePolicyRole(policyName);
      return [
        account,
        chineseName,
        bu,
        role,
        typeof row.group_name === 'string' ? row.group_name : '',
        policyName,
        typeof row.ps_computer_name === 'string' ? row.ps_computer_name : '',
        typeof row.from_role === 'string' ? row.from_role : '',
        typeof row.target_server_raw === 'string' ? row.target_server_raw : '',
        row.is_leader === true ? 'V' : '',
        row.is_deputy === true ? 'V' : '',
        row.is_admin == null ? '未知' : row.is_admin === true ? 'V' : '',
      ];
    });
  };
}

function waitForDrain(pass: PassThrough, signal: AbortSignal): Promise<void> {
  if (!pass.writableNeedDrain || pass.destroyed || signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      pass.off('drain', done);
      pass.off('close', done);
      pass.off('error', done);
      signal.removeEventListener('abort', done);
      resolve();
    };
    pass.once('drain', done);
    pass.once('close', done);
    pass.once('error', done);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** CSV 串流匯出：透過 PostgreSQL cursor 分批讀取並於客戶端中斷時立即釋放連線。 */
export function streamCsvExport(c: Context, exporter: GrantExporter, options: ExportEnrichmentOptions) {
  const formatBatch = createExportBatchFormatter(options, c.req.raw.signal);
  c.header('Content-Type', 'text/csv; charset=utf-8');
  c.header('Content-Disposition', 'attachment; filename="access_grant.csv"');
  return stream(c, async s => {
    s.onAbort(() => { void exporter.close(); });
    try {
      await s.write('\ufeff' + EXPORT_HEADERS.map(csvCell).join(',') + '\r\n');
      for (;;) {
        const batch = await exporter.nextBatch();
        if (!batch.length) break;
        const formatted = await formatBatch(batch);
        await s.write(formatted.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n');
      }
    } finally {
      await exporter.close();
    }
  });
}

/** XLSX 串流匯出：尊重 PassThrough 背壓避免慢速客戶端堆積記憶體，並於中斷時釋放 cursor 連線。 */
export function streamXlsxExport(c: Context, exporter: GrantExporter, options: ExportEnrichmentOptions) {
  const formatBatch = createExportBatchFormatter(options, c.req.raw.signal);
  c.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  c.header('Content-Disposition', 'attachment; filename="access_grant.xlsx"');
  const pass = new PassThrough({ highWaterMark: 256 * 1024 });
  const signal = c.req.raw.signal;
  const onDisconnect = () => {
    pass.destroy();
    void exporter.close();
  };
  pass.once('close', () => { void exporter.close(); });
  signal.addEventListener('abort', onDisconnect, { once: true });
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: pass });
  const sheet = workbook.addWorksheet('access_grant');
  sheet.columns = EXPORT_HEADERS.map(header => ({ header, width: Math.max(18, header.length + 4) }));
  void (async () => {
    try {
      for (;;) {
        if (pass.destroyed || signal.aborted) break;
        const batch = await exporter.nextBatch();
        if (!batch.length || pass.destroyed || signal.aborted) break;
        const formatted = await formatBatch(batch);
        for (const row of formatted) {
          if (pass.destroyed || signal.aborted) break;
          sheet.addRow(row).commit();
          if (pass.writableNeedDrain) await waitForDrain(pass, signal);
        }
      }
      if (!pass.destroyed && !signal.aborted) await workbook.commit();
    } catch (error) {
      if (!pass.destroyed) pass.destroy(error instanceof Error ? error : new Error('匯出失敗'));
    } finally {
      signal.removeEventListener('abort', onDisconnect);
      await exporter.close();
    }
  })();
  return c.body(Readable.toWeb(pass) as unknown as ReadableStream<Uint8Array>);
}
