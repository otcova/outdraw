import type { ToolState } from '../types';
import { makeIconButton } from './icons';
import { el, hexToRgba, rgbaToHex } from './utils';

export interface ToolbarState {
  cameraMode: boolean;
  canUndo: boolean;
  canRedo: boolean;
  canFinish: boolean;
  canReopen: boolean;
  showSettings: boolean;
  showFinish: boolean;
  disabled: boolean;
  cameraDisabled: boolean;
}

export interface ToolbarCallbacks {
  onToolChange(tool: ToolState): void;
  onUndo(): void;
  onRedo(): void;
  onFinishDrawing(): void;
  onTakePicture(): void;
  onBackToDrawing(): void;
  onReopen(): void;
  onSettings(): void;
}

const PALETTE: Array<{ hex: string; name: string }> = [
  { hex: '#232328', name: 'Ink' },
  { hex: '#6b7280', name: 'Gray' },
  { hex: '#b91c1c', name: 'Red' },
  { hex: '#c2410c', name: 'Orange' },
  { hex: '#d97706', name: 'Amber' },
  { hex: '#ca8a04', name: 'Yellow' },
  { hex: '#3f8f5a', name: 'Green' },
  { hex: '#0f766e', name: 'Teal' },
  { hex: '#2563eb', name: 'Blue' },
  { hex: '#5b5bd6', name: 'Indigo' },
  { hex: '#8b5cf6', name: 'Purple' },
  { hex: '#d94f8a', name: 'Pink' },
  { hex: '#8b5e3c', name: 'Brown' },
  { hex: '#e5e1d8', name: 'Sand' },
];

export class Toolbar {
  private root: HTMLElement;
  private callbacks: ToolbarCallbacks;
  private tool: ToolState;

  private toolbar: HTMLDivElement;
  private drawingGroup: HTMLDivElement;
  private cameraGroup: HTMLDivElement;
  private viewfinder: HTMLDivElement;
  private warning: HTMLDivElement;
  private colorPopover: HTMLDivElement;

  private penBtn: HTMLButtonElement;
  private dynamicPenBtn: HTMLButtonElement;
  private eraserBtn: HTMLButtonElement;
  private colorBtn: HTMLButtonElement;
  private colorDot: HTMLSpanElement;
  private customColorInput: HTMLInputElement;
  private sizeInput: HTMLInputElement;
  private sizeLabel: HTMLSpanElement;
  private undoBtn: HTMLButtonElement;
  private redoBtn: HTMLButtonElement;
  private finishBtn: HTMLButtonElement;
  private reopenBtn: HTMLButtonElement;
  private settingsBtn: HTMLButtonElement;
  private takePictureBtn: HTMLButtonElement;
  private backBtn: HTMLButtonElement;
  private swatches: Array<{ hex: string; button: HTMLButtonElement }> = [];

