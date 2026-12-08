// Path markup for the editor's icons, on the ui library's 24-unit stroked grid (see `icon`).

import type { NodeKind } from "./protocol.ts";

/** One icon per kind of node. */
export const KIND_ICONS: Record<NodeKind, string> = {
  manual: '<path d="M8 5.5v13l10.5-6.5z"/>',
  schedule: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  event: '<path d="M13 3.5L5.5 13.5h5.5L10 20.5l8.5-10.5H13z"/>',
  call: '<path d="M9 3.5v4.5M15 3.5v4.5M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0zM12 17v3.5"/>',
  ai: '<path d="M11 4.5l1.7 4.6 4.6 1.7-4.6 1.7L11 17.1l-1.7-4.6-4.6-1.7 4.6-1.7z"/><path d="M18 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/>',
  agent: '<rect x="5" y="8.5" width="14" height="10" rx="2.5"/><path d="M12 8.5V5.5M9.5 12.5v2M14.5 12.5v2M2.8 12.5v2.5M21.2 12.5v2.5"/><circle cx="12" cy="4.3" r="1.2"/>',
  condition: '<circle cx="6.5" cy="5.5" r="2"/><circle cx="6.5" cy="18.5" r="2"/><circle cx="17.5" cy="8.5" r="2"/><path d="M6.5 7.5v9M17.5 10.5c0 4-7.5 2.5-11 5"/>',
  set: '<path d="M9 4.5c-2 0-3 1-3 3V10c0 1.3-.9 2-2 2 1.1 0 2 .7 2 2v2.5c0 2 1 3 3 3M15 4.5c2 0 3 1 3 3V10c0 1.3.9 2 2 2-1.1 0-2 .7-2 2v2.5c0 2-1 3-3 3"/>',
  approval: '<circle cx="12" cy="12" r="8.5"/><path d="M8.3 12.3l2.5 2.5 4.9-5.3"/>',
  code: '<path d="M8.5 7.5L4 12l4.5 4.5M15.5 7.5L20 12l-4.5 4.5M13.6 5l-3.2 14"/>',
};

/** The toolbar's and the panels' icons. */
export const UI_ICONS = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  play: '<path d="M8 5.5v13l10.5-6.5z"/>',
  tidy: '<rect x="3.5" y="4" width="6" height="6" rx="1.5"/><rect x="14.5" y="4" width="6" height="6" rx="1.5"/><rect x="14.5" y="14" width="6" height="6" rx="1.5"/><path d="M9.5 7h5M17.5 10v4"/>',
  fit: '<path d="M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15"/>',
  history: '<path d="M4 12a8 8 0 1 0 2.4-5.7M4 4.5v4.2h4.2M12 8v4.2l2.8 1.8"/>',
  close: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>',
  trash: '<path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 12.5h9l1-12.5M10 11v5M14 11v5"/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6A1.5 1.5 0 0 0 14 4.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  alert: '<path d="M12 4.5l8.5 15h-17z"/><path d="M12 10.5v4M12 17.2v.1"/>',
  wait: '<path d="M7.5 4h9M7.5 20h9M8.5 4c0 4.5 7 3.5 7 8s-7 3.5-7 8M15.5 4c0 4.5-7 3.5-7 8s7 3.5 7 8"/>',
  skip: '<path d="M6 12h12"/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/>',
  retry: '<path d="M20 12a8 8 0 1 1-2.4-5.7M20 4.5v4.2h-4.2"/>',
  chat: '<path d="M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v6a2.5 2.5 0 0 1-2.5 2.5H12l-4.5 4v-4A2.5 2.5 0 0 1 5 12.5z"/>',
  chevron: '<path d="M7 10l5 5 5-5"/>',
  expand: '<path d="M14 4.5h5.5V10M10 19.5H4.5V14M19.5 4.5L13 11M4.5 19.5L11 13"/>',
};
