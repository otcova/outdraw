import { configureDialog, el, focusFirstIn, restoreFocus } from './utils';

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

export interface AlertDialogOptions {
  title: string;
  message: string;
  confirmLabel?: string;
}

export function alertDialog(options: AlertDialogOptions): Promise<void> {
  return new Promise((resolve) => {
    const overlay = el('div', 'modal-overlay confirm-overlay');
    const card = el('div', 'modal-card modal-card-small');
    card.tabIndex = -1;
    const head = el('div', 'modal-head');
    const titleEl = el('h2', 'modal-title', options.title);
    head.appendChild(titleEl);

    const body = el('div', 'modal-body');
    body.appendChild(el('p', 'confirm-message', options.message));
    const actions = el('div', 'row modal-actions');
    const confirmBtn = el(
      'button',
      'tool-btn primary',
      options.confirmLabel ?? 'OK',
    );
    confirmBtn.type = 'button';
    actions.appendChild(confirmBtn);
    body.appendChild(actions);
    card.appendChild(head);
    card.appendChild(body);
    overlay.appendChild(card);
    configureDialog(card, titleEl, overlay);
    card.setAttribute('role', 'alertdialog');
    const previousFocus = document.activeElement;

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.removeEventListener('keydown', onKey, true);
      overlay.remove();
      restoreFocus(previousFocus);
      resolve();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      finish();
    };

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) finish();
    });
    confirmBtn.addEventListener('click', finish);
    window.addEventListener('keydown', onKey, true);
    document.body.appendChild(overlay);
    window.setTimeout(() => focusFirstIn(card), 0);
  });
}

export function confirmDialog(options: ConfirmDialogOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = el('div', 'modal-overlay confirm-overlay');
    const card = el('div', 'modal-card modal-card-small');
    card.tabIndex = -1;
    const head = el('div', 'modal-head');
    const titleEl = el('h2', 'modal-title', options.title);
    head.appendChild(titleEl);

    const body = el('div', 'modal-body');
    body.appendChild(el('p', 'confirm-message', options.message));

    const actions = el('div', 'row modal-actions');
    const cancelBtn = el(
      'button',
      'tool-btn',
      options.cancelLabel ?? 'Cancel',
    );
    cancelBtn.type = 'button';
    const confirmBtn = el(
      'button',
      options.danger ? 'tool-btn danger' : 'tool-btn primary',
      options.confirmLabel ?? 'Confirm',
    );
    confirmBtn.type = 'button';
    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);
    body.appendChild(actions);
    card.appendChild(head);
    card.appendChild(body);
    overlay.appendChild(card);
    configureDialog(card, titleEl, overlay);
    const previousFocus = document.activeElement;

    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('keydown', onKey, true);
      overlay.remove();
      restoreFocus(previousFocus);
      resolve(value);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      finish(false);
    };

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) finish(false);
    });
    cancelBtn.addEventListener('click', () => finish(false));
    confirmBtn.addEventListener('click', () => finish(true));
    window.addEventListener('keydown', onKey, true);

    document.body.appendChild(overlay);
    window.setTimeout(() => {
      focusFirstIn(card);
    }, 0);
  });
}
