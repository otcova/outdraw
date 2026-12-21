import { el } from './utils';

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

export function confirmDialog(options: ConfirmDialogOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = el('div', 'modal-overlay confirm-overlay');
    const card = el('div', 'modal-card modal-card-small');
    const head = el('div', 'modal-head');
    head.appendChild(el('h2', 'modal-title', options.title));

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

    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('keydown', onKey, true);
      overlay.remove();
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
    window.setTimeout(() => cancelBtn.focus(), 0);
  });
}