  constructor(
    root: HTMLElement,
    initialTool: ToolState,
    callbacks: ToolbarCallbacks,
    viewfinderRoot?: HTMLElement,
  ) {
    this.root = root;
    this.callbacks = callbacks;
    this.tool = { ...initialTool, color: [...initialTool.color] as ToolState['color'] };

    this.toolbar = el('div', 'toolbar');
    this.root.appendChild(this.toolbar);

    this.drawingGroup = el('div', 'toolbar-group drawing-tools');
    this.toolbar.appendChild(this.drawingGroup);

    this.penBtn = makeIconButton('pen', 'Pen');
    this.drawingGroup.appendChild(this.penBtn);

    this.dynamicPenBtn = makeIconButton(
      'pen-dynamic',
      'Dynamic pen (faster movement = thicker stroke)',
    );
    this.drawingGroup.appendChild(this.dynamicPenBtn);

    this.eraserBtn = makeIconButton('eraser', 'Eraser');
    this.drawingGroup.appendChild(this.eraserBtn);

    this.colorBtn = el('button', 'tool-btn icon-only color-btn');
    this.colorBtn.type = 'button';
    this.colorBtn.title = 'Color';
    this.colorBtn.setAttribute('aria-label', 'Color');
    this.colorDot = el('span', 'color-dot');
    this.colorBtn.appendChild(this.colorDot);
    this.drawingGroup.appendChild(this.colorBtn);

    const sizeWrap = el('label', 'size-control');
    sizeWrap.title = 'Pen size';
    this.sizeInput = el('input', 'size-input');
    this.sizeInput.type = 'range';
    this.sizeInput.min = '1';
    this.sizeInput.max = '24';
    this.sizeInput.step = '0.5';
    this.sizeInput.value = String(this.tool.size);
    this.sizeLabel = el('span', 'size-label', `${this.tool.size}`);
    sizeWrap.appendChild(this.sizeInput);
    sizeWrap.appendChild(this.sizeLabel);
    this.drawingGroup.appendChild(sizeWrap);

    const sep1 = el('span', 'toolbar-sep');
    this.drawingGroup.appendChild(sep1);

    this.undoBtn = makeIconButton('undo', 'Undo (Ctrl+Z)');
    this.drawingGroup.appendChild(this.undoBtn);

    this.redoBtn = makeIconButton('redo', 'Redo (Ctrl+Y)');
    this.drawingGroup.appendChild(this.redoBtn);

    const sep2 = el('span', 'toolbar-sep');
    this.drawingGroup.appendChild(sep2);

    this.finishBtn = makeIconButton(
      'finish',
      'Finish drawing and frame the shot',
      18,
      'tool-btn icon-only primary',
    );
    this.drawingGroup.appendChild(this.finishBtn);

    this.reopenBtn = makeIconButton(
      'reopen',
      'Edit the last finished frame',
      18,
      'tool-btn icon-only',
    );
    this.reopenBtn.style.display = 'none';
    this.drawingGroup.appendChild(this.reopenBtn);

    this.settingsBtn = makeIconButton('settings', 'Game settings');
    this.settingsBtn.style.display = 'none';
    this.drawingGroup.appendChild(this.settingsBtn);

    // Camera mode toolbar.
    this.cameraGroup = el('div', 'toolbar-group camera-tools');
    this.cameraGroup.style.display = 'none';
    this.toolbar.appendChild(this.cameraGroup);

    this.backBtn = makeIconButton('arrow-left', 'Back to drawing');
    this.cameraGroup.appendChild(this.backBtn);

    this.takePictureBtn = makeIconButton(
      'camera',
      'Take picture',
      18,
      'tool-btn icon-only primary',
    );
    this.cameraGroup.appendChild(this.takePictureBtn);

    // Color palette popover.
    this.colorPopover = el('div', 'color-popover');
    this.colorPopover.style.display = 'none';
    const swatchGrid = el('div', 'color-swatches');
    for (const entry of PALETTE) {
      const swatch = el('button', 'color-swatch');
      swatch.type = 'button';
      swatch.title = entry.name;
      swatch.setAttribute('aria-label', entry.name);
      swatch.style.backgroundColor = entry.hex;
      swatch.addEventListener('click', () => this.setColor(hexToRgba(entry.hex)));
      this.swatches.push({ hex: entry.hex, button: swatch });
      swatchGrid.appendChild(swatch);
    }
    this.colorPopover.appendChild(swatchGrid);

    const customRow = el('div', 'color-custom-row');
    const customBtn = makeIconButton(
      'droplet',
      'Choose a custom color',
      16,
      'tool-btn icon-only small',
    );
    this.customColorInput = el('input', 'custom-color-input');
    this.customColorInput.type = 'color';
    this.customColorInput.value = rgbaToHex(this.tool.color);
    this.customColorInput.addEventListener('input', () => {
      this.setColor(hexToRgba(this.customColorInput.value));
    });
    this.customColorInput.addEventListener('change', () => {
      this.setColor(hexToRgba(this.customColorInput.value));
    });
    customBtn.addEventListener('click', () => this.openCustomColorPicker());
    const customLabel = el('span', 'muted-text color-custom-label', 'Custom');
    customLabel.addEventListener('click', () => this.openCustomColorPicker());
    customRow.appendChild(customBtn);
    customRow.appendChild(customLabel);
    customRow.appendChild(this.customColorInput);
    this.colorPopover.appendChild(customRow);
    this.root.appendChild(this.colorPopover);

    // Viewfinder overlay.
    this.viewfinder = el('div', 'viewfinder');
    this.viewfinder.style.display = 'none';
    this.viewfinder.innerHTML = `
      <div class="viewfinder-frame">
        <span class="corner tl"></span>
        <span class="corner tr"></span>
        <span class="corner bl"></span>
        <span class="corner br"></span>
        <div class="viewfinder-hint">Frame your shot</div>
      </div>
    `;
    (viewfinderRoot ?? this.root).appendChild(this.viewfinder);

    // Persistent warning banner.
    this.warning = el('div', 'warning-banner');
    this.warning.style.display = 'none';
    this.warning.setAttribute('role', 'alert');
    this.root.appendChild(this.warning);

    this.bindEvents();
    this.syncToolUI();
    window.addEventListener('pointerdown', this.onDocumentPointerDown);
  }

  destroy(): void {
    window.removeEventListener('pointerdown', this.onDocumentPointerDown);
  }

  private onDocumentPointerDown = (e: PointerEvent) => {
    if (this.colorPopover.style.display === 'none') return;
    const target = e.target as Node | null;
    if (
      target &&
      !this.colorPopover.contains(target) &&
      !this.colorBtn.contains(target)
    ) {
      this.closePalette();
    }
  };

