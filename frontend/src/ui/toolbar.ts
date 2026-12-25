import type { RGBA, ToolState } from '../types';
import { makeIconButton, makeLabeledButton } from './icons';
import { el, hexToRgba, rgbaCss, rgbaToHex, rgbaToHex8 } from './utils';

export type ToolbarShortcutAction =
  | 'select'
  | 'pen'
  | 'eraser'
  | 'eyedropper'
  | 'color'
  | 'size'
  | 'undo'
  | 'redo'
  | 'finish';

export interface ToolbarState {
  cameraMode: boolean;
  canUndo: boolean;
  canRedo: boolean;
  disabled: boolean;
  cameraDisabled: boolean;
}

export interface ToolbarCallbacks {
  onToolChange(tool: ToolState): void;
  onUndo(): void;
  onRedo(): void;
  onBackToDrawing(): void;
  onCameraFinish(): void;
  onCameraFit(): void;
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
const SIZE_MIN = 0.000001;
const SIZE_MAX = 1000000;
const CUSTOM_KEY = 'outdraw.custom-colors';
const LEGACY_CUSTOM_KEY = 'house-draw.custom-colors';
const LEGACY_RECENT_KEY = 'house-draw.recent-colors';
const CUSTOM_LIMIT = 14;
const PALETTE_RGB = new Set(PALETTE.map((entry) => entry.hex.toLowerCase()));

interface HsvColor {
  h: number;
  s: number;
  v: number;
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function clampSize(size: number): number {
  if (!Number.isFinite(size) || size <= 0) return SIZE_MIN;
  return Math.min(SIZE_MAX, Math.max(SIZE_MIN, Math.round(size * 1e6) / 1e6));
}

function formatSize(size: number): string {
  return String(Math.round(size * 1e6) / 1e6);
}

function displaySizePx(size: number): number {
  // Presets and the compact toolbar gauge stay readable for arbitrarily large
  // stroke sizes by using a gentle log curve above the preset range.
  if (size <= 24) return Math.max(3, size);
  return Math.min(24, 3 + Math.log2(size / 24) * 3.4);
}

function rgbToHsv(r: number, g: number, b: number): HsvColor {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const hue = ((h % 360) + 360) % 360;
  const c = v * s;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = v - c;
  let rp = 0;
  let gp = 0;
  let bp = 0;
  if (hue < 60) {
    rp = c;
    gp = x;
  } else if (hue < 120) {
    rp = x;
    gp = c;
  } else if (hue < 180) {
    gp = c;
    bp = x;
  } else if (hue < 240) {
    gp = x;
    bp = c;
  } else if (hue < 300) {
    rp = x;
    bp = c;
  } else {
    rp = c;
    bp = x;
  }
  return [
    clampByte((rp + m) * 255),
    clampByte((gp + m) * 255),
    clampByte((bp + m) * 255),
  ];
}

function parseStoredColor(value: unknown): RGBA | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim().toLowerCase();
  if (!/^#?[0-9a-f]{6}([0-9a-f]{2})?$/.test(raw)) return null;
  return hexToRgba(raw.startsWith('#') ? raw : `#${raw}`);
}

function normalizeHexInput(raw: string): RGBA | null {
  let value = raw.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(value)) {
    value = value
      .split('')
      .map((c) => c + c)
      .join('');
  }
  if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(value)) return null;
  return hexToRgba(`#${value}`);
}

function isPaletteOpaque(color: RGBA): boolean {
  return color[3] >= 255 && PALETTE_RGB.has(rgbaToHex(color).toLowerCase());
}

function applySwatchStyle(node: HTMLElement, color: RGBA): void {
  node.style.setProperty('--swatch-color', rgbaCss(color));
  node.dataset.hex = rgbaToHex8(color);
  node.title = color[3] < 255 ? `${rgbaToHex(color)} (${Math.round((color[3] / 255) * 100)}%)` : rgbaToHex(color);
}

