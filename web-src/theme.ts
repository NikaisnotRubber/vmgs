import { computed, effect, signal } from 'hono/jsx/signal';

export type ThemeMode = 'light' | 'dark';

const THEME_STORAGE_KEY = 'vmgs-color-scheme';

/** 讀取已儲存的主題偏好，預設為光明模式。 */
function readStoredTheme(): ThemeMode {
  try {
    return window.localStorage.getItem(THEME_STORAGE_KEY) === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

function persistTheme(mode: ThemeMode): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // 瀏覽器停用儲存空間時仍可即時切換當前頁面的主題。
  }
}

export const themeMode = signal<ThemeMode>('light');
export const isDarkTheme = computed(() => themeMode.value === 'dark');
export const themeToggleLabel = computed(() => (isDarkTheme.value ? '光明模式' : '黑暗模式'));
export const themeToggleAction = computed(() => (isDarkTheme.value ? '切換至光明模式' : '切換至黑暗模式'));
export const themeTogglePressed = computed(() => String(isDarkTheme.value));

let initialized = false;

/** 初始化主題並以單一 reactive effect 同步 <meta name="color-scheme">、根屬性與跨分頁事件。 */
export function initTheme(): void {
  if (initialized) return;
  initialized = true;
  themeMode.value = readStoredTheme();

  const meta = document.querySelector('meta[name="color-scheme"]');
  effect(() => {
    const mode = themeMode.value;
    document.documentElement.dataset.theme = mode;
    if (meta instanceof HTMLMetaElement) meta.content = mode;
  });

  window.addEventListener('storage', event => {
    if (event.key !== THEME_STORAGE_KEY) return;
    themeMode.value = event.newValue === 'dark' ? 'dark' : 'light';
  });
}

/** 在光明模式與黑暗模式間切換並保存使用者偏好。 */
export function toggleTheme(): void {
  const next: ThemeMode = themeMode.peek() === 'dark' ? 'light' : 'dark';
  persistTheme(next);
  themeMode.value = next;
}