  private bindEvents(): void {
    this.penBtn.addEventListener('click', () => {
      this.tool.mode = 'pen';
      this.tool.penType = 0;
      this.syncToolUI();
      this.callbacks.onToolChange(this.getTool());
    });
    this.dynamicPenBtn.addEventListener('click', () => {
      this.tool.mode = 'pen';
      this.tool.penType = 1;
      this.syncToolUI();
      this.callbacks.onToolChange(this.getTool());
    });
    this.eraserBtn.addEventListener('click', () => {
      this.tool.mode = 'eraser';
      this.syncToolUI();
      this.callbacks.onToolChange(this.getTool());
    });
    this.colorBtn.addEventListener('click', () => {
      if (this.colorPopover.style.display === 'none') this.openPalette();
      else this.closePalette();
    });
    this.sizeInput.addEventListener('input', () => {
      this.tool.size = Number(this.sizeInput.value);
      this.sizeLabel.textContent = this.sizeInput.value;
      this.callbacks.onToolChange(this.getTool());
    });
    this.undoBtn.addEventListener('click', () => this.callbacks.onUndo());
    this.redoBtn.addEventListener('click', () => this.callbacks.onRedo());
    this.finishBtn.addEventListener('click', () => this.callbacks.onFinishDrawing());
    this.reopenBtn.addEventListener('click', () => this.callbacks.onReopen());
    this.settingsBtn.addEventListener('click', () => this.callbacks.onSettings());
    this.takePictureBtn.addEventListener('click', () => this.callbacks.onTakePicture());
    this.backBtn.addEventListener('click', () => this.callbacks.onBackToDrawing());
  }

  private openCustomColorPicker(): void {
    if ('showPicker' in this.customColorInput) {
      try {
        this.customColorInput.showPicker();
        return;
      } catch {
        // Fall back to click below when showPicker is unavailable.
      }
    }
    this.customColorInput.click();
  }

  private openPalette(): void {
    this.customColorInput.value = rgbaToHex(this.tool.color);
    this.colorPopover.style.display = '';
    this.colorBtn.classList.add('active');
    this.syncSwatchSelection();
  }

  closePalette(): void {
    this.colorPopover.style.display = 'none';
    this.colorBtn.classList.remove('active');
  }

  private setColor(color: ToolState['color']): void {
    this.tool.color = color;
    this.syncToolUI();
    this.callbacks.onToolChange(this.getTool());
    this.closePalette();
  }

  getTool(): ToolState {
    return {
      mode: this.tool.mode,
      penType: this.tool.penType,
      color: [...this.tool.color] as ToolState['color'],
      size: this.tool.size,
    };
  }

  private syncSwatchSelection(): void {
    const current = rgbaToHex(this.tool.color).toLowerCase();
    for (const swatch of this.swatches) {
      swatch.button.classList.toggle('selected', swatch.hex.toLowerCase() === current);
    }
  }

  private syncToolUI(): void {
    this.penBtn.classList.toggle(
      'active',
      this.tool.mode === 'pen' && this.tool.penType === 0,
    );
    this.dynamicPenBtn.classList.toggle(
      'active',
      this.tool.mode === 'pen' && this.tool.penType === 1,
    );
    this.eraserBtn.classList.toggle('active', this.tool.mode === 'eraser');
    this.colorDot.style.backgroundColor = rgbaToHex(this.tool.color);
    this.colorBtn.title = `Color ${rgbaToHex(this.tool.color)}`;
    this.sizeInput.value = String(this.tool.size);
    this.sizeLabel.textContent = String(this.tool.size);
    this.syncSwatchSelection();
  }

  setState(state: ToolbarState): void {
    this.drawingGroup.style.display = state.cameraMode ? 'none' : '';
    this.cameraGroup.style.display = state.cameraMode ? '' : 'none';
    this.viewfinder.style.display = state.cameraMode ? '' : 'none';
    this.toolbar.classList.toggle('camera-mode', state.cameraMode);
    if (state.cameraMode || state.disabled) this.closePalette();

    this.undoBtn.disabled = !state.canUndo || state.disabled;
    this.redoBtn.disabled = !state.canRedo || state.disabled;
    this.finishBtn.disabled = !state.canFinish || state.disabled;
    this.finishBtn.style.display = state.showFinish ? '' : 'none';
    this.reopenBtn.style.display = state.canReopen ? '' : 'none';
    this.reopenBtn.disabled = state.disabled;
    this.settingsBtn.style.display = state.showSettings ? '' : 'none';
    this.penBtn.disabled = state.disabled;
    this.dynamicPenBtn.disabled = state.disabled;
    this.eraserBtn.disabled = state.disabled;
    this.colorBtn.disabled = state.disabled;
    this.sizeInput.disabled = state.disabled;
    this.takePictureBtn.disabled = state.cameraDisabled;
    this.backBtn.disabled = state.cameraDisabled;
  }

  setWarning(message: string | null): void {
    if (message) {
      this.warning.textContent = message;
      this.warning.style.display = '';
    } else {
      this.warning.style.display = 'none';
    }
  }
}