function loadCustomColors(): RGBA[] {
  let values: unknown[] = [];
  try {
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(CUSTOM_KEY);
    } catch {
      raw = null;
    }
    if (!raw) {
      try {
        raw = localStorage.getItem(LEGACY_CUSTOM_KEY);
      } catch {
        raw = null;
      }
    }
    if (!raw) {
      try {
        raw = localStorage.getItem(LEGACY_RECENT_KEY);
      } catch {
        raw = null;
      }
    }
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) values = parsed;
    }
  } catch {
    values = [];
  }
  const out: RGBA[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const parsed = parseStoredColor(value);
    if (!parsed) continue;
    if (isPaletteOpaque(parsed)) continue;
    const key = rgbaToHex8(parsed);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
    if (out.length >= CUSTOM_LIMIT) break;
  }
  return out;
}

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
  private sizePopover: HTMLDivElement;
  private colorPickerPopover!: HTMLDivElement;

  private selectBtn: HTMLButtonElement;
  private penBtn: HTMLButtonElement;
  private eraserBtn: HTMLButtonElement;
  private eyedropperBtn: HTMLButtonElement;
  private colorBtn: HTMLButtonElement;
  private colorDot: HTMLSpanElement;
  private customList: HTMLDivElement;
  private customEmpty: HTMLDivElement;
  private customColors: RGBA[] = [];
  private colorAddBtn: HTMLButtonElement;
  private sizeBtn: HTMLButtonElement;
  private sizeDot: HTMLSpanElement;
  private sizeCurrentInput: HTMLInputElement;
  private undoBtn: HTMLButtonElement;
  private redoBtn: HTMLButtonElement;
  private cameraFinishBtn: HTMLButtonElement;
  private cameraFitBtn: HTMLButtonElement;
  private backBtn: HTMLButtonElement;
  private swatches: Array<{ hex: string; button: HTMLButtonElement }> = [];
  private sizeOptions: Array<{ value: number; button: HTMLButtonElement }> = [];

  // Custom color picker state.
  private pickerDraft: RGBA = [35, 35, 40, 255];
  private pickerHsv: HsvColor = { h: 240, s: 0.1, v: 0.15 };
  private pickerAlpha = 255;
  private pickerSv!: HTMLDivElement;
  private pickerSvThumb!: HTMLSpanElement;
  private pickerSvCursor!: HTMLSpanElement;
  private pickerHue!: HTMLInputElement;
  private pickerAlphaInput!: HTMLInputElement;
  private pickerAlphaLabel!: HTMLSpanElement;
  private pickerPreview!: HTMLSpanElement;
  private pickerHexInput!: HTMLInputElement;
  private pickerDragging = false;
  private sizeTypingBuffer: string | null = null;
  private shortcutLabels: Partial<Record<ToolbarShortcutAction, string>> = {};

  constructor(
    root: HTMLElement,
    initialTool: ToolState,
    callbacks: ToolbarCallbacks,
    viewfinderRoot?: HTMLElement,
  ) {
    this.root = root;
    this.callbacks = callbacks;
    this.tool = { ...initialTool, color: [...initialTool.color] as ToolState['color'] };
    this.customColors = loadCustomColors();

    this.toolbar = el('div', 'toolbar');
    this.root.appendChild(this.toolbar);

    this.drawingGroup = el('div', 'toolbar-group drawing-tools');
    this.toolbar.appendChild(this.drawingGroup);

    this.selectBtn = makeIconButton('cursor', 'Select');
    this.drawingGroup.appendChild(this.selectBtn);

    this.penBtn = makeIconButton('pen', 'Pen');
    this.drawingGroup.appendChild(this.penBtn);

    this.eraserBtn = makeIconButton('eraser', 'Eraser');
    this.drawingGroup.appendChild(this.eraserBtn);

    this.eyedropperBtn = makeIconButton(
      'eyedropper',
      'Eyedropper: middle-click picks too',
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

    this.undoBtn = makeIconButton('undo', 'Undo');
    this.drawingGroup.appendChild(this.undoBtn);

    this.redoBtn = makeIconButton('redo', 'Redo');
    this.drawingGroup.appendChild(this.redoBtn);

    // Camera mode toolbar.
    this.cameraGroup = el('div', 'toolbar-group camera-tools');
    this.cameraGroup.style.display = 'none';
    this.toolbar.appendChild(this.cameraGroup);

    this.backBtn = makeIconButton('arrow-left', 'Back to drawing');
    this.cameraGroup.appendChild(this.backBtn);

    this.cameraFinishBtn = makeLabeledButton(
      'finish',
      'Finish drawing',
      'Finish drawing so others can see it',
      18,
      'tool-btn labeled primary',
    );
    this.cameraGroup.appendChild(this.cameraFinishBtn);

    this.cameraFitBtn = makeLabeledButton(
      'fit',
      'Fit drawing',
      'Fit drawing in view',
      18,
      'tool-btn labeled camera-fit-btn',
    );
    this.cameraGroup.appendChild(this.cameraFitBtn);

    // Color palette popover: default palette and custom colors.
    this.colorPopover = el('div', 'toolbar-popover color-popover');
    this.colorPopover.style.display = 'none';
    const paletteLabel = el('div', 'color-section-label', 'Palette');
    this.colorPopover.appendChild(paletteLabel);
    const swatchGrid = el('div', 'color-swatches');
    for (const entry of PALETTE) {
      const swatch = el('button', 'color-swatch');
      swatch.type = 'button';
      swatch.setAttribute('aria-label', entry.name);
      const rgba = hexToRgba(entry.hex);
      applySwatchStyle(swatch, rgba);
      swatch.title = entry.name;
      swatch.addEventListener('click', () => this.setColor(rgba));
      this.swatches.push({ hex: entry.hex, button: swatch });
      swatchGrid.appendChild(swatch);
    }
    this.colorPopover.appendChild(swatchGrid);

    const customHead = el('div', 'color-section-head');
    customHead.appendChild(el('span', 'color-section-label', 'Custom'));
    this.colorAddBtn = makeIconButton(
      'plus',
      'Add a custom color',
      16,
      'tool-btn icon-only small color-add-btn',
    );
    this.colorAddBtn.addEventListener('click', () => this.openCustomPicker());
    customHead.appendChild(this.colorAddBtn);
    this.colorPopover.appendChild(customHead);

    this.customList = el('div', 'color-swatches color-custom-list');
    this.colorPopover.appendChild(this.customList);
    this.customEmpty = el('div', 'color-custom-empty', 'No custom colors yet');
    this.colorPopover.appendChild(this.customEmpty);
    this.renderCustomColors();
    this.root.appendChild(this.colorPopover);

    this.buildColorPicker();

    // Stroke size popover: the current size itself is the only editable number.
    this.sizePopover = el('div', 'toolbar-popover size-popover');
    this.sizePopover.style.display = 'none';
    const sizeHead = el('div', 'size-popover-head');
    sizeHead.appendChild(el('span', 'size-popover-title', 'Stroke size'));
    this.sizeCurrentInput = el('input', 'size-current-input');
    this.sizeCurrentInput.type = 'text';
    this.sizeCurrentInput.inputMode = 'decimal';
    this.sizeCurrentInput.value = formatSize(this.tool.size);
    this.sizeCurrentInput.setAttribute('aria-label', 'Stroke size');
    this.sizeCurrentInput.title = 'Type a stroke size and press Enter';
    this.sizeCurrentInput.addEventListener('input', () => {
      this.handleSizeInput();
    });
    this.sizeCurrentInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const parsed = Number(this.sizeCurrentInput.value.replace(',', '.'));
        if (Number.isFinite(parsed) && parsed > 0) this.setSize(parsed);
        else this.sizeCurrentInput.value = formatSize(this.tool.size);
        this.closeSizePalette();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.sizeCurrentInput.value = formatSize(this.tool.size);
        this.closeSizePalette();
      }
    });
    this.sizeCurrentInput.addEventListener('blur', () => {
      const parsed = Number(this.sizeCurrentInput.value.replace(',', '.'));
      if (Number.isFinite(parsed) && parsed > 0) {
        this.applySize(parsed, false);
      } else {
        this.sizeCurrentInput.value = formatSize(this.tool.size);
      }
    });
    sizeHead.appendChild(this.sizeCurrentInput);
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
    window.addEventListener('keydown', this.onWindowKeyDown);
  }

  destroy(): void {
    window.removeEventListener('pointerdown', this.onDocumentPointerDown);
    window.removeEventListener('keydown', this.onWindowKeyDown);
  }

  private onWindowKeyDown = (e: KeyboardEvent) => {
    const pickerOpen = this.colorPickerPopover.style.display !== 'none';
    const colorOpen = this.colorPopover.style.display !== 'none';
    const sizeOpen = this.sizePopover.style.display !== 'none';
    if (!pickerOpen && !colorOpen && !sizeOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (pickerOpen) this.closeColorPicker();
      else this.closePopovers();
      return;
    }
    if (pickerOpen && e.key === 'Enter') {
      e.preventDefault();
      e.stopImmediatePropagation();
      this.addPickerColor();
      return;
    }
    if (!sizeOpen) return;
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (/^[0-9.,]$/.test(e.key)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      this.sizeTypingBuffer = (this.sizeTypingBuffer ?? '') + e.key;
      this.sizeCurrentInput.value = this.sizeTypingBuffer;
      this.handleSizeInput();
      return;
    }
    if (e.key === 'Backspace' || e.key === 'Delete') {
      e.preventDefault();
      e.stopImmediatePropagation();
      const current = this.sizeTypingBuffer ?? this.sizeCurrentInput.value;
      this.sizeTypingBuffer = current.slice(0, -1);
      this.sizeCurrentInput.value = this.sizeTypingBuffer;
      if (this.sizeTypingBuffer) this.handleSizeInput();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopImmediatePropagation();
      const parsed = Number(this.sizeCurrentInput.value.replace(',', '.'));
      if (Number.isFinite(parsed) && parsed > 0) this.setSize(parsed);
      else this.sizeCurrentInput.value = formatSize(this.tool.size);
      this.closeSizePalette();
    }
  };

  private onDocumentPointerDown = (e: PointerEvent) => {
    if (
      this.colorPopover.style.display === 'none' &&
      this.sizePopover.style.display === 'none' &&
      this.colorPickerPopover.style.display === 'none'
    ) {
      return;
    }
    const target = e.target as Node | null;
    if (!target) return;
    const inside =
      this.colorPopover.contains(target) ||
      this.sizePopover.contains(target) ||
      this.colorPickerPopover.contains(target) ||
      this.colorBtn.contains(target) ||
      this.sizeBtn.contains(target);
    if (!inside) this.closePopovers();
  };

  private buildColorPicker(): void {
    this.colorPickerPopover = el('div', 'toolbar-popover color-picker-popover');
    this.colorPickerPopover.style.display = 'none';

    const head = el('div', 'color-picker-head');
    head.appendChild(el('span', 'color-picker-title', 'Custom color'));
    const closeBtn = makeIconButton('close', 'Close', 16, 'icon-btn');
    closeBtn.addEventListener('click', () => this.closeColorPicker());
    head.appendChild(closeBtn);
    this.colorPickerPopover.appendChild(head);

    this.pickerSv = el('div', 'cp-sv');
    const satLayer = el('div', 'cp-sv-white');
    const valLayer = el('div', 'cp-sv-black');
    this.pickerSvThumb = el('span', 'cp-sv-thumb');
    this.pickerSvCursor = el('span', 'cp-sv-cursor');
    this.pickerSv.appendChild(satLayer);
    this.pickerSv.appendChild(valLayer);
    this.pickerSv.appendChild(this.pickerSvThumb);
    this.pickerSv.appendChild(this.pickerSvCursor);
    this.pickerSv.addEventListener('pointerenter', (e) => {
      this.positionPickerSvCursor(e);
    });
    this.pickerSv.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.pickerDragging = true;
      this.positionPickerSvCursor(e);
      try {
        this.pickerSv.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      this.updatePickerFromSvEvent(e);
    });
    this.pickerSv.addEventListener('pointermove', (e) => {
      this.positionPickerSvCursor(e);
      if (this.pickerDragging) this.updatePickerFromSvEvent(e);
    });
    this.pickerSv.addEventListener('pointerup', (e) => {
      this.pickerDragging = false;
      if (e.pointerType === 'touch') this.pickerSvCursor.style.display = 'none';
      try {
        this.pickerSv.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    });
    this.pickerSv.addEventListener('pointerleave', () => {
      if (!this.pickerDragging) this.pickerSvCursor.style.display = 'none';
    });
    this.pickerSv.addEventListener('pointercancel', () => {
      this.pickerDragging = false;
      this.pickerSvCursor.style.display = 'none';
    });
    this.colorPickerPopover.appendChild(this.pickerSv);

    const sliders = el('div', 'cp-sliders');
    const hueRow = el('label', 'cp-slider-row');
    hueRow.appendChild(el('span', 'cp-slider-label', 'Hue'));
    this.pickerHue = el('input', 'cp-range cp-hue');
    this.pickerHue.type = 'range';
    this.pickerHue.min = '0';
    this.pickerHue.max = '360';
    this.pickerHue.step = '1';
    this.pickerHue.addEventListener('input', () => {
      this.pickerHsv.h = Number(this.pickerHue.value);
      const [r, g, b] = hsvToRgb(
        this.pickerHsv.h,
        this.pickerHsv.s,
        this.pickerHsv.v,
      );
      this.setPickerDraft([r, g, b, this.pickerAlpha], false);
    });
    hueRow.appendChild(this.pickerHue);
    sliders.appendChild(hueRow);

    const alphaRow = el('label', 'cp-slider-row');
    alphaRow.appendChild(el('span', 'cp-slider-label', 'Opacity'));
    this.pickerAlphaInput = el('input', 'cp-range cp-alpha');
    this.pickerAlphaInput.type = 'range';
    this.pickerAlphaInput.min = '0';
    this.pickerAlphaInput.max = '100';
    this.pickerAlphaInput.step = '1';
    this.pickerAlphaInput.addEventListener('input', () => {
      this.pickerAlpha = Math.round((Number(this.pickerAlphaInput.value) / 100) * 255);
      const [r, g, b] = this.pickerDraft;
      this.setPickerDraft([r, g, b, this.pickerAlpha], false);
    });
    alphaRow.appendChild(this.pickerAlphaInput);
    this.pickerAlphaLabel = el('span', 'cp-alpha-label', '100%');
    alphaRow.appendChild(this.pickerAlphaLabel);
    sliders.appendChild(alphaRow);
    this.colorPickerPopover.appendChild(sliders);

    const bottom = el('div', 'cp-bottom');
    this.pickerPreview = el('span', 'cp-preview');
    bottom.appendChild(this.pickerPreview);
    this.pickerHexInput = el('input', 'text-input cp-hex');
    this.pickerHexInput.type = 'text';
    this.pickerHexInput.maxLength = 9;
    this.pickerHexInput.spellcheck = false;
    this.pickerHexInput.setAttribute('aria-label', 'Hex color');
    this.pickerHexInput.addEventListener('input', () => {
      const parsed = normalizeHexInput(this.pickerHexInput.value);
      if (!parsed) return;
      this.setPickerDraft(parsed, true);
    });
    this.pickerHexInput.addEventListener('blur', () => {
      this.pickerHexInput.value = rgbaToHex(this.pickerDraft);
    });
    this.pickerHexInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.addPickerColor();
      }
    });
    bottom.appendChild(this.pickerHexInput);
    const addBtn = el('button', 'tool-btn primary cp-add-btn', 'Add');
    addBtn.type = 'button';
    addBtn.addEventListener('click', () => this.addPickerColor());
    bottom.appendChild(addBtn);
    this.colorPickerPopover.appendChild(bottom);
    this.root.appendChild(this.colorPickerPopover);
  }

  private handleSizeInput(): void {
    const parsed = Number(this.sizeCurrentInput.value.replace(',', '.'));
    if (!Number.isFinite(parsed) || parsed <= 0) return;
    this.applySize(parsed, true);
  }

  private positionPickerSvCursor(e: PointerEvent): void {
    const rect = this.pickerSv.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    const y = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
    this.pickerSvCursor.style.left = `${x}px`;
    this.pickerSvCursor.style.top = `${y}px`;
    this.pickerSvCursor.style.display = 'block';
  }

  private updatePickerFromSvEvent(e: PointerEvent): void {
    const rect = this.pickerSv.getBoundingClientRect();
    const s = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const v = 1 - Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    this.pickerHsv.s = s;
    this.pickerHsv.v = v;
    const [r, g, b] = hsvToRgb(this.pickerHsv.h, s, v);
    this.setPickerDraft([r, g, b, this.pickerAlpha], false);
  }

  private setPickerDraft(color: RGBA, syncHsvFromRgb: boolean): void {
    this.pickerDraft = [clampByte(color[0]), clampByte(color[1]), clampByte(color[2]), clampByte(color[3])];
    this.pickerAlpha = this.pickerDraft[3];
    if (syncHsvFromRgb) {
      this.pickerHsv = rgbToHsv(
        this.pickerDraft[0],
        this.pickerDraft[1],
        this.pickerDraft[2],
      );
    }
    this.tool.color = [...this.pickerDraft] as RGBA;
    this.syncColorPickerUi();
    this.syncToolUI();
    this.callbacks.onToolChange(this.getTool());
  }

  private syncColorPickerUi(): void {
    if (!this.pickerPreview) return;
    const { h, s, v } = this.pickerHsv;
    this.pickerSv.style.setProperty('--cp-hue', `hsl(${h}, 100%, 50%)`);
    this.pickerSvThumb.style.left = `${s * 100}%`;
    this.pickerSvThumb.style.top = `${(1 - v) * 100}%`;
    this.pickerSvThumb.style.backgroundColor = rgbaToHex(this.pickerDraft);
    this.pickerHue.value = String(Math.round(h));
    this.pickerAlphaInput.value = String(Math.round((this.pickerAlpha / 255) * 100));
    const [pr, pg, pb] = this.pickerDraft;
    this.pickerAlphaInput.style.backgroundImage = `linear-gradient(to right, rgba(${pr}, ${pg}, ${pb}, 0), rgb(${pr}, ${pg}, ${pb})), repeating-conic-gradient(#e8e5dd 0% 25%, #ffffff 0% 50%)`;
    this.pickerAlphaInput.style.backgroundSize = '100% 100%, 8px 8px';
    this.pickerAlphaLabel.textContent = `${Math.round((this.pickerAlpha / 255) * 100)}%`;
    this.pickerPreview.style.setProperty('--swatch-color', rgbaCss(this.pickerDraft));
    if (document.activeElement !== this.pickerHexInput) {
      this.pickerHexInput.value = rgbaToHex(this.pickerDraft);
    }
  }

  private openCustomPicker(): void {
    this.closePalette();
    this.closeSizePalette();
    this.pickerDraft = [...this.tool.color] as RGBA;
    this.pickerAlpha = this.pickerDraft[3];
    this.pickerHsv = rgbToHsv(
      this.pickerDraft[0],
      this.pickerDraft[1],
      this.pickerDraft[2],
    );
    this.pickerHexInput.value = rgbaToHex(this.pickerDraft);
    this.colorPickerPopover.style.display = '';
    this.colorAddBtn.classList.remove('active');
    this.syncColorPickerUi();
  }

  private closeColorPicker(): void {
    this.colorPickerPopover.style.display = 'none';
    this.pickerDragging = false;
    this.pickerSvCursor.style.display = 'none';
  }

  private addPickerColor(): void {
    this.setColor([...this.pickerDraft] as RGBA);
    this.closeColorPicker();
  }

  private bindHoldButton(
    btn: HTMLButtonElement,
    action: () => void,
  ): void {
    let delayTimer: number | null = null;
    let repeatTimer: number | null = null;
    let pointerHandled = false;
    const clearTimers = () => {
      if (delayTimer !== null) {
        window.clearTimeout(delayTimer);
        delayTimer = null;
      }
      if (repeatTimer !== null) {
        window.clearInterval(repeatTimer);
        repeatTimer = null;
      }
    };
    const stop = () => {
      clearTimers();
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      window.setTimeout(() => {
        pointerHandled = false;
      }, 0);
    };
    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || btn.disabled) return;
      pointerHandled = true;
      action();
      clearTimers();
      delayTimer = window.setTimeout(() => {
        delayTimer = null;
        repeatTimer = window.setInterval(() => {
          action();
        }, 120);
      }, 360);
      window.addEventListener('pointerup', stop);
      window.addEventListener('pointercancel', stop);
    });
    btn.addEventListener('click', (e) => {
      if (pointerHandled) {
        e.preventDefault();
        return;
      }
      if (!btn.disabled) action();
    });
  }

  private bindEvents(): void {
    this.selectBtn.addEventListener('click', () => this.setMode('select'));
    this.penBtn.addEventListener('click', () => this.setMode('pen'));
    this.eraserBtn.addEventListener('click', () => this.setMode('eraser'));
    this.eyedropperBtn.addEventListener('click', () => this.setMode('picker'));
    this.colorBtn.addEventListener('click', () => this.toggleColorPalette());
    this.sizeBtn.addEventListener('click', () => this.toggleSizePalette());
    this.bindHoldButton(this.undoBtn, () => this.callbacks.onUndo());
    this.bindHoldButton(this.redoBtn, () => this.callbacks.onRedo());
    this.cameraFinishBtn.addEventListener('click', () => this.callbacks.onCameraFinish());
    this.cameraFitBtn.addEventListener('click', () => this.callbacks.onCameraFit());
    this.backBtn.addEventListener('click', () => this.callbacks.onBackToDrawing());
  }

  setMode(mode: ToolState['mode']): void {
    this.tool.mode = mode;
    if (mode === 'pen') this.tool.penType = 0;
    this.syncToolUI();
    this.callbacks.onToolChange(this.getTool());
  }

  toggleColorPalette(): void {
    if (this.colorPopover.style.display === 'none') this.openPalette();
    else this.closePalette();
  }

  toggleSizePalette(): void {
    if (this.sizePopover.style.display === 'none') this.openSizePalette();
    else this.closeSizePalette();
  }

  private openPalette(): void {
    this.closeSizePalette();
    this.closeColorPicker();
    this.renderCustomColors();
    this.colorPopover.style.display = '';
    this.colorBtn.classList.add('active');
    this.colorBtn.setAttribute('aria-expanded', 'true');
    this.syncSwatchSelection();
  }

  closePalette(): void {
    this.colorPopover.style.display = 'none';
    this.colorBtn.classList.remove('active');
    this.colorBtn.setAttribute('aria-expanded', 'false');
  }

  private openSizePalette(): void {
    this.closePalette();
    this.closeColorPicker();
    this.sizeTypingBuffer = '';
    this.sizePopover.style.display = '';
    this.sizeBtn.classList.add('active');
    this.sizeBtn.setAttribute('aria-expanded', 'true');
    this.syncSizeUI();
  }

  private closeSizePalette(): void {
    this.sizePopover.style.display = 'none';
    this.sizeBtn.classList.remove('active');
    this.sizeBtn.setAttribute('aria-expanded', 'false');
    this.sizeTypingBuffer = null;
  }

  private closePopovers(): void {
    this.closePalette();
    this.closeSizePalette();
    this.closeColorPicker();
  }

  private setColor(color: RGBA): void {
    this.tool.color = [...color] as RGBA;
    this.rememberColor(color);
    this.syncToolUI();
    this.callbacks.onToolChange(this.getTool());
    this.closePalette();
    this.closeColorPicker();
  }

  private applySize(size: number, skipInput = false): void {
    this.tool.size = clampSize(size);
    this.syncToolUI(skipInput);
    this.callbacks.onToolChange(this.getTool());
  }

  private setSize(size: number): void {
    this.applySize(size, true);
    this.closeSizePalette();
  }

  setTool(tool: ToolState): void {
    this.tool = {
      ...tool,
      color: [...tool.color] as ToolState['color'],
      size: clampSize(tool.size),
      penType: 0,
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

  /** Add a non-palette color (including alpha) to the custom-color strip. */
  rememberColor(color: RGBA): void {
    const rgba: RGBA = [
      clampByte(color[0]),
      clampByte(color[1]),
      clampByte(color[2]),
      clampByte(color[3]),
    ];
    if (isPaletteOpaque(rgba)) return;
    const hex = rgbaToHex8(rgba);
    if (this.customColors[0] && rgbaToHex8(this.customColors[0]) === hex) return;
    this.customColors = [
      rgba,
      ...this.customColors.filter((existing) => rgbaToHex8(existing) !== hex),
    ].slice(0, CUSTOM_LIMIT);
    this.persistCustomColors();
    this.renderCustomColors();
    this.syncSwatchSelection();
  }

  private persistCustomColors(): void {
    try {
      localStorage.setItem(
        CUSTOM_KEY,
        JSON.stringify(this.customColors.map((color) => rgbaToHex8(color))),
      );
    } catch {
      // Storage is a convenience; colors still work for this session.
    }
  }

  private renderCustomColors(): void {
    this.customList.innerHTML = '';
    this.customEmpty.style.display = this.customColors.length === 0 ? '' : 'none';
    for (const color of this.customColors) {
      const swatch = el('button', 'color-swatch custom-swatch');
      swatch.type = 'button';
      applySwatchStyle(swatch, color);
      swatch.setAttribute('aria-label', `Custom color ${rgbaToHex(color)}`);
      swatch.addEventListener('click', () => this.setColor(color));
      this.customList.appendChild(swatch);
    }
  }

  private syncSwatchSelection(): void {
    const currentHex = rgbaToHex8(this.tool.color).toLowerCase();
    for (const swatch of this.swatches) {
      const swatchHex = rgbaToHex8(hexToRgba(swatch.hex)).toLowerCase();
      swatch.button.classList.toggle('selected', swatchHex === currentHex);
    }
    for (const swatch of Array.from(
      this.customList.querySelectorAll<HTMLButtonElement>('.custom-swatch'),
    )) {
      swatch.classList.toggle('selected', (swatch.dataset.hex || '').toLowerCase() === currentHex);
    }
  }

  private syncSizeUI(skipInput = false): void {
    if (!skipInput && document.activeElement !== this.sizeCurrentInput) {
      this.sizeCurrentInput.value = formatSize(this.tool.size);
    }
    for (const option of this.sizeOptions) {
      option.button.classList.toggle('selected', option.value === this.tool.size);
    }
  }

  private withShortcut(base: string, action: ToolbarShortcutAction): string {
    const key = this.shortcutLabels[action];
    return key ? `${base} (${key})` : base;
  }

  setShortcutLabels(
    labels: Partial<Record<ToolbarShortcutAction, string>>,
  ): void {
    this.shortcutLabels = labels;
    this.syncToolUI();
  }

  private syncToolUI(skipSizeInput = false): void {
    this.selectBtn.classList.toggle('active', this.tool.mode === 'select');
    this.penBtn.classList.toggle('active', this.tool.mode === 'pen');
    this.eraserBtn.classList.toggle('active', this.tool.mode === 'eraser');
    this.eyedropperBtn.classList.toggle('active', this.tool.mode === 'picker');
    this.selectBtn.setAttribute('aria-pressed', String(this.tool.mode === 'select'));
    this.penBtn.setAttribute('aria-pressed', String(this.tool.mode === 'pen'));
    this.eraserBtn.setAttribute('aria-pressed', String(this.tool.mode === 'eraser'));
    this.eyedropperBtn.setAttribute('aria-pressed', String(this.tool.mode === 'picker'));

    this.selectBtn.title = this.withShortcut('Select', 'select');
    this.penBtn.title = this.withShortcut('Pen', 'pen');
    this.eraserBtn.title = this.withShortcut('Eraser', 'eraser');
    this.eyedropperBtn.title = this.withShortcut(
      'Eyedropper: middle-click picks too',
      'eyedropper',
    );
    this.undoBtn.title = this.withShortcut('Undo', 'undo');
    this.redoBtn.title = this.withShortcut('Redo', 'redo');
    this.cameraFinishBtn.title = this.withShortcut(
      'Finish drawing so others can see it',
      'finish',
    );

    const color = this.tool.color;
    this.colorDot.style.backgroundColor = rgbaCss(color);
    const percent = Math.round((color[3] / 255) * 100);
    const colorBase =
      color[3] < 255
        ? `Color ${rgbaToHex(color)} (${percent}% opacity)`
        : `Color ${rgbaToHex(color)}`;
    this.colorBtn.title = this.withShortcut(colorBase, 'color');
    this.colorBtn.setAttribute('aria-label', this.colorBtn.title);

    const sizePx = displaySizePx(this.tool.size);
    this.sizeDot.style.width = `${sizePx}px`;
    this.sizeDot.style.height = `${sizePx}px`;
    const sizeBase = `Stroke size: ${formatSize(this.tool.size)}`;
    this.sizeBtn.title = this.withShortcut(sizeBase, 'size');
    this.sizeBtn.setAttribute('aria-label', this.sizeBtn.title);
    this.syncSizeUI(skipSizeInput);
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
    this.selectBtn.disabled = state.disabled;
    this.penBtn.disabled = state.disabled;
    this.eraserBtn.disabled = state.disabled;
    this.eyedropperBtn.disabled = state.disabled;
    this.colorBtn.disabled = state.disabled;
    this.sizeBtn.disabled = state.disabled;
    this.cameraFinishBtn.disabled = state.cameraDisabled;
    this.cameraFitBtn.disabled = state.cameraDisabled;
    this.backBtn.disabled = state.cameraDisabled;
  }

  setWarning(
    message: string | null,
    actions?: { retry?: () => void; discard?: () => void },
  ): void {
    if (!message) {
      this.warning.style.display = 'none';
      return;
    }
    this.warning.innerHTML = '';
    this.warning.appendChild(el('span', 'warning-message', message));
    if (actions?.retry || actions?.discard) {
      const row = el('span', 'warning-actions');
      if (actions.retry) {
        const retry = el('button', 'warning-action-btn', 'Retry');
        retry.type = 'button';
        retry.addEventListener('click', actions.retry);
        row.appendChild(retry);
      }
      if (actions.discard) {
        const discard = el('button', 'warning-action-btn', 'Discard');
        discard.type = 'button';
        discard.addEventListener('click', actions.discard);
        row.appendChild(discard);
      }
      this.warning.appendChild(row);
    }
    this.warning.style.display = '';
  }
}
