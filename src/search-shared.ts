/**
 * 前後端共用的查詢常數與多值詞彙解析器（零 Node/DB 相依）。
 * 確保前端標籤拆分與後端 SQL 查詢解析使用完全一致的分隔與去重規則。
 */

export const BG_OPTIONS = [
  'AP',
  'Ansys',
  'BABG',
  'CM',
  'CORP',
  'CPBG',
  'DDP',
  'DRC',
  'ECAD',
  'EISBG',
  'EVSBG',
  'FMBG',
  'IABG',
  'ICTBG',
  'IT',
  'PCAP',
  'PSBG',
] as const;

export type BgOption = (typeof BG_OPTIONS)[number];

export const SEARCH_TERM_DELIMITER = /[,，\r\n]/;

/** 依半形逗號、全形逗號與換行拆分查詢詞，去除空白並忽略大小寫去重（保留首次出現大小寫）。 */
export function splitSearchTerms(raw: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const part of raw.split(SEARCH_TERM_DELIMITER)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(trimmed);
  }
  return terms;
}

/** 將新詞彙合併至既有標籤清單（忽略大小寫去重）。 */
export function mergeSearchTerms(existing: readonly string[], additions: readonly string[]): string[] {
  const seen = new Set(existing.map(item => item.toLowerCase()));
  const next = [...existing];
  for (const item of additions) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(trimmed);
  }
  return next;
}
