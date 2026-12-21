/**
 * 極簡型別安全參數化 SQL 片段組合器。
 * 僅允許透過 `sql` 樣板標籤插入參數值（自動編排 PostgreSQL `$1..$N` 占位符），
 * 靜態欄位名或既定 SQL 表達式必須透過 `sql.raw` 明確標記，避免手算 `$N` 序號錯位。
 * 同一查詢內需重複引用相同參數時，可用 `sql.param(value)` 共享同一個 `$N` 占位符。
 */

const SQL_FRAGMENT_BRAND: unique symbol = Symbol('SqlFragment');
const SQL_PARAM_BRAND: unique symbol = Symbol('SqlParam');

export interface SqlParam {
  readonly [SQL_PARAM_BRAND]: true;
  readonly value: unknown;
}

type SqlPart = string | { readonly value: unknown } | SqlParam | SqlFragment;

export interface SqlFragment {
  readonly [SQL_FRAGMENT_BRAND]: true;
  readonly parts: readonly SqlPart[];
}

export interface CompiledSql {
  readonly text: string;
  readonly values: unknown[];
}

export function isSqlFragment(value: unknown): value is SqlFragment {
  return typeof value === 'object' && value !== null && SQL_FRAGMENT_BRAND in value;
}

function isSqlParam(value: unknown): value is SqlParam {
  return typeof value === 'object' && value !== null && SQL_PARAM_BRAND in value;
}

function createFragment(parts: readonly SqlPart[]): SqlFragment {
  return { [SQL_FRAGMENT_BRAND]: true, parts };
}

export function sql(strings: TemplateStringsArray, ...interpolations: unknown[]): SqlFragment {
  const parts: SqlPart[] = [];
  for (let i = 0; i < strings.length; i++) {
    if (strings[i]) parts.push(strings[i]);
    if (i < interpolations.length) {
      const value = interpolations[i];
      if (isSqlFragment(value) || isSqlParam(value)) parts.push(value);
      else parts.push({ value });
    }
  }
  return createFragment(parts);
}

sql.raw = (text: string): SqlFragment => createFragment(text ? [text] : []);

sql.param = (value: unknown): SqlParam => ({ [SQL_PARAM_BRAND]: true, value });

sql.empty = createFragment([]);

sql.join = (fragments: readonly SqlFragment[], separator: string): SqlFragment => {
  if (!fragments.length) return sql.empty;
  const parts: SqlPart[] = [];
  for (let i = 0; i < fragments.length; i++) {
    if (i > 0 && separator) parts.push(separator);
    parts.push(fragments[i]);
  }
  return createFragment(parts);
};

export function compileSql(fragment: SqlFragment, startIndex = 1): CompiledSql {
  const textParts: string[] = [];
  const values: unknown[] = [];
  const boundParams = new Map<SqlParam, string>();
  let index = startIndex;

  const visit = (node: SqlFragment): void => {
    for (const part of node.parts) {
      if (typeof part === 'string') {
        textParts.push(part);
      } else if (isSqlFragment(part)) {
        visit(part);
      } else if (isSqlParam(part)) {
        let placeholder = boundParams.get(part);
        if (!placeholder) {
          values.push(part.value);
          placeholder = '$' + index++;
          boundParams.set(part, placeholder);
        }
        textParts.push(placeholder);
      } else {
        values.push(part.value);
        textParts.push('$' + index++);
      }
    }
  };

  visit(fragment);
  return { text: textParts.join(''), values };
}
