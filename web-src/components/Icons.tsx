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
