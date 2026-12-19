import type { ToolState } from '../types';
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

export class Toolbar {
  private root: HTMLElement;
  private callbacks: ToolbarCallbacks;
  private tool: ToolState;

  private toolbar: HTMLDivElement;
  private drawingGroup: HTMLDivElement;
  private cameraGroup: HTMLDivElement;
  private viewfinder: HTMLDivElement;
  private warning: HTMLDivElement;

  private penBtn: HTMLButtonElement;
  private eraserBtn: HTMLButtonElement;
  private penTypeBtn: HTMLButtonElement;
  private colorInput: HTMLInputElement;
  private sizeInput: HTMLInputElement;
  private sizeLabel: HTMLSpanElement;
  private undoBtn: HTMLButtonElement;
  private redoBtn: HTMLButtonElement;
  private finishBtn: HTMLButtonElement;
  private reopenBtn: HTMLButtonElement;
  private settingsBtn: HTMLButtonElement;
  private takePictureBtn: HTMLButtonElement;
  private backBtn: HTMLButtonElement;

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

    this.penBtn = el('button', 'tool-btn', 'Pen');
    this.penBtn.type = 'button';
    this.penBtn.title = 'Draw with the pen';
    this.drawingGroup.appendChild(this.penBtn);

    this.penTypeBtn = el('button', 'tool-btn', 'Normal Pen');
    this.penTypeBtn.type = 'button';
    this.penTypeBtn.title = 'Toggle normal / speed-sensitive pen';
    this.drawingGroup.appendChild(this.penTypeBtn);

    this.colorInput = el('input', 'color-input');
    this.colorInput.type = 'color';
    this.colorInput.title = 'Pen color';
    this.colorInput.value = rgbaToHex(this.tool.color);
    this.drawingGroup.appendChild(this.colorInput);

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

    this.eraserBtn = el('button', 'tool-btn', 'Eraser');
    this.eraserBtn.type = 'button';
    this.eraserBtn.title = 'Erase strokes (E)';
    this.drawingGroup.appendChild(this.eraserBtn);

    const sep1 = el('span', 'toolbar-sep');
    this.drawingGroup.appendChild(sep1);

    this.undoBtn = el('button', 'tool-btn', 'Undo');
    this.undoBtn.type = 'button';
    this.undoBtn.title = 'Undo (Ctrl+Z)';
    this.drawingGroup.appendChild(this.undoBtn);

    this.redoBtn = el('button', 'tool-btn', 'Redo');
    this.redoBtn.type = 'button';
    this.redoBtn.title = 'Redo (Ctrl+Y / Ctrl+Shift+Z)';
    this.drawingGroup.appendChild(this.redoBtn);

    const sep2 = el('span', 'toolbar-sep');
    this.drawingGroup.appendChild(sep2);

    this.finishBtn = el('button', 'tool-btn primary', 'Finish Drawing');
    this.finishBtn.type = 'button';
    this.drawingGroup.appendChild(this.finishBtn);

    this.reopenBtn = el('button', 'tool-btn', 'Reopen Frame');
    this.reopenBtn.type = 'button';
    this.reopenBtn.title = 'Reopen the latest finished frame';
    this.reopenBtn.style.display = 'none';
    this.drawingGroup.appendChild(this.reopenBtn);

    this.settingsBtn = el('button', 'tool-btn', 'Settings');
    this.settingsBtn.type = 'button';
    this.settingsBtn.style.display = 'none';
    this.drawingGroup.appendChild(this.settingsBtn);

    // Camera mode toolbar.
    this.cameraGroup = el('div', 'toolbar-group camera-tools');
    this.cameraGroup.style.display = 'none';
    this.toolbar.appendChild(this.cameraGroup);

    this.backBtn = el('button', 'tool-btn', 'Back to Drawing');
    this.backBtn.type = 'button';
    this.cameraGroup.appendChild(this.backBtn);

    this.takePictureBtn = el('button', 'tool-btn primary', 'Take Picture');
    this.takePictureBtn.type = 'button';
    this.cameraGroup.appendChild(this.takePictureBtn);

    // Viewfinder overlay.
    this.viewfinder = el('div', 'viewfinder');
    this.viewfinder.style.display = 'none';
    this.viewfinder.innerHTML = `
      <div class="viewfinder-frame">
        <span class="corner tl"></span>
        <span class="corner tr"></span>
        <span class="corner bl"></span>
        <span class="corner br"></span>
        <div class="viewfinder-hint">Frame your shot for the comic history</div>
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
  }

  private bindEvents(): void {
    this.penBtn.addEventListener('click', () => {
      this.tool.mode = 'pen';
      this.syncToolUI();
      this.callbacks.onToolChange(this.getTool());
    });
    this.eraserBtn.addEventListener('click', () => {
      this.tool.mode = 'eraser';
      this.syncToolUI();
      this.callbacks.onToolChange(this.getTool());
    });
    this.penTypeBtn.addEventListener('click', () => {
      this.tool.penType = this.tool.penType === 0 ? 1 : 0;
      if (this.tool.mode !== 'pen') this.tool.mode = 'pen';
      this.syncToolUI();
      this.callbacks.onToolChange(this.getTool());
    });
    this.colorInput.addEventListener('input', () => {
      this.tool.color = hexToRgba(this.colorInput.value);
      this.callbacks.onToolChange(this.getTool());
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

  getTool(): ToolState {
    return {
      mode: this.tool.mode,
      penType: this.tool.penType,
      color: [...this.tool.color] as ToolState['color'],
      size: this.tool.size,
    };
  }

  setToolMode(mode: 'pen' | 'eraser'): void {
    this.tool.mode = mode;
    this.syncToolUI();
  }

  private syncToolUI(): void {
    this.penBtn.classList.toggle('active', this.tool.mode === 'pen');
    this.eraserBtn.classList.toggle('active', this.tool.mode === 'eraser');
    this.penTypeBtn.textContent = this.tool.penType === 0 ? 'Normal Pen' : 'Dynamic Pen';
    this.penTypeBtn.classList.toggle('active', this.tool.penType === 1);
    this.colorInput.value = rgbaToHex(this.tool.color);
    this.sizeInput.value = String(this.tool.size);
    this.sizeLabel.textContent = String(this.tool.size);
  }

  setState(state: ToolbarState): void {
    this.drawingGroup.style.display = state.cameraMode ? 'none' : '';
    this.cameraGroup.style.display = state.cameraMode ? '' : 'none';
    this.viewfinder.style.display = state.cameraMode ? '' : 'none';
    this.toolbar.classList.toggle('camera-mode', state.cameraMode);

    this.undoBtn.disabled = !state.canUndo || state.disabled;
    this.redoBtn.disabled = !state.canRedo || state.disabled;
    this.finishBtn.disabled = !state.canFinish || state.disabled;
    this.finishBtn.style.display = state.showFinish ? '' : 'none';
    this.reopenBtn.style.display = state.canReopen ? '' : 'none';
    this.reopenBtn.disabled = state.disabled;
    this.settingsBtn.style.display = state.showSettings ? '' : 'none';
    this.penBtn.disabled = state.disabled;
    this.eraserBtn.disabled = state.disabled;
    this.penTypeBtn.disabled = state.disabled;
    this.colorInput.disabled = state.disabled;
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
