import type { RGBA, ToolState } from '../types';
import { makeIconButton, makeLabeledButton } from './icons';
import { el, hexToRgba, rgbaToHex } from './utils';

export interface ToolbarState {
  cameraMode: boolean;
  canUndo: boolean;
  canRedo: boolean;
  canFinish: boolean;
  canReopen: boolean;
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

const SIZE_PRESETS = [3, 5, 8, 12, 18, 24];
const SIZE_MIN = 1;
const SIZE_MAX = 64;
const RECENT_KEY = 'house-draw.recent-colors';
const RECENT_LIMIT = 10;
const PALETTE_HEX = new Set(PALETTE.map((entry) => entry.hex.toLowerCase()));

function displaySizePx(size: number): number {
  return Math.max(3, Math.min(24, size));
}

function clampSize(size: number): number {
  return Math.max(SIZE_MIN, Math.min(SIZE_MAX, Math.round(size)));
}

function loadRecentColors(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.toLowerCase())
      .filter((value) => /^#[0-9a-f]{6}$/.test(value))
      .filter((value) => !PALETTE_HEX.has(value))
      .slice(0, RECENT_LIMIT);
  } catch {
    return [];
  }
}

export class Toolbar {
  private root: HTMLElement;
  private callbacks: ToolbarCallbacks;
  private tool: ToolState;

  private toolbar: HTMLDivElement;
  private drawingGroup: HTMLDivElement;
  private trailingGroup: HTMLDivElement;
  private cameraGroup: HTMLDivElement;
  private viewfinder: HTMLDivElement;
  private warning: HTMLDivElement;
  private colorPopover: HTMLDivElement;
  private sizePopover: HTMLDivElement;

  private penBtn: HTMLButtonElement;
  private dynamicPenBtn: HTMLButtonElement;
  private eraserBtn: HTMLButtonElement;
  private eyedropperBtn: HTMLButtonElement;
  private colorBtn: HTMLButtonElement;
  private colorDot: HTMLSpanElement;
  private customColorInput: HTMLInputElement;
  private recentSection: HTMLDivElement;
  private recentList: HTMLDivElement;
  private recentColors: string[] = [];
  private sizeBtn: HTMLButtonElement;
  private sizeDot: HTMLSpanElement;
  private sizeCurrentLabel: HTMLSpanElement;
  private sizeCustomInput: HTMLInputElement;
  private undoBtn: HTMLButtonElement;
  private redoBtn: HTMLButtonElement;
  private finishBtn: HTMLButtonElement;
  private reopenBtn: HTMLButtonElement;
  private takePictureBtn: HTMLButtonElement;
  private backBtn: HTMLButtonElement;
  private swatches: Array<{ hex: string; button: HTMLButtonElement }> = [];
  private sizeOptions: Array<{ value: number; button: HTMLButtonElement }> = [];

