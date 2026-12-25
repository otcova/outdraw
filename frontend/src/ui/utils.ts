import type { RGBA } from '../types';

export function formatRelativeTime(tsSeconds: number): string {
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - tsSeconds));
  if (diff < 5) return 'just now';
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return new Date(tsSeconds * 1000).toLocaleDateString();
}

export function rgbaToHex(color: RGBA): string {
  const toHex = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(color[0])}${toHex(color[1])}${toHex(color[2])}`;
}

export function rgbaToHex8(color: RGBA): string {
  const toHex = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(color[0])}${toHex(color[1])}${toHex(color[2])}${toHex(color[3])}`;
}

export function hexToRgba(hex: string): RGBA {
  const clean = hex.replace('#', '');
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean.padEnd(8, 'f').slice(0, 8);
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  const a = full.length >= 8 ? parseInt(full.slice(6, 8), 16) : 255;
  return [
    Number.isFinite(r) ? r : 0,
    Number.isFinite(g) ? g : 0,
    Number.isFinite(b) ? b : 0,
    Number.isFinite(a) ? a : 255,
  ];
}

export function rgbaCss(color: RGBA): string {
  return `rgba(${color[0]}, ${color[1]}, ${color[2]}, ${(color[3] / 255).toFixed(3)})`;
}

export function formatClock(tsSeconds: number): string {
  return new Date(tsSeconds * 1000).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand when the Clipboard API is unavailable.
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function playerUrl(token: string): string {
  return `${window.location.origin}${window.location.pathname}#${token}`;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}


/**
 * Escape inside a text input edits the input first: revert to the value it had
 * when focused, then blur. The modal/global Escape handler only runs on the
 * next press, after focus has left the input.
 */
export function bindTextInputEscape(input: HTMLInputElement): {
  syncBaseline(): void;
} {
  let valueOnFocus = input.value;
  input.addEventListener('focus', () => {
    valueOnFocus = input.value;
  });
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    if (!input.readOnly && input.value !== valueOnFocus) {
      input.value = valueOnFocus;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    input.blur();
  });
  return {
    syncBaseline: () => {
      valueOnFocus = input.value;
    },
  };
}

let dialogCounter = 0;

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function trapTabKey(event: KeyboardEvent, container: HTMLElement): void {
  if (event.key !== 'Tab') return;
  const nodes = Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter((node) => node.offsetParent !== null || node === document.activeElement);
  if (nodes.length === 0) {
    event.preventDefault();
    return;
  }
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

export function configureDialog(
  card: HTMLElement,
  titleEl: HTMLElement,
  overlay?: HTMLElement,
): void {
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  if (!titleEl.id) titleEl.id = `dialog-title-${++dialogCounter}`;
  card.setAttribute('aria-labelledby', titleEl.id);
  card.addEventListener('keydown', (e) => trapTabKey(e, card));
  if (overlay) overlay.setAttribute('role', 'presentation');
}

export function focusFirstIn(container: HTMLElement): void {
  const target = container.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
  (target ?? container).focus();
}

export function restoreFocus(element: Element | null): void {
  if (element instanceof HTMLElement && element.isConnected) {
    element.focus({ preventScroll: true });
  }
}
