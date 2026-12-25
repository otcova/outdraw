export type IconName =
  | 'pen'
  | 'cursor'
  | 'eraser'
  | 'eyedropper'
  | 'undo'
  | 'redo'
  | 'finish'
  | 'reopen'
  | 'settings'
  | 'grid'
  | 'layout'
  | 'user'
  | 'link'
  | 'drawing'
  | 'chevron-left'
  | 'chevron-right'
  | 'chevron-down'
  | 'camera'
  | 'arrow-left'
  | 'refresh'
  | 'copy'
  | 'download'
  | 'fit'
  | 'trash'
  | 'open'
  | 'plus'
  | 'close'
  | 'droplet'
  | 'check';

const BODIES: Record<IconName, string> = {
  pen: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>',
  cursor: '<path d="m4 4 6.5 16 2.6-6.9 6.9-2.6L4 4z"/>',
  eraser:
    '<path d="M20 20H7L3 16a2 2 0 0 1 0-2.8l9.2-9.2a2 2 0 0 1 2.8 0l5 5a2 2 0 0 1 0 2.8L11 20"/><path d="M18 13l-5-5"/>',
  eyedropper:
    '<path d="m2 22 1-1h3l9-9"/><path d="M3 21v-3l9-9"/><path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4z"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>',
  redo: '<path d="m15 14 5-5-5-5"/><path d="M20 9H10a6 6 0 0 0 0 12h3"/>',
  finish: '<path d="M5 21V4"/><path d="M5 4h12l-2 4 2 4H5"/>',
  reopen:
    '<polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  layout:
    '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M9 21V9"/>',
  user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  drawing:
    '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>',
  'chevron-left': '<path d="m15 18-6-6 6-6"/>',
  'chevron-right': '<path d="m9 18 6-6-6-6"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  camera:
    '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>',
  'arrow-left': '<path d="M19 12H5"/><path d="m12 19-7-7 7-7"/>',
  refresh:
    '<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  download:
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  fit: '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><rect x="7" y="7" width="10" height="10" rx="1"/>',
  trash:
    '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>',
  open: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
  droplet: '<path d="M12 2.7 5.5 9.2a9 9 0 1 0 13 0L12 2.7z"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
};

export function iconMarkup(name: IconName, size = 18): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${BODIES[name]}</svg>`;
}

export function makeIconButton(
  name: IconName,
  title: string,
  size = 18,
  className = 'tool-btn icon-only',
): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.title = title;
  button.setAttribute('aria-label', title);
  button.innerHTML = iconMarkup(name, size);
  return button;
}

export function setIcon(button: HTMLButtonElement, name: IconName, size = 18): void {
  button.innerHTML = iconMarkup(name, size);
}

export function makeLabeledButton(
  name: IconName,
  label: string,
  title: string,
  size = 18,
  className = 'tool-btn labeled',
): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.title = title;
  button.setAttribute('aria-label', title);
  const icon = document.createElement('span');
  icon.className = 'btn-icon';
  icon.innerHTML = iconMarkup(name, size);
  const text = document.createElement('span');
  text.className = 'btn-label';
  text.textContent = label;
  button.appendChild(icon);
  button.appendChild(text);
  return button;
}

/** Colored crossed-pens brand mark used beside the Outdraw wordmark. */
export function brandMarkup(size = 32): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="${size}" height="${size}" aria-label="Outdraw">
    <g transform="matrix(0.707107 -0.707107 0.707107 0.707107 50 51.5)" fill="#2563eb" fill-rule="evenodd" stroke="#2563eb" stroke-width="3.0" stroke-linejoin="round" stroke-linecap="round">
      <path d="M -10.5 45 Q -10.5 46.5 -9 46.5 L 9 46.5 Q 10.5 46.5 10.5 45 L 10.5 -16 L 18 -30 L 3.5 -58 L 3.5 -36.21 A 6.5 6.5 0 1 1 -3.5 -36.21 L -3.5 -58 L -18 -30 L -10.5 -16 Z"/>
    </g>
    <g transform="matrix(0.707107 0.707107 -0.707107 0.707107 50 51.5)" fill="#f97316" fill-rule="evenodd" stroke="#f97316" stroke-width="3.0" stroke-linejoin="round" stroke-linecap="round">
      <path d="M -10.5 45 Q -10.5 46.5 -9 46.5 L 9 46.5 Q 10.5 46.5 10.5 45 L 10.5 -16 L 18 -30 L 3.5 -58 L 3.5 -36.21 A 6.5 6.5 0 1 1 -3.5 -36.21 L -3.5 -58 L -18 -30 L -10.5 -16 Z"/>
    </g>
  </svg>`;
}