  constructor(
    root: HTMLElement,
    initialTool: ToolState,
    callbacks: ToolbarCallbacks,
    viewfinderRoot?: HTMLElement,
  ) {
    this.root = root;
    this.callbacks = callbacks;
    this.tool = { ...initialTool, color: [...initialTool.color] as ToolState['color'] };
    this.recentColors = loadRecentColors();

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

    this.eyedropperBtn = makeIconButton(
      'eyedropper',
      'Pick a color from the canvas',
    );
    this.drawingGroup.appendChild(this.eyedropperBtn);

    this.colorBtn = el('button', 'tool-btn icon-only color-btn');
    this.colorBtn.type = 'button';
    this.colorBtn.title = 'Color';
    this.colorBtn.setAttribute('aria-label', 'Color');
    this.colorDot = el('span', 'color-dot');
    this.colorBtn.appendChild(this.colorDot);
    this.drawingGroup.appendChild(this.colorBtn);

    this.sizeBtn = el('button', 'tool-btn icon-only size-btn');
    this.sizeBtn.type = 'button';
    const gauge = el('span', 'size-gauge');
    this.sizeDot = el('span', 'size-dot');
    gauge.appendChild(this.sizeDot);
    this.sizeBtn.appendChild(gauge);
    this.drawingGroup.appendChild(this.sizeBtn);

    const sep1 = el('span', 'toolbar-sep');
    this.drawingGroup.appendChild(sep1);

    this.undoBtn = makeIconButton('undo', 'Undo (Ctrl+Z)');
    this.drawingGroup.appendChild(this.undoBtn);

    this.redoBtn = makeIconButton('redo', 'Redo (Ctrl+Y)');
    this.drawingGroup.appendChild(this.redoBtn);

    // The trailing separator/actions are hidden together when no frame action
    // is available (for example while browsing a finished game).
    this.trailingGroup = el('div', 'toolbar-trailing');
    this.drawingGroup.appendChild(this.trailingGroup);

    const sep2 = el('span', 'toolbar-sep');
    this.trailingGroup.appendChild(sep2);

    this.finishBtn = makeLabeledButton(
      'finish',
      'Finish drawing',
      'Finish drawing and save its view',
      18,
      'tool-btn labeled primary',
    );
    this.trailingGroup.appendChild(this.finishBtn);

    this.reopenBtn = makeLabeledButton(
      'reopen',
      'Edit last drawing',
      'Edit the last finished drawing',
      18,
      'tool-btn labeled',
    );
    this.reopenBtn.style.display = 'none';
    this.trailingGroup.appendChild(this.reopenBtn);

    // Camera mode toolbar.
    this.cameraGroup = el('div', 'toolbar-group camera-tools');
    this.cameraGroup.style.display = 'none';
    this.toolbar.appendChild(this.cameraGroup);

    this.backBtn = makeIconButton('arrow-left', 'Back to drawing');
    this.cameraGroup.appendChild(this.backBtn);

    this.takePictureBtn = makeLabeledButton(
      'camera',
      'Save drawing',
      'Save drawing and finish',
      18,
      'tool-btn labeled primary',
    );
    this.cameraGroup.appendChild(this.takePictureBtn);

    // Color palette popover.
    this.colorPopover = el('div', 'toolbar-popover color-popover');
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

    this.recentSection = el('div', 'color-recent-section');
    this.recentSection.style.display = 'none';
    this.recentSection.appendChild(el('div', 'color-recent-title', 'Recent'));
    this.recentList = el('div', 'color-swatches color-recent-list');
    this.recentSection.appendChild(this.recentList);
    this.colorPopover.appendChild(this.recentSection);
    this.renderRecentColors();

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

    // Stroke size popover.
    this.sizePopover = el('div', 'toolbar-popover size-popover');
    this.sizePopover.style.display = 'none';
    const sizeHead = el('div', 'size-popover-head');
    sizeHead.appendChild(el('span', 'size-popover-title', 'Stroke size'));
    this.sizeCurrentLabel = el('span', 'size-current', String(this.tool.size));
    sizeHead.appendChild(this.sizeCurrentLabel);
    this.sizePopover.appendChild(sizeHead);

    const sizeOptionsEl = el('div', 'size-options');
    for (const value of SIZE_PRESETS) {
      const option = el('button', 'size-option');
      option.type = 'button';
      option.title = `Stroke size ${value}`;
      option.setAttribute('aria-label', `Stroke size ${value}`);
      const optionGauge = el('span', 'size-gauge');
      const optionDot = el('span', 'size-dot');
      optionDot.style.width = `${displaySizePx(value)}px`;
      optionDot.style.height = `${displaySizePx(value)}px`;
      optionGauge.appendChild(optionDot);
      option.appendChild(optionGauge);
      option.addEventListener('click', () => this.setSize(value));
      this.sizeOptions.push({ value, button: option });
      sizeOptionsEl.appendChild(option);
    }
    this.sizePopover.appendChild(sizeOptionsEl);

    const customSizeForm = el('form', 'size-custom-form');
    customSizeForm.appendChild(el('span', 'muted-text', 'Custom'));
    this.sizeCustomInput = el('input', 'text-input size-custom-input');
    this.sizeCustomInput.type = 'number';
    this.sizeCustomInput.min = String(SIZE_MIN);
    this.sizeCustomInput.max = String(SIZE_MAX);
    this.sizeCustomInput.step = '1';
    this.sizeCustomInput.value = String(this.tool.size);
    this.sizeCustomInput.title = `Custom stroke size (${SIZE_MIN}–${SIZE_MAX})`;
    customSizeForm.appendChild(this.sizeCustomInput);
    const applySizeBtn = makeIconButton(
      'check',
      'Set custom stroke size',
      16,
      'tool-btn icon-only small',
    );
    applySizeBtn.type = 'submit';
    customSizeForm.appendChild(applySizeBtn);
    customSizeForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const value = Number(this.sizeCustomInput.value);
      if (!Number.isFinite(value)) return;
      this.setSize(clampSize(value));
    });
    this.sizePopover.appendChild(customSizeForm);
    this.root.appendChild(this.sizePopover);

    // Viewfinder overlay.
    this.viewfinder = el('div', 'viewfinder');
    this.viewfinder.style.display = 'none';
    this.viewfinder.innerHTML = `
      <div class="viewfinder-frame">
        <span class="corner tl"></span>
        <span class="corner tr"></span>
        <span class="corner bl"></span>
        <span class="corner br"></span>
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
    if (
      this.colorPopover.style.display === 'none' &&
      this.sizePopover.style.display === 'none'
    ) {
      return;
    }
    const target = e.target as Node | null;
    if (!target) return;
    const inside =
      this.colorPopover.contains(target) ||
      this.sizePopover.contains(target) ||
      this.colorBtn.contains(target) ||
      this.sizeBtn.contains(target);
    if (!inside) this.closePopovers();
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
    this.eyedropperBtn.addEventListener('click', () => {
      this.tool.mode = 'picker';
      this.syncToolUI();
      this.callbacks.onToolChange(this.getTool());
    });
    this.colorBtn.addEventListener('click', () => {
      if (this.colorPopover.style.display === 'none') this.openPalette();
      else this.closePalette();
    });
    this.sizeBtn.addEventListener('click', () => {
      if (this.sizePopover.style.display === 'none') this.openSizePalette();
      else this.closeSizePalette();
    });
    this.undoBtn.addEventListener('click', () => this.callbacks.onUndo());
    this.redoBtn.addEventListener('click', () => this.callbacks.onRedo());
    this.finishBtn.addEventListener('click', () => this.callbacks.onFinishDrawing());
    this.reopenBtn.addEventListener('click', () => this.callbacks.onReopen());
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
    this.closeSizePalette();
    this.customColorInput.value = rgbaToHex(this.tool.color);
    this.renderRecentColors();
    this.colorPopover.style.display = '';
    this.colorBtn.classList.add('active');
    this.syncSwatchSelection();
  }

  closePalette(): void {
    this.colorPopover.style.display = 'none';
    this.colorBtn.classList.remove('active');
  }

  private openSizePalette(): void {
    this.closePalette();
    this.sizePopover.style.display = '';
    this.sizeBtn.classList.add('active');
    this.syncSizeSelection();
  }

  private closeSizePalette(): void {
    this.sizePopover.style.display = 'none';
    this.sizeBtn.classList.remove('active');
  }

  private closePopovers(): void {
    this.closePalette();
    this.closeSizePalette();
  }

  private setColor(color: ToolState['color']): void {
    this.tool.color = color;
    this.rememberColor(color);
    this.syncToolUI();
    this.callbacks.onToolChange(this.getTool());
    this.closePalette();
  }

  private setSize(size: number): void {
    this.tool.size = clampSize(size);
    this.syncToolUI();
    this.callbacks.onToolChange(this.getTool());
    this.closeSizePalette();
  }

  setTool(tool: ToolState): void {
    this.tool = {
      ...tool,
      color: [...tool.color] as ToolState['color'],
      size: clampSize(tool.size),
    };
    this.syncToolUI();
  }

  setVisible(visible: boolean): void {
    if (!visible) this.closePopovers();
    this.toolbar.style.display = visible ? '' : 'none';
  }

  getTool(): ToolState {
    return {
      mode: this.tool.mode,
      penType: this.tool.penType,
      color: [...this.tool.color] as ToolState['color'],
      size: this.tool.size,
    };
  }

  /** Add a non-palette color to the persistent recent-color strip. */
  rememberColor(color: RGBA): void {
    const hex = rgbaToHex(color).toLowerCase();
    if (PALETTE_HEX.has(hex)) return;
    if (this.recentColors[0] === hex) return;
    this.recentColors = [
      hex,
      ...this.recentColors.filter((existing) => existing !== hex),
    ].slice(0, RECENT_LIMIT);
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify(this.recentColors));
    } catch {
      // Storage is a convenience; colors still work for this session.
    }
    this.renderRecentColors();
    this.syncSwatchSelection();
  }

  private renderRecentColors(): void {
    this.recentList.innerHTML = '';
    if (this.recentColors.length === 0) {
      this.recentSection.style.display = 'none';
      return;
    }
    this.recentSection.style.display = '';
    for (const hex of this.recentColors) {
      const swatch = el('button', 'color-swatch recent-swatch');
      swatch.type = 'button';
      swatch.title = `Recent custom color ${hex}`;
      swatch.setAttribute('aria-label', `Recent custom color ${hex}`);
      swatch.style.backgroundColor = hex;
      swatch.dataset.hex = hex;
      swatch.addEventListener('click', () => this.setColor(hexToRgba(hex)));
      this.recentList.appendChild(swatch);
    }
  }

  private syncSwatchSelection(): void {
    const current = rgbaToHex(this.tool.color).toLowerCase();
    for (const swatch of this.swatches) {
      swatch.button.classList.toggle('selected', swatch.hex.toLowerCase() === current);
    }
    for (const swatch of Array.from(
      this.recentList.querySelectorAll<HTMLButtonElement>('.recent-swatch'),
    )) {
      swatch.classList.toggle('selected', swatch.dataset.hex === current);
    }
  }

  private syncSizeSelection(): void {
    this.sizeCurrentLabel.textContent = String(this.tool.size);
    this.sizeCustomInput.value = String(this.tool.size);
    for (const option of this.sizeOptions) {
      option.button.classList.toggle('selected', option.value === this.tool.size);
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
    this.eyedropperBtn.classList.toggle('active', this.tool.mode === 'picker');
    this.colorDot.style.backgroundColor = rgbaToHex(this.tool.color);
    this.colorBtn.title = `Color ${rgbaToHex(this.tool.color)}`;

    const sizePx = displaySizePx(this.tool.size);
    this.sizeDot.style.width = `${sizePx}px`;
    this.sizeDot.style.height = `${sizePx}px`;
    this.sizeBtn.title = `Stroke size: ${this.tool.size}`;
    this.sizeBtn.setAttribute('aria-label', `Stroke size: ${this.tool.size}`);
    this.sizeCustomInput.value = String(this.tool.size);
    this.sizeCurrentLabel.textContent = String(this.tool.size);
    for (const option of this.sizeOptions) {
      option.button.classList.toggle('selected', option.value === this.tool.size);
    }
    this.syncSwatchSelection();
  }

  setState(state: ToolbarState): void {
    this.drawingGroup.style.display = state.cameraMode ? 'none' : '';
    this.cameraGroup.style.display = state.cameraMode ? '' : 'none';
    this.viewfinder.style.display = state.cameraMode ? '' : 'none';
    this.toolbar.classList.toggle('camera-mode', state.cameraMode);
    if (state.cameraMode || state.disabled) this.closePopovers();

    this.undoBtn.disabled = !state.canUndo || state.disabled;
    this.redoBtn.disabled = !state.canRedo || state.disabled;
    this.finishBtn.disabled = !state.canFinish || state.disabled;
    this.finishBtn.style.display = state.showFinish ? '' : 'none';
    this.reopenBtn.style.display = state.canReopen ? '' : 'none';
    this.reopenBtn.disabled = state.disabled;
    this.trailingGroup.style.display =
      state.showFinish || state.canReopen ? '' : 'none';
    this.penBtn.disabled = state.disabled;
    this.dynamicPenBtn.disabled = state.disabled;
    this.eraserBtn.disabled = state.disabled;
    this.eyedropperBtn.disabled = state.disabled;
    this.colorBtn.disabled = state.disabled;
    this.sizeBtn.disabled = state.disabled;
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
