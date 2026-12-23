export const BrandIcon = () => (
  <svg aria-hidden="true" class="icon icon-md" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
    <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
    <path d="M5 6.5h6M5 9.5h4" stroke-linecap="round" />
  </svg>
);

export const ReloadIcon = () => (
  <svg aria-hidden="true" class="icon icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
    <path d="M13.5 8a5.5 5.5 0 11-1.4-3.65M13.5 2.5v2.5H11" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
);

export const DownloadIcon = () => (
  <svg aria-hidden="true" class="icon icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
    <path d="M8 2v8m0 0l-3-3m3 3l3-3M2.5 11.5v1.5a1 1 0 001 1h9a1 1 0 001-1v-1.5" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
);

export const ChevronIcon = ({ open }: { open: boolean }) => (
  <svg aria-hidden="true" class={`icon icon-sm chevron${open ? ' chevron-open' : ''}`} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
    <path d="M6 4l4 4-4 4" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
);

export const SunIcon = () => (
  <svg aria-hidden="true" class="icon icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
    <circle cx="8" cy="8" r="3" />
    <path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.05 1.05M11.55 11.55l1.05 1.05M12.6 3.4l-1.05 1.05M4.45 11.55L3.4 12.6" stroke-linecap="round" />
  </svg>
);

export const MoonIcon = () => (
  <svg aria-hidden="true" class="icon icon-sm" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5">
    <path d="M13.2 9.8A5.5 5.5 0 016.2 2.8a5.5 5.5 0 107 7z" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
);
