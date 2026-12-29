/** 安全讀寫 localStorage，在隱私模式或瀏覽器停用儲存空間時靜默降級。 */
export function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // 瀏覽器停用儲存空間時仍維持當次工作階段正常操作。
  }
}
