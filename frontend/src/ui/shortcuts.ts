import { makeIconButton } from './icons';
import { el } from './utils';

export type ShortcutAction =
  | 'select'
  | 'pen'
  | 'eraser'
  | 'eyedropper'
  | 'color'
  | 'size'
  | 'undo'
  | 'redo'
  | 'finish'
  | 'prev'
  | 'next'
  | 'mural'
  | 'settings';

export interface ShortcutDef {
  id: ShortcutAction;
  label: string;
  defaultBinding: string;
  hint: string;
}

export type ShortcutMap = Record<ShortcutAction, string>;

export const SHORTCUT_DEFS: ShortcutDef[] = [
  { id: 'select', label: 'Select tool', defaultBinding: 'V', hint: 'Select, move, rotate, and scale strokes' },
  { id: 'pen', label: 'Pen', defaultBinding: 'B', hint: 'Switch to the pen' },
  { id: 'eraser', label: 'Eraser', defaultBinding: 'E', hint: 'Switch to the eraser' },
  { id: 'eyedropper', label: 'Eyedropper', defaultBinding: 'I', hint: 'Pick a color from the canvas' },
  { id: 'color', label: 'Color palette', defaultBinding: 'C', hint: 'Open or close the color palette' },
  { id: 'size', label: 'Stroke size', defaultBinding: 'S', hint: 'Open or close the stroke-size panel' },
  { id: 'undo', label: 'Undo', defaultBinding: 'Mod+Z', hint: 'Undo the latest action' },
  { id: 'redo', label: 'Redo', defaultBinding: 'Mod+Shift+Z', hint: 'Redo the latest undone action' },
  { id: 'finish', label: 'Finish drawing', defaultBinding: 'Enter', hint: 'Enter camera mode for the current drawing' },
  { id: 'prev', label: 'Previous drawing', defaultBinding: 'ArrowLeft', hint: 'Step to the previous drawing' },
  { id: 'next', label: 'Next drawing', defaultBinding: 'ArrowRight', hint: 'Step to the next drawing' },
  { id: 'mural', label: 'Mural', defaultBinding: 'M', hint: 'Open or close the mural' },
  { id: 'settings', label: 'Settings', defaultBinding: 'Mod+,', hint: 'Open settings' },
];

const STORAGE_PREFIX = 'house-draw.shortcuts.';

function isMac(): boolean {
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);
}

function defaultMap(): ShortcutMap {
  const map = {} as ShortcutMap;
  for (const def of SHORTCUT_DEFS) map[def.id] = def.defaultBinding;
  return map;
}

export function loadShortcuts(playerId: number): ShortcutMap {
  const out = defaultMap();
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${playerId}`);
    if (!raw) return out;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return out;
    const record = parsed as Record<string, unknown>;
    for (const def of SHORTCUT_DEFS) {
      const value = record[def.id];
      if (typeof value === 'string' && value.trim()) {
        out[def.id] = value.trim();
      }
    }
  } catch {
    // Shortcut preferences are optional; defaults always work.
  }
  return out;
}

export function saveShortcuts(playerId: number, map: ShortcutMap): void {
  try {
    localStorage.setItem(`${STORAGE_PREFIX}${playerId}`, JSON.stringify(map));
  } catch {
    // Ignore storage failures; the current session still uses the new map.
  }
}

function normalizeKey(key: string): string | null {
  if (!key) return null;
  if (key === ' ') return 'Space';
  if (key === 'Control' || key === 'Meta' || key === 'Alt' || key === 'Shift') {
    return null;
  }
  if (key.length === 1) return key.toUpperCase();
  return key;
}

export function eventToBinding(e: KeyboardEvent): string | null {
  const key = normalizeKey(e.key);
  if (!key) return null;
  const mods: string[] = [];
  if (e.ctrlKey || e.metaKey) mods.push('Mod');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  return [...mods, key].join('+');
}

export function formatBinding(binding: string): string {
  const mac = isMac();
  return binding
    .split('+')
    .map((part) => {
      if (part === 'Mod') return mac ? '⌘' : 'Ctrl';
      if (part === 'Shift') return mac ? '⇧' : 'Shift';
      if (part === 'Alt') return mac ? '⌥' : 'Alt';
      if (part === 'ArrowLeft') return '←';
      if (part === 'ArrowRight') return '→';
      if (part === 'ArrowUp') return '↑';
      if (part === 'ArrowDown') return '↓';
      return part;
    })
    .join(mac ? '' : '+');
}

function findDuplicate(map: ShortcutMap, action: ShortcutAction, binding: string): ShortcutAction | null {
  for (const def of SHORTCUT_DEFS) {
    if (def.id !== action && map[def.id] === binding) return def.id;
  }
  return null;
}

export interface ShortcutEditorResult {
  element: HTMLElement;
  destroy(): void;
}

/** Builds a small keyboard-shortcut editor shared by game and folder settings. */
export function buildShortcutEditor(
  playerId: number,
  onChange?: () => void,
): ShortcutEditorResult {
  const wrap = el('div', 'shortcut-editor');
  const map = loadShortcuts(playerId);
  let captureCleanup: (() => void) | null = null;

  wrap.appendChild(
    el(
      'p',
      'muted-text shortcut-help',
      'Click a shortcut, then press the new key combination. Esc cancels; Backspace resets the default.',
    ),
  );
  const notice = el('div', 'shortcut-notice');
  notice.style.display = 'none';
  wrap.appendChild(notice);

  const list = el('div', 'shortcut-list');
  wrap.appendChild(list);

  const showNotice = (text: string, tone: 'ok' | 'error' = 'error') => {
    notice.textContent = text;
    notice.className = `shortcut-notice notice notice-${tone}`;
    notice.style.display = '';
  };

  const cancelCapture = () => {
    if (captureCleanup) {
      captureCleanup();
      captureCleanup = null;
    }
    list.querySelectorAll<HTMLButtonElement>('.shortcut-key-btn.capturing').forEach((btn) => {
      btn.classList.remove('capturing');
      const action = btn.dataset.action as ShortcutAction | undefined;
      if (action) btn.textContent = formatBinding(map[action]);
    });
  };

  for (const def of SHORTCUT_DEFS) {
    const row = el('div', 'shortcut-row');
    const info = el('div', 'shortcut-info');
    info.appendChild(el('span', 'shortcut-label', def.label));
    info.appendChild(el('span', 'shortcut-hint', def.hint));
    row.appendChild(info);

    const controls = el('div', 'shortcut-controls');
    const keyBtn = el('button', 'shortcut-key-btn', formatBinding(map[def.id]));
    keyBtn.type = 'button';
    keyBtn.dataset.action = def.id;
    keyBtn.title = `Change shortcut for ${def.label}`;
    keyBtn.addEventListener('click', () => {
      cancelCapture();
      keyBtn.classList.add('capturing');
      keyBtn.textContent = 'Press a key…';
      notice.style.display = 'none';

      const onKey = (e: KeyboardEvent) => {
        if (!keyBtn.isConnected) {
          cleanup();
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopImmediatePropagation();
          cleanup();
          keyBtn.textContent = formatBinding(map[def.id]);
          return;
        }
        if (e.key === 'Backspace' || e.key === 'Delete') {
          e.preventDefault();
          e.stopImmediatePropagation();
          map[def.id] = def.defaultBinding;
          saveShortcuts(playerId, map);
          keyBtn.textContent = formatBinding(map[def.id]);
          cleanup();
          onChange?.();
          return;
        }
        const binding = eventToBinding(e);
        if (!binding) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        const duplicate = findDuplicate(map, def.id, binding);
        if (duplicate) {
          const other = SHORTCUT_DEFS.find((item) => item.id === duplicate);
          showNotice(`That shortcut is already used by ${other?.label ?? duplicate}.`);
          cleanup();
          keyBtn.textContent = formatBinding(map[def.id]);
          return;
        }
        map[def.id] = binding;
        saveShortcuts(playerId, map);
        keyBtn.textContent = formatBinding(map[def.id]);
        showNotice(`Updated ${def.label}.`, 'ok');
        cleanup();
        onChange?.();
      };

      const cleanup = () => {
        window.removeEventListener('keydown', onKey, true);
        keyBtn.classList.remove('capturing');
        captureCleanup = null;
      };
      captureCleanup = cleanup;
      window.addEventListener('keydown', onKey, true);
    });
    controls.appendChild(keyBtn);

    const resetBtn = makeIconButton(
      'undo',
      `Reset ${def.label} to default`,
      15,
      'tool-btn icon-only small',
    );
    resetBtn.addEventListener('click', () => {
      cancelCapture();
      map[def.id] = def.defaultBinding;
      saveShortcuts(playerId, map);
      keyBtn.textContent = formatBinding(map[def.id]);
      showNotice(`Reset ${def.label} to ${formatBinding(def.defaultBinding)}.`, 'ok');
      onChange?.();
    });
    controls.appendChild(resetBtn);
    row.appendChild(controls);
    list.appendChild(row);
  }

  return {
    element: wrap,
    destroy: cancelCapture,
  };
}

export class ShortcutsModal {
  private overlay: HTMLDivElement;
  private body: HTMLDivElement;
  private editor: ShortcutEditorResult | null = null;
  private playerId: number;
  private onChange?: () => void;
  private openFlag = false;
  private onWindowKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && this.openFlag) this.close();
  };

  constructor(root: HTMLElement, playerId: number, onChange?: () => void) {
    this.playerId = playerId;
    this.onChange = onChange;
    this.overlay = el('div', 'modal-overlay');
    this.overlay.style.display = 'none';
    const card = el('div', 'modal-card modal-card-small');
    const head = el('div', 'modal-head');
    head.appendChild(el('h2', 'modal-title', 'Keyboard Shortcuts'));
    const closeBtn = makeIconButton('close', 'Close', 18, 'icon-btn');
    closeBtn.addEventListener('click', () => this.close());
    head.appendChild(closeBtn);
    card.appendChild(head);
    this.body = el('div', 'modal-body');
    card.appendChild(this.body);
    this.overlay.appendChild(card);
    this.overlay.addEventListener('click', (e) => {
      if (e.target === this.overlay) this.close();
    });
    root.appendChild(this.overlay);
    window.addEventListener('keydown', this.onWindowKey);
  }

  open(): void {
    this.openFlag = true;
    this.body.innerHTML = '';
    this.editor?.destroy();
    this.editor = buildShortcutEditor(this.playerId, this.onChange);
    this.body.appendChild(this.editor.element);
    this.overlay.style.display = '';
  }

  close(): void {
    this.openFlag = false;
    this.editor?.destroy();
    this.editor = null;
    this.overlay.style.display = 'none';
  }

  isOpen(): boolean {
    return this.openFlag;
  }

  destroy(): void {
    this.close();
    window.removeEventListener('keydown', this.onWindowKey);
    this.overlay.remove();
  }
}
